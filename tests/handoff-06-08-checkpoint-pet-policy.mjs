import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createTaskCheckpointWriter } from '../src/state/task-checkpoint-writer.js';
import { createTaskHistoryStore } from '../electron/task-history-store.js';
import { createDesktopPetDialogueIndex } from '../src/state/desktop-pet-dialogue-index.js';
import { recentPetTaskSummaries } from '../shared/desktop-pet-task-context.js';
import { classifyCommandPermission } from '../electron/runtime/execution-policy.js';

function createFakeClock() {
  let nowMs = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => nowMs,
    schedule: (cb, delay) => {
      const id = nextId++;
      timers.set(id, { cb, at: nowMs + Math.max(0, delay) });
      return id;
    },
    cancel: (id) => { timers.delete(id); },
    async advance(ms) {
      const target = nowMs + ms;
      while (true) {
        let earliest = null;
        for (const [id, entry] of timers.entries()) {
          if (entry.at <= target && (!earliest || entry.at < earliest.entry.at)) {
            earliest = { id, entry };
          }
        }
        if (!earliest) break;
        timers.delete(earliest.id);
        nowMs = earliest.entry.at;
        earliest.entry.cb();
        await new Promise((r) => setImmediate(r));
      }
      nowMs = target;
    },
    pendingCount: () => timers.size,
  };
}

test('06: Continuous 100ms stream over 30s saves periodically via maxWait, respects single-flight slow writes, deletes, and exit flush', async () => {
  const clk = createFakeClock();
  const baseOld = { id: 'untouched', title: 'Old', messages: [{ id: 'm0', role: 'user', content: 'keep' }] };
  let active = { id: 'stream', title: 'Streaming', messages: [{ id: 'a1', role: 'assistant', content: '' }] };
  const writes = [];
  let totalBytes = 0;

  const writer = createTaskCheckpointWriter({
    baseline: [active, baseOld],
    delay: 350,
    maxWait: 5_000,
    ...clk,
    save: async (patch) => {
      const bytes = Buffer.byteLength(JSON.stringify(patch));
      totalBytes += bytes;
      writes.push({ at: clk.now(), ids: patch.tasks.map((t) => t.id), deleted: patch.deletedTaskIds, len: patch.tasks[0]?.messages[0]?.content.length ?? 0, bytes });
      return { ok: true, saved: patch.tasks.map((t) => t.id), deleted: patch.deletedTaskIds, failed: [] };
    },
  });

  // Simulate 300 streaming updates (1 every 100ms for 30s)
  for (let i = 1; i <= 300; i++) {
    active = { ...active, messages: [{ id: 'a1', role: 'assistant', content: 'x'.repeat(i * 10) }] };
    writer.update([active, baseOld]);
    await clk.advance(100);
  }

  // Must have persisted periodically (~6 times over 30s), NOT 0 times and NOT 300 times!
  assert.ok(writes.length >= 5 && writes.length <= 8, `expected 5..8 periodic writes over 30s, got ${writes.length}`);
  assert.ok(writes.every((w) => !w.ids.includes('untouched')), 'untouched task must never be rewritten');
  assert.ok(totalBytes > 0 && totalBytes < 50_000, `bounded incremental bytes expected, got ${totalBytes}`);

  // Explicit flush at turn-end/exit persists the exact final state immediately!
  await writer.flush();
  assert.equal(writes.at(-1).len, 3000, 'final state must be flushed immediately on turn-end/exit');

  // Slow write + update during delete + exit flush
  let finishSlow;
  let slowWrites = 0;
  const slowWriter = createTaskCheckpointWriter({
    baseline: [active, baseOld],
    delay: 350,
    maxWait: 2_000,
    ...clk,
    save: (patch) => new Promise((resolve) => {
      slowWrites++;
      if (slowWrites === 1) {
        finishSlow = () => resolve({ ok: true, saved: patch.tasks.map((t) => t.id), deleted: patch.deletedTaskIds, failed: [] });
      } else {
        resolve({ ok: true, saved: patch.tasks.map((t) => t.id), deleted: patch.deletedTaskIds, failed: [] });
      }
    }),
  });
  const v1 = { ...active, title: 'v1' };
  const v2 = { ...active, title: 'v2' };
  slowWriter.update([v1, baseOld]);
  await clk.advance(350);
  assert.equal(slowWrites, 1, 'slow write started');
  // While slow write is in-flight, delete baseOld AND update active to v2, then request flush!
  slowWriter.remove('untouched');
  slowWriter.update([v2]);
  const flushPromise = slowWriter.flush();
  assert.equal(slowWrites, 1, 'single in-flight write preserved');
  finishSlow();
  await flushPromise;
  assert.equal(slowWrites, 2, 'flush must immediately persist changes queued during slow write');
  writer.dispose();
  slowWriter.dispose();
});

test('06-P1: Exiting while a previous write is still in-flight drains and persists the final update via flush+dispose and close()', async (t) => {
  const clk = createFakeClock();
  const base = { id: 'task-exit', title: 'v0', messages: [{ id: 'm1', role: 'assistant', content: 'v0' }] };

  // Case A: void writer.flush(); writer.dispose(); while write #1 is STILL in-flight!
  {
    const savedVersions = [];
    let releaseFirst;
    let committedAfterDispose = 0;
    let disposedFlag = false;
    const writer = createTaskCheckpointWriter({
      baseline: [base],
      delay: 350,
      maxWait: 5_000,
      ...clk,
      onCommitted: () => { if (disposedFlag) committedAfterDispose++; },
      save: (patch) => {
        const title = patch.tasks[0]?.title;
        savedVersions.push(title);
        if (savedVersions.length === 1) {
          return new Promise((resolveSave) => {
            releaseFirst = () => resolveSave({ ok: true, saved: patch.tasks.map((x) => x.id), deleted: [], failed: [] });
          });
        }
        return Promise.resolve({ ok: true, saved: patch.tasks.map((x) => x.id), deleted: [], failed: [] });
      },
    });
    writer.update([{ ...base, title: 'v1' }]);
    await clk.advance(350);
    assert.deepEqual(savedVersions, ['v1'], 'write #1 is now in-flight');

    // Final update arrives while write #1 is still in-flight, then exit calls flush() + dispose()!
    writer.update([{ ...base, title: 'v2-final' }]);
    const flushPromise = writer.flush();
    disposedFlag = true;
    writer.dispose();

    // Write #1 finishes -> write #2 ('v2-final') MUST still run and commit!
    releaseFirst();
    await flushPromise;
    assert.deepEqual(savedVersions, ['v1', 'v2-final'], 'final update must NOT be dropped by dispose() during active flush');
    assert.equal(committedAfterDispose, 0, 'late UI callbacks suppressed after dispose');
  }

  // Case B: Real disk store + writer.close() while write #1 is in-flight and v2->v3 arrive
  const root = await mkdtemp(join(resolve(tmpdir()), 'aporiax-06-exit-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const store = createTaskHistoryStore(root);
  await store.saveTasks([base]);
  const initial = await store.loadSnapshot();
  let revision = initial.revision;
  let releaseDiskFirst;
  let diskWrites = 0;

  const diskWriter = createTaskCheckpointWriter({
    baseline: initial.tasks,
    delay: 350,
    maxWait: 5_000,
    ...clk,
    save: async (patch) => {
      diskWrites++;
      if (diskWrites === 1) {
        await new Promise((resolveGate) => { releaseDiskFirst = resolveGate; });
      }
      const res = await store.saveTasks(patch.tasks, { expectedRevision: revision, deletedTaskIds: patch.deletedTaskIds });
      revision = res.revision;
      return res;
    },
  });

  diskWriter.update([{ ...base, title: 'disk-v1' }]);
  await clk.advance(350);
  assert.equal(diskWrites, 1);

  diskWriter.update([{ ...base, title: 'disk-v2' }]);
  diskWriter.update([{ ...base, title: 'disk-v3-latest' }]);
  const closePromise = diskWriter.close();
  let closedEarly = false;
  void closePromise.then(() => { closedEarly = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(closedEarly, false, 'close() must wait until in-flight + latest write finish');

  releaseDiskFirst();
  await closePromise;
  assert.equal(diskWrites, 2, 'must coalesce v2+v3 into one final write after v1 finishes');

  // Verify on-disk persistence with a brand-new TaskHistoryStore instance
  const reloaded = await createTaskHistoryStore(root).loadTasks();
  assert.equal(reloaded[0].title, 'disk-v3-latest', 'latest update must be durably on disk after exit');

  // Post-close updates are ignored cleanly
  diskWriter.update([{ ...base, title: 'disk-v4-after-close' }]);
  await clk.advance(5_000);
  assert.equal(diskWrites, 2);
});

test('07: Desktop pet dialogue index and recent task summaries exclude supersededByRetryId while preserving main task history', async () => {
  const idx = createDesktopPetDialogueIndex();
  const supersededMsg = {
    id: 'asst-old',
    role: 'assistant',
    status: 'completed',
    content: 'OLD_WRONG_ANSWER_7741 should not appear in pet search',
    supersededByRetryId: 'asst-new',
    completedAt: '2026-12-12T02:00:00Z',
  };
  const freshMsg = {
    id: 'asst-new',
    role: 'assistant',
    status: 'completed',
    content: 'FINAL_CORRECT_ANSWER_8822 with pagination details',
    completedAt: '2026-12-12T02:05:00Z',
  };
  const task = {
    id: 'task-retry',
    title: 'Retry Task',
    workspaceName: 'Demo',
    messages: [
      { id: 'u1', role: 'user', content: 'Explain the deployment plan', createdAt: '2026-12-12T01:59:00Z' },
      supersededMsg,
      freshMsg,
    ],
  };
  const projects = [{ id: 'p1', name: 'Demo', tasks: [task] }];

  // Search must NOT return superseded old answer; MUST return fresh answer
  const oldSearch = await idx.lookup(projects, { action: 'search', query: 'OLD_WRONG_ANSWER_7741' }, 'task-retry');
  assert.deepEqual(oldSearch.items, []);
  const newSearch = await idx.lookup(projects, { action: 'search', query: 'FINAL_CORRECT_ANSWER_8822' }, 'task-retry');
  assert.equal(newSearch.items.length, 1);

  // Overview message_count and read pagination must exclude superseded message (2 visible messages: u1 + freshMsg)
  const overview = await idx.lookup(projects, { action: 'overview' }, 'task-retry');
  assert.equal(overview.active_task.message_count, 2);
  const page = await idx.lookup(projects, { action: 'read', task_id: 'task-retry', offset: 0 }, 'task-retry');
  assert.equal(page.items.length, 2);
  assert.doesNotMatch(JSON.stringify(page), /OLD_WRONG_ANSWER_7741/);
  assert.match(JSON.stringify(page), /FINAL_CORRECT_ANSWER_8822/);

  // Index refresh when a message becomes superseded in-place or via retry
  const nextRetry = { id: 'asst-v3', role: 'assistant', status: 'completed', content: 'THIRD_REVISION_9933', completedAt: '2026-12-12T02:10:00Z' };
  freshMsg.supersededByRetryId = 'asst-v3';
  task.messages.push(nextRetry);
  const afterRefreshOld = await idx.lookup(projects, { action: 'search', query: 'FINAL_CORRECT_ANSWER_8822' }, 'task-retry');
  assert.deepEqual(afterRefreshOld.items, [], 'index must refresh when a message gets supersededByRetryId');
  const afterRefreshNew = await idx.lookup(projects, { action: 'search', query: 'THIRD_REVISION_9933' }, 'task-retry');
  assert.equal(afterRefreshNew.items.length, 1);

  // recentPetTaskSummaries must skip superseded messages (both recent and completed)
  const taskOnlySupersededCompleted = {
    id: 'task-sup',
    title: 'Superseded Only',
    workspaceName: 'Demo',
    messages: [
      { id: 'u-s', role: 'user', content: 'run' },
      { id: 'a-old', role: 'assistant', status: 'completed', content: 'OLD_COMPLETED_TEXT', supersededByRetryId: 'a-cur', completedAt: '2026-12-12T03:00:00Z' },
      { id: 'a-cur', role: 'assistant', status: 'partial', content: 'PARTIAL_LATEST', completedAt: '2026-12-12T03:01:00Z' },
    ],
  };
  const recentSummaries = recentPetTaskSummaries([taskOnlySupersededCompleted], 'recent');
  assert.equal(recentSummaries.length, 1);
  assert.equal(recentSummaries[0].status, 'partial');
  assert.doesNotMatch(JSON.stringify(recentSummaries), /OLD_COMPLETED_TEXT/);
  const completedSummaries = recentPetTaskSummaries([taskOnlySupersededCompleted], 'completed');
  assert.deepEqual(completedSummaries, [], 'superseded completed message must not show up in completed summaries');

  // Main task history MUST NOT be mutated/deleted
  assert.equal(task.messages.length, 4);
  assert.equal(task.messages[1].id, 'asst-old');
});

test('08: Read-only search commands are not misclassified as remote-write/destructive, while real writes, chains, nested shells and redirections remain guarded', () => {
  const safeSearches = [
    ['rg -n "git push" docs', 'read-only-search'],
    ['rg -n "docker push" docs', 'read-only-search'],
    ['rg.exe -n "rm -rf /" docs', 'read-only-search'],
    ['git log --grep="npm publish"', 'git-read'],
    ['git grep "git push" docs', 'git-read'],
    ['grep -rn "docker push" docs', 'read-only-search'],
    ['findstr /s /i "git push" docs\\*.md', 'read-only-search'],
    ['Select-String -Path docs\\*.md -Pattern "npm publish"', 'read-only-search'],
  ];
  for (const mode of ['direct', 'safe', 'isolated']) {
    for (const [cmd, expectedCategory] of safeSearches) {
      const decision = classifyCommandPermission(cmd, { executionMode: mode });
      assert.equal(decision.action, 'allow', `${mode}: ${cmd}`);
      assert.equal(decision.risk, 'low', `${mode}: ${cmd}`);
      assert.equal(decision.category, expectedCategory, `${mode}: ${cmd}`);
    }
  }

  // Real remote-write / chained / nested-shell / redirection / preprocessor escapes MUST remain ask/remote-write (never allow!)
  const dangerous = [
    ['git push origin main', 'remote-write'],
    ['docker push repo/app:latest', 'remote-write'],
    ['npm publish', 'remote-write'],
    ['rg -n "git push" docs && git push', 'remote-write'],
    ['rg -n "git push" docs | git push', 'remote-write'],
    ['rg -n "git push" docs > pushed.txt', 'remote-write'],
    ['rg --pre="sh -c" "git push" docs', 'remote-write'],
    ['git -c core.pager="git push" log', 'remote-write'],
    ['git log --output=out.txt --grep="npm publish"', 'remote-write'],
    ['sh -c "git push"', 'remote-write'],
    ['powershell -Command "git push"', 'remote-write'],
    ['cmd /c "npm publish"', 'remote-write'],
    ['rg -n "$(git push)" docs', 'remote-write'],
  ];
  for (const mode of ['direct', 'safe', 'isolated']) {
    for (const [cmd, expectedCategory] of dangerous) {
      const decision = classifyCommandPermission(cmd, { executionMode: mode });
      assert.equal(decision.action, 'ask', `${mode}: ${cmd} must NOT be auto-allowed`);
      assert.equal(decision.category, expectedCategory, `${mode}: ${cmd}`);
    }
  }
});
