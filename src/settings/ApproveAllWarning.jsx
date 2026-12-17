import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { APPROVE_ALL_MODE, APPROVE_ALL_POLICY_VERSION } from '../../shared/approval-modes.js';
import { readNewTaskApproval, rememberTaskApproval } from '../state/approval-mode.js';
import { useI18n } from '../i18n';
import './approve-all-warning.css';

export function useTaskApprovalChoice(task, mode, updateTask, { draft = false } = {}) {
  const [pendingTask, setPendingTask] = useState(null);
  useEffect(() => { setPendingTask(null); }, [task?.id]);
  const dismiss = () => setPendingTask(null);
  const apply = choice => {
    updateTask(choice);
    if (!draft) rememberTaskApproval(choice);
  };
  const warning = task?.id && pendingTask === task.id
    ? <ApproveAllWarning isolated={task.executionMode === 'isolated'} onDismiss={dismiss} onConfirm={() => {
      dismiss();
      apply({ approvalMode: APPROVE_ALL_MODE, approvalPolicyVersion: APPROVE_ALL_POLICY_VERSION });
    }} /> : null;
  return {
    warning,
    selectApproval(value) {
      dismiss();
      if (!task?.id) return;
      if (mode === value && (draft || value !== APPROVE_ALL_MODE || readNewTaskApproval())) return;
      if (value === APPROVE_ALL_MODE) setPendingTask(task.id);
      else apply({ approvalMode: value, approvalPolicyVersion: null });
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
      <p>{tr('此任务从下次运行起生效，本机新任务也将默认使用「一律通过」，重启后仍保留。切换到其他档位可取消默认，不影响其他已有任务。', 'Applies from the next run and becomes the default for new tasks on this device, even after a restart. Switch modes to clear the default. Other existing tasks are unchanged.')}</p>
      <p>{tr('除高危破坏（如系统破坏、强制递归删除、不可逆 Git 重置）与远程发布外，其余命令直接放行，无需逐次确认。文件权限不变，删除单个工作区文件仍会保留恢复快照。', 'Commands run automatically except blacklisted high-risk destructive or remote-publishing commands. File permissions stay unchanged; deleting an individual workspace file still saves a recovery snapshot.')}</p>
      <p>{isolated ? tr('保留隔离环境，不会降级到本机。', 'Isolation stays on, with no fallback to the host.') : tr('直接与安全副本模式的命令仍使用本机进程和网络权限。请只在信任的项目中使用。', 'Commands in Direct and Safe copy modes still have host process and network access. Only use this with projects you trust.')}</p>
      <p>{tr('允许已连接 MCP 声明的只读查询。全局文件访问开启时可只读查看外部文件。外部写入、非本轮网页交互和受保护操作直接跳过。', 'MCP tools marked read-only can run. Global access permits external reads only. External writes, interactions on unrelated pages and protected actions are skipped.')}</p>
    </div>
    <div className="approve-all-warning-actions">
      <button ref={cancelRef} type="button" onClick={onDismiss}>{tr('取消', 'Cancel')}</button>
      <button type="button" onClick={onConfirm}>{tr('了解风险，开启', 'Accept risk and enable')}</button>
    </div>
  </dialog>;
}
