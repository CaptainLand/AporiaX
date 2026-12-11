import { petContextText } from "../../shared/desktop-pet-task-context.js";

const active = new Set(["running", "waiting"]);
const toolLabels = new Map([
  ["list_directory", ["正在浏览工作区", "Browsing the workspace"]],
  ["read_file", ["正在读取文件", "Reading files"]],
  ["read_external_file", ["正在读取文件", "Reading files"]],
  ["find_files", ["正在查找文件", "Finding files"]],
  ["search_text", ["正在定位相关内容", "Locating relevant content"]],
  ["write_file", ["正在写入文件", "Writing files"]],
  ["apply_patch", ["正在修改代码", "Editing code"]],
  ["inspect_office_file", ["正在检查文档", "Inspecting a document"]],
  ["create_word_document", ["正在制作文档", "Creating a document"]],
  ["create_presentation", ["正在制作演示文稿", "Creating a presentation"]],
  ["create_spreadsheet", ["正在制作表格", "Creating a spreadsheet"]],
  ["run_command", ["正在运行命令", "Running a command"]],
  ["verify_project", ["正在验证项目", "Verifying the project"]],
  ["browser_open", ["正在打开页面", "Opening a page"]],
  ["browser_snapshot", ["正在检查页面", "Checking a page"]],
  ["browser_screenshot", ["正在截取页面", "Capturing a page"]],
  ["present_to_user", ["正在整理交付", "Preparing the result"]],
  ["collect_subagents", ["正在收集子任务结果", "Collecting subtask results"]],
  ["delegate_subagent", ["正在分派子任务", "Delegating a subtask"]],
]);

const labels = {
  preparing: ["正在准备任务", "Preparing the task"],
  working: ["任务执行中", "Task in progress"],
  validation: ["正在运行验证", "Running verification"],
  tool: ["正在执行工具", "Running a tool"],
  queue: ["正在等待 Cloud 模型槽位", "Waiting for a Cloud model slot"],
  waiting: ["正在等待模型返回", "Waiting for the model"],
  receiving: ["正在接收模型输出", "Receiving model output"],
  text: ["正在输出回复", "Writing the reply"],
  "tool-arguments": ["正在准备下一步", "Preparing the next action"],
  recovery: ["正在检查模型连接", "Checking the model connection"],
  recoveryWaiting: ["正在等待模型数据恢复", "Waiting for model data to resume"],
  checking: ["正在复核修改", "Reviewing the changes"],
  agent: ["子任务执行中", "Subtask in progress"],
};

export function summarizePetWitness(witness) {
  const record = witness?.current;
  const plan = Array.isArray(witness?.plan?.steps) ? witness.plan.steps : [];
  let action = witness?.phase === "preparing" ? "preparing" : witness?.phase === "self-check" ? "checking" : "working";
  let tool = "";
  let startedAt = null;
  if (active.has(record?.status) && !record.completedAt) {
    if (record.modelRecovery) action = record.modelRecovery.state === "checking" ? "recovery" : "recoveryWaiting";
    else if (record.kind === "queue") action = "queue";
    else if (record.kind === "tool") {
      action = record.tool === "run_command" && record.phase === "self-check" ? "validation" : "tool";
      tool = toolLabels.has(record.tool) ? record.tool : "";
    } else if (record.kind === "thinking" || record.modelProgress) {
      const phase = record.modelProgress?.stage;
      action = ["receiving", "text", "tool-arguments"].includes(phase) ? phase : "waiting";
    } else if (record.kind === "agent") {
      action = "agent";
    }
    const timestamp = Date.parse(record.startedAt || "");
    // The Witness start time is exact for a model wait, queue or action.
    // Don't suggest we know when a later response or recovery phase began.
    if (["waiting", "queue", "tool", "validation"].includes(action) && Number.isFinite(timestamp)) startedAt = timestamp;
  }
  const step = plan.find(item => item?.status === "in_progress") || plan.find(item => item?.status === "blocked");
  return { action, tool, startedAt, total: plan.length, done: plan.filter(step => step?.status === "completed").length,
    step: petContextText(step?.title, 160) };
}

export function petProgressView({ state, pending, unread, activeCount }, progress, language) {
  const en = language === "en";
  if (state === "attention") {
    return { text: en ? `${pending} item(s) need your attention` : `有 ${pending} 件事需要你处理`, language };
  }
  if (state !== "working" && state !== "rest") {
    return unread ? { text: en ? `${unread} new result(s)` : `有 ${unread} 项新结果`, language } : null;
  }
  const label = (state === "rest" ? ["任务已暂停", "Task paused"]
    : progress?.action === "tool" && progress.tool ? toolLabels.get(progress.tool)
    : labels[progress?.action] || labels.working)[en ? 1 : 0];
  const plan = progress?.total > 0
    ? (en ? `${progress.done}/${progress.total} steps done` : `已完成 ${progress.done}/${progress.total} 步`) : "";
  const count = activeCount > 1 ? (en ? `${activeCount} active tasks` : `${activeCount} 个任务`) : "";
  return { text: [count, label, plan].filter(Boolean).join(" · "),
    startedAt: state === "working" ? progress?.startedAt ?? null : null, language };
}

export function placePetProgress(anchor, area) {
  const width = Math.min(330, area.width);
  const height = Math.min(34, area.height);
  const right = anchor.x + anchor.width + 8;
  const left = anchor.x - width - 8;
  const x = right + width <= area.x + area.width ? right : left;
  return {
    width, height,
    x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(anchor.y + Math.round((anchor.height - height) / 2), area.y + area.height - height)),
  };
}


