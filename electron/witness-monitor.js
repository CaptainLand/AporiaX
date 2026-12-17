import { createAgentActivityTracker } from './harness/agent-activity.js';

const DEFAULT_HEARTBEAT_MS = 15_000;
const LONG_RUNNING_MS = 45_000;
const STALLED_MS = 120_000;
const MAX_RECORDS = 500;
const MAX_ALERTS = 8;

function clipped(value, max = 600) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, max);
}

function eventTime(event, now) {
  const parsed = Date.parse(event?.timestamp || "");
  return Number.isFinite(parsed) ? parsed : now();
}

function isoTime(value) {
  return new Date(value).toISOString();
}

function recordDetail(event) {
  return clipped(
    event?.error ||
      event?.detail ||
      event?.task ||
      event?.summary ||
      event?.path ||
      event?.command ||
      "",
  );
}

function publicRecord(record, currentTime) {
  return {
    id: record.id,
    kind: record.kind,
    eventType: record.eventType,
    actor: record.actor,
    role: record.role || null,
    agentId: record.agentId || null,
    callId: record.callId || null,
    tool: record.tool || null,
    ...(record.historyReadCount != null ? { historyReadCount: record.historyReadCount } : {}),
    phase: record.phase || null,
    capability: record.capability || null,
    status: record.status,
    detail: record.detail || "",
    path: record.path || "",
    command: record.command || "",
    error: record.error || "",
    exitCode: record.exitCode ?? null,
    lastActivityAt: record.lastActivityAt || record.startedAt,
    parallel: Boolean(record.parallel),
    startedAt: record.startedAt,
    completedAt: record.completedAt || null,
    elapsedMs: Math.max(
      0,
      (record.completedAt
        ? Date.parse(record.completedAt)
        : currentTime) - Date.parse(record.startedAt),
    ),
    longRunning: Boolean(record.longRunning),
    acceptance: record.acceptance || null,
    ...(record.modelProgress ? { modelProgress: { ...record.modelProgress } } : {}),
    ...(record.modelRecovery ? { modelRecovery: { ...record.modelRecovery } } : {}),
  };
}

export function createWitnessMonitor({
  emit,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  now = () => Date.now(),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  initialAgentActivity = null,
  control = null,
} = {}) {
  const startedAtMs = now();
  const records = [];
  const recordIndex = new Map();
  const agents = new Map();
  const agentActivity = createAgentActivityTracker(initialAgentActivity);
  const alerts = [];
  const failureStreaks = new Map();
  let revision = 0;
  let recordCounter = 0;
  let status = "starting";
  let phase = "preparing";
  let lastMeaningfulAt = startedAtMs;
  let disposed = false;
  let plan = null;
  let pauseReasons = [];
  let pauseStartedAt = null;
  const recoveryState = {
    networkWait: { active: false, offline: false, attempts: 0, nextRetryAt: null },
    requestRecovery: { active: false, attempts: 0, lastCategory: null, state: null },
    taskAutoRetry: { active: false, attempt: 0, limit: null },
  };

  const trimRecords = () => {
    while (records.length > MAX_RECORDS) {
      const removableIndex = records.findIndex(
        (record) => record.status !== "running" && record.status !== "waiting",
      );
      const index = removableIndex >= 0 ? removableIndex : 0;
      const [removed] = records.splice(index, 1);
      if (recordIndex.get(removed.key) === removed) {
        recordIndex.delete(removed.key);
      }
    }
  };

  const addRecord = ({ key, timestamp, ...input }) => {
    recordCounter += 1;
    const record = {
      id: `witness-${recordCounter}`,
      key,
      kind: input.kind || "status",
      eventType: input.eventType || "status",
      actor: input.actor || "main",
      role: input.role || null,
      agentId: input.agentId || null,
      callId: input.callId || null,
      tool: input.tool || null,
      phase: input.phase || null,
      capability: input.capability || null,
      status: input.status || "completed",
      detail: clipped(input.detail),
      path: clipped(input.path, 320),
      command: clipped(input.command, 700),
      error: clipped(input.error, 1200),
      exitCode: Number.isInteger(input.exitCode) ? input.exitCode : null,
      parallel: Boolean(input.parallel),
      startedAt: isoTime(timestamp),
      lastActivityAt: isoTime(timestamp),
      completedAt:
        input.status === "running" || input.status === "waiting"
          ? null
          : isoTime(timestamp),
      longRunning: false,
    };
    records.push(record);
    if (key) recordIndex.set(key, record);
    trimRecords();
    return record;
  };

  const finishRecord = (key, event, success = true) => {
    const timestamp = eventTime(event, now);
    const record = recordIndex.get(key);
    if (!record) return null;
    record.eventType = event?.type || record.eventType;
    record.status = event?.skipped
      ? "skipped"
      : event?.retry
        ? "retry"
        : success && ["partial", "blocked", "needs_input"].includes(event?.status)
          ? event.status
          : success
            ? "completed"
            : "failed";
    record.completedAt = isoTime(timestamp);
    record.lastActivityAt = isoTime(timestamp);
    record.error = clipped(event?.error, 1200);
    record.exitCode = Number.isInteger(event?.exitCode) ? event.exitCode : null;
    record.detail = recordDetail(event) || record.detail;
    if (record.tool === 'read_delegation_context' && Number.isSafeInteger(event?.historyReadCount)) {
      record.historyReadCount = event.historyReadCount;
    }
    record.path = clipped(event?.path, 320) || record.path;
    record.command = clipped(event?.command, 700) || record.command;
    record.phase = event?.phase || record.phase || null;
    record.capability = event?.capability || record.capability || null;
    return record;
  };

  const closeNetworkWait = timestamp => {
    recoveryState.networkWait.active = false;
    recoveryState.networkWait.nextRetryAt = null;
    for (const record of records) if (record.eventType === "response.network.waiting" && record.status === "waiting")
      finishRecord(record.key, { timestamp });
  };
  const closeThinkingRecords = (timestamp) => {
    for (const record of records) {
      if (record.kind !== "thinking" || record.status !== "running") continue;
      record.status = "completed";
      record.completedAt = isoTime(timestamp);
    }
  };

  const clearRequestRecovery = (agentId, timestamp) => {
    const scope = agentId || null;
    for (const record of records) {
      if (record.agentId !== scope || !record.modelRecovery) continue;
      delete record.modelRecovery;
      if (record.kind !== 'agent' && record.status === 'waiting') {
        record.status = 'completed'; record.completedAt = isoTime(timestamp);
      }
    }
    // Recovery keys alias request/agent records. A new request must not keep
    // referring to the completed request's waiting record.
    for (const [key, record] of recordIndex) {
      if (key.startsWith('model-recovery:') && record.agentId === scope) recordIndex.delete(key);
    }
  };

  const closeAllRunning = (timestamp, nextStatus) => {
    for (const record of records) {
      if (!["running", "waiting"].includes(record.status)) continue;
      record.status = nextStatus;
      record.completedAt = isoTime(timestamp);
    }
  };

  const addAlert = ({ code, severity = "notice", detail, timestamp }) => {
    if (alerts.some((alert) => alert.code === code)) return;
    alerts.push({
      code,
      severity,
      detail: clipped(detail),
      createdAt: isoTime(timestamp),
    });
    if (alerts.length > MAX_ALERTS) alerts.splice(0, alerts.length - MAX_ALERTS);
    addRecord({
      key: `alert:${code}`,
      timestamp,
      kind: "warning",
      eventType: code,
      actor: "witness",
      status: severity === "warning" ? "failed" : "completed",
      detail,
    });
  };

  const snapshot = () => {
    const currentTime = now();
    const publicRecords = records.map((record) =>
      publicRecord(record, currentTime),
    );
    const runningRecords = publicRecords.filter((record) =>
      ["running", "waiting"].includes(record.status),
    );
    const current = runningRecords.at(-1) || publicRecords.at(-1) || null;
    const completedActions = publicRecords.filter(
      (record) =>
        record.kind === "tool" &&
        ["completed", "skipped"].includes(record.status),
    ).length;
    const failedActions = publicRecords.filter(
      (record) => record.kind === "tool" && record.status === "failed",
    ).length;
    return {
      version: 1,
      revision,
      status: control?.paused ? "paused" : status,
      pauseReasons: control?.snapshot().pauseReasons || pauseReasons,
      phase,
      startedAt: isoTime(startedAtMs),
      updatedAt: isoTime(currentTime),
      elapsedMs: Math.max(0, currentTime - startedAtMs),
      lastMeaningfulAt: isoTime(lastMeaningfulAt),
      current,
      records: publicRecords,
      omittedRecords: Math.max(0, recordCounter - records.length),
      agents: [...agents.values()].map((agent) => ({ ...agent })),
      agentActivity: agentActivity.snapshot(),
      alerts: alerts.map((alert) => ({ ...alert })),
      recovery: {
        networkWait: { ...(control?.snapshot?.().networkWait || recoveryState.networkWait) },
        requestRecovery: { ...recoveryState.requestRecovery },
        taskAutoRetry: { ...recoveryState.taskAutoRetry },
      },
      plan,
      counters: {
        completedActions,
        failedActions,
        runningActions: runningRecords.filter(
          (record) => record.kind === "tool",
        ).length,
        activeAgents: [...agents.values()].filter(
          (agent) => agent.status === "running",
        ).length,
        totalAgents: agents.size,
      },
    };
  };

  const publish = (reason, elapsedOnly = false) => {
    if (disposed) return;
    revision += 1;
    emit?.({
      type: "witness.updated",
      ...(elapsedOnly ? { elapsedOnly: true } : {}),
      reason,
      witness: snapshot(),
    });
  };

  const observe = (event) => {
    if (disposed || !event || event.type === "witness.updated") return;
    const timestamp = eventTime(event, now);
    agentActivity.observe(event);
    let meaningful = true;

    switch (event.type) {
      case 'subagent.resource.warning': {
        addRecord({ key: `resource-warning:${event.agentId || 'main'}:${recordCounter + 1}`, timestamp,
          kind: 'warning', status: 'completed', eventType: event.type, actor: 'subagent',
          agentId: event.agentId, role: event.role,
          detail: clipped(event.detail || (event.warnings || []).join('; ')) });
        break;
      }
      case 'response.recovery.status':
      case 'subagent.response.recovery.status': {
        if (event.agentId && agents.get(event.agentId)?.status !== 'running') return;
        if (!event.agentId) {
          recoveryState.requestRecovery = {
            active: event.state !== 'receiving',
            attempts: Math.max(recoveryState.requestRecovery.attempts, Number(event.attempt) || 0),
            lastCategory: 'model-response',
            state: event.state || null,
          };
        }
        const key = `model-recovery:${event.agentId || 'main'}:${event.responseId || ''}`;
        const existing = recordIndex.get(key);
        if (event.state === 'receiving') {
          if (existing?.kind === 'thinking' || existing?.kind === 'agent') {
            delete existing.modelRecovery;
            existing.status = 'running'; existing.lastActivityAt = isoTime(timestamp);
            addRecord({ key: key + ':resumed', timestamp, kind: 'checkpoint', status: 'completed', eventType: 'response.recovery.resumed', agentId: event.agentId, role: event.role });
          } else if (existing) { finishRecord(key, { ...event, type: 'response.recovery.resumed', detail: '' }); delete existing.modelRecovery; }
          return publish('response.recovery.resumed');
        }
        const record = existing || (event.agentId ? recordIndex.get(`agent:${event.agentId}`) : null) || [...records].reverse().find(item => item.kind === 'thinking' && item.status === 'running' &&
          (event.agentId ? item.agentId === event.agentId : !item.agentId)) || addRecord({ key, timestamp, kind: 'checkpoint', status: 'waiting',
          eventType: 'response.recovery.status', actor: event.agentId ? 'subagent' : 'main', agentId: event.agentId, role: event.role });
        recordIndex.set(key, record);
        record.modelRecovery = { state: event.state === 'checking' ? 'checking' : 'waiting',
          attempt: Math.min(3, Math.max(0, Number(event.attempt) || 0)), connection: event.connection === 'closed' ? 'closed' : 'open' };
        record.status = ['thinking', 'agent'].includes(record.kind) && event.connection !== 'closed' ? 'running' : 'waiting';
        record.completedAt = null; record.lastActivityAt = isoTime(timestamp);
        return publish('response.recovery.status');
      }
      case 'response.quota.low':
      case 'subagent.response.quota.low': {
        const daily = event.source === 'daily';
        const key = daily ? 'quota-low:daily' : 'quota-low:weekly';
        if (!recordIndex.has(key)) addRecord({ key, timestamp, kind: 'warning', status: 'completed',
          eventType: daily ? 'response.quota.low.daily' : 'response.quota.low.weekly',
          detail: daily ? '全站今日剩余额度不超过 5%，任务继续。'
            : '个人周额度不超过 5%，任务继续。' });
        break;
      }
      case "response.cloud.queued":
      case "subagent.response.cloud.queued": {
        if (!event.agentId) closeThinkingRecords(timestamp);
        addRecord({ key: `cloud-queue:${event.agentId || 'main'}`, timestamp, kind: "queue",
          eventType: "response.cloud.queued", status: "waiting", actor: event.agentId ? "subagent" : "main", agentId: event.agentId, role: event.role,
          detail: event.reason === "provider-budget" ? "等待 Cloud 全站在途费用结算，尚未开始本次生成；不预占个人额度。" : event.reason === "quota" ? "等待其他 Cloud 请求结算并释放额度，尚未开始本次生成。" : Number.isSafeInteger(event.limit) ? `Cloud 模型并发上限 ${event.limit}；等待可用槽位，尚未开始本次生成。` : "等待 Cloud 可用槽位，尚未开始本次生成。" });
        break;
      }
      case "response.cloud.admitted":
      case "subagent.response.cloud.admitted": {
        finishRecord(`cloud-queue:${event.agentId || 'main'}`, { ...event, type: "response.cloud.admitted" });
        if (!event.agentId) addRecord({ key: `thinking:${recordCounter + 1}`, timestamp, kind: "thinking", eventType: "response.reset", status: "running" });
        break;
      }
      case 'response.cloud.auth':
      case 'subagent.response.cloud.auth': {
        if (!['refreshing', 'reconciling', 'retrying', 'recovered', 'pending', 'failed'].includes(event.stage)) break;
        const blocked = ['pending', 'failed'].includes(event.stage);
        const authStatus = blocked ? 'blocked' : event.stage === 'recovered' ? 'completed' : 'waiting';
        const key = `cloud-auth:${event.agentId || 'main'}`;
        const eventType = `response.cloud.auth.${event.stage}`;
        const prior = recordIndex.get(key);
        if (prior?.status === 'waiting' && event.stage !== 'refreshing') {
          prior.eventType = eventType;
          prior.status = authStatus;
          prior.kind = blocked ? 'warning' : 'checkpoint';
          prior.lastActivityAt = isoTime(timestamp);
          prior.completedAt = authStatus === 'waiting' ? null : isoTime(timestamp);
        } else {
          if (prior?.status === 'waiting') finishRecord(key, { type: 'response.cloud.auth.pending',
            status: 'blocked', timestamp: isoTime(timestamp) });
          addRecord({ key, timestamp, kind: blocked ? 'warning' : 'checkpoint', status: authStatus,
            eventType, actor: event.agentId ? 'subagent' : 'main', agentId: event.agentId, role: event.role });
        }
        break;
      }
      case "response.attempt.completed":
      case "subagent.response.attempt.completed": {
        if (!event.agentId) recoveryState.requestRecovery.active = false;
        const auth = recordIndex.get(`cloud-auth:${event.agentId || 'main'}`);
        if (auth?.status === 'waiting') {
          auth.kind = 'warning';
          finishRecord(auth.key, { ...event, type: 'response.cloud.auth.pending', status: 'blocked' });
        }
        const record = recordIndex.get(`cloud-queue:${event.agentId || 'main'}`);
        if (record?.status === "waiting") finishRecord(record.key, { ...event, type: "response.cloud.queue-ended" }, event.status === "completed");
        break;
      }
      case 'response.progress':
      case 'subagent.response.progress': {
        const record = event.agentId ? recordIndex.get(`agent:${event.agentId}`)
          : [...records].reverse().find(item => item.kind === 'thinking' && item.status === 'running' && !item.agentId);
        if (record && ['running', 'waiting'].includes(record.status) && ['waiting', 'receiving', 'tool-arguments', 'text'].includes(event.stage)) {
          const previous = record.modelProgress;
          record.modelProgress = { stage: event.stage, generatedChars: Math.max(0, Number(event.generatedChars) || 0), toolName: /^[a-zA-Z_][a-zA-Z0-9_.:-]{0,119}$/.test(event.toolName || '') ? event.toolName : '', elapsedMs: Math.max(0, Number(event.elapsedMs) || 0) };
          for (const key of ['inputTokens', 'uncachedInputTokens', 'outputTokens']) record.modelProgress[key] = Number.isSafeInteger(event[key]) && event[key] >= 0 ? event[key] : null;
          record.modelProgress.inputTokensEstimated = event.inputTokensEstimated !== false;
          record.modelProgress.outputTokensEstimated = event.outputTokensEstimated !== false;
          record.lastActivityAt = isoTime(timestamp);
          if (!previous || previous.stage !== event.stage || previous.uncachedInputTokens !== record.modelProgress.uncachedInputTokens || previous.inputTokensEstimated !== record.modelProgress.inputTokensEstimated || previous.outputTokensEstimated !== record.modelProgress.outputTokensEstimated || timestamp - (record.progressPublishedAt || 0) >= 500) {
            record.progressPublishedAt = timestamp; publish('response.progress');
          }
        }
        return;
      }
      case "response.activity":
      case "response.delta":
      case "subagent.activity": {
        for (const record of records) {
          if (record.status !== "running") continue;
          if (event.agentId ? record.agentId !== event.agentId : record.kind !== "thinking") continue;
          record.lastActivityAt = isoTime(timestamp);
          const index = alerts.findIndex((alert) => alert.code === `stalled:${record.id}`);
          if (index >= 0) alerts.splice(index, 1);
        }
        return; // Heartbeat publishes activity at a bounded rate, not per token.
      }
      case 'agent_budget.queue':
      case 'agent_budget.planned':
      case 'agent_budget.escalated':
        break;
      case "response.suspended": {
        if (event.kind === "network-wait") {
          recoveryState.networkWait = {
            active: true,
            offline: Boolean(event.offline),
            attempts: Number(event.attempts) || recoveryState.networkWait.attempts + 1,
            nextRetryAt: event.nextRetryAt || null,
          };
          addRecord({
            key: `network-wait:${recoveryState.networkWait.attempts}`,
            timestamp,
            kind: "status",
            eventType: "response.network.waiting",
            status: "waiting",
            detail: recoveryState.networkWait.offline
              ? `等待网络连接恢复（第 ${recoveryState.networkWait.attempts} 次等待，不消耗任务自动重试次数）`
              : `等待网络重连（第 ${recoveryState.networkWait.attempts} 次${recoveryState.networkWait.nextRetryAt ? `，预计 ${recoveryState.networkWait.nextRetryAt} 重试` : ""}，不消耗任务自动重试次数）`,
          });
        }
        break;
      }
      case "response.recovery": {
        const attempts = (Number(event.compactions) || 0) + (Number(event.corrections) || 0);
        recoveryState.requestRecovery = {
          active: true,
          attempts: Math.max(recoveryState.requestRecovery.attempts + 1, attempts),
          lastCategory: event.category || null,
          state: "retrying",
        };
        addRecord({
          key: `request-recovery:${recordCounter + 1}`,
          timestamp,
          kind: "checkpoint",
          eventType: "response.recovery",
          status: "completed",
          detail: `单次请求恢复（第 ${recoveryState.requestRecovery.attempts} 次 · ${event.category || "repair"}，不影响任务自动重试次数）`,
        });
        break;
      }
      case "turn.started":
        if (Number(event.automaticRetryAttempt) > 0) {
          recoveryState.taskAutoRetry = {
            active: true,
            attempt: Number(event.automaticRetryAttempt),
            limit: Number(event.automaticRetryLimit) || null,
          };
        }
        status = "running";
        phase = "preparing";
        addRecord({
          key: "turn:started",
          timestamp,
          kind: "status",
          eventType: event.continuing ? 'turn.continued' : 'turn.started',
          status: "completed",
        });
        break;
      case "response.reset":
        closeNetworkWait(timestamp);
        if (event.phase !== "bounded-recovery") recoveryState.requestRecovery.active = false;
        if (status === "waiting") status = "running";
        phase = event.phase === "self-check" ? "self-check" : "work";
        clearRequestRecovery(null, timestamp);
        closeThinkingRecords(timestamp);
        addRecord({
          key: `thinking:${event.round || recordCounter + 1}`,
          timestamp,
          kind: "thinking",
          eventType: "response.reset",
          status: "running",
          detail: event.phase || "work",
        });
        break;
      case 'subagent.response.reset': {
        if (agents.get(event.agentId)?.status !== 'running') return;
        clearRequestRecovery(event.agentId, timestamp);
        const record = recordIndex.get(`agent:${event.agentId}`);
        if (record) {
          delete record.modelProgress;
          record.status = 'running'; record.completedAt = null; record.lastActivityAt = isoTime(timestamp);
        }
        break;
      }
      case "plan.updated":
        plan = event.plan || null;
        addRecord({
          key: `plan:${event.plan?.revision || recordCounter + 1}`,
          timestamp,
          kind: "checkpoint",
          eventType: "plan.updated",
          status: "completed",
          detail:
            event.plan?.steps?.find((step) => step.status === "in_progress")
              ?.title || "",
        });
        break;
      case "parallel_batch.started":
        addRecord({
          key: `parallel:${timestamp}`,
          timestamp,
          kind: "checkpoint",
          eventType: "parallel_batch.started",
          status: "completed",
          detail: `${event.count || 0}`,
          parallel: true,
        });
        break;
      case "tool.started": {
        status = "running";
        for (const record of records) {
          if (
            record.eventType === "approval.required" &&
            record.status === "waiting"
          ) {
            record.status = "completed";
            record.completedAt = isoTime(timestamp);
          }
        }
        closeThinkingRecords(timestamp);
        const key = `tool:main:${event.callId || timestamp}`;
        addRecord({
          key,
          timestamp,
          kind: "tool",
          eventType: "tool.started",
          actor: "main",
          callId: event.callId || null,
          tool: event.tool,
          phase: event.phase || null,
          capability: event.capability || null,
          status: "running",
          detail: recordDetail(event),
          path: event.path,
          command: event.command,
          parallel: event.parallel,
        });
        break;
      }
      case "tool.completed": {
        const key = `tool:main:${event.callId || ""}`;
        const success = Boolean(event.success || event.skipped);
        finishRecord(key, event, success);
        const streak = success
          ? 0
          : (failureStreaks.get(event.tool) || 0) + 1;
        failureStreaks.set(event.tool, streak);
        if (streak >= 3) {
          addAlert({
            code: `repeated-failure:${event.tool}`,
            severity: "warning",
            detail: `${event.tool || "tool"} failed ${streak} consecutive times.`,
            timestamp,
          });
        }
        break;
      }
      case "response.retry":
        addRecord({
          key: `retry:${timestamp}:${recordCounter + 1}`,
          timestamp,
          kind: "warning",
          eventType: "response.retry",
          status: "retry",
          detail: clipped(event.reason || "Model request retry"),
        });
        break;
      case "witness.command.slow":
        addAlert({
          code: `slow-command:${clipped(event.command, 80)}`,
          severity: "notice",
          detail:
            event.advice ||
            `Command has been running for ${Math.round((event.elapsedMs || 0) / 1000)} seconds.`,
          timestamp,
        });
        break;
      case "witness.command.intervention":
        addAlert({
          code: `command-intervention:${clipped(event.command, 80)}`,
          severity: "warning",
          detail:
            event.advice ||
            "Witness stopped a command that exceeded the execution boundary.",
          timestamp,
        });
        break;
      case "subagent.started": {
        if (event.activationId && agents.get(event.agentId)?.activationId === event.activationId) return;
        const agent = {
          activationId: event.activationId,
          agentId: event.agentId,
          role: event.role || "explore",
          task: clipped(event.task, 500),
          background: Boolean(event.background),
          status: "running",
          startedAt: isoTime(timestamp),
          completedAt: null,
        };
        agents.set(event.agentId, agent);
        addRecord({
          key: `agent:${event.agentId}`,
          timestamp,
          kind: "agent",
          eventType: "subagent.started",
          actor: "subagent",
          role: event.role,
          agentId: event.agentId,
          status: "running",
          detail: event.task,
        });
        break;
      }
      case "subagent.tool.started":
        addRecord({
          key: `tool:${event.agentId}:${event.callId || timestamp}`,
          timestamp,
          kind: "tool",
          eventType: "subagent.tool.started",
          actor: "subagent",
          role: event.role,
          agentId: event.agentId,
          callId: event.callId || null,
          tool: event.tool,
          phase: event.phase || null,
          capability: event.capability || null,
          status: "running",
          detail: recordDetail(event),
          path: event.path,
          command: event.command,
          parallel: event.parallel,
        });
        break;
      case "subagent.tool.completed":
        finishRecord(
          `tool:${event.agentId}:${event.callId || ""}`,
          event,
          Boolean(event.success),
        );
        break;
      case "subagent.completed":
      case "subagent.failed":
      case "subagent.cancelled": {
        const success = event.type === "subagent.completed";
        const agent = agents.get(event.agentId);
        if (agent) {
          agent.status = success ? event.status || "completed" : event.type === 'subagent.cancelled' ? 'interrupted' : "failed";
          agent.acceptance = event.acceptance || null;
          agent.completedAt = isoTime(timestamp);
          agent.summary = clipped(event.summary || event.error, 700);
        }
        const finished = finishRecord(`agent:${event.agentId}`, event, success);
        if (finished) {
          delete finished.modelRecovery;
          if (event.type === 'subagent.cancelled') finished.status = 'interrupted';
          if (event.status === 'budget_exhausted') finished.status = 'partial';
          finished.acceptance = event.acceptance || null;
        }
        break;
      }
      case 'subagent.reviewed': {
        const agent = agents.get(event.agentId);
        if (agent) agent.acceptance = event.acceptance;
        const record = recordIndex.get(`agent:${event.agentId}`);
        if (record) record.acceptance = event.acceptance;
        addRecord({ key: `review:${event.agentId}:${event.acceptance?.reportId}:${event.acceptance?.status}`, timestamp,
          kind: 'checkpoint', eventType: event.type, actor: 'main',
          status: event.acceptance?.status === 'accepted' ? 'completed' : 'partial',
          detail: `${event.agentId}: ${event.acceptance?.reason || ''}` });
        break;
      }
      case "instructions.loaded":
      case "memory.updated":
      case "context.model-switched":
      case "context.compacted":
        addRecord({
          key: `${event.type}:${timestamp}`,
          timestamp,
          kind: "checkpoint",
          eventType: event.type,
          actor: event.type === "memory.updated" ? "witness" : "main",
          status: "completed",
          detail:
            event.modelName ||
            event.fact?.content ||
            event.files?.join(", ") ||
            `${event.compactedMessages || 0}`,
        });
        break;
      case "self_check.started":
        phase = "self-check";
        addRecord({
          key: "self-check",
          timestamp,
          kind: "checkpoint",
          eventType: "self_check.started",
          status: "running",
          detail: `${event.paths?.length || 0}`,
        });
        break;
      case "self_check.segment.started":
        addRecord({
          key: `self-check:${event.segmentId}`,
          timestamp,
          kind: "checkpoint",
          eventType: "self_check.segment.started",
          actor: "subagent",
          role: "review",
          status: "running",
          detail: `${event.paths?.length || 0}`,
          planStepId: event.planStepId || null,
        });
        break;
      case "self_check.segment.completed":
        finishRecord(
          `self-check:${event.segmentId}`,
          {
            ...event,
            detail:
              event.findings?.[0]?.message ||
              `${event.paths?.length || 0}`,
          },
          event.verdict === "pass",
        );
        break;
      case "self_check.fallback":
        addRecord({
          key: `self-check-fallback:${timestamp}`,
          timestamp,
          kind: "warning",
          eventType: "self_check.fallback",
          actor: "witness",
          status: "completed",
          detail: event.reason || "incomplete-evidence",
        });
        break;
      case "self_check.sealed":
        addRecord({
          key: `self-check-seal:${event.seal?.id || timestamp}`,
          timestamp,
          kind: "checkpoint",
          eventType: "self_check.sealed",
          actor: "witness",
          status: "completed",
          detail: `${event.seal?.reviewedFiles?.length || 0}`,
        });
        break;
      case "self_check.completed":
        finishRecord("self-check", event, true);
        break;
      case "clarification.required":
      case "clarification.updated":
        for (const question of event.questions || []) {
          const key = "clarification:" + question.id;
          const state = question.status === "pending" ? "waiting" : question.status === "answered" ? "completed" : "interrupted";
          const detail = question.question + (question.answer ? "\n" + question.answer.text : "");
          const existing = recordIndex.get(key);
          if (existing) Object.assign(existing, { eventType: event.type, status: state, detail: clipped(detail), completedAt: state === "waiting" ? null : isoTime(timestamp) });
          else addRecord({ key, timestamp, kind: "checkpoint", eventType: event.type, status: state, detail });
        }
        break;
      case 'approval.mode.enabled':
        addRecord({ key: 'approval:approve-all', timestamp, kind: 'status', eventType: event.type, status: 'completed' });
        break;
      case 'approval.skipped':
        // The matching tool.completed event carries the reason and status.
        if (event.callId && recordIndex.has(`tool:${event.agentId || 'main'}:${event.callId}`)) break;
        addRecord({ key: `approval:skipped:${recordCounter + 1}`, timestamp, kind: 'warning', eventType: event.type,
          status: 'blocked', detail: [event.tool, event.reason].filter(Boolean).join(' · ') });
        break;
      case "approval.required":
        status = "waiting";
        addRecord({
          key: `approval:${event.approval?.id || timestamp}`,
          timestamp,
          kind: "checkpoint",
          eventType: "approval.required",
          status: "waiting",
          command: event.approval?.command,
        });
        break;
      case "control.paused":
        status = "paused";
        pauseReasons = event.pauseReasons || ["user"];
        if (pauseStartedAt == null) pauseStartedAt = timestamp;
        addRecord({
          key: `paused:${timestamp}`,
          timestamp,
          kind: "status",
          eventType: "control.paused",
          detail: pauseReasons.includes("clarification") ? "等待你的回答：上下文已保留" : pauseReasons.includes("no-progress") ? "重复规划或读取：已暂停付费调用，进度已保存，请检查后继续" : pauseReasons.includes("sleep") ? "系统暂停：唤醒后自动继续" : pauseReasons.includes("network") ? "等待网络恢复：保留上下文，自动重连" : pauseReasons.includes("provider-budget-wait") ? "等待 Cloud 全站费用结算：自动继续，不预占个人额度" : pauseReasons.includes("daily-budget") ? "Cloud 今日额度已达上限：进度已保存" : pauseReasons.includes("quota") ? "Cloud 额度不足：补充后可继续，进度已保存" : pauseReasons.includes("quota-wait") ? "等待其他 Cloud 请求结算：自动继续" : "用户暂停",
          status: "completed",
        });
        break;
      case "control.resumed":
        closeNetworkWait(timestamp);
        status = "running";
        pauseReasons = [];
        if (pauseStartedAt != null) {
          for (const record of records) if (["running", "waiting"].includes(record.status)) {
            // Retain real timestamps; restart inactivity observation on resume.
            record.lastActivityAt = isoTime(timestamp);
          }
          pauseStartedAt = null;
        }
        addRecord({
          key: `resumed:${timestamp}`,
          timestamp,
          kind: "status",
          eventType: "control.resumed",
          status: "completed",
        });
        break;
      case "turn.completed":
        status = ["partial", "blocked", "needs_input"].includes(event.status) ? event.status : "completed";
        phase = "delivery";
        closeAllRunning(timestamp, status);
        addRecord({
          key: `turn:completed:${timestamp}`,
          timestamp,
          kind: "status",
          eventType: "turn.completed",
          status,
          detail: recordDetail(event),
        });
        break;
      case "turn.cancelled":
        status = "interrupted";
        closeAllRunning(timestamp, "interrupted");
        addRecord({
          key: `turn:cancelled:${timestamp}`,
          timestamp,
          kind: "status",
          eventType: "turn.cancelled",
          status: "interrupted",
          detail: recordDetail(event),
        });
        break;
      case "turn.failed":
        status = "failed";
        closeAllRunning(timestamp, "failed");
        addRecord({
          key: `turn:failed:${timestamp}`,
          timestamp,
          kind: "status",
          eventType: "turn.failed",
          status: "failed",
          detail: recordDetail(event),
        });
        break;
      default:
        meaningful = false;
        break;
    }

    if (!meaningful) return;
    lastMeaningfulAt = timestamp;
    publish(event.type);
  };

  const heartbeat = () => {
    if (control?.paused) return;
    if (disposed || !["running", "waiting"].includes(status)) return;
    const timestamp = now();
    const active = records.filter((record) =>
      ["running", "waiting"].includes(record.status),
    );
    let changed = false;
    for (const record of active) {
      const age = timestamp - Date.parse(record.startedAt);
      const idle = timestamp - Date.parse(record.lastActivityAt || record.startedAt);
      if (age >= LONG_RUNNING_MS && !record.longRunning) {
        record.longRunning = true;
        changed = true;
      }
      if (idle >= STALLED_MS && record.status !== "waiting" && record.kind !== 'thinking') {
        changed ||= !alerts.some(alert => alert.code === `stalled:${record.id}`);
        addAlert({
          code: `stalled:${record.id}`,
          severity: "warning",
          detail: `${record.tool || record.eventType} has had no observable activity for ${Math.round(idle / 1000)} seconds. Activity is not proof of task progress.`,
          timestamp,
        });
      }
    }
    publish("heartbeat", !changed);
  };

  const interval =
    heartbeatMs > 0 ? setIntervalFn(heartbeat, heartbeatMs) : null;
  interval?.unref?.();
  let pauseKey = "";
  const unsubscribeControl = control?.onChange((state) => {
    const key = state.pauseReasons.join("|");
    if (key === pauseKey) return;
    pauseKey = key;
    observe({ type: state.paused ? "control.paused" : "control.resumed",
      pauseReasons: state.pauseReasons, timestamp: isoTime(now()) });
  });

  return {
    observe,
    snapshot,
    heartbeat,
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribeControl?.();
      if (interval) clearIntervalFn(interval);
    },
  };
}
