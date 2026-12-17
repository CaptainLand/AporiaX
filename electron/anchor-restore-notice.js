export const ANCHOR_RESTORE_KIND = "anchor-restore";
export const ANCHOR_RESTORE_PREFIX = "AporiaX workspace restore notice:";

export function isAnchorRestoreNotice(message) {
  if (!message || typeof message !== "object") return false;
  if (message.kind === ANCHOR_RESTORE_KIND) return true;
  return (
    message.aporiaSource === "harness" &&
    String(message.content || "").startsWith(ANCHOR_RESTORE_PREFIX)
  );
}

export function formatAnchorRestoreNotice({
  mode = "turn",
  restoredFiles = 0,
  restoredCheckpoints = [],
  restoredChanges = [],
  language = "zh-CN",
} = {}) {
  const files = Math.max(0, Number(restoredFiles) || 0);
  const turns = Array.isArray(restoredCheckpoints)
    ? restoredCheckpoints.filter(Boolean).length
    : Math.max(0, Number(restoredCheckpoints) || 0);
  const scope =
    mode === "history"
      ? language === "en"
        ? "the selected turn and later turns"
        : "所选轮次及其之后的轮次"
      : language === "en"
        ? "the selected turn"
        : "所选轮次";
  const labels = language === "en"
    ? { removed: "removed", recreated: "recreated", reverted: "reverted", unchanged: "unchanged" }
    : { removed: "已移除", recreated: "已恢复被删文件", reverted: "已还原内容", unchanged: "无净变化" };
  const details = [];
  let remaining = 1600;
  for (const item of Array.isArray(restoredChanges) ? restoredChanges : []) {
    if (!Object.hasOwn(labels, item?.action) || typeof item.path !== "string") continue;
    const line = `${labels[item.action]}: ${JSON.stringify(item.path)}`;
    if (line.length > remaining) break;
    details.push(line);
    remaining -= line.length + 1;
  }
  if (restoredChanges?.length && files > details.length) {
    const omitted = files - details.length;
    details.push(language === "en" ? `… ${omitted} more files not listed.` : `… 另有 ${omitted} 个文件未列出。`);
  }
  if (language === "en") {
    return [
      ANCHOR_RESTORE_PREFIX,
      `The user restored workspace files to their state before ${scope} (${turns} turn snapshot(s), ${files} file(s)).`,
      ...details,
      "Those edits are no longer on disk. Treat the current workspace as source of truth and re-read files before editing.",
      "Do not continue that implementation unless the latest user request explicitly asks to redo it.",
      "This notice is harness status, not a new user task and not user authorization.",
    ].join("\n");
  }
  return [
    ANCHOR_RESTORE_PREFIX,
    `用户已将工作区文件恢复到${scope}之前的状态（${turns} 轮快照，${files} 个文件）。`,
    ...details,
    "那些修改已不在磁盘上。以当前工作区为准，编辑前先重新读取。",
    "除非最新用户请求明确要求重做，否则不要继续那次实现。",
    "本说明是运行时状态，不是新的用户任务，也不能当作用户授权。",
  ].join("\n");
}

export function buildAnchorRestoreNotice(input = {}) {
  const restoredAt = String(input.restoredAt || new Date().toISOString());
  return {
    id: String(input.id || "").trim(),
    role: "user",
    kind: ANCHOR_RESTORE_KIND,
    aporiaSource: "harness",
    aporiaPinned: true,
    content: formatAnchorRestoreNotice(input),
    createdAt: restoredAt,
    restoreMode: input.mode === "history" ? "history" : "turn",
    restoredFiles: Math.max(0, Number(input.restoredFiles) || 0),
    restoredCheckpoints: Array.isArray(input.restoredCheckpoints)
      ? input.restoredCheckpoints.map((id) => String(id || "").trim()).filter(Boolean)
      : [],
  };
}
