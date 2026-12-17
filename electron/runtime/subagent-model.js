import { getToolPermission } from "../agent-core.js";
import { posix, resolve, relative, isAbsolute, dirname, basename } from "node:path";
import { realpath } from "node:fs/promises";
import { normalizeBuilderScopes } from "../harness/scope-leases.js";
import { parseWorkspacePatch } from './workspace-patch.js';
import { isWebToolName } from './web-tools.js';
import { DELEGATED_NATIVE_TOOLS, DELEGATED_WRITE_TOOLS, DELEGATED_COMMAND_TOOLS } from '../../shared/delegated-capabilities.js';

// null is JSON-safe and explicitly means no round-count cutoff.
export const DEFAULT_SUBAGENT_ROUNDS = null;
export const MAX_SUBAGENT_ROUNDS = null;
export const MAX_SUBAGENT_RESULT_CHARS = 24_000;
const MAX_SUBAGENT_EVIDENCE_CHARS = 24_000;

export function resolveSubagentReasoningPolicy({
  role,
  thinking = false,
  effort = "high",
} = {}) {
  return {
    thinking: Boolean(thinking),
    effort: String(effort || "high"),
    source: "parent",
  };
}

const ROLE_RESPONSIBILITIES = Object.freeze({
  subagent: Object.freeze({
    description: 'Choose the approach and tools for the assignment. Use load_worker_tools for additional capabilities when available.',
    tools: new Set(['task_brief', 'list_directory', 'read_file', 'find_files', 'search_text', 'git_status', 'git_diff', 'web_search', 'web_fetch']),
  }),
  builder: Object.freeze({
    description: 'Implement the assignment within explicit write scopes and conflict-checked integration. Use parent-authorized checks and return observed evidence. A worktree is not OS isolation. Do not recursively delegate or publish.',
    tools: new Set(["task_brief", "replan_strategy","list_directory", "read_file", "search_text", "find_files", "git_status", "git_diff", "write_file", "delete_file", "cleanup_temporary_check", "apply_patch", "verify_project"]),
  }),
  explore: Object.freeze({
    description:
      'Focus on research and exact evidence. File edits require an explicitly delegated write scope; the role name grants no authority.',
    tools: new Set(["task_brief", "replan_strategy", 'web_search', 'web_fetch',
      "list_directory",
      "read_file",
      "search_text",
      'find_files',
      "git_status",
      "git_diff",
      "inspect_office_file",
    ]),
  }),
  review: Object.freeze({
    description:
      'Focus on correctness, security and regressions. Report actionable evidence. Review is inspection by default; edits require an explicit scoped assignment.',
    tools: new Set(["task_brief", "replan_strategy", 'web_search', 'web_fetch',
      "list_directory",
      "read_file",
      "search_text",
      'find_files',
      "git_status",
      "git_diff",
      "inspect_office_file",
    ]),
  }),
  verify: Object.freeze({
    description:
      'Verify focused claims with authorized inspection, commands or browser evidence. Report observed results and uncertainty. Source edits require an explicit scoped assignment.',
    tools: new Set(["task_brief", "replan_strategy", 'web_search', 'web_fetch',
      "list_directory",
      "read_file",
      "search_text",
      'find_files',
      "git_status",
      "git_diff",
      "inspect_office_file",
      "run_command",
      'verify_numeric_data',
    ]),
  }),
  curator: Object.freeze({
    description:
      "Extract durable, reusable project understanding from verified task changes. Read the supporting files and return only the requested JSON proposal. Do not edit files or invent unsupported facts.",
    tools: new Set(["task_brief", "replan_strategy",
      "list_directory",
      "read_file",
      "search_text",
      'find_files',
      "git_status",
      "git_diff",
      "inspect_office_file",
    ]),
  }),
});

// The role's starting menu is not a permission ceiling.
export const SUBAGENT_ROLE_CONFIG = Object.freeze(Object.fromEntries(Object.entries(ROLE_RESPONSIBILITIES).map(([role, config]) => [role, Object.freeze({ ...config, initialTools: config.tools, tools: new Set(DELEGATED_NATIVE_TOOLS) })])));

export function normalizeWorkspaceScope(values) {
  const input = Array.isArray(values) && values.length ? values : ["."];
  const normalized = [];
  for (const item of input.slice(0, 12)) {
    const value =
      String(item || ".")
        .trim()
        .replace(/\\/g, "/")
        .replace(/^\.\//, "")
        .replace(/\/{2,}/g, "/")
        .replace(/\/$/, "") || ".";
    if (
      value.startsWith("/") ||
      /^[a-zA-Z]:\//.test(value) ||
      value.split("/").includes("..") ||
      value.includes("\0")
    ) {
      throw new Error("Subagent scope must stay inside the workspace.");
    }
    if (!normalized.includes(value)) normalized.push(value);
  }
  return normalized.length ? normalized : ["."];
}

export function normalizeSubagentInput(input, profiles = null) {
  const requestedRole = String(input?.profile_id ?? input?.profileId ?? input?.role ?? "").trim() || 'subagent';
  const profile = profiles?.find(item => item.id === requestedRole);
  if (profiles && !profile?.enabled) throw new Error(`Agent profile is unavailable: ${requestedRole}`);
  const role = profile?.template || requestedRole;
  if (!Object.hasOwn(SUBAGENT_ROLE_CONFIG, role)) throw new Error('Subagent role must be a known preset or omitted.');
  const task = String(input?.task || "").trim();
  if (!task) {
    throw new Error(
      'Subagent task must be nonempty.',
    );
  }
  if (input?.context != null && typeof input.context !== 'string') throw new Error('Subagent handoff context must be text.');
  if (input?.skills != null && (!Array.isArray(input.skills) || input.skills.length > 64 || input.skills.some(name => typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,199}$/i.test(name)))) throw new Error('Invalid delegated Skills.');
  const scope = normalizeWorkspaceScope(input?.scope);
  const check = input?.verification_check ?? input?.verificationCheck;
  if (check != null && (typeof check?.command !== 'string' || !check.command.trim() ||
    (check.cwd != null && typeof check.cwd !== 'string'))) throw Error('Invalid verification_check: specify the expected command and cwd.');
  const commandScope = input?.command_scope ?? input?.commandScope ?? (scope.includes('.') || role === 'builder' || input?.write_scopes?.length || input?.writeScopes?.length ? 'workspace' : 'none');
  if (!['workspace', 'none'].includes(commandScope)) throw Error('Invalid command_scope: use workspace or none.');
  const requirements = input.dependency_requirements ?? (input.dependencyRequirements &&
    Object.entries(input.dependencyRequirements).map(([agent_id, use]) => ({ agent_id, use })));
  const required = input.required_for_completion ?? input.requiredForCompletion;
  const advisory = role === 'subagent' ? required === false : ['explore', 'curator'].includes(role) && required !== true;
  return {
    role,
    autonomyVersion: 2,
    ...(profile ? { profileId: profile.id, profile } : {}),
    ...((input?.depends_on || input?.dependsOn) ? { dependsOn: input.depends_on || input.dependsOn } : {}),
    ...(requirements ? { dependencyRequirements: Object.fromEntries(requirements.map(edge => {
      if (!edge || typeof edge.agent_id !== 'string' || !['report', 'changes', 'verified'].includes(edge.use) || !(input.depends_on || input.dependsOn || []).includes(edge.agent_id)) throw Error('Invalid dependency requirement.');
      return [edge.agent_id, edge.use];
    })) } : {}),
    task,
    ...(check ? {verificationCheck:{command:check.command.trim(), cwd:check.cwd || '.'}} : {}),
    ...(input?.context ? { context: input.context } : {}),
    ...(input?.skills?.length ? { skills: [...new Set(input.skills)] } : {}),
    scope, commandScope,
    ...(role === 'builder' || input?.write_scopes?.length || input?.writeScopes?.length ? { writeScopes: normalizeBuilderScopes(input?.write_scopes || input?.writeScopes) } : {}),
    background: Boolean(input?.background || input?.depends_on?.length || input?.dependsOn?.length),
    requiredForCompletion: !(advisory && input.background && !input.write_scopes?.length && !input.writeScopes?.length && !input.depends_on?.length && !input.dependsOn?.length),
    maxRounds: null,
  };
}

export function subagentToolPaths(toolName, input = {}) {
  if (toolName === 'browser_upload') return input.paths || [];
  if (toolName.startsWith('browser_') || ['read_process', 'wait_process', 'write_stdin', 'kill_process'].includes(toolName)) return [];
  if (isWebToolName(toolName)) return []; // Network permissions, not workspace paths.
  if (toolName === "apply_patch" && typeof input.patch === "string") {
    const patches = parseWorkspacePatch(input.patch);
    if (!patches.length) throw new Error("Patch contains no file changes.");
    return patches.map(patch => patch.path);
  }
  if (['run_command', 'verify_project', 'start_process'].includes(toolName)) return [input.cwd || '.'];
  if (DELEGATED_WRITE_TOOLS.includes(toolName)) return [input.path || '.'];
  if (toolName === "git_diff") return input.path ? [input.path] : ["."];
  if (
    [
      "list_directory",
      "read_file",
      "search_text",
      'find_files',
      "inspect_office_file",
      'verify_numeric_data',
      "write_file",
      "delete_file",
      "cleanup_temporary_check",
      "apply_patch",
    ].includes(toolName)
  ) {
    return [input.path || "."];
  }
  return ["."];
}

export function pathIsInsideScope(path, scope = []) {
  const value = String(path || ".").replace(/\\/g, "/");
  if (value.includes("\0") || value.startsWith("/") || /^[a-z]:/i.test(value)) return false;
  const normalize = (item) => {
    const result = posix.normalize(String(item || ".").replace(/\\/g, "/")).replace(/\/$/, "");
    return process.platform === "win32" ? result.toLowerCase() : result;
  };
  const normalized = normalize(value);
  if (normalized === ".." || normalized.startsWith("../")) return false;
  return scope.some(
    (entry) => {
      const allowed = normalize(entry);
      return (
      allowed === "." ||
      normalized === allowed ||
      normalized.startsWith(`${allowed}/`));
    },
  );
}

async function realCandidate(path) {
  try { return await realpath(path); }
  catch (error) {
    if (error.code !== "ENOENT" || dirname(path) === path) throw error;
    return resolve(await realCandidate(dirname(path)), basename(path));
  }
}

export async function assertSubagentRealScope(toolName, input, scope, workspaceRoot, commandScope = null) {
  if (DELEGATED_COMMAND_TOOLS.includes(toolName) && commandScope === 'none') throw Error('Subagent command access was not delegated.');
  if (isWebToolName(toolName)) return; // Dispatcher still enforces role/parent/network grants.
  if (["task_brief", "replan_strategy"].includes(toolName)) return; // local session controls; dispatch still checks permissions
  if (DELEGATED_COMMAND_TOOLS.includes(toolName) && commandScope === 'workspace') scope = ['.'];
  assertSubagentScope(toolName, input, scope);
  if (!workspaceRoot) throw new Error("Subagent requires a verified workspace.");
  const root = await realpath(workspaceRoot);
  const inside = (base, target) => {
    const rel = relative(base, target);
    return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`);
  };
  const allowed = await Promise.all(scope.map((path) => realCandidate(resolve(root, path))));
  if (allowed.some((path) => !inside(root, path))) throw new Error("Subagent scope resolves outside the workspace.");
  for (const path of subagentToolPaths(toolName, input)) {
    const target = await realCandidate(resolve(root, path));
    if (!inside(root, target) || !allowed.some((base) => inside(base, target))) {
      throw new Error(`Subagent path resolves outside its delegated scope: ${path}`);
    }
  }
}

export function assertSubagentScope(toolName, input, scope) {
  if (isWebToolName(toolName)) return;
  if (["run_command", "verify_project"].includes(toolName) && !scope.includes(".")) {
    throw new Error(
      'run_command requires repository-wide scope (".") because an arbitrary command cannot be reliably confined to a narrower path scope.',
    );
  }
  if (
    (toolName === "git_status" && scope.includes(".")) ||
    (toolName === "git_diff" && !input.path && scope.includes("."))
  ) {
    return;
  }
  if (toolName === "git_status") {
    throw new Error(
      'git_status requires repository-wide scope (".") because it exposes the whole workspace.',
    );
  }
  for (const path of subagentToolPaths(toolName, input)) {
    if (!pathIsInsideScope(path, scope)) {
      throw new Error(`Subagent path is outside its delegated scope: ${path}`);
    }
  }
}

export function createSubagentPermissionPolicy(parentPolicy, role, definition = null) {
  const base = SUBAGENT_ROLE_CONFIG[role] ? DELEGATED_NATIVE_TOOLS : null;
  const allowed = base ? new Set([...(definition?.tools || base)].filter(name => base.includes(name) ||
    ['search_skills', 'read_skill_resource', 'project_knowledge'].includes(name))) : null;
  if (!allowed) throw new Error(`Unknown subagent role: ${role}`);
  const policy = { "*": "deny" };
  const rank = { allow: 0, ask: 1, deny: 2 };
  for (const toolName of allowed) {
    const parent = getToolPermission(parentPolicy, toolName);
    const configured = definition?.permissions?.[toolName] ?? definition?.permissions?.["*"] ?? "allow";
    const restriction = Object.hasOwn(rank, configured) ? configured : "deny";
    policy[toolName] = rank[parent] >= rank[restriction] ? parent : restriction;
  }
  return Object.freeze(policy);
}

export function compactSubagentModelResult(modelResult) {
  const result =
    modelResult && typeof modelResult === "object"
      ? { ...modelResult }
      : { value: modelResult };
  if (typeof result.content === "string" && result.content.length > 16_000) {
    if (['http_text', 'provider_text'].includes(result.evidence)) result.nextOffset = (result.offset || 0) + 16_000;
    if (result.readRange) result.readRange = { ...result.readRange, end: result.readRange.start + result.content.slice(0, 16_000).replace(/\r\n/g, "\n").length };
    result.content = `${result.content.slice(0, 16_000)}\n[truncated]`;
    result.truncated = true;
  }
  if (typeof result.diff === "string" && result.diff.length > 16_000) {
    result.diff = `${result.diff.slice(0, 16_000)}\n[truncated]`;
    result.truncated = true;
  }
  if (typeof result.stdout === "string" && result.stdout.length > 12_000) {
    result.stdout = `${result.stdout.slice(0, 12_000)}\n[truncated]`;
    result.truncated = true;
  }
  if (typeof result.stderr === "string" && result.stderr.length > 8_000) {
    result.stderr = `${result.stderr.slice(0, 8_000)}\n[truncated]`;
    result.truncated = true;
  }
  return result;
}

export function subagentEvidence(toolName, result) {
  const value = compactSubagentModelResult(result);
  return {
    tool: toolName,
    sha256: value.sha256 || null,
    readRange: value.readRange || null,
    path: value.path || null,
    command: value.command || null,
    cwd: value.cwd || null,
    query: value.query || null,
    ...(value.url ? { url: value.url } : {}),
    ...(toolName === 'web_search' && Array.isArray(value.results) ? { sources: value.results.slice(0, 8).map(item => ({ title: item.title, url: item.url })) } : {}),
    exitCode: typeof value.exitCode === "number" ? value.exitCode : null,
    timedOut: Boolean(value.timedOut),
    ...(value.parseOnly ? { parseOnly: true } : {}),
    skipped: Boolean(value.skipped),
    error: value.error ? String(value.error).slice(0, 500) : null,
    preview: String(
      value.content ||
        (toolName === 'web_search' && Array.isArray(value.results) ? value.results.map(item => `${item.title}: ${item.url}`).join('\n') : '') ||
        value.diff ||
        value.stdout ||
        value.reason ||
        "",
    )
      .replace(/\s+/g, " ")
      .slice(0, 1_200),
  };
}

export function compactSubagentEvidence(items) {
  const output = [];
  let characters = 0;
  for (const item of (items || []).slice(-40).reverse()) {
    const compact = {
      ...item,
      preview: String(item?.preview || "").slice(0, 800),
    };
    const size = JSON.stringify(compact).length;
    if (output.length && characters + size > MAX_SUBAGENT_EVIDENCE_CHARS) {
      break;
    }
    output.unshift(compact);
    characters += size;
  }
  return output;
}

export function subagentToolsAreParallel(toolCalls) {
  return (
    toolCalls.length > 1 &&
    toolCalls.every((call) =>
      [
        "list_directory",
        "read_file",
        "search_text",
        'find_files',
        "git_status",
        "git_diff",
        "inspect_office_file",
        'web_search', 'web_fetch',
      ].includes(call?.function?.name),
    )
  );
}
