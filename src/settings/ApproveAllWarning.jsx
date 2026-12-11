import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { APPROVE_ALL_MODE, APPROVE_ALL_POLICY_VERSION } from '../../shared/approval-modes.js';
import { useI18n } from '../i18n';
import './approve-all-warning.css';

export function useTaskApprovalChoice(task, mode, updateTask) {
  const [pendingTask, setPendingTask] = useState(null);
  useEffect(() => { setPendingTask(null); }, [task?.id]);
  const dismiss = () => setPendingTask(null);
  const warning = task?.id && pendingTask === task.id && mode !== APPROVE_ALL_MODE
    ? <ApproveAllWarning isolated={task.executionMode === 'isolated'} onDismiss={dismiss} onConfirm={() => {
      dismiss();
      updateTask({ approvalMode: APPROVE_ALL_MODE, approvalPolicyVersion: APPROVE_ALL_POLICY_VERSION });
    }} /> : null;
  return {
    warning,
    selectApproval(value) {
      dismiss();
      if (!task?.id || mode === value) return;
      if (value === APPROVE_ALL_MODE) setPendingTask(task.id);
      else updateTask({ approvalMode: value, approvalPolicyVersion: null });
    },
  };
}

function ApproveAllWarning({ isolated, onDismiss, onConfirm }) {
  const { tr } = useI18n();
  const dialogRef = useRef(null);
  const cancelRef = useRef(null);
  const titleId = useId(), descriptionId = useId();
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const trigger = document.activeElement;
    dialog.showModal();
    cancelRef.current.focus({ preventScroll: true });
    return () => {
      dialog.close();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);
  return <dialog ref={dialogRef} className="approve-all-warning" role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descriptionId}
    onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); onDismiss(); }}>
    <div className="approve-all-warning-title"><AlertTriangle size={18} aria-hidden="true" /><h3 id={titleId}>{tr('开启「一律通过」？', 'Enable Always allow?')}</h3></div>
    <div id={descriptionId}>
      <p>{tr('从下次运行开始，一次授权当前任务：采用黑名单模式，除高危破坏（如系统破坏、强制递归删除、不可逆 Git 重置）与远程发布外，其余命令直接放行，无需逐次确认。文件权限不变，删除单个工作区文件仍会保留恢复快照。', 'Starting with the next run, authorize this task once in blacklist mode: commands run automatically except blacklisted high-risk destructive or remote-publishing commands. File permissions stay unchanged; deleting an individual workspace file still saves a recovery snapshot.')}</p>
      <p>{isolated ? tr('保留隔离环境，不会降级到本机。', 'Isolation stays on, with no fallback to the host.') : tr('直接与安全副本模式的命令仍使用本机进程和网络权限。请只在信任的项目中使用。', 'Commands in Direct and Safe copy modes still have host process and network access. Only use this with projects you trust.')}</p>
      <p>{tr('工作区外文件操作和需要另行授权的动作会跳过，不会弹出审批。', 'File operations outside the workspace and actions that require separate authorization will be skipped without an approval prompt.')}</p>
    </div>
    <div className="approve-all-warning-actions">
      <button ref={cancelRef} type="button" onClick={onDismiss}>{tr('取消', 'Cancel')}</button>
      <button type="button" onClick={onConfirm}>{tr('了解风险，开启', 'Accept risk and enable')}</button>
    </div>
  </dialog>;
}
