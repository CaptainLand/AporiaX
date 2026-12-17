const TOOL_PRESENTATION = {
  install_workspace_skill: ['forge', '安装个人技能', 'Install personal Skill', '等待确认后安装技能', 'Installing an approved Skill', 'file'],
  verify_numeric_data: ['lens', '核对数值', 'Check numerical data', '正在重新计算并核对', 'Recomputing numerical data', 'file-read'],
  delegate_subagent: ["lens", "委派子 Agent", "Delegate subagent", "正在委派子 Agent", "Delegating to a subagent", "agent"],
  collect_subagents: ["lens", "收集子 Agent 结果", "Collect subagent results", "正在收集子 Agent 结果", "Collecting subagent results", "agent"],
  remember_project_fact: ["route", "提交项目理解候选", "Propose Project Understanding", "正在提交项目理解候选", "Proposing Project Understanding", "memory"],
  update_plan: ["route", "更新执行计划", "Update execution plan", "正在更新执行计划", "Updating execution plan", "route"],
  list_directory: ["lens", "浏览工作区", "Browse workspace", "正在浏览工作区", "Browsing workspace", "folder"],
  read_file: ["lens", "读取文件", "Read file", "正在读取文件", "Reading file", "file-read"],
  read_delegation_context: ["lens", "读取历史消息", "Read message history", "正在读取历史消息", "Reading message history", "file-read"],
  read_external_file: ["lens", "读取外部文件", "Read external file", "等待批准后读取工作区外文件", "Waiting for approval to read an external file", "file-read"],
  search_text: ["lens", "定位相关内容", "Locate relevant content", "正在搜索代码", "Searching code", "search"],
  find_files: ['lens', '查找文件', 'Find files', '正在查找文件', 'Finding files', 'search'],
  web_search: ['lens', '联网搜索', 'Search the web', '正在检索网络来源', 'Searching web sources', 'search'],
  web_fetch: ['lens', '读取网页', 'Read web page', '正在读取网页正文', 'Reading web page text', 'browser-read'],
  git_status: ["lens", "检查 Git 状态", "Inspect Git status", "正在检查 Git 状态", "Inspecting Git status", "git"],
  git_diff: ["lens", "检查代码差异", "Inspect code diff", "正在读取代码差异", "Reading code diff", "git"],
  write_file: ["forge", "写入文件", "Write file", "正在修改文件", "Writing file", "file-write"],
  apply_patch: ["forge", "修改代码", "Patch code", "正在精确修改代码", "Applying a precise code patch", "patch"],
  delete_file: ['forge', '删除文件', 'Delete file', '正在删除文件', 'Deleting file', 'file'],
  create_word_document: ["forge", "创建 Word 文档", "Create Word document", "正在生成 Word 文档", "Creating Word document", "document"],
  create_presentation: ["forge", "创建演示文稿", "Create presentation", "正在生成 PowerPoint", "Creating PowerPoint presentation", "presentation"],
  create_spreadsheet: ["forge", "创建电子表格", "Create spreadsheet", "正在生成 Excel 工作簿", "Creating Excel workbook", "spreadsheet"],
  inspect_office_file: ["trial", "检查 Office 文件", "Inspect Office file", "正在检查 Office 工件", "Inspecting Office artifact", "document-check"],
  run_command: ["trial", "运行验证命令", "Run verification command", "正在运行命令", "Running command", "terminal"],
  verify_project: ["trial", "运行自主检查", "Run self-check", "正在检查实现", "Checking implementation", "terminal"],
  start_process: ["trial", "启动常驻进程", "Start persistent process", "正在启动任务终端进程", "Starting a managed task process", "terminal"],
  read_process: ["trial", "读取进程输出", "Read process output", "正在读取终端输出", "Reading terminal output", "terminal"],
  write_stdin: ["trial", "写入进程输入", "Write process input", "正在向终端发送输入", "Writing to process stdin", "terminal"],
  kill_process: ["trial", "停止常驻进程", "Stop persistent process", "正在停止任务终端进程", "Stopping a managed task process", "terminal"],
  present_to_user: ["deliver", "在侧栏展示", "Present in workbench", "正在把结果展示到侧栏", "Presenting the result in the side workbench", "document"],
  browser_open: ["lens", "打开浏览器页面", "Open browser page", "正在打开浏览器页面", "Opening browser page", "browser"],
  browser_snapshot: ["lens", "观察页面结构", "Inspect page structure", "正在观察页面结构", "Inspecting page structure", "browser-read"],
  browser_console: ["trial", "检查浏览器控制台", "Inspect browser console", "正在检查浏览器控制台", "Inspecting browser console", "browser-check"],
  browser_network: ["trial", "检查网络请求", "Inspect browser network", "正在检查网络请求", "Inspecting browser network", "network"],
  browser_screenshot: ["trial", "保存页面快照", "Capture page screenshot", "正在保存页面快照", "Capturing page screenshot", "camera"],
  browser_test_sequence: ["trial", "验证本地预览", "Verify local preview", "正在依次检查预览控件", "Testing preview controls in order", "browser"],
  browser_click: ["forge", "点击页面元素", "Click page element", "正在点击页面元素", "Clicking page element", "pointer"],
  browser_fill: ["forge", "填写页面内容", "Fill page input", "正在填写页面内容", "Filling page input", "keyboard"],
  browser_select: ['forge', '选择页面选项', 'Select page option', '正在选择页面选项', 'Selecting page option', 'pointer'],
  browser_upload: ['forge', '上传文件到网页', 'Upload files to page', '正在上传文件', 'Uploading files', 'browser'],
  browser_press: ["forge", "发送键盘操作", "Send keyboard input", "正在发送键盘操作", "Sending keyboard input", "keyboard"],
  browser_close: ["route", "关闭浏览器会话", "Close browser session", "正在关闭浏览器会话", "Closing browser session", "browser"],
  request_self_check: ["trial", "请求独立自检", "Request independent review", "正在启动自适应自检", "Starting adaptive self-check", "verify"],
  complete_self_check: ["trial", "提交自检结果", "Submit self-check result", "正在提交自检报告", "Submitting self-check report", "verify"],
};

function normalize(value, max = 240) {
  return String(value || "").trim().slice(0, max);
}

export function stageForCapability({ risk = "none", source = "runtime" } = {}) {
  if (risk === "read") return "lens";
  if (risk === "write") return "forge";
  if (risk === "execute") return "trial";
  if (source === "mcp" && risk === "control") return "forge";
  return "route";
}

export function defaultCapabilityPresentation({
  name = "",
  title = "",
  source = "runtime",
  risk = "none",
} = {}) {
  const known = TOOL_PRESENTATION[name];
  if (known) {
    return {
      stage: known[0],
      titleZh: known[1],
      titleEn: known[2],
      activityZh: known[3],
      activityEn: known[4],
      iconKey: known[5],
    };
  }
  const display = normalize(title || name || "Capability", 180);
  const sourceLabel = source === "mcp" ? "MCP" : source === "plugin" ? "Plugin" : "AporiaX";
  return {
    stage: stageForCapability({ risk, source }),
    titleZh: display,
    titleEn: display,
    activityZh: source === "mcp" ? `正在调用 MCP · ${display}` : `正在执行 ${display}`,
    activityEn: source === "mcp" ? `Calling MCP · ${display}` : `Running ${display}`,
    iconKey: source === "mcp" ? "mcp" : source === "plugin" ? "plugin" : sourceLabel.toLowerCase(),
  };
}

export function normalizeCapabilityPresentation(input, fallback = {}) {
  const base = defaultCapabilityPresentation(fallback);
  const stage = normalize(input?.stage || base.stage, 32).toLowerCase();
  return Object.freeze({
    stage: ["lens", "route", "forge", "trial", "deliver"].includes(stage) ? stage : base.stage,
    titleZh: normalize(input?.titleZh || base.titleZh, 180),
    titleEn: normalize(input?.titleEn || base.titleEn, 180),
    activityZh: normalize(input?.activityZh || base.activityZh, 240),
    activityEn: normalize(input?.activityEn || base.activityEn, 240),
    iconKey: normalize(input?.iconKey || base.iconKey, 80),
  });
}

export function publicToolCapability(capability, phase = "work") {
  if (!capability) return null;
  const presentation = normalizeCapabilityPresentation(capability.presentation, capability);
  return Object.freeze({
    id: capability.id,
    kind: capability.kind,
    source: capability.source,
    name: capability.name,
    title: capability.title,
    risk: capability.risk,
    serverId: capability.serverId || null,
    plugin: capability.plugin || null,
    stage:
      phase === "self-check" && presentation.stage !== "forge"
        ? "trial"
        : presentation.stage,
    titleZh: presentation.titleZh,
    titleEn: presentation.titleEn,
    activityZh: presentation.activityZh,
    activityEn: presentation.activityEn,
    iconKey: presentation.iconKey,
  });
}
