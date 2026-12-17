const secret = /(?:\bsk-[\w-]{12,}|\bgh[pousr]_[\w-]{16,}|\bbearer\s+[\w.-]{10,}|(?:api[_ -]?key|password|secret|access[_-]?token)\s*["']?\s*[=:]|private key-----)/i;

// This is a small projection for the desktop chat, not a copy of the run log.
export function petContextText(value, max = 400) {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/gu, " ").trim();
  if (secret.test(text)) return "";
  return text.length > max ? text.slice(0, max).trimEnd() + "…" : text;
}

export function petDialogueText(value) {
  return secret.test(value) ? value.replace(/[^\r\n]+/g, line => secret.test(line) ? "[redacted]" : line) : value;
}

export const PET_TERMINAL_STATUSES = Object.freeze(["completed", "partial", "interrupted", "failed", "blocked", "cancelled", "needs_input", "stopped"]);
const terminal = new Set(PET_TERMINAL_STATUSES);
export function recentPetTaskSummaries(tasks, scope) {
  const candidates = [];
  for (const task of tasks || []) {
    const messages = Array.isArray(task?.messages) ? task.messages : [];
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message?.role !== "assistant" || message.supersededByRetryId || !terminal.has(message.status) ||
          (scope === "completed" && message.status !== "completed")) continue;
      const ended = message.completedAt || message.anchor?.completedAt;
      if (!ended || !Number.isFinite(Date.parse(ended))) continue;
      candidates.push({ title: task.title, project: task.workspaceName, goal: message.prompt,
        status: message.status, ended, result: message.status === "completed" && message.replyDelivered !== false ? message.content : "" });
      break;
    }
  }
  return candidates.sort((a, b) => Date.parse(b.ended) - Date.parse(a.ended)).slice(0, 3).map(sanitizePetTaskSummary);
}

export function sanitizePetTaskSummary(item) {
  return {
    title: petContextText(item?.title, 100),
    project: petContextText(item?.project, 100),
    goal: petContextText(item?.goal),
    status: terminal.has(item?.status) ? item.status : "",
    ended: typeof item?.ended === "string" && Number.isFinite(Date.parse(item.ended)) ? item.ended : "",
    result: item?.status === "completed" ? petContextText(item.result, 320) : "",
  };
}
