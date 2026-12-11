import { APPROVE_ALL_MODE } from "../../shared/approval-modes.js";

export function taskApprovalOptions(tr) {
  return [
    { value: APPROVE_ALL_MODE, label: tr("一律通过", "Always allow") },
    { value: "full-auto", label: tr("自动执行", "Automatic") },
    { value: "smart-auto", label: tr("智能确认", "Smart") },
    { value: "manual", label: tr("逐次确认", "Each time") },
  ];
}

export function taskApprovalHelp(mode, tr) {
  if (mode === APPROVE_ALL_MODE) return tr("一次授权当前任务。除黑名单中的高危破坏或远程发布命令外，其余命令直接放行，无需逐次确认。", "Authorize this task once. Commands run automatically except blacklisted destructive or remote-publishing commands.");
  if (mode === "smart-auto") return tr("已识别的低风险操作自动执行，其他操作请求确认。", "Recognized low-risk actions run automatically; other actions request confirmation.");
  if (mode === "manual") return tr("需要审批的操作逐次请求确认。", "Actions requiring approval request confirmation each time.");
  return tr("常规操作自动执行；需额外授权时询问。", "Ordinary actions run automatically; protected actions prompt for approval.");
}
