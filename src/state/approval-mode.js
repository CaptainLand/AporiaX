import { APPROVE_ALL_MODE, APPROVE_ALL_POLICY_VERSION } from '../../shared/approval-modes.js';

// Only an explicit choice can set this preference, never a restored task.
const DEFAULT_APPROVAL_KEY = 'aporiax.approve-all-default.v1';

export function readNewTaskApproval() {
  try {
    if (globalThis.localStorage?.getItem(DEFAULT_APPROVAL_KEY) === String(APPROVE_ALL_POLICY_VERSION)) {
      return { approvalMode: APPROVE_ALL_MODE, approvalPolicyVersion: APPROVE_ALL_POLICY_VERSION };
    }
  } catch { /* Storage unavailable: keep the normal task default. */ }
  return null;
}

export function rememberTaskApproval(choice) {
  try {
    if (choice?.approvalMode === APPROVE_ALL_MODE && taskApprovalMode(choice) === APPROVE_ALL_MODE) {
      globalThis.localStorage?.setItem(DEFAULT_APPROVAL_KEY, String(APPROVE_ALL_POLICY_VERSION));
    } else {
      globalThis.localStorage?.removeItem(DEFAULT_APPROVAL_KEY);
    }
  } catch { /* The task itself can still save its own approval mode. */ }
}

// Legacy sandbox-auto and unversioned v1 approve-all tasks stay on Automatic
// until the user explicitly confirms the broader blacklist policy.
export function taskApprovalMode(value, policyVersion) {
  if (value && typeof value === 'object') {
    const mode = value.approvalMode;
    if (mode === 'manual' || mode === 'smart-auto') return mode;
    if (mode === APPROVE_ALL_MODE && value.approvalPolicyVersion === APPROVE_ALL_POLICY_VERSION) {
      return APPROVE_ALL_MODE;
    }
    return 'full-auto';
  }
  if (value === 'manual' || value === 'smart-auto') return value;
  if (value === APPROVE_ALL_MODE) {
    return policyVersion === undefined || policyVersion === APPROVE_ALL_POLICY_VERSION
      ? APPROVE_ALL_MODE
      : 'full-auto';
  }
  return 'full-auto';
}
