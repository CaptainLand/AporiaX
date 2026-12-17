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
  if (mode === APPROVE_ALL_MODE) return tr("范围内自动执行，受保护操作跳过。切换档位可取消新任务默认通过。", "Run in scope and skip protected actions. Switch modes to clear the new-task default.");
  if (mode === "smart-auto") return tr("已识别的低风险操作自动执行，其他操作请求确认。", "Recognized low-risk actions run automatically; other actions request confirmation.");
  if (mode === "manual") return tr("需要审批的操作逐次请求确认。", "Actions requiring approval request confirmation each time.");
  return tr("常规操作自动执行；需额外授权时询问。", "Ordinary actions run automatically; protected actions prompt for approval.");
}
