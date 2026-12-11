import { classifyCommandPermission, hasShellComposition, isShellDeletion, normalizeTaskWindowsCommand, workspaceAutomationSegments } from './execution-policy.js';
import { APPROVE_ALL_MODE } from '../../shared/approval-modes.js';

export const APPROVE_ALL_GUIDANCE = 'Always allow uses a blacklist for this task: workspace commands, installs, scripts, command chains, previews and packaging run automatically; only blacklisted high-risk commands (system-destructive, remote publishing/pushing, irreversible recursive deletion or Git resets) and protected tools are blocked. Do not route protected operations through the shell, MCP or another agent. Report consequential skips.';

export const APPROVE_ALL_BLOCKED_COMMAND_CATEGORIES = Object.freeze(new Set([
  'system-destructive',
  'remote-write',
  'destructive-workspace',
]));

const PROTECTED_TOOLS = new Set([
  'manage_agent_role', 'install_workspace_skill', 'lsp_install', 'git_remote_add',
  'git_pull', 'git_push', 'github_repo_create', 'github_pr_create', 'browser_upload', 'write_stdin',
]);
const HOST_ONLY_TOOLS = new Set(['start_process', 'write_stdin', 'kill_process', 'lsp']);
export const AUTOMATIC_PREVIEW_TOOLS = new Set(['browser_click', 'browser_fill', 'browser_select', 'browser_press']);
export const isHandsFreeApproval = mode => mode === APPROVE_ALL_MODE || mode === 'full-auto';
const AUTO_APPROVABLE = new Set([
  'read_file', 'read_external_file', 'search_text', 'find_files', 'list_directory', 'inspect_office_file',
  'write_file', 'apply_patch', 'delete_file', 'cleanup_temporary_check',
  'create_word_document', 'create_presentation', 'create_spreadsheet',
  'run_command', 'start_process', 'git_init', 'git_stage', 'git_commit', 'git_create_branch', ...AUTOMATIC_PREVIEW_TOOLS,
]);

export function nativeBackendBlockReason(toolName, backend) {
  if (backend.osIsolation && (HOST_ONLY_TOOLS.has(toolName) || /^(?:git_|github_)/.test(toolName)))
    return 'This tool uses a host process and cannot run in the selected Docker isolation. Use a container command if available.';
  if (['run_command', 'start_process'].includes(toolName) && !backend.available)
    return 'The selected command execution environment is unavailable; no fallback is allowed.';
  return '';
}

export function approveAllNativeBlockReason(toolName, input, decision, { approvalMode = APPROVE_ALL_MODE, workspaceArchive, automaticPreviewAction, workspaceScript, workspaceCommandProof } = {}) {
  const backendReason = nativeBackendBlockReason(toolName, decision.backend);
  if (backendReason) return backendReason;
  if (PROTECTED_TOOLS.has(toolName)) return 'This action requires separate authorization.';
  if (AUTOMATIC_PREVIEW_TOOLS.has(toolName) && !automaticPreviewAction) return 'Browser interaction outside a preview created by this run requires separate authorization.';
  if (toolName === 'run_command' || toolName === 'start_process') {
    if (toolName === 'run_command' && workspaceArchive && !decision.backend.osIsolation) return '';
    const policy = decision.commandPolicy || classifyCommandPermission(input.command, { executionMode: decision.backend.mode });
    if (approvalMode === APPROVE_ALL_MODE) {
      if (!String(input.command || '').trim()) return policy.reason;
      if (policy.action === 'deny' || APPROVE_ALL_BLOCKED_COMMAND_CATEGORIES.has(policy.category)) return policy.reason;
      return '';
    }
    if (isShellDeletion(input.command)) return 'Use delete_file for an exact workspace file with a recovery snapshot.';
    if (workspaceCommandProof) return '';
    if (!decision.backend.osIsolation && hasShellComposition(String(input.command || ''))) return 'Shell chaining or expansion requires separate authorization.';
    if (workspaceScript) return '';
    if (policy.action !== 'allow' && policy.category !== 'project-script') return policy.reason;
  }
  return '';
}

function workspaceCommandScript(segment, platform) {
  const direct = /^(node|python(?:3)?)(?:\.exe)?\s+(.*)$/i.exec(segment);
  const powershell = /^(?:powershell|pwsh)(?:\.exe)?\s+(?:(?:-NoProfile|-NoLogo|-NonInteractive)\s+)*-File\s+(.*)$/i.exec(segment);
  if (!direct && !powershell) return null;
  const argument = /^(?:"([^"]+)"|'([^']+)'|([\p{L}\p{M}\p{N}_.\-/\\]+))(?:\s|$)/u.exec((direct || powershell)[direct ? 2 : 1]);
  const script = argument && (argument[1] || (platform !== 'win32' && argument[2]) || argument[3]);
  const extension = powershell ? /\.ps1$/i : /^node$/i.test(direct[1]) ? /\.(?:mjs|cjs|js)$/i : /\.py$/i;
  return script && extension.test(script) && !/^[-/\\]|:/.test(script) ? script : null;
}

export function workspaceAutomationPlan(command, executionMode, platform = process.platform) {
  const segments = workspaceAutomationSegments(command, platform);
  if (!segments) return null;
  const scripts = [];
  for (const segment of segments) {
    const normalized = platform === 'win32' ? normalizeTaskWindowsCommand(segment) : segment;
    // Classify before recognizing a script path: path verification must not
    // relax an explicitly protected command segment.
    const policy = classifyCommandPermission(normalized, { executionMode });
    if (policy.action === 'deny' || isShellDeletion(normalized)) return null;
    if (policy.action === 'allow' || policy.category === 'project-script') continue;
    if (!['direct-unknown', 'host-authority-unknown'].includes(policy.category)) return null;
    const script = workspaceCommandScript(normalized, platform);
    if (!script) return null;
    scripts.push(script);
  }
  return { scripts };
}

// Only the native dispatcher can issue this proof, after enforcing the task
// policy, backend and file bounds. An MCP's name is not proof of authority.
export const NATIVE_APPROVAL_PROOF = Symbol('scoped native approval');
export const SEPARATE_NATIVE_APPROVAL = Symbol('separate native approval');
export function approveAllApprovalCanPass(details) {
  return details[NATIVE_APPROVAL_PROOF] === true && AUTO_APPROVABLE.has(details.toolName);
}

export function approvalSkippedError(reason, reported = false) {
  return Object.assign(new Error(`APPROVE_ALL_SKIPPED: ${reason}`), { code: 'APPROVE_ALL_SKIPPED', retryable: false, approvalReason: reason, approvalReported: reported });
}
