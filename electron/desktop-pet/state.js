import { hasDeliveredReply } from "../../shared/reply-delivery.js";

export function petOutcome(result) {
  if (result?.status === "completed") return "complete";
  if (hasDeliveredReply(result)) return "partial";
  if (["interrupted", "blocked", "failed", "partial", "needs_input"].includes(result?.status)) return "stopped";
  return null;
}

const target = (run, lookup, detail) => {
  const meta = lookup(run.runId);
  return {
    runId: run.runId,
    taskId: run.taskId,
    assistantId: meta?.assistantId || "",
    title: typeof meta?.taskTitle === "string" ? meta.taskTitle.replace(/\s+/g, " ").trim().slice(0, 72) : "",
    ...detail,
  };
};

export function petTarget(run, lookup, kind) {
  return target(run, lookup, { kind, key: `result:${run.runId}` });
}

export function petSnapshot({ runs, approvals, outcomes, owner, lookup, celebration }) {
  const local = runs.filter(run => owner && run.clientId === owner && run.taskId);
  const indexed = new Map(local.map(run => [run.runId, run]));
  const awaiting = [];
  for (const approval of approvals) {
    const run = indexed.get(approval.runId);
    if (run && approval.approvalId) awaiting.push(target(run, lookup, {
      kind: "approval", key: `approval:${approval.approvalId}`, approvalId: approval.approvalId,
    }));
  }
  for (const run of local) for (const question of run.clarifications || []) {
    if (question.status === "pending" && question.id) awaiting.push(target(run, lookup, {
      kind: "clarification", key: `question:${question.id}`, clarificationId: question.id,
    }));
  }
  const activeTasks = new Set(local.map(run => run.taskId));
  const results = outcomes.filter(result => !activeTasks.has(result.taskId) || indexed.has(result.runId));
  const busy = local.filter(run => !run.paused && !results.some(result => result.runId === run.runId));
  const paused = local.filter(run => run.paused && !results.some(result => result.runId === run.runId));
  const state = awaiting.length ? "attention"
    : results.some(result => result.runId === celebration) ? "complete"
    : results.some(result => result.kind === "stopped" || result.kind === "partial") ? "stopped"
    : busy.length ? "working" : paused.length ? "rest" : "idle";
  const primary = (busy[0] || paused[0]);
  const targets = [...awaiting, ...results];
  // While there is something to read, prioritize it over opening an unrelated active task.
  if (!targets.length && primary) targets.push(target(primary, lookup, {
    kind: primary.paused ? "rest" : "working", key: `run:${primary.runId}`,
  }));
  return { state, pending: awaiting.length, unread: results.length, targets,
    progressRunId: primary?.runId || "", activeCount: new Set([...busy, ...paused].map(run => run.taskId)).size };
}

export function placePet(area, bounds, margin = 16) {
  const x = bounds.x ?? area.x + area.width - bounds.width - margin;
  const y = bounds.y ?? area.y + area.height - bounds.height - margin;
  return {
    ...bounds,
    x: Math.max(area.x, Math.min(x, area.x + area.width - bounds.width)),
    y: Math.max(area.y, Math.min(y, area.y + area.height - bounds.height)),
  };
}

export function placePetChat(area, anchor, { expanded = false, detachedAt } = {}) {
  const width = Math.max(1, Math.min(320, area.width, expanded ? Math.floor(area.height / 2) : area.width));
  const height = expanded ? width * 2 : Math.min(54, area.height);
  const at = ({ x, y }) => placePet(area, { x, y, width, height });
  if (detachedAt) return at(detachedAt);
  const fits = point => point.x >= area.x && point.y >= area.y &&
    point.x + width <= area.x + area.width && point.y + height <= area.y + area.height;
  const overlaps = point => point.x < anchor.x + anchor.width && point.x + width > anchor.x &&
    point.y < anchor.y + anchor.height && point.y + height > anchor.y;
  const gap = 10;
  const y = expanded ? anchor.y + anchor.height - height : anchor.y + 5;
  const right = at({ x: anchor.x + anchor.width + gap, y });
  const left = at({ x: anchor.x - width - gap, y });
  const above = at({ x: anchor.x + Math.round((anchor.width - width) / 2), y: anchor.y - height - gap });
  const below = at({ x: above.x, y: anchor.y + anchor.height + gap });
  return [right, left, above, below].find(frame => fits(frame) && !overlaps(frame)) || above;
}

export const PET_DOCK_PULL = 18;

export function petDockSide(area, bounds, threshold = 12) {
  const left = bounds.x - area.x;
  const right = area.x + area.width - bounds.x - bounds.width;
  if (Math.min(left, right) > threshold) return null;
  return left <= right ? "left" : "right";
}

export function petAtSide(area, bounds, side, inset = 0) {
  const x = side === "left" ? area.x + inset : area.x + area.width - bounds.width - inset;
  return placePet(area, { ...bounds, x });
}

export function petDockFrame(area, bounds, side) {
  const width = Math.min(14, area.width);
  const height = Math.min(56, area.height);
  return petAtSide(area, { width, height, y: bounds.y + Math.round((bounds.height - height) / 2) }, side);
}

export function petDragDelta(side, dx) {
  return side === "left" ? dx : -dx;
}

export function petMessage(value) {
  return typeof value === "string" ? value.trim() : "";
}

export const petLabels = {
  idle: ["AporiaX · 待机", "AporiaX · Idle"],
  working: ["任务执行中", "Task in progress"],
  attention: ["有事项需要你处理", "Needs your attention"],
  approval: ["等待审批", "Awaiting approval"],
  clarification: ["等待补充信息", "Awaiting your input"],
  complete: ["任务已完成", "Task completed"],
  partial: ["已有结果，任务未全部完成", "Result available; task incomplete"],
  stopped: ["任务未完成", "Task did not complete"],
  rest: ["任务已暂停", "Task paused"],
  open: ["打开 AporiaX", "Open AporiaX"],
  send: ["聊天…", "Chat…"],
  close: ["关闭桌宠", "Turn off the desktop companion"],
};
