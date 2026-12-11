import React, { useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { APPROVE_ALL_MODE } from "../../shared/approval-modes.js";
import { SegmentedControl } from "../components/Controls.jsx";
import { controlRequest } from "../control/control-api.js";
import { useI18n } from "../i18n";
import { taskApprovalHelp, taskApprovalOptions } from "./task-approval-copy.js";
import "./new-task-permissions.css";

function useExternalFileAccess() {
  const [status, setStatus] = useState("loading");
  useEffect(() => {
    let active = true, revision = 0;
    const refresh = async () => {
      const request = ++revision;
      let next = "unknown";
      try {
        const settings = await controlRequest("getFileAccess");
        if (!settings?.unavailable && !settings?.error && typeof settings?.enabled === "boolean") {
          next = settings.enabled ? "on" : "off";
        }
      } catch { /* A missing desktop bridge is not evidence that access is off. */ }
      if (active && request === revision) setStatus(next);
    };
    const unsubscribe = window.desktop?.control?.subscribe?.(event => {
      if (event?.type === "file-access.updated") void refresh();
    });
    void refresh();
    return () => { active = false; unsubscribe?.(); };
  }, []);
  return status;
}

export function NewTaskPermissions({ hasWorkspace, permission, approvalMode, onPermission, onApproval }) {
  const { tr } = useI18n();
  const external = useExternalFileAccess();
  const readOnly = !hasWorkspace || permission === "read-only";
  const workspaceHelp = !hasWorkspace
    ? tr("未选择工作区，此任务以只读权限创建。", "No workspace selected. This task will be created as read-only.")
    : readOnly
      ? tr("允许读取工作区文件，不允许通过文件工具创建、修改或删除文件。", "Read workspace files without creating, editing or deleting files through file tools.")
      : tr("可读取、创建和修改工作区文件，仍受保护规则和审批约束。", "Read, create and edit workspace files subject to protections and approvals.");
  const externalHelp = !hasWorkspace
    ? tr("文件工具需要先选择工作区。", "Choose a workspace to use file tools.")
    : approvalMode === APPROVE_ALL_MODE
      ? tr("此档位的文件工具不继承全局权限，工作区外的文件不会被读取或写入。", "File tools in this mode don’t inherit global access; files outside the workspace cannot be read or written.")
      : external === "on"
        ? readOnly
          ? tr("本任务可读取本机有权访问的外部文件，但不能通过文件工具写入。", "This task can read eligible external files but cannot write them through file tools.")
          : tr("本任务可访问获准的外部文件；受保护文件和额外审批规则仍然适用。", "This task can access eligible external files; file protections and separate approval rules still apply.")
        : external === "off"
          ? tr("文件工具仅限工作区。可在「设置 → 权限与审批」中调整全局权限。", "File tools stay within the workspace. Change global access under Settings → Permissions & approvals.")
          : tr("可在「设置 → 权限与审批」中查看全局权限。", "Check global access under Settings → Permissions & approvals.");
  const externalLabel = {
    on: tr("全局已开启", "Globally on"),
    off: tr("全局已关闭", "Globally off"),
    loading: tr("正在读取…", "Checking…"),
    unknown: tr("未能读取", "Unavailable"),
  }[external];
  return <>
    <section className="form-section new-task-file-access" aria-labelledby="new-task-file-heading">
      <h3 className="field-label" id="new-task-file-heading">{tr("文件权限", "File access")}</h3>
      <SegmentedControl value={readOnly ? "read-only" : "workspace-write"} ariaLabel={tr("文件权限", "File access")}
        options={[
          { value: "read-only", label: tr("只读", "Read only") },
          { value: "workspace-write", label: tr("工作区读写", "Workspace read & write"), disabled: !hasWorkspace },
        ]} onChange={onPermission} />
      <p className="field-hint">{workspaceHelp}</p>
      <div className="new-task-external-access">
        <div className="new-task-external-heading">
          <strong>{tr("工作区外文件访问", "Files outside the workspace")}</strong>
          <span className="new-task-access-status" role="status">{externalLabel}</span>
        </div>
        <p className="field-hint">{externalHelp}</p>
      </div>
    </section>
    <section className="form-section configuration-card new-task-approval" aria-labelledby="new-task-approval-heading">
      <div className="config-row approval-mode-config">
        <div className="config-copy">
          <h3 id="new-task-approval-heading" className="config-title">
            <ShieldCheck size={16} aria-hidden="true" />
            {tr("操作审批", "Action approvals")}
          </h3>
          <p>{taskApprovalHelp(approvalMode, tr)}</p>
        </div>
        <SegmentedControl value={approvalMode} ariaLabel={tr("操作审批", "Action approvals")}
          options={taskApprovalOptions(tr)} onChange={onApproval} />
      </div>
    </section>
  </>;
}
