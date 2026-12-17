const ALLOWED_MESSAGE_FIELDS = Object.freeze([
  "id",
  "role",
  "content",
  "status",
  "error",
  "kind",
  "createdAt",
  "appVersion",
  "completedAt",
  "sourceUserId",
  "prompt",
  "steeringStatus",
  "steeringRunId",
  "queued",
  "supersededByRetryId",
  "anchorRestoredAt",
  "retryOfAssistantId",
  "recoveryOfRunId",
  "runId",
  "deliveryDetails",
  "taskBrief",
  "rollingContext",
  "activatedSkills",
  "aporiaSource",
  "aporiaPinned",
  "aporiaSupersededBy",
  "aporiaSkillContext",
  "aporiaWorkspaceContext",
  "workspaceMentionOriginalContent",
  "skillOriginalContent",
  "restoreMode",
  "restoredFiles",
  "restoredCheckpoints",
]);

const ALLOWED_ATTACHMENT_FIELDS = Object.freeze([
  "id",
  "kind",
  "name",
  "type",
  "size",
  "format",
  "pageCount",
  "truncated",
  "requiresOcr",
  "hash",
  "dataUrl",
  "content",
  "path",
]);

function projectAttachment(attachment) {
  if (!attachment || typeof attachment !== "object") return attachment;
  const projected = {};
  for (const field of ALLOWED_ATTACHMENT_FIELDS) {
    if (attachment[field] !== undefined) projected[field] = attachment[field];
  }
  return projected;
}

/**
 * Project renderer task messages into a lightweight IPC payload for the main-process
 * Harness without mutating the original UI task messages. Strips UI-only heavy fields
 * (witness, route, steps, changes, anchor, subagents, sandbox, tools, loopMetrics, etc.)
 * while preserving all conversation, attachment, steering, brief, rolling-context,
 * skill-activation, and continuation semantics.
 */
export function projectMessagesForHarnessIpc(messages) {
  if (!Array.isArray(messages)) return [];
  return messages.map((message) => {
    if (!message || typeof message !== "object") return message;
    const projected = {};
    for (const field of ALLOWED_MESSAGE_FIELDS) {
      if (message[field] !== undefined) projected[field] = message[field];
    }
    if (Array.isArray(message.attachments) && message.attachments.length > 0) {
      projected.attachments = message.attachments.map(projectAttachment);
    }
    return projected;
  });
}
