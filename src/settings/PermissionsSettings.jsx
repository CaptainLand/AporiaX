import React, { useState } from 'react';
import { useI18n } from '../i18n';
import { taskApprovalMode } from '../state/approval-mode.js';
import { taskExecutionMode } from '../state/execution-mode.js';
import { GlobalFilePermissionsPanel } from './GlobalFilePermissionsPanel.jsx';
import { useTaskApprovalChoice } from './ApproveAllWarning.jsx';
import { taskApprovalHelp, taskApprovalOptions } from './task-approval-copy.js';
import './permissions-settings.css';

function PermissionChoices({ id, label, value, disabled, options, onChange }) {
  return <div id={id} className="permission-choices" role="group" aria-label={label}>
    {options.map(([key, name]) => <button type="button" key={key} aria-pressed={value === key} disabled={disabled} onClick={() => onChange(key)}>{name}</button>)}
  </div>;
}

export function PermissionsSettings({ task, onUpdateTask, sandboxStatus, sandboxPreparing, onPrepareSandbox }) {
  const { tr } = useI18n();
  const [error, setError] = useState('');
  const approval = taskApprovalMode(task);
  const { selectApproval, warning } = useTaskApprovalChoice(task, approval, onUpdateTask);
  const execution = taskExecutionMode(task?.executionMode);
  const approvalHelp = taskApprovalHelp(approval, tr);
  const executionHelp = execution === 'direct'
    ? tr('直接修改真实工作区，不创建临时副本。', 'Works directly in the real workspace without a temporary copy.')
    : execution === 'safe'
      ? tr('命令在临时副本运行，冲突检查后同步；后台预览不回写。仍使用本机网络和进程权限。', 'Commands run in a temporary copy and sync after conflict checks. Background previews do not sync back. Host process and network access remain available.')
      : tr('仅在 Docker 隔离环境执行，不会自动降级到本机。', 'Runs only inside Docker isolation, with no automatic host fallback.');
  const openRecovery = async () => {
    setError('');
    try {
      if (!window.desktop?.sandbox?.openRecovery) throw new Error(tr('请使用更新后的桌面端。', 'Use the updated desktop app.'));
      await window.desktop.sandbox.openRecovery();
    } catch (failure) { setError(failure.message); }
  };
  return <div className="permissions-settings">
    <header><h3>{tr('权限与审批', 'Permissions & approvals')}</h3>
      <p>{task ? tr('当前任务：{name} · 修改在下次运行生效', 'Current task: {name} · Changes apply to the next run', { name: task.title })
        : tr('打开一个任务后，可配置它的审批和执行环境。', 'Open a task to configure its approvals and execution environment.')}</p>
    </header>
    <section aria-label={tr('当前任务权限', 'Current task permissions')}>
      <div className="permission-setting-row">
        <div><strong>{tr('操作审批', 'Action approvals')}</strong><p>{task ? approvalHelp : tr('未选择任务', 'No task selected')}</p></div>
        <PermissionChoices id="permission-approval" label={tr('操作审批', 'Action approvals')} value={approval} disabled={!task} onChange={selectApproval}
          options={taskApprovalOptions(tr).map(({ value, label }) => [value, label])} />
      </div>
      <div className="permission-setting-row">
        <div><strong>{tr('执行环境', 'Execution environment')}</strong><p>{task ? executionHelp : tr('未选择任务', 'No task selected')}</p></div>
        <PermissionChoices id="permission-execution" label={tr('执行环境', 'Execution environment')} value={execution} disabled={!task} onChange={executionMode => onUpdateTask({ executionMode })}
          options={[[ 'direct', tr('直接', 'Direct') ], [ 'safe', tr('安全副本', 'Safe copy') ], [ 'isolated', tr('隔离', 'Isolated') ]]} />
      </div>
      {task && execution === 'isolated' && <div className="permission-environment">
        <span>{sandboxStatus?.available ? tr('Docker 已就绪', 'Docker ready') : tr('Docker 尚未就绪', 'Docker not ready')}</span>
        {!sandboxStatus?.available && <button type="button" disabled={sandboxPreparing} onClick={onPrepareSandbox}>{sandboxPreparing ? tr('正在准备…', 'Preparing…') : tr('准备隔离环境', 'Prepare isolation')}</button>}
      </div>}
    </section>
    <section aria-label={tr('全局权限', 'Global permissions')}>
      <GlobalFilePermissionsPanel embedded />
      <div className="permission-setting-row"><div><strong>{tr('沙箱恢复目录', 'Sandbox recovery folders')}</strong><p>{tr('查看安全副本中保留的冲突、中断与失败产物。', 'View retained output from conflicted, interrupted or failed safe-copy runs.')}</p></div>
        <button type="button" onClick={() => void openRecovery()}>{tr('打开', 'Open')}</button>
      </div>
    </section>
    {error && <p className="settings-error" role="alert">{error}</p>}
    {warning}
    <details><summary>{tr('权限边界与风险', 'Permission boundaries and risks')}</summary><p>{tr('一律通过会跳过受保护操作和结果不明的重复写入，其他档位可能要求确认。浏览器可自动操作本轮预览；开启全局文件访问后可只读查看外部文件。审批不是系统隔离，脚本和 MCP 仍可能产生间接影响。', 'Always allow skips protected actions and uncertain replays; other modes may prompt. It can interact with task previews and read external files when global access is enabled. Approval is not OS isolation; scripts and MCP can have indirect effects.')}</p></details>
  </div>;
}
