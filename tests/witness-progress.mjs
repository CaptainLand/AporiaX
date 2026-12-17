import assert from 'node:assert/strict';
import { getLiveRunProgress as progress } from '../src/conversation/witness-progress.js';
import { createWitnessMonitor } from '../electron/witness-monitor.js';
import { collapseCloudAuthRecords, describeRouteRecord, groupWitnessHistory } from '../src/conversation/route-activity-model.js';

const historyRead = { kind:'tool', tool:'read_delegation_context', status:'completed', agentId:'A', elapsedMs:2 };
const ledger = [{}, {historyReadCount:3}, {agentId:'B'}, {status:'failed'}, {status:'running'},
  {status:'skipped'}, {}, {tool:'run_command'}, {}, {witnessRunId:'later'}]
  .map((extra,id) => Object.freeze({...historyRead, ...extra, id}));
const grouped = groupWitnessHistory(ledger);
assert.equal(grouped.length, ledger.length-1);
assert.equal(grouped[0].historyReadCount,4);
assert.equal(grouped[0].elapsedMs,4);
assert.deepEqual(grouped.flatMap(r=>r.historyReads || [r]),ledger);
assert.equal(describeRouteRecord(grouped[0],'en').title,'Read 4 messages');

const steps = ['completed', 'in_progress', 'pending', 'blocked'].map((status, index) => ({ title: `Step ${index}`, status }));
const plan = { steps };
const running = progress({ status: 'running', plan });
assert.equal(running.completedCount, 1);
assert.equal(running.totalCount, 4);
assert.equal(running.blockedCount, 1);
assert.equal(running.progress, 25, 'in-progress steps receive no speculative credit');
assert.equal(running.currentEntry.title, 'Step 1');
for (const stage of ['route', 'forge', 'trial', 'deliver']) {
  assert.equal(progress({ status: 'running', route: Array(50).fill({ stage, status: 'completed' }) }).progress, null,
    'tool counts and stages cannot infer remaining work');
}
for (const status of ['partial', 'blocked', 'needs_input', 'failed', 'interrupted']) {
  const state = progress({ status, content: 'Reply delivered', replyDelivered: true, witness: { status: 'completed' } });
  assert.equal(state.completed, false, status);
  assert.equal(state.progress, null, status);
  assert.equal(state.active, false, status);
  assert.equal(state.finished, true, status);
}
for (const status of ['paused', 'waiting']) {
  const state = progress({ status: 'running', witness: { status, plan } });
  assert.equal(state.status, status);
  assert.equal(state.active, false);
  assert.equal(state.finished, false);
  assert.equal(state.progress, 25);
}
const allDone = { steps: [{ status: 'completed' }] };
assert.equal(progress({ status: 'running', plan: allDone }).progress, null, 'completed plan is not a completed task');
assert.equal(progress({ status: 'partial', plan: allDone }).progress, null);
assert.equal(progress({ status: 'completed', witness: { status: 'running' } }).progress, 100, 'final outcome supersedes stale observer snapshot');
assert.equal(progress({ status: 'running', witness: { status: 'completed' } }).progress, 100);
assert.equal(progress({ status: 'completed', error: true }).completed, false);
assert.equal(progress(null).progress, null);

const witness = createWitnessMonitor({ heartbeatMs: 0 });
const auth = (stage, time, agentId) => witness.observe({
  type: agentId ? 'subagent.response.cloud.auth' : 'response.cloud.auth',
  stage, ...(agentId ? { agentId } : {}), timestamp: new Date(time).toISOString(),
});
const authRows = () => witness.snapshot().records.filter(r => r.eventType.startsWith('response.cloud.auth.'));
auth('refreshing', 1000);
const firstId = authRows()[0].id;
assert.equal(authRows()[0].status, 'waiting');
auth('refreshing', 1500, 'worker');
auth('reconciling', 2000);
auth('retrying', 2500);
assert.equal(authRows().length, 2, 'progress updates the same row without merging separate agents');
auth('recovered', 3000);
auth('pending', 3500, 'worker');
assert.deepEqual(authRows().map(r => [r.eventType, r.status]), [
  ['response.cloud.auth.recovered', 'completed'], ['response.cloud.auth.pending', 'blocked'],
]);
assert.equal(authRows()[0].id, firstId);
assert.equal(authRows()[0].elapsedMs, 2000);
assert.equal(describeRouteRecord(authRows()[0], 'zh-CN').title, 'Cloud 登录已自动恢复');
auth('refreshing', 4000);
witness.observe({ type: 'response.attempt.completed', status: 'failed', timestamp: new Date(4500).toISOString() });
assert.equal(authRows().length, 3, 'a later inference does not overwrite an earlier receipt');
assert.equal(authRows().at(-1).status, 'blocked');
assert.equal(authRows().at(-1).kind, 'warning');
witness.dispose();

const legacy = ['refreshing', 'retrying', 'recovered', 'refreshing', 'retrying', 'pending'].map((stage, i) => ({
  id: `old-${i}`, eventType: `response.cloud.auth.${stage}`, status: stage === 'pending' ? 'blocked' : 'completed',
  startedAt: new Date(i * 1000).toISOString(), completedAt: new Date(i * 1000).toISOString(),
}));
const combined = collapseCloudAuthRecords(legacy);
assert.equal(legacy.length, 6, 'projection must not rewrite the journal');
assert.deepEqual(combined.map(r => [r.id, r.status, r.elapsedMs]), [['old-0', 'completed', 2000], ['old-3', 'blocked', 2000]]);
console.log('PASS Witness progress: real plan counts, no stage/tool estimates, reply vs outcome, all terminal states, pause and final-event ordering.');
