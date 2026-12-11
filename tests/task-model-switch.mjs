import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runHarness } from '../electron/agent-runtime-core.js';
import { createHarnessTaskRuntime } from '../electron/harness/task-runtime.js';
import { createAporiaCloudProvider } from '../electron/provider-config.js';
import { loadTaskContinuation } from '../electron/runtime/retry-continuation.js';
import { closeRunJournalStore } from '../electron/run-store.js';
import { provider, call, tools, sse } from './goal-loop-fixtures.mjs';

async function until(check) {
  for (let i = 0; i < 250; i++) { if (check()) return; await delay(10); }
  assert.fail('The mock Cloud run did not pause');
}

test('Cloud quota pause: one explicit resume hands the same turn to the selected BYOK route', async t => {
  const parent = resolve(tmpdir()), root = await mkdtemp(join(parent, 'aporiax-model-switch-'));
  const runtime = createHarnessTaskRuntime({ dataDirectory: join(root, 'profile') });
  const clientId = 'desktop-fixture';
  const route = { providerId: provider.id, modelId: 'fixture' };
  const user = { id: 'prompt', role: 'user', content: 'Create stage.txt, then finish the remaining work.' };
  let cloudPosts = 0, byokPosts = 0;
  const oldId = 'cloud-run';
  const cloud = { ...createAporiaCloudProvider('https://cloud.invalid'), authenticatedFetch: async (path) => {
    assert.equal(path, '/v1/chat/completions');
    cloudPosts++;
    const id = randomUUID();
    if (cloudPosts > 1) return Response.json({ error: { message: 'WEEKLY_QUOTA_EXHAUSTED' }, requestId: id,
      request: { requestId: id, usageState: 'not-dispatched', billing: 'released', chargedMicros: 0 } },
    { status: 402, headers: { 'x-aporia-request-id': id } });
    const first = tools(call('already-written', 'write_file', { path: 'stage.txt', content: 'CONFIRMED_WORK\n' }));
    return new Response(first.body, { headers: { 'content-type': 'text/event-stream', 'x-aporia-request-id': id } });
  } };
  const oldRoute = { providerId: cloud.id, modelId: cloud.models[0].id };
  const metadata = { workspacePath: root, sourceUserId: user.id, ...oldRoute };
  const run = (target, modelId, runId, recoveryContext) => ({ signal, control, emit, requestApproval }) => runHarness({
    runId, taskId: 'task', provider: target, modelId, workspacePath: root, permission: 'workspace-write', language: 'en',
    messages: [user], recoveryContext, signal, control, onEvent: emit, requestApproval,
  });
  const old = runtime.start({ runId: oldId, taskId: 'task', clientId, metadata, execute: run(cloud, oldRoute.modelId, oldId) });
  old.catch(() => {});
  t.after(async () => {
    runtime.interrupt(oldId);
    await old.catch(() => {});
    closeRunJournalStore(join(root, 'profile'));
    assert.equal(dirname(root), parent);
    assert(basename(root).startsWith('aporiax-model-switch-'));
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  assert.equal(runtime.interrupt(oldId, { clientId, pausedModelSwitch: route }), false, 'Cannot replace a running task');
  await until(() => runtime.getActiveRun(oldId)?.pauseReasons.includes('quota'));
  assert.equal(runtime.interrupt(oldId, { clientId: 'other-window', pausedModelSwitch: route }), false);
  assert.equal(runtime.interrupt(oldId, { clientId, pausedModelSwitch: oldRoute }), false);
  assert.equal(runtime.interrupt(oldId, { clientId, pausedModelSwitch: route }), true);
  assert.equal((await old).status, 'interrupted');
  const request = { retryMode: 'continue', recoveryRunId: oldId, runId: 'continued', taskId: 'task', ...metadata, ...route };
  const oldCheckpoint = await runtime.recoveryContext(oldId);
  assert.equal(oldCheckpoint.checkpoint.agents['cloud-request:main'].identity.quotaPause.reason, 'quota');
  const recovery = await loadTaskContinuation(request, () => oldCheckpoint);
  assert.equal(recovery.modelChanged, true);
  assert.equal(recovery.checkpoint.agents['cloud-request:main'], undefined);
  assert.equal((await loadTaskContinuation({ ...request, ...oldRoute }, () => oldCheckpoint)).checkpoint.agents['cloud-request:main'].identity.quotaPause.reason, 'quota');
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    byokPosts++;
    assert.equal(url, 'https://fixture.invalid/v1/chat/completions');
    const headers = new Headers(opts.headers);
    assert.equal(headers.get('authorization'), 'Bearer fixture-only');
    assert.equal(headers.get('idempotency-key'), null);
    const body = JSON.parse(opts.body);
    assert.equal(body.model, route.modelId);
    assert(body.messages.some(message => JSON.stringify(message).includes('already-written')), 'Model receives the old work as evidence');
    assert(!body.messages.some(message => message.role === 'tool' || message.aporiaNative));
    return sse({ content: 'Continued from saved work.' });
  });
  const result = await runtime.start({ runId: request.runId, taskId: request.taskId, metadata: { ...metadata, ...route }, recoveryContext: recovery,
    execute: run(provider, route.modelId, request.runId, recovery) });
  assert.equal(result.status, 'completed', result.content);
  assert.equal(byokPosts, 1);
  assert.equal(cloudPosts, 2);
  const records = result.witness.records;
  assert(records.some(item => item.eventType === 'context.model-switched'));
  assert.equal(await readFile(join(root, 'stage.txt'), 'utf8'), 'CONFIRMED_WORK\n');
  assert((await runtime.recoveryContext(oldId)).checkpoint.agents['cloud-request:main'].identity.quotaPause);
});

test('same model ID on another Provider is a switch; only confirmed prior text is carried over', async () => {
  const main = { identity: { status: 'received', clientRequestId: 'confirmed', quotaPause: { afterResponse: true } } };
  const previous = { runId: 'old', taskId: 'task', sourceUserId: 'input', providerId: 'old-provider', modelId: 'same', status: 'interrupted',
    checkpoint: { agents: { 'cloud-request:main': main, 'cloud-request:worker': { keep: true } } },
    contexts: { 'cloud-response:main': { clientRequestId: 'confirmed', result: { message: { content: 'Saved answer', tool_calls: [call('unconsumed', 'write_file', {})] } } } } };
  const request = { ...previous, runId: 'new', providerId: 'new-provider', recoveryRunId: 'old', retryMode: 'continue' };
  const recovered = await loadTaskContinuation(request, () => previous);
  assert.equal(recovered.previousModelText, 'Saved answer');
  assert(!JSON.stringify(recovered).includes('unconsumed'));
  assert(recovered.checkpoint.agents['cloud-request:worker'].keep);
  assert.equal(previous.checkpoint.agents['cloud-request:main'], main);
});
