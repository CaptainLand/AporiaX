import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createDesktopPetChat, computePetBudgets, trimOutboundMessagesForBudget } from '../electron/desktop-pet/chat.js';
import { createDesktopPetDialogueIndex } from '../src/state/desktop-pet-dialogue-index.js';
import { normalizeProviderModels } from '../electron/provider-config.js';
import { resolveContextWindowTokens } from '../electron/agent-context-core.js';
import { HarnessContextController } from '../electron/harness/context-controller.js';
import { createRunControl, isTemporaryNetworkError } from '../electron/runtime/run-control.js';
import { withDurableRun } from '../electron/runtime/durable-run.js';
import { completeLoopRequest } from '../electron/runtime/loop-recovery.js';
import { createWitnessMonitor } from '../electron/witness-monitor.js';
import { runHarness } from '../electron/agent-runtime-core.js';
import { provider as baseProvider, sse } from './goal-loop-fixtures.mjs';

async function waitUntil(check, label = 'condition', limit = 250) {
  for (let i = 0; i < limit; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

test('10: Desktop pet inactivity timeout allows long continuous streaming, aborts stalled streams, preserves cancel, trims outbound history, and converges duplicate lookups', async () => {
  // Dynamic budget scaling
  const b4k = computePetBudgets({ contextWindow: 4096 });
  const b128k = computePetBudgets({ contextWindow: 128_000 });
  assert.ok(b4k.outputBudget < b128k.outputBudget, 'output budget scales with context window');
  assert.ok(b4k.maxLookups < b128k.maxLookups, 'lookup budget scales with context window');

  let mode = 'long-stream';
  let snapshot = null;
  let capturedBodies = [];
  let lookupCalls = 0;
  const chat = createDesktopPetChat({
    inactivityTimeoutMs: 120,
    readContext: async () => ({ model: { providerId: 'p10', modelId: 'm10' } }),
    resolveProvider: async () => ({
      id: 'p10', kind: 'openai-compatible', baseUrl: 'https://p10.invalid/v1',
      models: [{ id: 'm10', name: 'M10', supportsTools: true, contextWindow: 4096 }],
    }),
    readTaskContext: async ({ scope }) => {
      lookupCalls++;
      return { scope, active: [{ title: 'T1' }] };
    },
    createProvider: () => ({
      supportsTools: true,
      async complete({ body, onStreamEvent, signal }) {
        capturedBodies.push(structuredClone(body));
        if (mode === 'long-stream') {
          // Stream for 280ms (> 2x inactivityTimeoutMs of 120ms) with deltas every 35ms -> must succeed!
          for (let i = 0; i < 8; i++) {
            await delay(35);
            signal.throwIfAborted();
            onStreamEvent({ type: 'response.delta', delta: `chunk${i} ` });
          }
          return { message: { content: 'chunk0 chunk1 chunk2 chunk3 chunk4 chunk5 chunk6 chunk7' } };
        }
        if (mode === 'stalled') {
          return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        if (mode === 'duplicate-lookup') {
          // Repeatedly request the exact same lookup until tools are withheld by convergence guard
          if (body.tools?.length) {
            return {
              message: {
                content: '',
                tool_calls: [{ id: `dup-${capturedBodies.length}`, type: 'function', function: { name: 'read_aporia_task_context', arguments: '{"scope":"active"}' } }],
              },
            };
          }
          return { message: { content: 'Converged after duplicate lookup guard.' } };
        }
        return { message: { content: 'Short ok.' } };
      },
    }),
    publish: (next) => { snapshot = structuredClone(next); },
  });

  snapshot = await chat.open();

  // 1) Continuous streaming > inactivity timeout succeeds
  mode = 'long-stream';
  assert.equal(chat.send('Stream continuously', 'en'), true);
  await waitUntil(() => !snapshot.busy, 'long stream done');
  assert.equal(snapshot.messages.at(-1).status, 'done');
  assert.match(snapshot.messages.at(-1).content, /chunk7/);

  // 2) Stalled stream (no valid delta) aborts via inactivity timeout
  mode = 'stalled';
  assert.equal(chat.send('Hang forever', 'en'), true);
  await waitUntil(() => !snapshot.busy, 'stalled timeout');
  assert.equal(snapshot.messages.at(-1).status, 'error');
  assert.match(snapshot.messages.at(-1).notice, /inactivity timeout/i);

  // 3) User stop still cancels cleanly with status='stopped'
  mode = 'stalled';
  assert.equal(chat.send('Cancel me', 'en'), true);
  await delay(20);
  chat.stop();
  await waitUntil(() => !snapshot.busy, 'user cancel');
  assert.equal(snapshot.messages.at(-1).status, 'stopped');

  // 4) Duplicate query convergence: performs real lookup once, then converges without looping forever
  mode = 'duplicate-lookup';
  lookupCalls = 0;
  assert.equal(chat.send('Check active work', 'en'), true);
  await waitUntil(() => !snapshot.busy, 'duplicate query convergence');
  assert.equal(snapshot.messages.at(-1).status, 'done');
  assert.equal(lookupCalls, 1, 'identical repeated lookup must not re-execute readTaskContext');
  assert.match(snapshot.messages.at(-1).content, /Converged/);

  await chat.shutdown();
});

test('10: Desktop pet dialogue index supports cursor-based multi-page pagination for read and search', async () => {
  const idx = createDesktopPetDialogueIndex();
  const messages = Array.from({ length: 26 }, (_, i) => ({
    id: `m-${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `MatchToken item-${i} ` + 'a'.repeat(120),
    status: 'completed',
  }));
  const projects = [{ id: 'p1', name: 'CursorProj', tasks: [{ id: 't1', title: 'Many', messages }] }];

  // Search pagination via opaque cursor
  const searchHits = [];
  let cursor = null;
  let pages = 0;
  do {
    const res = await idx.lookup(projects, { action: 'search', query: 'MatchToken', limit: 10, ...(cursor ? { cursor } : {}) }, 't1');
    assert.equal(res.status, 'ok');
    searchHits.push(...res.items);
    cursor = res.next_cursor;
    pages++;
  } while (cursor && pages < 10);
  assert.equal(searchHits.length, 26);
  assert.equal(pages, 3);

  // Read pagination via opaque cursor
  const readTexts = [];
  cursor = null;
  pages = 0;
  do {
    const res = await idx.lookup(projects, { action: 'read', task_id: 't1', limit: 8, max_chars: 1500, ...(cursor ? { cursor } : {}) }, 't1');
    assert.equal(res.status, 'ok');
    readTexts.push(...res.items.map((item) => item.text));
    cursor = res.next_cursor;
    pages++;
  } while (cursor && pages < 20);
  assert.equal(readTexts.length, 26);
});

test('10-P1: Long lookup context trimming never deletes the current user question', async () => {
  // Unit test: history + current question + huge lookup results exceeding inputBudget
  const sys = { role: 'system', content: 'System prompt' };
  const old1 = { role: 'user', content: 'Old question 1 ' + 'a'.repeat(600) };
  const old2 = { role: 'assistant', content: 'Old reply 1 ' + 'b'.repeat(600) };
  const currentQ = { role: 'user', content: 'CURRENT_USER_QUESTION_MUST_SURVIVE_42' };
  const callMsg = { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_aporia_project_dialogue', arguments: '{}' } }] };
  const bigTool1 = { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ status: 'ok', text: 'huge-lookup-1-'.repeat(400) }) };
  const callMsg2 = { role: 'assistant', content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'read_aporia_project_dialogue', arguments: '{}' } }] };
  const bigTool2 = { role: 'tool', tool_call_id: 'c2', content: JSON.stringify({ status: 'ok', text: 'huge-lookup-2-'.repeat(400) }) };
  const msgs = [sys, old1, old2, currentQ, callMsg, bigTool1, callMsg2, bigTool2];

  trimOutboundMessagesForBudget(msgs, currentQ, 900);
  assert.equal(msgs[0], sys, 'system prompt must remain at index 0');
  assert.ok(msgs.includes(currentQ), 'current user question MUST NEVER be trimmed out');
  assert.equal(msgs.indexOf(currentQ), 1, 'prior history before current question is trimmed first');
  assert.equal(msgs.some((m) => m.tool_call_id === 'c1'), true, 'tool_call_id pairing preserved when compacting older lookup');

  // End-to-end pet chat with small context window (4096) and large multi-step lookups
  const seenRequests = [];
  let snapshot = null;
  let lookupTurn = 0;
  const chat = createDesktopPetChat({
    inactivityTimeoutMs: 5_000,
    readContext: async () => ({ model: { providerId: 'p-trim', modelId: 'm-small' } }),
    resolveProvider: async () => ({
      id: 'p-trim', kind: 'openai-compatible', baseUrl: 'https://p-trim.invalid/v1',
      models: [{ id: 'm-small', name: 'Small', supportsTools: true, contextWindow: 4096 }],
    }),
    readDialogue: async ({ query }) => ({
      status: 'ok',
      items: [{ offset: query.offset || 0, text: `LARGE_DIALOGUE_CHUNK_${query.offset || 0}_` + '汉'.repeat(1800) }],
    }),
    createProvider: () => ({
      supportsTools: true,
      async complete({ body }) {
        seenRequests.push(structuredClone(body.messages));
        const userStillPresent = body.messages.some((m) => m.role === 'user' && String(m.content).includes('核心问题：部署方案是什么'));
        assert.equal(userStillPresent, true, `request #${seenRequests.length} dropped current user question!`);
        if (lookupTurn < 2 && body.tools?.length) {
          const idx = lookupTurn++;
          return {
            message: {
              content: '',
              tool_calls: [{ id: `dlg-${idx}`, type: 'function', function: { name: 'read_aporia_project_dialogue', arguments: JSON.stringify({ action: 'read', task_id: 't1', offset: idx }) } }],
            },
          };
        }
        return { message: { content: '根据查询结果，部署方案是灰度发布。' } };
      },
    }),
    publish: (next) => { snapshot = structuredClone(next); },
  });

  snapshot = await chat.open();
  // Seed prior history turns first
  assert.equal(chat.send('先随便聊两句背景 ' + '旧对话内容。'.repeat(120), 'zh-CN'), true);
  await waitUntil(() => !snapshot.busy, 'seed history');
  // Now ask the real question that triggers multiple large lookups
  lookupTurn = 0;
  seenRequests.length = 0;
  assert.equal(chat.send('核心问题：部署方案是什么？', 'zh-CN'), true);
  await waitUntil(() => !snapshot.busy, 'lookup reply');
  assert.equal(snapshot.messages.at(-1).status, 'done');
  assert.match(snapshot.messages.at(-1).content, /灰度发布/);
  assert.ok(seenRequests.length >= 2, 'should have executed multi-turn lookup');
  await chat.shutdown();
});

test('11: Small explicit context windows (8192, 16384, 128k) are respected and >200 models are selectable without truncation', async (t) => {
  // >200 models (250 unique + duplicates) -> 201st and 250th preserved!
  const rawModels = [
    ...Array.from({ length: 250 }, (_, i) => ({ id: `model-${i + 1}`, contextWindow: i === 200 ? 8192 : i === 201 ? 16384 : 128_000 })),
    { id: 'model-1', contextWindow: 8192 }, // duplicate should be deduped
  ];
  const normalized = normalizeProviderModels(rawModels, 'custom');
  assert.equal(normalized.length, 250, 'must not truncate model list at 200');
  assert.equal(normalized[200].id, 'model-201');
  assert.equal(normalized[200].contextWindow, 8192, 'explicit 8192 contextWindow must not be inflated to 32000');
  assert.equal(normalized[201].contextWindow, 16384, 'explicit 16384 contextWindow must not be inflated to 32000');
  assert.equal(normalized[249].id, 'model-250');
  assert.equal(normalized[249].contextWindow, 128_000);

  // Missing / invalid contextWindow falls back cleanly
  const fallbackModels = normalizeProviderModels([
    { id: 'bad-zero', contextWindow: 0 },
    { id: 'bad-tiny', contextWindow: 500 },
    { id: 'bad-nan', contextWindow: 'invalid' },
  ], 'custom');
  assert.ok(fallbackModels.every((m) => m.contextWindow === undefined), 'invalid/missing values omit contextWindow so runtime falls back cleanly');
  assert.ok(fallbackModels.every((m) => resolveContextWindowTokens(m.contextWindow, 128_000) === 128_000));
  assert.equal(resolveContextWindowTokens(8192), 8192);
  assert.equal(resolveContextWindowTokens(16384), 16384);
  assert.equal(resolveContextWindowTokens(128_000), 128_000);
  assert.equal(resolveContextWindowTokens(0, 128_000), 128_000);

  // HarnessContextController respects 8192 & 16384
  assert.equal(new HarnessContextController({ contextWindowTokens: 8192 }).snapshot().contextWindowTokens, 8192);
  assert.equal(new HarnessContextController({ contextWindowTokens: 16384 }).snapshot().contextWindowTokens, 16384);
  assert.equal(new HarnessContextController({ contextWindowTokens: 128_000 }).snapshot().contextWindowTokens, 128_000);

  // End-to-end runHarness with 8192 contextWindow on 201st model works cleanly
  const root = await mkdtemp(join(resolve(tmpdir()), 'aporiax-11-smallctx-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  t.mock.method(globalThis, 'fetch', async () => sse({ content: 'Small window OK.' }));
  const provider250 = { ...baseProvider, id: 'p-250', models: normalized };
  const result = await runHarness({
    runId: 'run-small-8192',
    taskId: 'task-small',
    workspacePath: root,
    provider: provider250,
    modelId: 'model-201',
    permission: 'read-only',
    language: 'en',
    messages: [{ role: 'user', content: 'Say hi.' }],
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.content, 'Small window OK.');
});

test('12: Witness separates network wait, request recovery, and task auto-retry; handles reconnect, manual stop, manual pause, auth error and quota without double billing', async () => {
  const control = createRunControl({ networkRetryMs: 25 });
  const events = [];
  const witness = createWitnessMonitor({ emit: (e) => events.push(e), control, heartbeatMs: 0 });

  // Track task auto-retry independently
  witness.observe({ type: 'turn.started', continuing: true, automaticRetryAttempt: 1, automaticRetryLimit: 3 });
  assert.deepEqual(witness.snapshot().recovery.taskAutoRetry, { active: true, attempt: 1, limit: 3 });

  // Simulate transient network drops -> networkWait increments without affecting taskAutoRetry!
  const conversation = [{ role: 'user', content: 'Hello' }];
  let attempts = 0;
  const ac = new AbortController();
  const res = await withDurableRun({ control, signal: ac.signal, checkpoint: async () => {}, context: async () => {}, operation: async () => {} }, () =>
    completeLoopRequest({
      conversation,
      contextCheckpoints: [],
      accounting: { providerOverheadTokens: 0 },
      contextWindowTokens: 16384,
      getBody: (msgs) => ({ messages: msgs }),
      complete: async () => {
        attempts++;
        if (attempts <= 2) {
          throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        }
        return { message: { role: 'assistant', content: 'Recovered after 2 network drops.' }, usage: { total_tokens: 10 } };
      },
      onEvent: (e) => witness.observe(e),
      signal: ac.signal,
    }),
  );
  assert.equal(attempts, 3);
  assert.equal(res.message.content, 'Recovered after 2 network drops.');
  // Task auto-retry count stayed at 1/3 (never consumed by network waits!)
  assert.equal(witness.snapshot().recovery.taskAutoRetry.attempt, 1);
  // Witness timeline recorded network wait separately
  assert.ok(witness.snapshot().records.some((r) => r.eventType === 'response.network.waiting'));

  // Request-level recovery updates requestRecovery independently
  witness.observe({ type: 'response.recovery', category: 'output-limit', compactions: 0, corrections: 1 });
  assert.equal(witness.snapshot().recovery.requestRecovery.attempts, 1);
  assert.equal(witness.snapshot().recovery.requestRecovery.lastCategory, 'output-limit');
  assert.equal(witness.snapshot().recovery.taskAutoRetry.attempt, 1, 'request recovery must not alter task auto-retry');

  // Auth failure (401) and quota exhaustion (402 / noAutomaticRetry) are NEVER classified as temporary network errors
  assert.equal(isTemporaryNetworkError(Object.assign(new Error('Unauthorized'), { status: 401 })), false);
  assert.equal(isTemporaryNetworkError(Object.assign(new Error('Quota exhausted'), { status: 402 })), false);
  assert.equal(isTemporaryNetworkError(Object.assign(new Error('Stopped'), { code: 'ECONNRESET', noAutomaticRetry: true })), false);

  // Manual pause stays paused even when network comes back online!
  const control2 = createRunControl({ networkRetryMs: 20 });
  control2.pause('user');
  control2.setOnline(false);
  control2.setOnline(true);
  assert.equal(control2.paused, true, 'manual pause must not be cleared by network reconnect');
  assert.deepEqual(control2.snapshot().pauseReasons, ['user']);

  // Manual stop aborts network wait immediately
  const control3 = createRunControl({ networkRetryMs: 60_000 });
  control3.waitForNetwork();
  assert.equal(control3.snapshot().networkWait.active, true);
  assert.equal(control3.snapshot().networkWait.attempts, 1);
  assert.ok(control3.snapshot().networkWait.nextRetryAt);
  const ac3 = new AbortController();
  const waiting = control3.waitIfPaused(ac3.signal);
  control3.abort();
  ac3.abort();
  await assert.rejects(waiting, { name: 'AbortError' });

  witness.dispose();
});
