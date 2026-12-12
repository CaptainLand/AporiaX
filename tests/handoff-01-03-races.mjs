import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runHarness } from '../electron/agent-runtime-core.js';
import { createHarnessTaskRuntime } from '../electron/harness/task-runtime.js';
import { createRunControl } from '../electron/runtime/run-control.js';
import { executeDurableTool, withDurableRun } from '../electron/runtime/durable-run.js';
import { loadTaskContinuation } from '../electron/runtime/retry-continuation.js';
import { closeRunJournalStore } from '../electron/run-store.js';
import { executeTaskRetry, prepareTaskRetry, taskContinuationRequest } from '../src/state/run-retry-core.js';
import { adoptPendingSteering, queueUnconsumedGuidance, splitSteeredReply } from '../src/state/steering-messages.js';
import { provider as baseProvider, call, tools, sse } from './goal-loop-fixtures.mjs';

async function until(check, label = 'condition', limit = 400) {
  for (let i = 0; i < limit; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

test('01: Paused model switch waits for slow command without aborting or re-running it', async (t) => {
  const root = await mkdtemp(join(resolve(tmpdir()), 'aporiax-01-slow-'));
  const profile = join(root, 'profile');
  const runtime = createHarnessTaskRuntime({ dataDirectory: profile });
  const clientId = 'desktop-test';
  const oldId = 'run-01-old';
  const newId = 'run-01-new';
  const oldRoute = { providerId: 'provider-a', modelId: 'model-a' };
  const newRoute = { providerId: 'provider-b', modelId: 'model-b' };
  const providerA = { ...baseProvider, id: oldRoute.providerId, models: [{ id: oldRoute.modelId, supportsTools: true }] };
  const providerB = { ...baseProvider, id: newRoute.providerId, models: [{ id: newRoute.modelId, supportsTools: true }] };
  const user = { id: 'u-01', role: 'user', content: 'Run the slow script once and finish.' };
  const counterPath = join(root, 'count.txt');
  const markerPath = join(root, 'started.txt');
  const scriptPath = join(root, 'slow.cjs');
  await writeFile(scriptPath, `
    const fs = require('fs');
    fs.writeFileSync(${JSON.stringify(markerPath)}, 'started');
    setTimeout(() => {
      const prev = fs.existsSync(${JSON.stringify(counterPath)}) ? Number(fs.readFileSync(${JSON.stringify(counterPath)}, 'utf8')) : 0;
      fs.writeFileSync(${JSON.stringify(counterPath)}, String(prev + 1));
      console.log('DONE:' + (prev + 1));
    }, 350);
  `);

  let aCalls = 0;
  let bCalls = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.model === oldRoute.modelId) {
      aCalls++;
      if (aCalls === 1) return tools(call('slow-1', 'run_command', { command: 'node slow.cjs' }));
      return sse({ content: 'Should not reach second call on model A.' });
    }
    bCalls++;
    return sse({ content: 'New model B took over cleanly after slow command completed.' });
  });

  const metadata = { workspacePath: root, sourceUserId: user.id, ...oldRoute };
  const oldRun = runtime.start({
    runId: oldId, taskId: 'task-01', clientId, metadata,
    execute: ({ signal, control, emit, requestApproval }) => runHarness({
      runId: oldId, taskId: 'task-01', provider: providerA, modelId: oldRoute.modelId, workspacePath: root,
      permission: 'workspace-write', approvalMode: 'full-auto', language: 'en',
      sandboxStatusResolver: async () => ({ available: false, localAvailable: true, executionProfile: 'direct' }),
      messages: [user], signal, control, onEvent: emit, requestApproval,
    }),
  });
  oldRun.catch(() => {});
  t.after(async () => {
    runtime.interrupt(oldId);
    await oldRun.catch(() => {});
    await closeRunJournalStore(profile);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  await until(() => runtime.getActiveRun(oldId)?.activeTools > 0, 'slow command activeTools > 0');
  await runtime.pause(oldId, { clientId });
  assert.equal(runtime.getActiveRun(oldId).paused, true);
  assert.equal(runtime.getActiveRun(oldId).activeTools, 1);

  // Main process must refuse busy pausedModelSwitch while tool is in-flight.
  assert.equal(runtime.interrupt(oldId, { clientId, pausedModelSwitch: newRoute }), false);

  // Renderer prepareTaskRetry polls until activeTools drains, then interrupts cleanly.
  const rendererRuns = new Map([[oldId, { taskId: 'task-01' }]]);
  let startedNew = 0;
  const handoffResult = await executeTaskRetry({
    taskId: 'task-01',
    rendererRuns,
    listActiveRuns: async () => runtime.listActiveRuns(),
    interruptRun: async (id) => runtime.interrupt(id, { clientId, pausedModelSwitch: newRoute }),
    interruptActive: true,
    expectedRunId: oldId,
    canProceed: () => true,
    startRetry: async () => { startedNew++; return true; },
  });

  assert.equal(handoffResult.started, true, `expected handoff start, got ${handoffResult.reason}`);
  assert.equal(startedNew, 1);
  assert.equal((await oldRun).status, 'interrupted');
  // Original slow command finished cleanly exactly once (not aborted).
  assert.equal(await readFile(counterPath, 'utf8'), '1');

  // New model continues from checkpoint and sees confirmed receipt without re-running.
  const request = { retryMode: 'continue', recoveryRunId: oldId, runId: newId, taskId: 'task-01', ...metadata, ...newRoute };
  const recovery = await loadTaskContinuation(request, (id) => runtime.recoveryContext(id));
  assert.equal(recovery.operations.some((op) => op.tool === 'run_command' && op.state === 'confirmed'), true);
  const continued = await runtime.start({
    runId: newId, taskId: 'task-01', metadata: { ...metadata, ...newRoute }, recoveryContext: recovery,
    execute: ({ signal, control, emit, requestApproval }) => runHarness({
      runId: newId, taskId: 'task-01', provider: providerB, modelId: newRoute.modelId, workspacePath: root,
      permission: 'workspace-write', approvalMode: 'full-auto', language: 'en',
      sandboxStatusResolver: async () => ({ available: false, localAvailable: true, executionProfile: 'direct' }),
      messages: [user], recoveryContext: recovery, signal, control, onEvent: emit, requestApproval,
    }),
  });
  assert.equal(continued.status, 'completed');
  assert.equal(aCalls, 1);
  assert.equal(bCalls, 1);
  assert.equal(await readFile(counterPath, 'utf8'), '1', 'slow command must only have run once');
});

test('01: Wait loop cancels cleanly on re-switch, stop, approval, clarification, or self-completion', async () => {
  const sleep = async () => {};

  // 1) User re-switches model or stops during wait -> canProceed turns false
  let polls = 0;
  let proceed = true;
  let interrupts = 0;
  const resReSwitch = await prepareTaskRetry({
    taskId: 't1',
    rendererRuns: new Map([['r1', { taskId: 't1' }]]),
    listActiveRuns: async () => {
      polls++;
      if (polls === 2) proceed = false;
      return [{ runId: 'r1', taskId: 't1', paused: true, activeTools: 1, pendingApprovals: 0, pauseReasons: ['user'] }];
    },
    interruptRun: async () => { interrupts++; return true; },
    interruptActive: true,
    expectedRunId: 'r1',
    canProceed: () => proceed,
    sleep,
  });
  assert.equal(resReSwitch.ready, false);
  assert.equal(resReSwitch.reason, 'cancelled');
  assert.equal(interrupts, 0);

  // 2) Approval arrives during wait -> exits wait loop without hanging, refuses switch
  polls = 0;
  const resApproval = await prepareTaskRetry({
    taskId: 't1',
    rendererRuns: new Map([['r1', { taskId: 't1' }]]),
    listActiveRuns: async () => {
      polls++;
      return [{ runId: 'r1', taskId: 't1', paused: true, activeTools: 1, pendingApprovals: polls >= 2 ? 1 : 0, pauseReasons: ['user'] }];
    },
    interruptRun: async () => false,
    interruptActive: true,
    expectedRunId: 'r1',
    sleep,
  });
  assert.equal(resApproval.ready, false);
  assert.equal(resApproval.reason, 'model-switch-not-paused');

  // 3) Clarification arrives during wait -> exits wait loop without hanging
  polls = 0;
  const resClarify = await prepareTaskRetry({
    taskId: 't1',
    rendererRuns: new Map([['r1', { taskId: 't1' }]]),
    listActiveRuns: async () => {
      polls++;
      return [{ runId: 'r1', taskId: 't1', paused: true, activeTools: 1, pendingApprovals: 0, pauseReasons: polls >= 2 ? ['user', 'clarification'] : ['user'] }];
    },
    interruptRun: async () => false,
    interruptActive: true,
    expectedRunId: 'r1',
    sleep,
  });
  assert.equal(resClarify.ready, false);
  assert.equal(resClarify.reason, 'model-switch-not-paused');

  // 4) Old task finishes by itself during wait -> cancelled, never launches replacement
  polls = 0;
  const resEndedDuring = await prepareTaskRetry({
    taskId: 't1',
    rendererRuns: new Map([['r1', { taskId: 't1' }]]),
    listActiveRuns: async () => {
      polls++;
      return polls === 1
        ? [{ runId: 'r1', taskId: 't1', paused: true, activeTools: 1, pendingApprovals: 0, pauseReasons: ['user'] }]
        : [];
    },
    interruptRun: async () => { interrupts++; return true; },
    interruptActive: true,
    expectedRunId: 'r1',
    sleep,
  });
  assert.equal(resEndedDuring.ready, false);
  assert.equal(resEndedDuring.reason, 'cancelled');

  // 5) Old task already finished before first poll -> cancelled, never launches replacement
  const resEndedBefore = await prepareTaskRetry({
    taskId: 't1',
    rendererRuns: new Map([['r1', { taskId: 't1' }]]),
    listActiveRuns: async () => [],
    interruptRun: async () => { interrupts++; return true; },
    interruptActive: true,
    expectedRunId: 'r1',
    sleep,
  });
  assert.equal(resEndedBefore.ready, false);
  assert.equal(resEndedBefore.reason, 'cancelled');
  assert.equal(interrupts, 0);
});

test('01: Pause boundary does not count toward activeTools; parallel and MCP tools are tracked accurately', async () => {
  const control = createRunControl();
  const operations = [];
  const context = {
    control,
    signal: new AbortController().signal,
    operation: async (op) => operations.push(op),
    unresolved: [],
    confirmed: [],
  };

  // Pause BEFORE tool starts: tool parks at waitIfPaused and activeTools stays 0!
  control.pause('user');
  let started = false;
  const parked = withDurableRun(context, () =>
    executeDurableTool('mcp_custom_action', { x: 1 }, async () => {
      started = true;
      return { ok: true };
    }),
  );
  await delay(20);
  assert.equal(started, false);
  assert.equal(control.activeTools, 0, 'tool waiting at pause boundary must not increment activeTools');

  // Resume and run two parallel tools (one read-only, one effectful MCP) simultaneously.
  control.resume('user');
  await parked;
  assert.equal(started, true);
  assert.equal(control.activeTools, 0);

  let releaseA;
  let releaseB;
  const pA = withDurableRun(context, () =>
    executeDurableTool('read_file', { path: 'a.txt' }, () => new Promise((r) => { releaseA = () => r({ ok: true }); })),
  );
  const pB = withDurableRun(context, () =>
    executeDurableTool('mcp_write_doc', { id: 2 }, () => new Promise((r) => { releaseB = () => r({ ok: true }); })),
  );
  await until(() => typeof releaseA === 'function' && typeof releaseB === 'function', 'parallel tools entered');
  assert.equal(control.activeTools, 2, 'parallel tools (read-only + MCP) must both count in activeTools');
  releaseA();
  await pA;
  assert.equal(control.activeTools, 1);
  releaseB();
  await pB;
  assert.equal(control.activeTools, 0);
});

test('02: Checkpoint ownership across pre-journal retry failure, post-journal retry failure, and first-run pre-journal failure', async (t) => {
  const root = await mkdtemp(join(resolve(tmpdir()), 'aporiax-02-ckpt-'));
  const profile = join(root, 'profile');
  const runtime = createHarnessTaskRuntime({ dataDirectory: profile });
  const provider = { ...baseProvider, id: 'p-02', models: [{ id: 'm-02', supportsTools: true }] };
  const user = { id: 'u-02', role: 'user', content: 'Write step files.' };
  const metadata = { workspacePath: root, sourceUserId: user.id, providerId: 'p-02', modelId: 'm-02' };
  t.after(async () => {
    await closeRunJournalStore(profile);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  // Case 1: Run A creates journal, writes step1.txt, then fails.
  let stage = 'A1';
  t.mock.method(globalThis, 'fetch', async () => {
    if (stage === 'A1') { stage = 'A2'; return tools(call('w1', 'write_file', { path: 'step1.txt', content: 'A' })); }
    if (stage === 'A2') return Response.json({ error: { message: 'non-retryable 400 in A' } }, { status: 400 });
    if (stage === 'B1') { stage = 'B2'; return tools(call('w2', 'write_file', { path: 'step2.txt', content: 'B' })); }
    if (stage === 'B2') return Response.json({ error: { message: 'non-retryable 400 in B' } }, { status: 400 });
    return sse({ content: 'Recovered cleanly.' });
  });

  const runA = await runtime.start({
    runId: 'run-A', taskId: 'task-02', metadata,
    execute: ({ signal, control, emit, requestApproval }) => runHarness({
      runId: 'run-A', taskId: 'task-02', provider, modelId: 'm-02', workspacePath: root,
      permission: 'workspace-write', language: 'en', messages: [user], signal, control, onEvent: emit, requestApproval,
    }),
  });
  assert.ok(['failed', 'partial'].includes(runA.status), `expected failed/partial, got ${runA.status}`);

  // Retry B fails BEFORE journal creation (so run-B does not exist in SQLite; UI keeps retryCheckpointId: 'run-A').
  const task = { id: 'task-02' };
  const failedCardB = { id: 'asst-B', runId: 'run-B-missing', retryCheckpointId: 'run-A', sourceUserId: user.id };
  const reqC1 = taskContinuationRequest(task, failedCardB);
  assert.equal(reqC1.recoveryRunId, 'run-A');
  assert.equal(reqC1.retryMode, 'continue');
  const ctxC1 = await loadTaskContinuation({ ...reqC1, runId: 'run-B-real', workspacePath: root, sourceUserId: user.id, providerId: 'p-02', modelId: 'm-02' },
    (id) => runtime.recoveryContext(id));
  assert.equal(ctxC1.runId, 'run-A');

  // Case 2: Retry B-real DOES create journal, runs write_file(step2.txt), then fails.
  stage = 'B1';
  const runB = await runtime.start({
    runId: 'run-B-real', taskId: 'task-02', metadata, recoveryContext: ctxC1,
    execute: ({ signal, control, emit, requestApproval }) => runHarness({
      runId: 'run-B-real', taskId: 'task-02', provider, modelId: 'm-02', workspacePath: root,
      permission: 'workspace-write', language: 'en', messages: [user], recoveryContext: ctxC1, signal, control, onEvent: emit, requestApproval,
    }),
  });
  assert.ok(['failed', 'partial'].includes(runB.status), `expected failed/partial, got ${runB.status}`);
  assert.equal(await readFile(join(root, 'step2.txt'), 'utf8'), 'B');

  // Retry C (even when card still points retryCheckpointId at run-A) follows resumedByRunId -> run-B-real!
  const cardAfterB = { id: 'asst-B2', runId: 'run-B-real', retryCheckpointId: 'run-A', sourceUserId: user.id };
  const reqC2 = taskContinuationRequest(task, cardAfterB);
  const ctxC2 = await loadTaskContinuation({ ...reqC2, runId: 'run-C', workspacePath: root, sourceUserId: user.id, providerId: 'p-02', modelId: 'm-02' },
    (id) => runtime.recoveryContext(id));
  assert.equal(ctxC2.runId, 'run-B-real', 'retry C must continue from B-real, not fall back to A');
  assert.equal(ctxC2.operations.some((op) => op.target === 'step2.txt' && op.state === 'confirmed'), true);

  // Case 3: First run failed BEFORE creating any journal -> clean resend without bogus recoveryRunId.
  const firstPreJournalCard = { id: 'asst-first', runId: 'run-never-journaled', preJournalFailure: true, sourceUserId: user.id };
  const reqResend = taskContinuationRequest(task, firstPreJournalCard);
  assert.equal(reqResend.retryMode, 'resend');
  assert.equal(reqResend.recoveryRunId, '');
  const ctxResend = await loadTaskContinuation({ ...reqResend, runId: 'run-second-try', workspacePath: root, sourceUserId: user.id },
    (id) => runtime.recoveryContext(id));
  assert.equal(ctxResend, null, 'pre-journal first-turn failure resends cleanly without nonexistent checkpoint ID');

  // Contrast: A card WITHOUT preJournalFailure whose runId is missing must STILL reject (no silent restart).
  const missingJournalCard = { id: 'asst-lost', runId: 'run-deleted-from-db', sourceUserId: user.id };
  const reqLost = taskContinuationRequest(task, missingJournalCard);
  assert.equal(reqLost.retryMode, 'continue');
  await assert.rejects(
    () => loadTaskContinuation({ ...reqLost, runId: 'run-retry-lost', workspacePath: root, sourceUserId: user.id }, (id) => runtime.recoveryContext(id)),
    (err) => err?.code === 'RETRY_CONTINUATION_UNAVAILABLE' || /Unknown run journal/.test(String(err?.message || '')),
  );
});

test('03: Steering vs turn-end races, ordering, handoff adoption, manual stop, late applied, and cross-task isolation', async () => {
  // Helper mirroring renderer's steering + dispatchQueued state machine.
  function createHarnessSim() {
    let tasks = [
      { id: 'task-1', messages: [{ id: 'u1', role: 'user', content: 'start' }, { id: 'a1', role: 'assistant', status: 'running', content: 'working' }] },
      { id: 'task-2', messages: [{ id: 'u2', role: 'user', content: 'other task' }] },
    ];
    const runs = new Map([['r1', { taskId: 'task-1', assistantId: 'a1', autoRetryCancelled: false, modelHandoff: false }]]);
    const dispatched = [];
    const dispatchQueued = (taskId) => {
      const next = tasks.find((t) => t.id === taskId)?.messages.find((m) => m.role === 'user' && m.queued);
      if (!next || [...runs.values()].some((r) => r.taskId === taskId)) return false;
      tasks = tasks.map((t) => t.id !== taskId ? t : {
        ...t,
        messages: t.messages.map((m) => m.id === next.id ? { ...m, queued: false, steeringStatus: null } : m),
      });
      dispatched.push({ taskId, messageId: next.id, content: next.content });
      return true;
    };
    const sendSteering = (taskId, runId, id, content, steerPromise) => {
      const owner = runs.get(runId);
      const msg = { id, role: 'user', content, steeringStatus: 'pending', steeringRunId: runId, createdAt: new Date().toISOString() };
      tasks = tasks.map((t) => t.id === taskId ? { ...t, messages: [...t.messages, msg] } : t);
      return Promise.resolve(steerPromise)
        .then((accepted) => { if (!accepted) throw new Error('rejected'); })
        .catch(() => {
          tasks = tasks.map((t) => t.id !== taskId ? t : {
            ...t,
            messages: t.messages.map((m) => m.id === id && m.steeringStatus === 'pending' && !m.queued
              ? { ...m, steeringStatus: 'failed', ...(owner?.autoRetryCancelled ? {} : { queued: true, queuedAt: new Date().toISOString() }) }
              : m),
          });
          if (owner?.autoRetryCancelled || owner?.modelHandoff) return;
          dispatchQueued(taskId);
        });
    };
    const finishRun = (runId, { status = 'completed' } = {}) => {
      const ended = runs.get(runId);
      runs.delete(runId);
      if (!ended || ended.modelHandoff) return;
      if (status === 'completed') tasks = queueUnconsumedGuidance(tasks, ended.taskId, runId);
      if (!ended.autoRetryCancelled) dispatchQueued(ended.taskId);
    };
    const applySteering = (runId, messageIds) => {
      const run = runs.get(runId);
      if (!run) return; // Late applied event after run ended is ignored.
      tasks = splitSteeredReply(tasks, run, { messageIds });
    };
    return { getTasks: () => tasks, setTasks: (fn) => { tasks = fn(tasks); }, runs, dispatched, sendSteering, finishRun, applySteering, dispatchQueued };
  }

  // Race A: steer still pending -> old turn ends -> 60ms later steer returns false -> sent ONCE
  {
    const sim = createHarnessSim();
    let resolveSteer;
    const steerDone = sim.sendSteering('task-1', 'r1', 's1', 'follow up A', new Promise((r) => { resolveSteer = r; }));
    sim.finishRun('r1', { status: 'completed' });
    await delay(60);
    resolveSteer(false);
    await steerDone;
    assert.deepEqual(sim.dispatched, [{ taskId: 'task-1', messageId: 's1', content: 'follow up A' }]);
    assert.equal(sim.getTasks().find((t) => t.id === 'task-2').messages.length, 1, 'no cross-task delivery');
  }

  // Race B: steer throws first -> old turn ends -> sent ONCE
  {
    const sim = createHarnessSim();
    const steerDone = sim.sendSteering('task-1', 'r1', 's1', 'follow up B', Promise.reject(new Error('IPC closed')));
    await steerDone;
    assert.equal(sim.dispatched.length, 0, 'cannot dispatch while r1 is still active');
    sim.finishRun('r1', { status: 'completed' });
    assert.deepEqual(sim.dispatched, [{ taskId: 'task-1', messageId: 's1', content: 'follow up B' }]);
  }

  // Race C: steer accepted (true) but turn completes BEFORE applying -> sent ONCE
  {
    const sim = createHarnessSim();
    await sim.sendSteering('task-1', 'r1', 's1', 'accepted unapplied', Promise.resolve(true));
    sim.finishRun('r1', { status: 'completed' });
    assert.deepEqual(sim.dispatched, [{ taskId: 'task-1', messageId: 's1', content: 'accepted unapplied' }]);
  }

  // Race D: steer applied BEFORE turn ends -> NOT dispatched again; late applied event is no-op
  {
    const sim = createHarnessSim();
    await sim.sendSteering('task-1', 'r1', 's1', 'already applied', Promise.resolve(true));
    sim.applySteering('r1', ['s1']);
    sim.finishRun('r1', { status: 'completed' });
    sim.applySteering('r1', ['s1']); // late applied event after run deleted
    assert.equal(sim.dispatched.length, 0);
  }

  // Race E: Two consecutive steering messages preserve exact FIFO order
  {
    const sim = createHarnessSim();
    await sim.sendSteering('task-1', 'r1', 's1', 'first', Promise.resolve(true));
    await sim.sendSteering('task-1', 'r1', 's2', 'second', Promise.resolve(true));
    sim.finishRun('r1', { status: 'completed' });
    // First queued message dispatched on r1 completion, second stays queued until next completion
    assert.deepEqual(sim.dispatched, [{ taskId: 'task-1', messageId: 's1', content: 'first' }]);
    assert.equal(sim.dispatchQueued('task-1'), true);
    assert.deepEqual(sim.dispatched.map((d) => d.messageId), ['s1', 's2']);
  }

  // Race F: Model handoff adopts pending steering under new runId
  {
    const sim = createHarnessSim();
    await sim.sendSteering('task-1', 'r1', 's1', 'during handoff', Promise.resolve(true));
    sim.runs.get('r1').modelHandoff = true;
    sim.finishRun('r1', { status: 'interrupted' });
    assert.equal(sim.dispatched.length, 0);
    // New run r2 adopts pending steering from r1
    sim.setTasks((ts) => ts.map((t) => t.id === 'task-1' ? { ...t, messages: adoptPendingSteering(t.messages, 'r2') } : t));
    sim.runs.set('r2', { taskId: 'task-1', assistantId: 'a2', autoRetryCancelled: false, modelHandoff: false });
    // If r2 finishes without applying s1, s1 is still queued and dispatched once
    sim.finishRun('r2', { status: 'completed' });
    assert.deepEqual(sim.dispatched, [{ taskId: 'task-1', messageId: 's1', content: 'during handoff' }]);
  }

  // Race G: Manual stop does NOT queue or auto-dispatch steering now or on future turns
  {
    const sim = createHarnessSim();
    sim.runs.get('r1').autoRetryCancelled = true;
    await sim.sendSteering('task-1', 'r1', 's1', 'stopped steering', Promise.resolve(false));
    sim.finishRun('r1', { status: 'interrupted' });
    assert.equal(sim.dispatched.length, 0);
    const s1 = sim.getTasks().find((t) => t.id === 'task-1').messages.find((m) => m.id === 's1');
    assert.equal(Boolean(s1.queued), false, 'stopped steering must not remain queued for future turns');
    assert.equal(sim.dispatchQueued('task-1'), false);
  }
});

test('03: Main runtime rejects steer once run enters finishing phase', async (t) => {
  const root = await mkdtemp(join(resolve(tmpdir()), 'aporiax-03-finishing-'));
  const profile = join(root, 'profile');
  const runtime = createHarnessTaskRuntime({ dataDirectory: profile });
  t.after(async () => {
    await closeRunJournalStore(profile);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  let releaseExec;
  const runPromise = runtime.start({
    runId: 'r-finish', taskId: 't-finish', clientId: 'c1', metadata: { workspacePath: root },
    execute: () => new Promise((resolveExec) => {
      releaseExec = () => resolveExec({ status: 'completed', content: 'done', changes: [] });
    }),
  });
  await until(() => typeof releaseExec === 'function', 'execute started');
  assert.equal(runtime.steer('r-finish', { id: 'm1', content: 'still active' }, { clientId: 'c1' }), true);
  releaseExec();
  await runPromise;
  assert.equal(runtime.steer('r-finish', { id: 'm2', content: 'already finished' }, { clientId: 'c1' }), false);
});
