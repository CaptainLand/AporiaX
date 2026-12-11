import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  appendRunJournalEvent,
  appendRunJournalEvents,
  beginRunJournal,
  closeRunJournalStore,
  finishRunJournal,
  getRunRecoveryContext,
  maintainRunJournalStore,
  markRunRecoveryStarted,
  putRunEvidence,
  readRunEvents,
  readRunEvidence,
  readRunModelUsage,
  readRunResult,
  saveRunCheckpoint,
  saveRunContext,
  saveRunOperation,
} from '../electron/run-store.js';

function randomPayload(seedBytes = 120_000) {
  return randomBytes(seedBytes).toString('base64');
}

test('incremental auto_vacuum: prunes completed recovery payloads, ephemeral deltas and orphan chunks while protecting recoverable lineage', async (t) => {
  const dir = await mkdtemp(join(resolve(tmpdir()), 'aporia-maint-inc-'));
  t.after(async () => {
    await closeRunJournalStore(dir);
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  // 1. Completed run with multiple overwritten large contexts (creating orphan chunks) + evidence + ephemeral deltas.
  await beginRunJournal(dir, { runId: 'done-1', taskId: 'task-done', prompt: 'finished work' });
  const reusableText = randomPayload(90_000);
  await saveRunContext(dir, 'done-1', 'done-1', { kind: 'main', big: reusableText, rev: 1 });
  await saveRunContext(dir, 'done-1', 'done-1', { kind: 'main', big: randomPayload(120_000), rev: 2 });
  await saveRunContext(dir, 'done-1', 'done-1', { kind: 'main', big: randomPayload(120_000), rev: 3 });
  await saveRunCheckpoint(dir, 'done-1', { scopeId: 'done-1', phase: 'model-response' });
  await putRunEvidence(dir, 'done-1', randomPayload(100_000));
  const deltas = Array.from({ length: 150 }, (_, i) => ({ type: 'response.delta', delta: `tok-${i} ` }));
  await appendRunJournalEvents(dir, 'done-1', [
    ...deltas,
    { type: 'response.progress', stage: 'streaming', generatedChars: 900 },
    { type: 'response.attempt.completed', status: 'completed', attempt: 1, usage: { prompt_tokens: 100, completion_tokens: 40 } },
  ]);
  await finishRunJournal(dir, 'done-1', { status: 'completed', content: 'All done.', changes: [] });

  // 2. Recoverable ancestor + paused child chain must stay 100% protected.
  await beginRunJournal(dir, { runId: 'anc-1', taskId: 'task-live', prompt: 'parent run' });
  const ancEvidence = await putRunEvidence(dir, 'anc-1', 'ANCESTOR_EVIDENCE:' + randomPayload(16_000));
  await saveRunOperation(dir, 'anc-1', { operationId: 'op-anc', tool: 'write_file', state: 'confirmed', fingerprint: 'fp-anc' });
  await saveRunContext(dir, 'anc-1', 'anc-1', { kind: 'main', note: 'keep ancestor' });
  await markRunRecoveryStarted(dir, 'anc-1', 'live-child');

  await beginRunJournal(dir, { runId: 'live-child', taskId: 'task-live', prompt: 'child run', recoveryOfRunId: 'anc-1', status: 'paused' });
  await saveRunContext(dir, 'live-child', 'live-child', { kind: 'main', note: 'keep live child' });
  await saveRunCheckpoint(dir, 'live-child', { scopeId: 'live-child', phase: 'before-model' });
  await appendRunJournalEvent(dir, 'live-child', { type: 'response.delta', delta: 'live-delta' });

  const dbPath = join(dir, 'aporiax-runs.sqlite3');
  const totalDbBytes = async () =>
    ((await stat(dbPath).catch(() => null))?.size || 0) +
    ((await stat(`${dbPath}-wal`).catch(() => null))?.size || 0);
  const beforeSize = await totalDbBytes();

  const summary = await maintainRunJournalStore(dir, { completedContextGraceMs: 0 });
  assert.equal(summary.deletedEphemeralEvents, 151);
  assert.equal(summary.deletedContexts, 1);
  assert.equal(summary.deletedEvidence, 1);
  assert.equal(summary.deletedCheckpoints, 1);
  assert.ok(summary.deletedOrphanChunks >= 4, `expected orphan chunks GC'd, got ${summary.deletedOrphanChunks}`);
  assert.equal(summary.incrementalVacuumRan, true);
  assert.equal(summary.metrics.autoVacuum, 2);

  const afterSize = await totalDbBytes();
  assert.ok(afterSize < beforeSize * 0.5, `expected DB+WAL to shrink significantly: before=${beforeSize}, after=${afterSize}`);

  // Completed run result & model usage remain readable.
  const doneResult = await readRunResult(dir, 'done-1');
  assert.equal(doneResult.status, 'completed');
  assert.equal(doneResult.content, 'All done.');
  const usage = await readRunModelUsage(dir, 'done-1', { taskId: 'task-done' });
  assert.equal(usage.entries.length, 1);
  assert.equal(usage.entries[0].usage.prompt_tokens, 100);
  assert.equal((await readRunEvents(dir, 'done-1')).events.some((e) => e.type === 'response.delta'), false);

  // Protected recoverable lineage remains 100% intact (contexts, ancestor evidence, events).
  const liveCtx = await getRunRecoveryContext(dir, 'live-child');
  assert.equal(liveCtx.contexts['live-child'].note, 'keep live child');
  assert.ok(liveCtx.events.some((e) => e.type === 'response.delta'));
  const readAnc = await readRunEvidence(dir, 'live-child', { result_id: ancEvidence.id, offset: 0, limit: 100 });
  assert.match(readAnc.text, /^ANCESTOR_EVIDENCE:/);

  // Context memo must have been invalidated after chunk GC so re-saving previously GC'd string succeeds cleanly.
  await saveRunContext(dir, 'live-child', 'reused-after-gc', { kind: 'extra', text: reusableText });
  const reloaded = await getRunRecoveryContext(dir, 'live-child');
  assert.equal(reloaded.contexts['reused-after-gc'].text, reusableText);
});

test('legacy auto_vacuum=NONE bloated database: low-disk-space copy-rebuild shrinks file and enables INCREMENTAL', async (t) => {
  const dir = await mkdtemp(join(resolve(tmpdir()), 'aporia-maint-legacy-'));
  t.after(async () => {
    await closeRunJournalStore(dir);
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  // Pre-create a legacy database with auto_vacuum = NONE (like pre-1.1.0 user installations).
  const dbPath = join(dir, 'aporiax-runs.sqlite3');
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec('PRAGMA auto_vacuum = NONE; CREATE TABLE _legacy_seed (id INTEGER PRIMARY KEY); DROP TABLE _legacy_seed;');
  assert.equal(legacyDb.prepare('PRAGMA auto_vacuum').get().auto_vacuum, 0);
  legacyDb.close();

  // Populate multiple completed runs with megabytes of uncompressible random chunks and streaming deltas.
  for (let i = 0; i < 6; i++) {
    const id = `legacy-done-${i}`;
    await beginRunJournal(dir, { runId: id, taskId: 'legacy-task', prompt: `run ${i}` });
    await saveRunContext(dir, id, id, { kind: 'main', payload: randomPayload(180_000) });
    await saveRunContext(dir, id, id, { kind: 'main', payload: randomPayload(180_000) });
    await putRunEvidence(dir, id, randomPayload(120_000));
    await appendRunJournalEvents(dir, id, [
      ...Array.from({ length: 60 }, (_, j) => ({ type: 'response.delta', delta: `d${j}` })),
      { type: 'response.attempt.completed', status: 'completed', attempt: 1, usage: { prompt_tokens: 10 + i, completion_tokens: 5 } },
    ]);
    await finishRunJournal(dir, id, { status: 'completed', content: `Reply ${i}`, changes: [] });
  }
  await beginRunJournal(dir, { runId: 'legacy-paused', taskId: 'legacy-task', prompt: 'stay alive', status: 'paused' });
  await saveRunContext(dir, 'legacy-paused', 'legacy-paused', { kind: 'main', keep: 'precious' });
  await saveRunCheckpoint(dir, 'legacy-paused', { scopeId: 'legacy-paused', phase: 'before-model' });
  await closeRunJournalStore(dir);

  const beforeSize = (await stat(dbPath)).size;
  assert.ok(beforeSize > 2_000_000, `expected bloated legacy DB > 2 MB, got ${beforeSize}`);

  const result = await maintainRunJournalStore(dir, {
    completedContextGraceMs: 0,
    rebuildMinFreeBytes: 64 * 1024,
    minFreeDiskBytes: 0,
  });
  assert.equal(result.rebuild?.rebuilt, true);
  assert.ok(result.rebuild.afterBytes < beforeSize * 0.2, `expected >80% reduction: before=${beforeSize}, after=${result.rebuild.afterBytes}`);

  // Verify rebuilt DB has auto_vacuum = INCREMENTAL, passes integrity check, and retains all live data.
  const verify = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(verify.prepare('PRAGMA auto_vacuum').get().auto_vacuum, 2);
    assert.equal(verify.prepare('PRAGMA integrity_check(1)').get().integrity_check, 'ok');
  } finally {
    verify.close();
  }
  assert.equal((await readRunResult(dir, 'legacy-done-5')).content, 'Reply 5');
  assert.equal((await readRunModelUsage(dir, 'legacy-done-5', { taskId: 'legacy-task' })).entries[0].usage.prompt_tokens, 15);
  assert.equal((await getRunRecoveryContext(dir, 'legacy-paused')).contexts['legacy-paused'].keep, 'precious');
});

test('crash recovery restores .bak file if main DB is missing, and corrupt context row safely skips chunk GC', async (t) => {
  const dir = await mkdtemp(join(resolve(tmpdir()), 'aporia-maint-recover-'));
  t.after(async () => {
    await closeRunJournalStore(dir);
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  await beginRunJournal(dir, { runId: 'safe-run', taskId: 't1', prompt: 'hello', status: 'paused' });
  await saveRunContext(dir, 'safe-run', 'safe-run', { kind: 'main', body: randomPayload(12_000) });
  await closeRunJournalStore(dir);

  // Simulate crash mid-swap: main missing, .bak exists, stale .compact exists.
  const dbPath = join(dir, 'aporiax-runs.sqlite3');
  await rename(dbPath, `${dbPath}.bak`);
  await writeFile(`${dbPath}.compact`, 'partial-corrupt');
  const recovered = await getRunRecoveryContext(dir, 'safe-run');
  assert.equal(recovered.runId, 'safe-run');
  assert.ok(recovered.contexts['safe-run'].body.length > 10_000);

  // Corrupt format in run_contexts must abort chunk GC rather than deleting chunks blindly.
  await closeRunJournalStore(dir);
  const raw = new DatabaseSync(dbPath);
  const chunksBefore = raw.prepare('SELECT COUNT(*) AS count FROM context_chunks').get().count;
  assert.ok(chunksBefore > 0);
  raw.prepare("INSERT INTO run_contexts(run_id, scope_id, updated_at, checksum, payload, format) VALUES ('safe-run', 'unknown-fmt', '2026-01-01T00:00:00.000Z', 'abc', ?, 'future-v99')")
    .run(Buffer.from('opaque'));
  raw.close();

  const guarded = await maintainRunJournalStore(dir, { completedContextGraceMs: 0, allowRebuild: false });
  assert.equal(guarded.chunkGcSkipped, true);
  assert.equal(guarded.deletedOrphanChunks, 0);
  await closeRunJournalStore(dir);
  const rawAfter = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(rawAfter.prepare('SELECT COUNT(*) AS count FROM context_chunks').get().count, chunksBefore);
  } finally {
    rawAfter.close();
  }
});
