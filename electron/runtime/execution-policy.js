export const EXECUTION_MODES = Object.freeze(["direct", "safe", "isolated"]);

const AUTO_APPROVAL_MODES = new Set(["sandbox-auto", "smart-auto"]);

// The Windows runner is cmd.exe, not PowerShell: only double quotes shield
// punctuation there. Expansion is checked even inside double quotes.
export function hasShellComposition(command, platform = process.platform) {
  let quote = '';
  for (let i = 0; i < command.length; i++) {
    const ch = command[i], next = command[i + 1];
    if (/[\r\n\0]/.test(ch)) return true;
    if (platform === 'win32' && (ch === '^' || (ch === '%' && /%[^%]+%/.test(command.slice(i))) || (ch === '!' && /![^!]+!/.test(command.slice(i))))) return true;
    if (platform !== 'win32' && quote !== "'" && ch === '\\') { i++; continue; }
    if (platform !== 'win32' && quote !== "'" && (ch === '`' || (ch === '$' && next === '('))) return true;
    if (quote) { if (ch === quote) quote = ''; continue; }
    if (ch === '"' || (platform !== 'win32' && ch === "'")) { quote = ch; continue; }
    if (/[;&|><]/.test(ch)) return true;
  }
  return Boolean(quote);
}

export const isShellDeletion = command => /^\s*(?:rm|rmdir|rd|del|erase|remove-item|unlink|rmtree|rimraf)(?:\.[a-z]+)?(?:\s|$)/i.test(String(command || ''));

// A task can authorize a chain of ordinary commands, not arbitrary shell
// expansion, grouping, or file redirection. Preserve the actual shell syntax
// and inspect every leg before any leg can run.
export function workspaceAutomationSegments(command, platform = process.platform) {
  const source = String(command || '').trim();
  const segments = [];
  let quote = '', start = 0;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i], next = source[i + 1];
    if (/[\r\n\0]/.test(ch)) return null;
    if (platform === 'win32') {
      if (ch === '^' || (ch === '%' && /%[^%]+%/.test(source.slice(i))) || (ch === '!' && /![^!]+!/.test(source.slice(i)))) return null;
    } else if (quote !== "'") {
      if (ch === '\\' || ch === '`' || ch === '$') return null;
    }
    if (quote) { if (ch === quote) quote = ''; continue; }
    if (ch === '"' || (platform !== 'win32' && ch === "'")) { quote = ch; continue; }
    if (/[<>()]/.test(ch) || (ch === ';' && platform === 'win32')) return null;
    const width = ch === '&' && next === '&' || ch === '|' && next === '|' ? 2 : ch === '|' || ch === ';' ? 1 : 0;
    if (!width) { if (ch === '&') return null; continue; }
    const segment = source.slice(start, i).trim();
    if (!segment) return null;
    segments.push(segment);
    i += width - 1;
    start = i + 1;
  }
  const final = source.slice(start).trim();
  if (quote || !final) return null;
  return [...segments, final];
}

export function normalizeTaskWindowsCommand(command) {
  // Bare program names only. An absolute user-controlled executable is not
  // equivalent to the configured command family.
  return String(command || '').replace(/^(git|node|npm|pnpm|yarn|bun|python3?|pytest|cargo|go)(?:\.exe|\.cmd)(?=\s)/i, '$1');
}

const RULES = Object.freeze([
  {
    action: "deny",
    risk: "critical",
    category: "system-destructive",
    reason: "The command can destructively target the host system or storage.",
    patterns: [
      /(?:^|[;&|]\s*)rm(?:\.exe)?\s+(?:-[^\s]*r[^\s]*f[^\s]*|-[^\s]*f[^\s]*r[^\s]*|-r\s+-f|-f\s+-r)(?:\s+[^\n]*?)?\s+['"]?(?:\/+\*?|~(?:\/\*?)?|\$HOME(?:\/\*?)?|[a-z]:[\\/]+\*?)['"]?(?:\s|$|[;&|])/i,
      /(?:^|[;&|]\s*)(?:mkfs(?:\.[\w-]+)?|format(?:\.com|\.exe)?)(?:\s|$)/i,
      /(?:^|[;&|]\s*)(?:shutdown|reboot|poweroff)(?:\.exe)?(?:\s|$)/i,
      /(?:^|[;&|]\s*)(?:diskpart|bcdedit)(?:\.exe)?(?:\s|$)/i,
    ],
  },
  {
    action: "ask",
    risk: "high",
    category: "remote-write",
    reason: "The command writes to a remote service or publishes external state.",
    patterns: [
      /\bgit(?:\.exe)?\s+push\b/i,
      /\bgh(?:\.exe)?\s+pr\s+(?:create|merge|close|reopen)\b/i,
      /\bgh(?:\.exe)?\s+release\s+(?:create|delete|edit)\b/i,
      /\b(?:npm|pnpm|yarn|bun)(?:\.(?:cmd|exe))?\s+(?:publish|deploy)\b/i,
      /(?:^|[;&|]\s*)(?:npm|pnpm|yarn|bun)(?:\.(?:cmd|exe))?\s+(?:--ignore-scripts\s+)?run\s+['"]?(?:deploy|publish)(?:[:\s'"-]|$)/i,
      /\bdocker(?:\.exe)?\s+push\b/i,
    ],
  },
  {
    action: "ask",
    risk: "high",
    category: "destructive-workspace",
    reason: "The command can discard, delete, or rewrite workspace state.",
    patterns: [
      /\bgit(?:\.exe)?\s+reset\s+--hard\b/i,
      /\bgit(?:\.exe)?\s+clean\s+[^\n]*(?:-[^\s]*f[^\s]*|--force)(?:\s|$|[;&|])/i,
      /\bgit(?:\.exe)?\s+branch\s+-D\b/,
      /\bgit(?:\.exe)?\s+(?:checkout|restore)\s+--?\s*\.?\s*(?:$|[;&|])/im,
      /(?:^|[;&|]\s*)rm(?:\.exe)?\s+(?:-[^\s]*r[^\s]*f[^\s]*|-[^\s]*f[^\s]*r[^\s]*|-r\s+-f|-f\s+-r)(?:\s|$|[;&|])/i,
      /(?:^|[;&|]\s*)(?:rmdir|rd)(?:\.exe)?\s+[^\n]*\/s\b/i,
      /(?:^|[;&|]\s*)del(?:\.exe)?\s+[^\n]*\/s\b/i,
      /\bRemove-Item\b[^\n]*(?:-Recurse|-Force)/i,
    ],
  },
  {
    action: "ask",
    risk: "medium",
    category: "dependency-mutation",
    reason: "The command installs, removes, or upgrades executable dependencies.",
    patterns: [
      /\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|ci|add|remove|uninstall|update|upgrade)\b/i,
      /\b(?:pip|pip3)\s+(?:install|uninstall)\b/i,
      /\bpython(?:3)?\s+-m\s+pip\s+(?:install|uninstall)\b/i,
      /\bcargo\s+(?:add|remove|install|uninstall|update)\b/i,
      /\bgo\s+get\b/i,
    ],
  },
  {
    action: "ask",
    risk: "medium",
    category: "network-transfer",
    reason: "The command performs an explicit network transfer outside AporiaX provider traffic.",
    patterns: [
      /(?:^|[;&|]\s*)(?:curl|wget)(?:\s|$)/i,
      /\b(?:Invoke-WebRequest|Invoke-RestMethod)\b/i,
    ],
  },
  {
    action: "allow",
    risk: "low",
    category: "git-read",
    reason: "The command only inspects Git state or history.",
    patterns: [
      /^\s*git\s+(?:status|diff|log|show)(?:\s|$)/i,
      /^\s*git\s+branch\s+--show-current\s*$/i,
    ],
  },
  {
    action: "ask",
    risk: "medium",
    category: "project-script",
    reason: "Project scripts and test runners execute project/dependency code; their names do not prove they are safe on the host.",
    patterns: [
      /^\s*(?:npm|pnpm|yarn|bun)\s+(?:test|start|dev|build|run\s+[\w:.-]+)(?:\s|$)/i,
      /^\s*npm\s+--ignore-scripts\s+run\s+(?:[\w:.-]+|"[\w:.-]+"|'[\w:.-]+')(?:\s|$)/i,
      /^\s*(?:pytest|python(?:3)?\s+-m\s+pytest)(?:\s|$)/i,
      /^\s*python(?:3)?\s+-m\s+unittest(?:\s+(?:[\w.]+|-[vq]))*\s*$/i,
      /^\s*python(?:3)?\s+-m\s+http\.server\s+\d{1,5}\s+(?:-b|--bind)\s+127\.0\.0\.1\s*$/i,
      /^\s*(?:pnpm\s+exec\s+)?tsc\s+--noEmit\s*$/i,
      /^\s*go\s+test(?:\s|$)/i,
      /^\s*cargo\s+(?:test|check|build|run)(?:\s|$)/i,
    ],
  },
  {
    action: "allow",
    risk: "low",
    category: "verification",
    reason: "The command matches a bounded build, test, lint, type-check, or read-only runtime inspection workflow.",
    patterns: [
      /^\s*node\s+--check(?:\s|$)/i,
      /^\s*node\s+(?:--version|-v)\s*$/i,
    ],
  },
]);

export function normalizeExecutionMode(value, fallback = "safe") {
  return EXECUTION_MODES.includes(value) ? value : fallback;
}

export function isAutomaticApprovalMode(value) {
  return AUTO_APPROVAL_MODES.has(value);
}

export function resolveExecutionBackend({ executionMode = "safe", sandboxStatus = null } = {}) {
  const mode = normalizeExecutionMode(executionMode);
  if (mode === "direct") {
    return Object.freeze({
      mode,
      backend: "host",
      available: true,
      osIsolation: false,
      workspaceIsolation: false,
      networkIsolation: false,
    });
  }
  if (mode === "safe") {
    return Object.freeze({
      mode,
      backend: "local-workspace",
      available: Boolean(
        sandboxStatus?.localAvailable ?? sandboxStatus?.autoApprovalSafe ?? true,
      ),
      osIsolation: false,
      workspaceIsolation: true,
      networkIsolation: false,
    });
  }
  return Object.freeze({
    mode,
    backend: "docker",
    available: Boolean(sandboxStatus?.available),
    osIsolation: true,
    workspaceIsolation: true,
    networkIsolation: true,
  });
}

function classifyReadOnlySearchCommand(command, composed) {
  if (composed) return null;
  if (/[`$]|\{|\}/.test(command)) return null;
  if (/^\s*git(?:\.exe)?\s+(?:log|show|grep|diff|status)(?:\s|$)/i.test(command)) {
    if (/(?:^|\s)(?:-c\b|--config\b|--ext-diff\b|--textconv\b|--exec\b|--upload-pack\b|--receive-pack\b|--output(?:=|\s|$))/i.test(command)) {
      return null;
    }
    return {
      action: "allow",
      risk: "low",
      category: "git-read",
      reason: "The command only inspects Git state or history.",
    };
  }
  if (/^\s*rg(?:\.exe)?(?:\s|$)/i.test(command)) {
    if (/(?:^|\s)--pre(?:-glob)?(?:=|\s|$)/i.test(command)) return null;
    return {
      action: "allow",
      risk: "low",
      category: "read-only-search",
      reason: "The command only performs read-only text search.",
    };
  }
  if (/^\s*(?:grep|egrep|fgrep|findstr)(?:\.exe)?(?:\s|$)/i.test(command)) {
    return {
      action: "allow",
      risk: "low",
      category: "read-only-search",
      reason: "The command only performs read-only text search.",
    };
  }
  if (/^\s*Select-String(?:\s|$)/i.test(command)) {
    return {
      action: "allow",
      risk: "low",
      category: "read-only-search",
      reason: "The command only performs read-only text search.",
    };
  }
  return null;
}

// Only downgrade a keyword match for a complete, unambiguous invocation.
// Never strip quoted strings from arbitrary shells or interpreter arguments.
export function isNonPublishingInvocation(command, platform = process.platform) {
  const parts = workspaceAutomationSegments(command, platform);
  if (!parts || parts.some(part => /[\x00-\x1f\x60$%!]|\\"/.test(part))) return false;
  return parts.every(part => {
    if (classifyReadOnlySearchCommand(part, false)) return true;
    if (/^(?:sort(?:\.exe)?|sort-object|more|head|tail)(?:\s+-[a-z0-9]+)*$/i.test(part)) return true;
    if (/^(?:echo|write-output)\s+[^&|<>;()]+$/i.test(part)) return true;
    if (/^git(?:\.exe)?\s+commit\s+(?:-m|--message)\s+"[^"]*"$/i.test(part)) return true;
    if (/^git(?:\.exe)?\s+push\s+(?:-h|--help|--dry-run)$/i.test(part)) return true;
    if (/^npm(?:\.cmd|\.exe)?\s+publish\s+(?:--help|--dry-run)$/i.test(part)) return true;
    return /^Remove-Item\s+(?:-LiteralPath\s+)?(?:[.\w/\\-]+|"[^"&|<>;()]+")(?:\s+-(?:Recurse|Force))*\s+-WhatIf$/i.test(part);
  });
}

export function classifyCommandPermission(command, { executionMode = "safe" } = {}) {
  const normalizedCommand = String(command || "").trim();
  const mode = normalizeExecutionMode(executionMode);
  if (!normalizedCommand) {
    return Object.freeze({
      action: "ask",
      risk: "medium",
      category: "unknown",
      reason: "A concrete command is required before automatic approval can be evaluated.",
      executionMode: mode,
    });
  }

  const composed = hasShellComposition(normalizedCommand, mode === 'isolated' ? 'linux' : process.platform);
  const readOnlySearch = classifyReadOnlySearchCommand(normalizedCommand, composed);
  if (readOnlySearch) return Object.freeze({ ...readOnlySearch, executionMode: mode });
  for (const rule of RULES) {
    if (rule.action === "allow" && composed) continue;
    if (rule.patterns.some((pattern) => pattern.test(normalizedCommand))) {
      return Object.freeze({
        action: rule.action,
        risk: rule.risk,
        category: rule.category,
        reason: rule.reason,
        executionMode: mode,
      });
    }
  }

  if (mode === "isolated") {
    return Object.freeze({
      action: "allow",
      risk: "medium",
      category: "isolated-default",
      reason: "Unknown commands may auto-run only inside the OS-level isolated execution profile.",
      executionMode: mode,
    });
  }

  return Object.freeze({
    action: "ask",
    risk: "medium",
    category: mode === "direct" ? "direct-unknown" : "host-authority-unknown",
    reason:
      mode === "direct"
        ? "Unknown host commands require approval because they run in the real workspace with host authority."
        : "Unknown commands require approval because the workspace-copy profile still uses host process and network authority.",
    executionMode: mode,
  });
}
