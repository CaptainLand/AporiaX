const PRESERVED_STATUSES = new Set(["failed", "partial", "blocked", "needs_input"]);

export function normalizeRecoverableStatus(status) {
  return PRESERVED_STATUSES.has(status) ? status : "interrupted";
}

export function recoverableFallbackContent(status, tr) {
  const normalized = normalizeRecoverableStatus(status);
  if (normalized === "failed") {
    return tr(
      "这一轮上次执行失败。运行日志和工作区状态已保留，你可以查看详情或从当前检查点继续。",
      "The previous attempt failed. Its run journal and workspace state were preserved, so you can inspect the details or continue from the checkpoint.",
    );
  }
  if (normalized === "partial") {
    return tr(
      "这一轮上次仅完成了部分工作。已完成的操作和检查点已保留，可以从断点继续完成剩余步骤。",
      "The previous attempt completed part of the work. Completed operations and checkpoints were preserved so you can continue the remaining steps.",
    );
  }
  if (normalized === "blocked") {
    return tr(
      "这一轮上次在执行过程中受阻暂停。运行日志和检查点已保留，排查后可以从检查点继续。",
      "The previous attempt was blocked during execution. Its run journal and checkpoint were preserved so you can continue once resolved.",
    );
  }
  if (normalized === "needs_input") {
    return tr(
      "这一轮正在等待你的回复或确认。请补充所需信息后继续任务。",
      "This turn is waiting for your input or confirmation. Provide the requested details to continue.",
    );
  }
  return tr(
    "AporiaX 上次退出时这项任务仍在执行。运行日志和工作区修改已保留，可以从当前检查点恢复。",
    "This task was still running when AporiaX last closed. Its run journal and workspace changes were preserved, so it can resume from the current checkpoint.",
  );
}

function recordTimestamp(record) {
  const raw = record?.completedAt || record?.updatedAt || record?.startedAt || "";
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function selectLatestRecordsByAssistant(records) {
  const active = (Array.isArray(records) ? records : []).filter(
    (record) => record?.taskId && record?.assistantId && !record?.resumedByRunId,
  );
  const byKey = new Map();
  for (const record of active) {
    const key = `${record.taskId}::${record.assistantId}`;
    const existing = byKey.get(key);
    if (!existing || recordTimestamp(record) >= recordTimestamp(existing)) {
      byKey.set(key, record);
    }
  }
  return [...byKey.values()];
}

export function mergeRecoverableRunsWithSummary(tasks, records, tr) {
  const selected = selectLatestRecordsByAssistant(records);
  if (!selected.length) {
    return { tasks, mergedTaskCount: 0, mergedTurnCount: 0, statusCounts: {} };
  }
  const byTask = new Map();
  for (const record of selected) {
    const bucket = byTask.get(record.taskId) || [];
    bucket.push(record);
    byTask.set(record.taskId, bucket);
  }

  const mergedTaskIds = new Set();
  const statusCounts = {};
  let mergedTurnCount = 0;

  const nextTasks = (Array.isArray(tasks) ? tasks : []).map((task) => {
    const recoverable = byTask.get(task.id) || [];
    if (!recoverable.length) return task;
    let messages = [...(task.messages || [])];
    for (const record of recoverable) {
      const previous = messages.find(message => message.id === record.assistantId);
      if (previous?.anchorRestoredAt || previous?.supersededByRetryId) continue;
      mergedTaskIds.add(task.id);
      mergedTurnCount += 1;
      const status = normalizeRecoverableStatus(record.status);
      statusCounts[status] = (statusCounts[status] || 0) + 1;
      const recovery = {
        runId: record.runId,
        startedAt: record.startedAt || null,
        workspacePath: record.workspacePath || task.workspacePath,
      };
      const existingIndex = messages.findIndex(
        (message) => message.id === record.assistantId,
      );
      const recordText =
        typeof record.resultContent === "string" && record.resultContent.trim()
          ? record.resultContent
          : typeof record.content === "string" && record.content.trim()
            ? record.content
            : "";
      const fallbackContent = recoverableFallbackContent(status, tr);
      if (existingIndex >= 0) {
        const existing = messages[existingIndex];
        const existingText =
          typeof existing.content === "string" && existing.content.trim()
            ? existing.content
            : "";
        messages[existingIndex] = {
          ...existing,
          runId: record.runId || existing.runId,
          status,
          error: status === "failed" || Boolean(existing.error),
          content: existingText || recordText || fallbackContent,
          prompt: existing.prompt || record.prompt,
          sourceUserId: existing.sourceUserId || record.sourceUserId,
          recoverable: recovery,
          clarifications: record.clarifications?.length
            ? record.clarifications
            : existing.clarifications,
        };
        continue;
      }
      messages.push({
        id: record.assistantId,
        runId: record.runId,
        role: "assistant",
        status,
        error: status === "failed",
        content: recordText || fallbackContent,
        prompt: record.prompt || "",
        sourceUserId: record.sourceUserId || "",
        route: [],
        steps: [],
        changes: [],
        recoverable: recovery,
        clarifications: record.clarifications || [],
        createdAt: record.startedAt || new Date().toISOString(),
      });
    }
    return mergedTaskIds.has(task.id) ? { ...task, messages } : task;
  });

  return {
    tasks: nextTasks,
    mergedTaskCount: mergedTaskIds.size,
    mergedTurnCount,
    statusCounts,
  };
}

export function formatRecoverableNotice(summary, tr) {
  const count = summary?.mergedTaskCount || 0;
  if (!count) return "";
  const counts = summary?.statusCounts || {};
  const entries = Object.entries(counts).filter(([, n]) => n > 0);
  if (entries.length === 1 && entries[0][0] === "interrupted") {
    return tr(
      "已恢复 {count} 个中断任务的检查点",
      "Recovered checkpoints for {count} interrupted task(s)",
      { count },
    );
  }
  const labels = {
    interrupted: (n) => tr("{n} 个中断", "{n} interrupted", { n }),
    failed: (n) => tr("{n} 个失败", "{n} failed", { n }),
    partial: (n) => tr("{n} 个部分完成", "{n} partial", { n }),
    blocked: (n) => tr("{n} 个受阻", "{n} blocked", { n }),
    needs_input: (n) => tr("{n} 个等待输入", "{n} awaiting input", { n }),
  };
  const order = ["interrupted", "failed", "partial", "blocked", "needs_input"];
  const detail = order
    .filter((key) => counts[key] > 0)
    .map((key) => labels[key](counts[key]))
    .join(tr("、", ", "));
  return tr(
    "已恢复 {count} 个未完成任务的检查点（{detail}）",
    "Recovered checkpoints for {count} unfinished task(s) ({detail})",
    { count, detail },
  );
}
