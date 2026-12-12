import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  formatRecoverableNotice,
  mergeRecoverableRunsWithSummary,
  normalizeRecoverableStatus,
  recoverableFallbackContent,
} from '../src/state/recoverable-runs.js';
import { createHarnessTaskRuntime } from '../electron/harness/task-runtime.js';
import { beginRunJournal, closeRunJournalStore, finishRunJournal, saveRunCheckpoint, writeClarificationLedger } from '../electron/run-store.js';
import { clarificationScope } from '../electron/runtime/user-clarification.js';

const tr = (zh, en, vars = {}) => {
  let out = zh;
  for (const [k, v] of Object.entries(vars)) out = out.replaceAll(`{${k}}`, String(v));
  return out;
};

test('05: Status-specific fallback copy, original content preservation, latest record selection per assistantId, and deduplicated task count', () => {
  assert.equal(normalizeRecoverableStatus('failed'), 'failed');
  assert.equal(normalizeRecoverableStatus('partial'), 'partial');
  assert.equal(normalizeRecoverableStatus('blocked'), 'blocked');
  assert.equal(normalizeRecoverableStatus('needs_input'), 'needs_input');
  assert.equal(normalizeRecoverableStatus('running'), 'interrupted');
  assert.equal(normalizeRecoverableStatus('paused'), 'interrupted');

  // Fallback copy must match real status and NOT default to "仍在执行" for non-interrupted statuses
  for (const status of ['failed', 'partial', 'blocked', 'needs_input']) {
    const text = recoverableFallbackContent(status, tr);
    assert.doesNotMatch(text, /上次退出时这项任务仍在执行/, `${status} must not say still running`);
  }
  assert.match(recoverableFallbackContent('interrupted', tr), /仍在执行/);

  const tasks = [
    {
      id: 'task-1',
      workspacePath: '/ws1',
      messages: [
        { id: 'u1', role: 'user', content: 'Do task 1' },
        { id: 'a1', role: 'assistant', status: 'running', content: '' },
        { id: 'a2', role: 'assistant', status: 'failed', content: 'Original failure detail: HTTP 403 Forbidden' },
      ],
    },
    {
      id: 'task-2',
      workspacePath: '/ws2',
      messages: [
        { id: 'u2', role: 'user', content: 'Do task 2' },
        { id: 'a3', role: 'assistant', status: 'running', content: '' },
      ],
    },
  ];

  const records = [
    // Two records sharing the same assistantId 'a1' (retry chain) -> must pick newer r1-new, ignore older r1-old & superseded r1-superseded!
    {
      runId: 'r1-superseded', taskId: 'task-1', assistantId: 'a1', sourceUserId: 'u1',
      status: 'failed', startedAt: '2026-12-12T01:00:00Z', resumedByRunId: 'r1-new',
    },
    {
      runId: 'r1-old', taskId: 'task-1', assistantId: 'a1', sourceUserId: 'u1',
      status: 'failed', startedAt: '2026-12-12T01:01:00Z', resultContent: 'Old error',
    },
    {
      runId: 'r1-new', taskId: 'task-1', assistantId: 'a1', sourceUserId: 'u1',
      status: 'partial', startedAt: '2026-12-12T01:05:00Z', resultContent: 'Completed step 1 of 2.',
    },
    // Second turn on SAME task-1 (existing content must be preserved!)
    {
      runId: 'r2', taskId: 'task-1', assistantId: 'a2', sourceUserId: 'u1',
      status: 'failed', startedAt: '2026-12-12T01:06:00Z', resultContent: 'Fallback from DB',
    },
    // Task-2 waiting for input with no original content -> status-specific needs_input fallback
    {
      runId: 'r3', taskId: 'task-2', assistantId: 'a3', sourceUserId: 'u2',
      status: 'needs_input', startedAt: '2026-12-12T01:07:00Z',
    },
    // Orphan record for deleted task-999 -> must NOT inflate recovered task count!
    {
      runId: 'r-orphan', taskId: 'task-999', assistantId: 'a-orphan', sourceUserId: 'u-orphan',
      status: 'running', startedAt: '2026-12-12T01:08:00Z',
    },
  ];

  const summary = mergeRecoverableRunsWithSummary(tasks, records, tr);
  assert.equal(summary.mergedTaskCount, 2, 'must deduplicate by actual merged tasks and ignore orphan records');
  assert.equal(summary.mergedTurnCount, 3, 'a1 deduplicated to latest + a2 + a3');

  const t1 = summary.tasks.find((t) => t.id === 'task-1');
  const a1 = t1.messages.find((m) => m.id === 'a1');
  assert.equal(a1.recoverable.runId, 'r1-new', 'must pick latest valid record for same assistantId');
  assert.equal(a1.status, 'partial');
  assert.equal(a1.content, 'Completed step 1 of 2.');

  const a2 = t1.messages.find((m) => m.id === 'a2');
  assert.equal(a2.status, 'failed');
  assert.equal(a2.error, true);
  assert.equal(a2.content, 'Original failure detail: HTTP 403 Forbidden', 'existing failure detail must be preserved');

  const t2 = summary.tasks.find((t) => t.id === 'task-2');
  const a3 = t2.messages.find((m) => m.id === 'a3');
  assert.equal(a3.status, 'needs_input');
  assert.match(a3.content, /等待你的回复/);
  assert.doesNotMatch(a3.content, /仍在执行/);

  const notice = formatRecoverableNotice(summary, tr);
  assert.match(notice, /2 个未完成任务/);
  assert.match(notice, /1 个失败/);
  assert.match(notice, /1 个部分完成/);
  assert.match(notice, /1 个等待输入/);
});

test('05: Recovered clarifications with 3+ questions have limit=null (never 3/2) and attach saved resultContent', async (t) => {
  const root = await mkdtemp(join(resolve(tmpdir()), 'aporiax-05-clarify-'));
  t.after(async () => {
    await closeRunJournalStore(root);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  await beginRunJournal(root, {
    runId: 'run-c3', taskId: 'task-c3', assistantId: 'asst-c3', sourceUserId: 'user-c3',
    prompt: 'Clarify three times', workspacePath: root,
  });
  await saveRunCheckpoint(root, 'run-c3', { scopeId: 'main', phase: 'paused' });
  await finishRunJournal(root, 'run-c3', { status: 'needs_input', content: 'Waiting on third clarification.' });
  const key = clarificationScope({ taskId: 'task-c3', sourceUserId: 'user-c3', runId: 'run-c3' });
  await writeClarificationLedger(root, key, {
    version: 1, revision: 1, progress: [], lastAnswerProgress: 0,
    questions: [
      { id: 'q1', question: 'Q1?', reason: 'r1', topic: 't1', status: 'answered', answer: { text: 'A1' } },
      { id: 'q2', question: 'Q2?', reason: 'r2', topic: 't2', status: 'answered', answer: { text: 'A2' } },
      { id: 'q3', question: 'Q3?', reason: 'r3', topic: 't3', status: 'pending' },
    ],
  }, 0);

  const runtime = createHarnessTaskRuntime({ dataDirectory: root });
  const recoverable = await runtime.listRecoverableRuns();
  const item = recoverable.find((r) => r.runId === 'run-c3');
  assert.ok(item);
  assert.equal(item.resultContent, 'Waiting on third clarification.');
  assert.equal(item.clarifications.length, 3);
  assert.equal(item.clarifications[2].ordinal, 3);
  assert.equal(item.clarifications[2].limit, null, 'third clarification must NOT show 3/2');
});
