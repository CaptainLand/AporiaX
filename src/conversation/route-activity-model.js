import { getRouteToolMeta } from '../p0-model.js';
import { hasTaskReply } from '../state/task-outcome-view.js';
import { taskSuspensionLabel } from '../state/task-suspension.js';
import { AGENT_IDENTITIES, agentDisplayName } from '../../shared/agent-identity.js';
import { modelTokenLine } from '../../shared/model-progress-view.js';

const ACTIVE = new Set(['running', 'waiting']);
const FINAL = new Set(['completed', 'failed', 'interrupted', 'partial', 'blocked', 'needs_input']);
const text = (language, zh, en) => language === 'en' ? en : zh;

export function activityActor(record, language = 'zh-CN') {
  if (record.actor === 'witness') return 'Witness';
  if (record.actor === 'main' || record.agentId === 'main' || (record.actor !== 'subagent' && !record.agentId) || record.role === 'main') return 'AporiaX';
  if (record.role === 'subagent') return record.profileName || 'Subagent';
  if (record.profileId || record.profileName || AGENT_IDENTITIES[record.role]) return agentDisplayName({ profileId: record.profileId, role: record.role, profileName: record.profileName }, language);
  return record.role ? `${record.role} Agent` : text(language, '子 Agent', 'Subagent');
}

export function activityStatus(status, language = 'zh-CN') {
  const labels = {
    running: ['执行中', 'Running'], waiting: ['等待确认', 'Awaiting approval'], paused: ['已暂停', 'Paused'],
    completed: ['已完成', 'Completed'], failed: ['失败', 'Failed'], interrupted: ['已停止', 'Stopped'],
    retry: ['重试中', 'Retrying'], recovered: ['后续已恢复', 'Later recovered'], skipped: ['已跳过', 'Skipped'],
    partial: ['部分完成', 'Partially complete'], blocked: ['受阻', 'Blocked'], needs_input: ['等待补充信息', 'Input needed'],
    starting: ['正在准备', 'Starting'], unknown: ['状态未知', 'Unknown status'],
  };
  return text(language, ...(labels[status] || labels.unknown));
}

export function routeRunStatus(run) {
  // The persisted final outcome wins over an old heartbeat. A newer terminal
  // heartbeat may precede the message outcome by one renderer event.
  if (run?.status && run.status !== 'running') return run.status;
  return run?.witness?.status || run?.status || 'starting';
}

export const ACTIVITY_AGENT_ROLES = ['main', 'subagent', 'explore', 'review', 'verify', 'curator', 'builder'];
export function routeAgentActivity(run) {
  const stored = run?.witness?.agentActivity;
  const terminal = FINAL.has(routeRunStatus(run));
  if (stored?.version === 1) return { ...stored,
    roles: Object.fromEntries(ACTIVITY_AGENT_ROLES.map((role) => [role, { ...stored.roles?.[role], active: terminal ? 0 : stored.roles?.[role]?.active || 0 }])),
    builder: { ...stored.builder, running: terminal ? 0 : stored.builder?.running || 0, queued: terminal ? 0 : stored.builder?.queued || 0 }, legacy: false };
  // Old tasks did not save lifetime counters. Show observed lower bounds rather
  // than inventing exact zeros or applying today's Builder setting to history.
  const workers = new Map((run?.witness?.agents || []).map((agent) => [agent.agentId, agent]));
  for (const record of run?.witness?.records || []) if (record.agentId && !workers.has(record.agentId)) workers.set(record.agentId, record);
  const roles = Object.fromEntries(ACTIVITY_AGENT_ROLES.map((role) => [role, { activations: role === 'main' ? null : [...workers.values()].filter((agent) => agent.role === role).length || null, active: 0 }]));
  return { roles, builder: { running: 0, queued: 0, peak: null, limit: null }, legacy: true };
}

export function activityRecordStatus(record, language = 'zh-CN') {
  if (record?.kind === 'queue' && record.status === 'waiting') return text(language, '排队中', 'Queued');
  if (record?.kind === 'agent' && record.status === 'completed') {
    const labels = { pending: ['待验收', 'Awaiting review'], accepted: ['已接受', 'Accepted'], needs_changes: ['需返工', 'Changes needed'], consumer_review: ['已返回', 'Returned'] };
    return text(language, ...(labels[record.acceptance?.status] || ['已返回', 'Returned']));
  }
  return activityStatus(record?.status, language);
}

export function routeRunLabel(run, language = 'zh-CN') {
  const status = routeRunStatus(run);
  if (status === 'paused') return taskSuspensionLabel(run?.witness?.pauseReasons || [], language);
  if (['running', 'starting', 'waiting'].includes(status)) return activityStatus(status, language);
  return hasTaskReply({ ...run, status }) ? text(language, '已完成', 'Completed') : '';
}

function callKey(record) {
  if (!record.callId) return null;
  const agent = record.agentId || '';
  const call = agent && record.callId.startsWith(`${agent}:`) ? record.callId.slice(agent.length + 1) : record.callId;
  return `${record.witnessRunId || ''}\0${agent}\0${call}`;
}

// Older ledgers saved every auth milestone as a completed checkpoint. Group
// those for display without rewriting the ledger or hiding a failed recovery.
export function collapseCloudAuthRecords(records) {
  const grouped = [];
  const open = new Map();
  for (const record of records) {
    const scope = `${record.witnessRunId || ''}\0${record.agentId || ''}`;
    const type = record.eventType || '';
    if (!type.startsWith('response.cloud.auth.')) {
      if (record.kind === 'thinking' || record.kind === 'tool') open.delete(scope);
      grouped.push(record);
      continue;
    }
    const stage = type.slice('response.cloud.auth.'.length);
    const intermediate = ['refreshing', 'reconciling', 'retrying'].includes(stage);
    if (stage === 'refreshing') open.delete(scope);
    const position = open.get(scope);
    if (position !== undefined) {
      const first = grouped[position];
      const elapsed = Date.parse(record.completedAt) - Date.parse(first.startedAt);
      grouped[position] = { ...record, id: first.id, startedAt: first.startedAt,
        elapsedMs: Number.isFinite(elapsed) ? Math.max(0, elapsed) : record.elapsedMs };
      if (!intermediate) open.delete(scope);
    } else {
      if (intermediate && record.status === 'completed') open.set(scope, grouped.length);
      grouped.push(record);
    }
  }
  return grouped;
}

export function routeActivityRecords(run) {
  if (!run) return [];
  const witness = Array.isArray(run.witness?.records) ? collapseCloudAuthRecords(run.witness.records) : [];
  // With Witness present, never mix in synthetic legacy delivery/change steps:
  // those are a compatibility summary, not events that actually happened.
  const entries = witness.length ? run.rawEntries || [] : run.rawEntries?.length ? run.rawEntries : run.entries || [];
  const byCall = new Map(entries.map((entry) => [callKey(entry), entry]).filter(([key]) => key));
  const seen = new Set();
  const ids = new Set();
  const witnessIds = new Set(witness.map(r => r.id));
  const records = witness.map((record) => {
    const key = callKey(record), entry = key ? byCall.get(key) : null;
    if (key) seen.add(key);
    return { ...entry, ...record, error: record.error || entry?.error || '', exitCode: record.exitCode ?? entry?.exitCode ?? null };
  });
  // Legacy tools can arrive just before their heartbeat. Retain older entries
  // outside the bounded Witness window without duplicating matched calls.
  for (const entry of entries) {
    const key = callKey(entry);
    if (key ? seen.has(key) : witnessIds.has(entry.id)) continue;
    records.push({ ...entry, kind: entry.tool ? 'tool' : 'status', eventType: 'legacy.route', actor: entry.agentId ? 'subagent' : 'main' });
  }
  const state = routeRunStatus(run);
  return records.map((record, index) => {
    const completedAt = record.completedAt || record.finishedAt || null;
    const active = ACTIVE.has(record.status);
    const missingToolResult = record.kind === 'tool' && record.status === 'completed' && /tool\.started$/.test(record.eventType || '');
    const status = missingToolResult ? 'unknown' : active && FINAL.has(state) ? (state === 'completed' ? 'unknown' : state) : active && state === 'paused' ? 'paused' : record.status || 'unknown';
    return { ...record, id: record.id || `activity-${index}`, status, completedAt, elapsedMs: record.elapsedMs ?? (completedAt && record.startedAt ? Math.max(0, Date.parse(completedAt) - Date.parse(record.startedAt)) : 0), _order: index };
  }).filter((record) => {
    record._time = Date.parse(record.startedAt);
    if (ids.has(record.id)) return false;
    ids.add(record.id); return true;
  }).sort((a, b) => {
    const timeA = a._time, timeB = b._time;
    return Number.isFinite(timeA) && Number.isFinite(timeB) ? timeA - timeB || a._order - b._order : a._order - b._order;
  });
}

export function activeRouteRecords(records) {
  const active = records.filter((record) => ACTIVE.has(record.status) || record.status === 'paused');
  // An agent's lifetime is a container, not a second action alongside its tool.
  return active.filter((record) => record.kind !== 'agent' || !active.some((other) => ['tool', 'queue'].includes(other.kind) && other.agentId === record.agentId));
}

// Presentation only. Leave ledger rows and the execution-record view intact.
export function groupWitnessHistory(records) {
  const rows = [];
  for (const record of records) {
    if (record.tool !== 'read_delegation_context' || record.kind !== 'tool' || !record.agentId ||
        record.status !== 'completed' || record.error || record.historyReadCount === 0) {
      rows.push(record);
      continue;
    }
    const last = rows.at(-1);
    const count = record.historyReadCount ?? 1;
    if (last?.historyReads && last.agentId === record.agentId && last.witnessRunId === record.witnessRunId) {
      last.historyReads.push(record);
      last.historyReadCount += count;
      last.elapsedMs += record.elapsedMs || 0;
    } else {
      rows.push({ ...record, historyReads: [record], historyReadCount: count, elapsedMs: record.elapsedMs || 0 });
    }
  }
  return rows;
}

export function describeRouteRecord(record, language = 'zh-CN') {
  const t = (zh, en) => text(language, zh, en);
  if (!record) return { title: t('等待执行记录', 'Waiting for activity'), detail: '' };
  if (record.kind === 'queue') return { title: record.status === 'waiting' ? t('等待 Cloud 模型槽位', 'Waiting for a Cloud model slot') : t('Cloud 排队记录', 'Cloud queue'), detail: record.detail || '' };
  if (record.kind === 'tool' || record.tool) {
    if (record.tool === 'read_delegation_context') {
      const title = record.historyReadCount === 0 ? t('查询历史索引', 'Search message index') :
        record.historyReadCount > 1 ? t(`读取了 ${record.historyReadCount} 条历史消息`, `Read ${record.historyReadCount} messages`) :
          t('读取历史消息', 'Read message history');
      return { title, detail: record.error || record.detail || '' };
    }
    const meta = getRouteToolMeta(record.tool, record.phase, language, record.capability);
    const title = record.tool === 'run_command' && !record.capability ? t('运行命令', 'Run command') : meta.title;
    return { title, detail: record.error || record.command || record.path || record.detail || '' };
  }
  if (record.kind === 'thinking') {
    const progress = record.modelProgress;
    const details = { waiting: t('正在等待模型响应', 'Waiting for model response'), receiving: t('已收到响应，正在处理', 'Receiving response data'), 'tool-arguments': t('正在生成操作参数，尚未执行', 'Generating action arguments; not executed yet'), text: t('正在输出回复', 'Writing the response') };
    return { title: ACTIVE.has(record.status) ? t('AporiaX 正在思考或工作中…', 'AporiaX is thinking or working…') : t('AporiaX 响应已结束', 'AporiaX response finished'), detail: modelTokenLine(progress),
      progressHint: (details[progress?.stage] || details.waiting) + t('。↑ 未命中缓存的输入，收到缓存明细后才显示；↓ 模型输出，≈ 为实时估算。不是网络流量。', '. ↑ Uncached input, shown once cache usage is reported; ↓ model output, with ≈ marking a live estimate. This is not network traffic.') };
  }
  if (record.kind === 'agent' && record.modelProgress && ACTIVE.has(record.status)) {
    return { title: t('正在接收模型输出', 'Receiving model output'), detail: modelTokenLine(record.modelProgress) };
  }
  const titles = {
    'clarification.required': ['等待你的回答', 'Waiting for your answer'], 'clarification.updated': ['提问状态已更新', 'Question updated'],
    'turn.started': ['任务开始', 'Run started'], 'turn.continued': ['从上次进度继续', 'Continuing from the previous progress'],
    'turn.completed': [activityStatus(record.status, 'zh-CN'), activityStatus(record.status, 'en')],
    'turn.failed': ['任务运行失败', 'Run failed'], 'turn.cancelled': ['任务已停止', 'Run stopped'],
    'response.retry': ['模型请求重试', 'Model request retry'],
    'response.cloud.auth.refreshing': ['正在刷新 Cloud 登录凭证', 'Refreshing Cloud sign-in'],
    'response.cloud.auth.reconciling': ['正在核对原 Cloud 请求', 'Checking the original Cloud request'],
    'response.cloud.auth.retrying': ['按原请求记录继续', 'Continuing with the original request record'],
    'response.cloud.auth.recovered': ['Cloud 登录已自动恢复', 'Cloud sign-in restored automatically'],
    'response.cloud.auth.pending': ['Cloud 请求仍待核对', 'Cloud request still needs reconciliation'],
    'response.cloud.auth.failed': ['无法刷新 Cloud 登录凭证', 'Could not refresh Cloud sign-in'],
    'subagent.resource.warning': ['成员资源清理提示', 'Member resource cleanup notice'],
    'response.quota.low.daily': ['全站今日额度 ≤5%', 'Shared daily allowance ≤5%'],
    'response.quota.low.weekly': ['周额度 ≤5%', 'Weekly allowance ≤5%'],
    'plan.updated': ['计划已更新', 'Plan updated'], 'parallel_batch.started': ['并行动作已开始', 'Parallel actions started'],
    'subagent.started': ['执行子任务', 'Working on subtask'], 'subagent.completed': ['子任务已返回', 'Subtask returned'], 'subagent.failed': ['子任务失败', 'Subtask failed'],
    'subagent.cancelled': ['子任务已停止', 'Subtask stopped'], 'subagent.reviewed': ['子任务验收记录', 'Subtask acceptance review'],
    'approval.required': ['等待用户确认', 'Awaiting user approval'], 'control.paused': ['任务已暂停', 'Run paused'], 'control.resumed': ['任务已继续', 'Run resumed'],
    'approval.mode.enabled': ['本轮使用「一律通过」', 'Always allow enabled for this run'],
    'approval.skipped': ['需另行授权，已跳过', 'Skipped: separate authorization required'],
    'self_check.started': ['检查修改与验证结果', 'Review changes and verification'], 'self_check.completed': ['检查结果已记录', 'Review recorded'],
    'self_check.segment.started': ['分段检查', 'Staged review'], 'self_check.segment.completed': ['分段检查已返回', 'Staged review returned'],
    'self_check.fallback': ['调整检查方式', 'Review strategy changed'], 'self_check.sealed': ['当前版本检查依据已记录', 'Current-version review evidence recorded'],
    'instructions.loaded': ['目录规则已加载', 'Project rules loaded'], 'context.compacted': ['上下文已整理', 'Context compacted'], 'memory.updated': ['项目知识已更新', 'Project knowledge updated'],
  };
  const pair = titles[record.eventType];
  return { title: pair ? t(...pair) : record.title || (record.kind === 'warning' ? t('需要关注', 'Needs attention') : t('状态更新', 'Status update')), detail: record.error || record.detail || record.command || '' };
}

export function activityElapsed(record, now = Date.now()) {
  const start = Date.parse(record.startedAt);
  return ACTIVE.has(record.status) && Number.isFinite(start) ? Math.max(0, now - start) : Math.max(0, Number(record.elapsedMs) || 0);
}

export function formatActivityElapsed(milliseconds) {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1000);
  if (seconds < 1) return `${Math.round(milliseconds)}ms`;
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`;
}
