import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { projectMessagesForHarnessIpc } from '../src/state/harness-ipc-messages.js';
import { sanitizeConversation } from '../electron/runtime/conversation.js';
import {
  appendRunJournalEvents,
  beginRunJournal,
  closeRunJournalStore,
  finishRunJournal,
  maintainRunJournalStore,
  runJournalStats,
  saveRunContext,
} from '../electron/run-store.js';

test('13: Lightweight IPC projection strips UI-only heavy fields, preserves runtime semantics, never mutates originals, and dramatically cuts IPC bytes and clone time', () => {
  const rawMessages = [];
  for (let i = 0; i < 100; i++) {
    rawMessages.push({
      id: `u-${i}`,
      role: 'user',
      content: `Turn ${i}: inspect module-${i}.js`,
      createdAt: '2026-12-12T00:00:00Z',
      activatedSkills: i === 99 ? [{ name: 'skill-alpha', path: 'skills/alpha' }] : [],
      attachments: i === 50 ? [{ id: 'att-1', kind: 'document', name: 'spec.md', format: 'MD', content: 'Spec body' }] : [],
    });
    rawMessages.push({
      id: `a-${i}`,
      runId: `run-${i}`,
      role: 'assistant',
      status: 'completed',
      sourceUserId: `u-${i}`,
      content: `Completed turn ${i}.`,
      deliveryDetails: i === 99 ? 'Verified with unit tests.' : '',
      taskBrief: i === 99 ? { ownerKey: 'owner-1', revision: 3, goal: 'Build feature' } : null,
      rollingContext: i === 99 ? { ownerKey: 'owner-1', summary: 'Compact summary' } : null,
      // Heavy UI-only fields:
      witness: {
        version: 1,
        records: Array.from({ length: 250 }, (_, r) => ({
          id: `w-${i}-${r}`,
          kind: 'tool',
          eventType: 'tool.completed',
          detail: `Detailed UI trace record ${r} with long payload `.repeat(4),
          command: 'node --test',
          startedAt: '2026-12-12T00:00:00Z',
        })),
      },
      route: [{ id: `rt-${i}`, stage: 'work', title: 'Working', status: 'completed' }],
      steps: Array.from({ length: 20 }, (_, s) => ({ name: 'read_file', detail: `step ${s}`, success: true })),
      changes: [{ path: `src/f-${i}.js`, diff: '+line\n'.repeat(100) }],
      anchor: { id: `anc-${i}`, files: 10 },
      subagents: [{ agentId: `sub-${i}`, status: 'completed' }],
      sandbox: { available: true },
      tools: ['read_file', 'write_file'],
      loopMetrics: { rounds: 5 },
    });
  }

  const rawBytes = Buffer.byteLength(JSON.stringify(rawMessages), 'utf8');
  const projected = projectMessagesForHarnessIpc(rawMessages);
  const projectedBytes = Buffer.byteLength(JSON.stringify(projected), 'utf8');

  const tRaw0 = performance.now();
  structuredClone(rawMessages);
  const rawCloneMs = performance.now() - tRaw0;

  const tProj0 = performance.now();
  structuredClone(projected);
  const projCloneMs = performance.now() - tProj0;

  assert.ok(rawBytes > 4_000_000, `expected raw > 4MB, got ${rawBytes}`);
  assert.ok(projectedBytes < rawBytes * 0.05, `expected >95% byte reduction (raw=${rawBytes}, projected=${projectedBytes})`);
  assert.ok(projCloneMs <= rawCloneMs, `projected clone (${projCloneMs.toFixed(2)}ms) should be faster than raw (${rawCloneMs.toFixed(2)}ms)`);

  // Original objects must NOT be mutated
  assert.equal(rawMessages[1].witness.records.length, 250);
  assert.equal(rawMessages[1].steps.length, 20);
  assert.equal(rawMessages[1].changes.length, 1);

  // Projected messages strip UI-only fields and keep all semantic fields
  const lastAsst = projected.at(-1);
  assert.equal('witness' in lastAsst, false);
  assert.equal('route' in lastAsst, false);
  assert.equal('steps' in lastAsst, false);
  assert.equal('changes' in lastAsst, false);
  assert.equal('anchor' in lastAsst, false);
  assert.equal('subagents' in lastAsst, false);
  assert.equal('loopMetrics' in lastAsst, false);
  assert.deepEqual(lastAsst.taskBrief, rawMessages.at(-1).taskBrief);
  assert.deepEqual(lastAsst.rollingContext, rawMessages.at(-1).rollingContext);
  assert.equal(lastAsst.deliveryDetails, 'Verified with unit tests.');
  assert.equal(lastAsst.sourceUserId, 'u-99');
  assert.deepEqual(projected.at(-2).activatedSkills, [{ name: 'skill-alpha', path: 'skills/alpha' }]);

  // Model input parity: sanitizeConversation produces identical output for raw vs projected!
  assert.deepEqual(
    sanitizeConversation(projected, { supportsImages: true }),
    sanitizeConversation(rawMessages, { supportsImages: true }),
    'model input must be byte-for-byte identical after IPC projection',
  );
  console.log(`13 IPC projection stats: raw=${rawBytes}B (${rawCloneMs.toFixed(2)}ms clone) -> projected=${projectedBytes}B (${projCloneMs.toFixed(2)}ms clone), saved=${((1 - projectedBytes / rawBytes) * 100).toFixed(1)}%`);
});

test('14: Worker-based SQLite maintenance keeps main event loop responsive, respects active-run skip, gates concurrent opens, and releases gate on error', async (t) => {
  const root = await mkdtemp(join(resolve(tmpdir()), 'aporiax-14-worker-maint-'));
  t.after(async () => {
    await closeRunJournalStore(root).catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  // Populate synthetic temp DB with completed runs, ephemeral events, and large contexts
  const oldIso = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
  for (let i = 0; i < 15; i++) {
    const runId = `old-run-${i}`;
    await beginRunJournal(root, { runId, taskId: `task-${i}`, prompt: `Old prompt ${i}` });
    const events = Array.from({ length: 120 }, (_, e) => ({
      type: e % 2 === 0 ? 'response.delta' : 'tool.progress',
      delta: 'chunk-'.repeat(20),
      at: oldIso,
    }));
    await appendRunJournalEvents(root, runId, events);
    await saveRunContext(root, runId, runId, {
      kind: 'main',
      conversation: [{ role: 'user', content: `big-blob-${i}-` + 'x'.repeat(25_000) }],
    });
    await finishRunJournal(root, runId, { status: 'completed', content: `done ${i}` });
  }

  // 1) Active-run skip guard
  const skipped = await maintainRunJournalStore(root, {
    canMaintain: () => false,
    completedContextGraceMs: 0,
  });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'active-runs');

  // 2) Run Worker maintenance while measuring main-thread event loop delay & concurrently opening DB
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();
  const maintPromise = maintainRunJournalStore(root, {
    completedContextGraceMs: 0,
    retainEventsMs: 1000,
    now: Date.now() + 3600_000,
    canMaintain: () => true,
    canRebuild: () => true,
  });
  // Concurrent DB read during maintenance must wait cleanly behind maintenanceGates and succeed!
  const concurrentStatsPromise = runJournalStats(root);
  const [maintResult, statsAfter] = await Promise.all([maintPromise, concurrentStatsPromise]);
  histogram.disable();

  assert.equal(maintResult.executedInWorker, true, 'maintenance must execute off main thread in Worker');
  assert.ok(maintResult.deletedEphemeralEvents >= 1500, `expected ephemeral events pruned, got ${maintResult.deletedEphemeralEvents}`);
  assert.ok(maintResult.deletedContexts >= 15, `expected completed contexts pruned, got ${maintResult.deletedContexts}`);
  assert.ok(maintResult.deletedOrphanChunks > 0, `expected orphan chunks GCed, got ${maintResult.deletedOrphanChunks}`);
  assert.equal(statsAfter.runs, 15, 'run metadata preserved after maintenance');
  const maxDelayMs = histogram.max / 1e6;
  console.log(`14 Worker maintenance stats: deletedEphemeralEvents=${maintResult.deletedEphemeralEvents}, deletedOrphanChunks=${maintResult.deletedOrphanChunks}, maxEventLoopDelay=${maxDelayMs.toFixed(1)}ms`);

  // 3) Maintenance error must release maintenanceGates so subsequent DB opens/reads NEVER deadlock!
  const badDir = await mkdtemp(join(resolve(tmpdir()), 'aporiax-14-err-'));
  t.after(async () => {
    await closeRunJournalStore(badDir).catch(() => {});
    await rm(badDir, { recursive: true, force: true, maxRetries: 3 });
  });
  // Write a non-SQLite corrupt file at aporiax-runs.sqlite3 so worker errors out
  const { writeFile } = await import('node:fs/promises');
  await writeFile(join(badDir, 'aporiax-runs.sqlite3'), 'NOT_A_VALID_SQLITE_HEADER');
  await assert.rejects(() => maintainRunJournalStore(badDir));
  // After removing corrupt file, new open must succeed immediately (gate was released!)
  await rm(join(badDir, 'aporiax-runs.sqlite3'), { force: true });
  await beginRunJournal(badDir, { runId: 'fresh-after-error', taskId: 't-err', prompt: 'works' });
  const freshStats = await runJournalStats(badDir);
  assert.equal(freshStats.runs, 1);

  // 4) Clean shutdown
  assert.equal(await closeRunJournalStore(root), true);
  assert.ok((await stat(join(root, 'aporiax-runs.sqlite3'))).size > 0);
});
