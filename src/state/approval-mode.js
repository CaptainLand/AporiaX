import { APPROVE_ALL_MODE, APPROVE_ALL_POLICY_VERSION } from '../../shared/approval-modes.js';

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
