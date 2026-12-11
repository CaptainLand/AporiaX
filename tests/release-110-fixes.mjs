import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runHarness } from '../electron/agent-runtime-core.js';
import { createHarnessTaskRuntime } from '../electron/harness/task-runtime.js';
import { createAporiaCloudProvider } from '../electron/provider-config.js';
import { loadTaskContinuation } from '../electron/runtime/retry-continuation.js';
import { closeRunJournalStore } from '../electron/run-store.js';
import { APPROVE_ALL_MODE, APPROVE_ALL_POLICY_VERSION } from '../shared/approval-modes.js';
import { taskApprovalMode } from '../src/state/approval-mode.js';
import { provider as baseProvider, call, tools, sse } from './goal-loop-fixtures.mjs';

const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRX0AAAAASUVORK5CYII=';

async function until(check, label = 'condition') {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

test('P1 #1: Anchor reports snapshotComplete=false when workspace files are skipped and deleted via shell', async (t) => {
  const root = await mkdtemp(join(resolve(tmpdir()), 'aporiax-fix-anchor-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  // Exceed MAX_ANCHOR_TEXT_FILE_BYTES (1 MB) so captureWorkspaceStateFromRoot skips it.
  await writeFile(join(root, 'big-asset.bin'), Buffer.alloc(1_200_000, 0x41));
  await writeFile(join(root, 'keep.txt'), 'ok\n');

  let turn = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    turn += 1;
    if (turn === 1) {
      return tools(call('del-big', 'run_command', { command: 'node -e "require(\'node:fs\').unlinkSync(\'big-asset.bin\')"' }));
    }
    return sse({ content: 'Deleted big-asset.bin.' });
  });

  const result = await runHarness({
    runId: 'anchor-skipped-run',
    taskId: 'anchor-task',
    workspacePath: root,
    provider: baseProvider,
    modelId: 'fixture',
    permission: 'workspace-write',
    approvalMode: APPROVE_ALL_MODE,
    language: 'en',
    sandboxStatusResolver: async () => ({ available: false, localAvailable: true, executionProfile: 'direct' }),
    requestApproval: async () => ({ approved: true }),
    messages: [{ role: 'user', content: 'Remove big-asset.bin.' }],
    signal: AbortSignal.timeout(15_000),
  });

  assert.equal(result.status, 'completed');
  assert.ok(result.anchor.skippedFiles >= 1, `expected skippedFiles >= 1, got ${result.anchor.skippedFiles}`);
  assert.equal(result.anchor.snapshotComplete, false, 'snapshotComplete must be false when files were skipped');
});

test('P1 #2: Legacy unversioned approve-all tasks downgrade to full-auto until re-confirmed', () => {
  assert.equal(taskApprovalMode({ approvalMode: APPROVE_ALL_MODE }), 'full-auto');
  assert.equal(taskApprovalMode({ approvalMode: APPROVE_ALL_MODE, approvalPolicyVersion: 1 }), 'full-auto');
  assert.equal(taskApprovalMode({ approvalMode: APPROVE_ALL_MODE, approvalPolicyVersion: null }), 'full-auto');
  assert.equal(
    taskApprovalMode({ approvalMode: APPROVE_ALL_MODE, approvalPolicyVersion: APPROVE_ALL_POLICY_VERSION }),
    APPROVE_ALL_MODE,
  );
  assert.equal(taskApprovalMode({ approvalMode: 'manual' }), 'manual');
  assert.equal(taskApprovalMode({ approvalMode: 'smart-auto' }), 'smart-auto');
});

test('P2 #3: Paused steering text and image attachments are carried across model switch without duplication', async (t) => {
  const root = await mkdtemp(join(resolve(tmpdir()), 'aporiax-fix-steering-'));
  const profile = join(root, 'profile');
  const runtime = createHarnessTaskRuntime({ dataDirectory: profile });
  const clientId = 'desktop-fixture';
  const oldId = 'paused-steer-old';
  const visionProvider = { ...baseProvider, id: 'vision-provider', supportsImages: true, models: [{ id: 'vision-model', supportsTools: true, supportsImages: true }] };
  const oldRoute = { providerId: 'aporia-cloud', modelId: 'cloud-a' };
  const newRoute = { providerId: visionProvider.id, modelId: 'vision-model' };
  const user = { id: 'orig-user', role: 'user', content: 'Create stage.txt first.' };
  const steering = {
    id: 'steer-with-image',
    role: 'user',
    content: 'Use the attached screenshot to verify the color.',
    steeringStatus: 'pending',
    attachments: [{ kind: 'image', name: 'ui.png', mimeType: 'image/png', dataUrl: TINY_PNG }],
  };

  let cloudPosts = 0;
  const cloud = {
    ...createAporiaCloudProvider('https://cloud.invalid'),
    id: oldRoute.providerId,
    models: [{ id: oldRoute.modelId, supportsTools: true, supportsImages: true }],
    authenticatedFetch: async () => {
      cloudPosts++;
      const id = randomUUID();
      if (cloudPosts === 1) {
        return new Response(tools(call('w1', 'write_file', { path: 'stage.txt', content: 'v1\n' })).body, {
          headers: { 'content-type': 'text/event-stream', 'x-aporia-request-id': id },
        });
      }
      return Response.json(
        { error: { message: 'WEEKLY_QUOTA_EXHAUSTED' }, requestId: id, request: { requestId: id, usageState: 'not-dispatched', billing: 'released', chargedMicros: 0 } },
        { status: 402, headers: { 'x-aporia-request-id': id } },
      );
    },
  };
  const metadata = { workspacePath: root, sourceUserId: user.id, ...oldRoute };
  const oldRun = runtime.start({
    runId: oldId, taskId: 'task-steer', clientId, metadata,
    execute: ({ signal, control, emit, requestApproval }) => runHarness({
      runId: oldId, taskId: 'task-steer', provider: cloud, modelId: oldRoute.modelId, workspacePath: root,
      permission: 'workspace-write', language: 'en', messages: [user], signal, control, onEvent: emit, requestApproval,
    }),
  });
  oldRun.catch(() => {});
  t.after(async () => {
    runtime.interrupt(oldId);
    await oldRun.catch(() => {});
    await closeRunJournalStore(profile);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  await until(() => runtime.getActiveRun(oldId)?.pauseReasons.includes('quota'), 'quota pause');
  assert.equal(runtime.steer(oldId, steering, { clientId }), true);
  assert.equal(runtime.interrupt(oldId, { clientId, pausedModelSwitch: newRoute }), true);
  assert.equal((await oldRun).status, 'interrupted');

  const request = { retryMode: 'continue', recoveryRunId: oldId, runId: 'paused-steer-new', taskId: 'task-steer', ...metadata, ...newRoute };
  const recovery = await loadTaskContinuation(request, () => runtime.recoveryContext(oldId));
  let capturedBody = null;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    return sse({ content: 'Applied steering and checked screenshot.' });
  });
  const events = [];
  const continued = await runtime.start({
    runId: request.runId, taskId: request.taskId, metadata: { ...metadata, ...newRoute }, recoveryContext: recovery,
    onEvent: (event) => events.push(event),
    // Pass steering in messages too (even before user) to verify deduplication and order resilience.
    execute: ({ signal, control, emit, requestApproval }) => runHarness({
      runId: request.runId, taskId: request.taskId, provider: visionProvider, modelId: newRoute.modelId, workspacePath: root,
      permission: 'workspace-write', language: 'en', messages: [steering, user], recoveryContext: recovery, signal, control, onEvent: emit, requestApproval,
    }),
  });

  assert.equal(continued.status, 'completed', continued.content);
  assert.ok(capturedBody, 'new model should be called');
  const steeringHits = capturedBody.messages.filter((m) =>
    m.role === 'user' && Array.isArray(m.content) &&
    m.content.some((p) => p.type === 'text' && p.text.includes('Use the attached screenshot')) &&
    m.content.some((p) => p.type === 'image_url' && p.image_url?.url === TINY_PNG),
  );
  assert.equal(steeringHits.length, 1, 'paused steering message with image must be delivered exactly once');
  assert.ok(events.some((e) => e.type === 'steering.applied' && e.messageIds?.includes('steer-with-image')));
  assert.equal(await readFile(join(root, 'stage.txt'), 'utf8'), 'v1\n');
});

test('P2 #4 & #5: Manual pause does not abort in-flight request on model switch, and settled tokens before pause are preserved without double-counting', async (t) => {
  const root = await mkdtemp(join(resolve(tmpdir()), 'aporiax-fix-pause-tokens-'));
  const profile = join(root, 'profile');
  const runtime = createHarnessTaskRuntime({ dataDirectory: profile });
  const clientId = 'desktop-fixture';
  const oldId = 'inflight-old';
  const oldRoute = { providerId: 'aporia-cloud', modelId: 'cloud-a' };
  const newRoute = { providerId: baseProvider.id, modelId: 'fixture' };
  const user = { id: 'u1', role: 'user', content: 'Write note.txt then finish.' };

  let releaseStream = null;
  let streamStarted = false;
  let requestAborted = false;
  const enc = new TextEncoder();
  const cloud = {
    ...createAporiaCloudProvider('https://cloud.invalid'),
    id: oldRoute.providerId,
    models: [{ id: oldRoute.modelId, supportsTools: true }],
    authenticatedFetch: async (_path, init) => {
      const id = randomUUID();
      streamStarted = true;
      init.signal.addEventListener('abort', () => { requestAborted = true; }, { once: true });
      const body = new ReadableStream({
        start(controller) {
          releaseStream = () => {
            const payload =
              `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'note.txt', content: 'hello\n' }) } }] }, finish_reason: 'tool_calls' }] })}\n\n` +
              `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 } })}\n\n` +
              'data: [DONE]\n\n';
            controller.enqueue(enc.encode(payload));
            controller.close();
          };
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream', 'x-aporia-request-id': id } });
    },
  };

  const metadata = { workspacePath: root, sourceUserId: user.id, ...oldRoute };
  const oldRun = runtime.start({
    runId: oldId, taskId: 'task-pause', clientId, metadata,
    execute: ({ signal, control, emit, requestApproval }) => runHarness({
      runId: oldId, taskId: 'task-pause', provider: cloud, modelId: oldRoute.modelId, workspacePath: root,
      permission: 'workspace-write', language: 'en', messages: [user], signal, control, onEvent: emit, requestApproval,
    }),
  });
  oldRun.catch(() => {});
  t.after(async () => {
    runtime.interrupt(oldId);
    await oldRun.catch(() => {});
    await closeRunJournalStore(profile);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  await until(() => streamStarted && typeof releaseStream === 'function', 'in-flight stream start');
  await runtime.pause(oldId, { clientId });
  assert.equal(runtime.getActiveRun(oldId).paused, true);
  assert.equal(runtime.getActiveRun(oldId).activeRequests, 1);
  // Bug #4: Must refuse pausedModelSwitch while request is still in-flight!
  assert.equal(runtime.interrupt(oldId, { clientId, pausedModelSwitch: newRoute }), false);
  assert.equal(requestAborted, false, 'in-flight request must NOT be aborted while receiving');

  // Let the in-flight request finish; loop should park at post-response waitIfPaused with activeRequests === 0.
  releaseStream();
  await until(() => runtime.getActiveRun(oldId)?.activeRequests === 0, 'in-flight request drained');
  await delay(30);
  // Now pausedModelSwitch succeeds cleanly!
  assert.equal(runtime.interrupt(oldId, { clientId, pausedModelSwitch: newRoute }), true);
  const interrupted = await oldRun;
  assert.equal(interrupted.status, 'interrupted');
  // Bug #5: Settled tokens from the completed response before pause must be recorded!
  assert.equal(interrupted.usage?.total_tokens, 165);
  assert.equal(interrupted.cumulativeUsage?.total_tokens, 165);

  // Switch to new model and verify cumulativeUsage carries the 165 settled tokens + new model's tokens.
  const switchRequest = { retryMode: 'continue', recoveryRunId: oldId, runId: 'switched-new', taskId: 'task-pause', ...metadata, ...newRoute };
  const switchRecovery = await loadTaskContinuation(switchRequest, () => runtime.recoveryContext(oldId));
  t.mock.method(globalThis, 'fetch', async () => new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content: 'Done on new model.' }, finish_reason: 'stop' }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } })}\n\n` +
    'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  ));
  const switched = await runtime.start({
    runId: switchRequest.runId, taskId: switchRequest.taskId, metadata: { ...metadata, ...newRoute }, recoveryContext: switchRecovery,
    execute: ({ signal, control, emit, requestApproval }) => runHarness({
      runId: switchRequest.runId, taskId: switchRequest.taskId, provider: baseProvider, modelId: newRoute.modelId, workspacePath: root,
      permission: 'workspace-write', language: 'en', messages: [user], recoveryContext: switchRecovery, signal, control, onEvent: emit, requestApproval,
    }),
  });
  assert.equal(switched.status, 'completed', switched.content);
  assert.equal(switched.cumulativeUsage?.total_tokens, 225, 'Witness cumulativeUsage must include settled pre-switch tokens (165 + 60)');
});
