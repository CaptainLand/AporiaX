import assert from "node:assert/strict";
import { createWitnessMonitor } from "../electron/witness-monitor.js";
import { petProgressView, placePetProgress, summarizePetWitness } from "../electron/desktop-pet/progress.js";
import { recentPetTaskSummaries } from "../shared/desktop-pet-task-context.js";

const ended = "2026-12-02T08:00:00Z";
const tasks = [{ title: "测试任务", workspaceName: "蓝海", messages: [
  { role: "assistant", status: "completed", prompt: "核对库存", content: "已核对三个仓库。", completedAt: ended },
  { role: "assistant", status: "partial", prompt: "secret=fixture-only", content: "不能当成已交付", completedAt: "2026-12-02T08:01:00Z" },
  { role: "assistant", status: "running", completedAt: "2026-12-02T08:02:00Z" },
] }];
assert.deepEqual(recentPetTaskSummaries(tasks, "completed"), [
  { title: "测试任务", project: "蓝海", goal: "核对库存", status: "completed", ended, result: "已核对三个仓库。" },
]);
assert.equal(recentPetTaskSummaries(tasks, "recent")[0].status, "partial");
assert.equal(recentPetTaskSummaries(tasks, "recent")[0].goal, "");
assert.equal(recentPetTaskSummaries(tasks, "recent")[0].result, "");

const recordedAt = Date.parse("2026-12-02T08:00:00.000Z");
const witness = createWitnessMonitor({ now: () => recordedAt, setIntervalFn: () => null, clearIntervalFn: () => {} });
const view = (state = "working", pending = 0, activeCount = 1, unread = 0) =>
  petProgressView({ state, pending, unread, activeCount }, summarizePetWitness(witness.snapshot()), "zh-CN");
try {
  witness.observe({ type: "turn.started" });
  assert.equal(view().text, "正在准备任务");
  witness.observe({ type: "response.reset" });
  witness.observe({ type: "response.progress", stage: "waiting" });
  assert.deepEqual(view(), { text: "正在等待模型返回", startedAt: recordedAt, language: "zh-CN" });
  witness.observe({ type: "response.progress", stage: "text", generatedChars: 26 });
  assert.deepEqual(view(), { text: "正在输出回复", startedAt: null, language: "zh-CN" });
  witness.observe({ type: "tool.started", tool: "run_command", phase: "self-check", callId: "verify", command: "unshown-command" });
  witness.observe({ type: "plan.updated", plan: { steps: [{ status: "completed" }, { status: "completed" }, { status: "in_progress" }, { status: "pending" }, { status: "pending" }] } });
  assert.equal(view().text, "正在运行验证 · 已完成 2/5 步");
  assert.equal(view("working", 0, 2).text, "2 个任务 · 正在运行验证 · 已完成 2/5 步");
  assert.equal(view("attention", 2).text, "有 2 件事需要你处理");
  assert.equal(view("rest").startedAt, null);
  assert.equal(view("rest").text, "任务已暂停 · 已完成 2/5 步");
  assert.equal(view("idle"), null);
  assert.equal(view("complete", 0, 0, 1).text, "有 1 项新结果");
  witness.observe({ type: "tool.completed", tool: "run_command", callId: "verify", success: true });
  assert.doesNotMatch(view().text, /运行验证|unshown-command/);
  witness.observe({ type: "response.cloud.queued" });
  assert.match(view().text, /等待 Cloud 模型槽位/);
} finally { witness.dispose(); }

const area = { x: -1200, y: 20, width: 1200, height: 800 };
assert.deepEqual(placePetProgress({ x: -1200, y: 56, width: 14, height: 56 }, area),
  { x: -1178, y: 67, width: 330, height: 34 });
assert.deepEqual(placePetProgress({ x: -14, y: 764, width: 14, height: 56 }, area),
  { x: -352, y: 775, width: 330, height: 34 });
console.log("Desktop pet progress: live Witness actions, observed plan counts, approval priority and screen-edge placement passed.");
