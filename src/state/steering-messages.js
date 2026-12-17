function belongsTo(message, runId) {
  return Boolean(runId && message?.role === 'user' && !message.supersededByRetryId &&
    message.steeringRunId === runId);
}

export function nextQueuedMessage(messages, runId) {
  return messages?.find(m => m.queued && belongsTo(m, runId));
}

function retire(message, resumable = false) {
  return { ...message, queued: false, steeringStatus: resumable ? 'deferred' : 'inactive' };
}

export function queueUnconsumedGuidance(tasks, taskId, runId, { queue = true } = {}) {
  const pending = m => belongsTo(m, runId) && (m.queued ? !queue : m.steeringStatus === 'pending');
  const task = tasks.find(t => t.id === taskId);
  if (!task?.messages.some(pending)) return tasks;
  return tasks.map(t => t !== task ? t : { ...t, messages: t.messages.map(m =>
    !pending(m) ? m : queue ? { ...m, queued: true, queuedAt: m.createdAt, steeringStatus: 'failed' }
      : retire(m, !m.queued)) });
}

// Disk history is never a live queue. Only the last unfinished turn may
// retain pending steering for an explicit continuation of that exact run.
export function restoreSteeringState(task) {
  const messages = task?.messages;
  if (!messages?.some(m => m.queued || m.steeringStatus === 'pending')) return task;
  const last = messages.findLast(m => m.role === 'assistant' && !m.supersededByRetryId && !m.isSteeringSegment);
  const owner = last && !last.anchorRestoredAt && last.status !== 'completed' && (last.recoverable?.runId || last.runId);
  const source = messages.findIndex(m => m.role === 'user' && m.id === last?.sourceUserId);
  return { ...task, messages: messages.map((m, index) => {
    if (m.role !== 'user' || (!m.queued && m.steeringStatus !== 'pending')) return m;
    return retire(m, !m.queued && source >= 0 && index > source && belongsTo(m, owner));
  }) };
}

// A continuation owns only its source run. A queued turn inherits the
// remaining FIFO entries, never the previous turn's live instructions.
export function adoptPendingSteering(messages, nextRunId, { recoveryRunId, queueRunId } = {}) {
  if (!nextRunId || !Array.isArray(messages)) return messages;
  return messages.map(m => {
    if (m.role !== 'user') return m;
    if (m.queued) return belongsTo(m, queueRunId || recoveryRunId)
      ? { ...m, steeringRunId: nextRunId } : retire(m);
    if (m.steeringStatus !== 'pending' && m.steeringStatus !== 'deferred') return m;
    return belongsTo(m, recoveryRunId)
      ? { ...m, steeringStatus: 'pending', steeringRunId: nextRunId } : retire(m);
  });
}

export function messagesForTurn(messages, userMessage, retryAssistantId, recoveryRunId) {
  const history = [], pending = [];
  for (const m of messages) {
    if (m.queued || m.supersededByRetryId || m.id === userMessage.id || m.id === retryAssistantId) continue;
    if (m.role === 'user' && m.steeringStatus) {
      if (belongsTo(m, recoveryRunId) && ['pending', 'deferred'].includes(m.steeringStatus)) {
        pending.push({ ...m, steeringStatus: 'pending' });
      }
    } else history.push(m);
  }
  return [...history, userMessage, ...pending];
}

// Keep the live assistant id stable for completion, recovery and tool events.
export function splitSteeredReply(tasks, run, event) {
  const requested = new Set(event.messageIds || []);
  return tasks.map((task) => {
    if (task.id !== run.taskId) return task;
    const active = task.messages.find((message) => message.id === run.assistantId);
    if (active?.runId && event.runId && active.runId !== event.runId) return task;
    const owner = event.runId || active?.runId;
    const applied = task.messages.filter(m => requested.has(m.id) && m.role === 'user' &&
      m.steeringStatus === 'pending' && !m.queued && (owner ? belongsTo(m, owner) : !m.steeringRunId));
    if (!active || !applied.length) return task;
    const ids = new Set(applied.map(m => m.id));
    const last = applied.at(-1);
    const archiveId = active.id + "-before-" + last.id;
    const visible = Boolean(active.content?.trim() || active.progressUpdates?.length);
    const messages = [];
    for (const message of task.messages) {
      if (message.id === active.id) {
        if (visible) messages.push({
          id: archiveId, role: "assistant", status: "completed", content: active.content || "",
          progressUpdates: active.progressUpdates || [], createdAt: active.createdAt,
          isSteeringSegment: true,
        });
        continue;
      }
      messages.push(ids.has(message.id) ? { ...message, steeringStatus: "applied", queued: false, appliedAt: event.timestamp || new Date().toISOString() } : message);
      if (message.id === last.id) messages.push({
        ...active, content: "", progressUpdates: [],
        // Run metadata and sourceUserId deliberately remain attached to the original turn.
        steeringReplyTo: last.id,
      });
    }
    return { ...task, messages };
  });
}
