import { hasDeliveredReply } from '../../shared/reply-delivery.js';

// A task's live status belongs to its latest visible attempt, never to an
// earlier attempt that happens to have a Witness snapshot.
export function latestVisibleAssistant(messages = []) {
  return messages.findLast((message) =>
    message.role === "assistant" && !message.supersededByRetryId && message.kind !== "anchor-restore");
}

// A displayed completion means a reply was delivered, not that verification
// passed. Preserve the original outcome and evidence for runtime decisions.
export function hasTaskReply(message) {
  return hasDeliveredReply(message);
}

export function isStoppedRunNotice(message) {
  return message?.role === 'assistant' && message.status === 'interrupted' && !message.anchorRestoredAt &&
    (!hasTaskReply(message) || message.replySource === 'local-receipt');
}

// Applied/pending steering belongs to the same run. A queued request, including
// a steering request promoted to the next turn, is an independent boundary.
export function currentStoppedRun(messages = []) {
  const boundary = messages.findLastIndex(message => message.role === 'user' &&
    (message.queued || !['pending', 'applied', 'deferred', 'inactive'].includes(message.steeringStatus)));
  const source = messages[boundary];
  const latest = messages.findLast((message, index) => {
    if (message.role !== 'assistant' || message.supersededByRetryId || message.isSteeringSegment || message.kind === 'anchor-restore' || index <= boundary) return false;
    // Recovered records may have been appended after a newer user turn.
    if (source?.id && message.sourceUserId) return message.sourceUserId === source.id;
    const startedAt = Date.parse(message.recoverable?.startedAt || message.createdAt);
    const sourceAt = Date.parse(source?.createdAt);
    return !Number.isFinite(startedAt) || !Number.isFinite(sourceAt) || startedAt >= sourceAt;
  });
  return isStoppedRunNotice(latest) && !latest.stoppedNoticeDismissed ? latest : null;
}

export function stoppedRunChangeCount(message) {
  if (message?.anchorRestoredAt || message?.unapplied) return 0;
  return new Set((message?.changes || []).filter(change => !change?.reverted && typeof change?.path === 'string' && change.path.trim())
    .map(change => change.path.replaceAll('\\', '/'))).size;
}

export function dismissStoppedRunNotice(message) {
  return isStoppedRunNotice(message) && !message.stoppedNoticeDismissed
    ? { ...message, stoppedNoticeDismissed: true } : message;
}

export function isHistoricalFailure(message, latest) {
  return message.role === "assistant" && message.id !== latest?.id &&
    Boolean(message.error || ["failed", "blocked", "interrupted"].includes(message.status)) && !hasTaskReply(message);
}

export function isHiddenEmptyAttempt(message, latest) {
  if (!message || message.role !== "assistant" || message.supersededByRetryId || message.kind === "anchor-restore") return false;
  if (stoppedRunChangeCount(message) > 0 || (message.clarifications?.length > 0)) return false;
  if (isStoppedRunNotice(message)) return true;
  if (hasTaskReply(message) && message.replySource !== "local-receipt") return false;
  if (message.status === "interrupted" && message.stoppedNoticeDismissed) return true;
  if (message.id !== latest?.id && !message.anchorRestoredAt) return true;
  return isHistoricalFailure(message, latest);
}

export function hiddenTurnMessageIds(messages = [], latest = latestVisibleAssistant(messages)) {
  const hidden = new Set();
  const visibleAssistantsByUser = new Map();
  const hiddenAssistantsByUser = new Map();
  const resumableStopped = currentStoppedRun(messages);
  const resumableRunId = resumableStopped && stoppedRunChangeCount(resumableStopped) > 0
    ? (resumableStopped.recoverable?.runId || resumableStopped.runId || "")
    : "";
  let currentUserId = null;
  let lastActiveUserIndex = -1;

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (!message || message.supersededByRetryId) continue;
    if (message.role === "user") {
      if (message.kind !== "anchor-restore") lastActiveUserIndex = i;
      currentUserId = message.id;
      continue;
    }
    if (message.role !== "assistant" || message.kind === "anchor-restore" || message.isSteeringSegment) continue;
    const ownerId = message.sourceUserId || currentUserId;
    if (isHiddenEmptyAttempt(message, latest)) {
      hidden.add(message.id);
      if (ownerId) hiddenAssistantsByUser.set(ownerId, (hiddenAssistantsByUser.get(ownerId) || 0) + 1);
    } else if (ownerId) {
      visibleAssistantsByUser.set(ownerId, (visibleAssistantsByUser.get(ownerId) || 0) + 1);
    }
  }

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (!message || message.role !== "user" || message.supersededByRetryId || message.kind === "anchor-restore") continue;
    if (message.queued || message.steeringStatus === "pending" || message.steeringStatus === "applied") continue;
    const hasVisibleReply = (visibleAssistantsByUser.get(message.id) || 0) > 0;
    if (hasVisibleReply) continue;
    if (message.steeringStatus === "inactive") {
      hidden.add(message.id);
      continue;
    }
    if (message.steeringStatus === "deferred") {
      if (!resumableRunId || message.steeringRunId !== resumableRunId) hidden.add(message.id);
      continue;
    }
    if ((hiddenAssistantsByUser.get(message.id) || 0) > 0 || i < lastActiveUserIndex) {
      hidden.add(message.id);
    }
  }

  return hidden;
}

// Keep every reply paired directly beneath its source user prompt while preserving
// real execution order (so model context and the bottom Witness panel stay aligned).
export function orderConversationMessages(messages = []) {
  if (!Array.isArray(messages) || messages.length < 3) return messages;
  const userIndexById = new Map();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m?.role === "user" && m.id && !m.supersededByRetryId && m.kind !== "anchor-restore" && !m.queued && !m.steeringStatus) {
      userIndexById.set(m.id, i);
    }
  }
  if (!userIndexById.size) return messages;

  const firstAssistantIndexByUser = new Map();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || m.role !== "assistant" || m.supersededByRetryId || m.kind === "anchor-restore" || m.isSteeringSegment || m.steeringReplyTo) continue;
    const sourceId = m.sourceUserId;
    if (!sourceId || !userIndexById.has(sourceId) || firstAssistantIndexByUser.has(sourceId)) continue;
    firstAssistantIndexByUser.set(sourceId, i);
  }

  const detachedUsersByAssistantIndex = new Map();
  const detachedUserIds = new Set();
  for (const [userId, assistantIndex] of firstAssistantIndexByUser.entries()) {
    const userIndex = userIndexById.get(userId);
    let detached = assistantIndex < userIndex;
    if (!detached && assistantIndex > userIndex + 1) {
      for (let j = userIndex + 1; j < assistantIndex; j++) {
        const between = messages[j];
        if (!between || between.supersededByRetryId) continue;
        // Steering attached to the same turn may legitimately sit between a user prompt and its assistant reply.
        if (between.role === "user" && between.steeringStatus) continue;
        if (between.role === "assistant" && (between.isSteeringSegment || between.sourceUserId === userId)) continue;
        detached = true;
        break;
      }
    }
    if (!detached) continue;
    detachedUserIds.add(userId);
    const list = detachedUsersByAssistantIndex.get(assistantIndex) || [];
    list.push(messages[userIndex]);
    detachedUsersByAssistantIndex.set(assistantIndex, list);
  }

  if (!detachedUserIds.size) return messages;

  const ordered = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m?.role === "user" && detachedUserIds.has(m.id)) continue;
    const movedUsers = detachedUsersByAssistantIndex.get(i);
    if (movedUsers) ordered.push(...movedUsers);
    ordered.push(m);
  }
  return ordered;
}

export function savedOutcomeFiles(message) {
  if (message.anchorRestoredAt) return [];
  return [...new Set((message.changes || [])
    .filter((change) => !change.deleted && !change.afterMissing && !change.reverted && typeof change.path === "string" && change.path)
    .map((change) => change.path))];
}
