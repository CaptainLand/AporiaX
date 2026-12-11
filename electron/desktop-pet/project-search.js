import { lstat, open, realpath } from "node:fs/promises";
import { basename, isAbsolute, parse, relative } from "node:path";
import { homedir } from "node:os";
import { createKnowledgeWorkspace } from "../knowledge-projects.js";
import { requiresGuardedFileSearch, verifyNativeFileTarget, withWorkspaceOnlyFileAccess } from "../runtime/file-access-policy.js";
import { findWorkspaceFiles } from "../runtime/workspace-file-search.js";
import { searchWorkspaceText } from "../runtime/workspace-runtime.js";

const TEXT = "**/*.{md,txt,html,css,scss,js,jsx,ts,tsx,mjs,cjs,json,yml,yaml,py,java,kt,rs,go,cs,c,h,cpp,sql,vue,svelte,xml,toml}";
const EXCLUDES = ["**/.*", "**/.*/**", "**/*secret*", "**/*credential*", "**/*keystore*", "**/*token*"];
const README = ["README.md", "README.zh-CN.md", "README.en.md", "docs/README.md"];
const SECRET_LINE = /(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{16,}|bearer\s+[\w.-]{10,}|(?:api[_ -]?key|password|secret|access[_-]?token)\s*["']?\s*[=:]|private key-----)/i;
const text = (input, size) => typeof input === "string" ? input.trim().slice(0, size) : "";
const normal = value => text(value, 500).normalize("NFKC").toLocaleLowerCase();
const pathKey = value => process.platform === "win32" ? value.toLowerCase() : value;

export function normalizeProjectCatalog(input) {
  if (!Array.isArray(input)) return [];
  const projects = new Map();
  for (const entry of input.slice(0, 300)) {
    const root = text(entry?.path, 1024);
    if (!isAbsolute(root) || /^[/\\]{2}/.test(root) || pathKey(root) === pathKey(parse(root).root)) continue;
    const key = pathKey(root);
    const current = projects.get(key) || { root, title: text(entry.name, 100) || basename(root), aliases: [], knowledgeIds: [] };
    for (const candidate of [current.title, basename(root), ...(Array.isArray(entry.aliases) ? entry.aliases.slice(0, 16) : [])]) {
      const alias = normal(candidate);
      if (alias.length >= 2 && !current.aliases.includes(alias) && current.aliases.length < 24) current.aliases.push(alias);
    }
    for (const id of Array.isArray(entry.knowledgeIds) ? entry.knowledgeIds.slice(0, 8) : []) {
      if (typeof id === "string" && /^(?:legacy|kp-[a-f0-9]{24})$/.test(id) && !current.knowledgeIds.includes(id) && current.knowledgeIds.length < 8) current.knowledgeIds.push(id);
    }
    projects.set(key, current);
  }
  return [...projects.values()];
}

export function mentionedPetProjects(catalog, userText) {
  const user = normal(userText);
  const includes = (value, alias) => /[\u3400-\u9fff]/.test(alias)
    ? value.includes(alias)
    : value.split(/[^\p{L}\p{N}_.-]+/u).includes(alias) || alias.includes(" ") && value.includes(alias);
  return catalog.filter(item => item.aliases.some(alias => includes(user, alias)));
}

export function selectPetProject(catalog, { project, userText, previousRoot } = {}) {
  const named = normal(project);
  const exact = named ? catalog.filter(item => item.aliases.includes(named)) : [];
  const mentioned = mentionedPetProjects(catalog, userText);
  if (mentioned.length === 1) return mentioned[0];
  if (named) return exact.length === 1 ? exact[0] : null;
  if (mentioned.length > 1) return null;
  return catalog.find(item => item.root === previousRoot) || (catalog.length === 1 ? catalog[0] : null);
}

function allowedFile(path) {
  return !path.split(/[\\/]/).some(part => part.startsWith(".") || /secret|credential|keystore|token/i.test(part));
}

function excerpt(value, limit = 900) {
  return String(value || "").slice(0, limit * 3).split(/\r?\n/)
    .map(line => SECRET_LINE.test(line) ? "[redacted]" : line).join("\n").trim().slice(0, limit);
}

async function smallRead(root, path, signal) {
  if (!allowedFile(path)) return "";
  try {
    signal?.throwIfAborted();
    const candidate = await verifyNativeFileTarget(root, path);
    if (!(await lstat(candidate)).isFile()) return "";
    const file = await open(candidate, "r");
    try {
      const buffer = Buffer.alloc(2800);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      const value = buffer.subarray(0, bytesRead).toString("utf8");
      return value.includes("\0") ? "" : excerpt(value);
    } finally { await file.close(); }
  } catch (error) {
    if (signal?.aborted) throw error;
    return "";
  }
}

export async function searchPetProject({ project, query, knowledgeDirectory, signal }) {
  return withWorkspaceOnlyFileAccess(async () => {
    const hits = [];
    let incomplete = false;
    const term = text(query, 160).replaceAll("\0", "");
    signal?.throwIfAborted();
    const canonical = await realpath(project.root).catch(() => "");
    if (!canonical || pathKey(canonical) === pathKey(parse(canonical).root) ||
      pathKey(canonical) === pathKey(homedir()) || !(await lstat(canonical).catch(() => null))?.isDirectory()) {
      return { status: "unavailable", sources: [] };
    }
    try { await verifyNativeFileTarget(canonical, "."); }
    catch { return { status: "unavailable", sources: [] }; }

    if (knowledgeDirectory && project.knowledgeIds.length) {
      const knowledge = await createKnowledgeWorkspace({ baseDirectory: knowledgeDirectory, workspaceRoot: project.root });
      for (const id of project.knowledgeIds.slice(0, 3)) {
        signal?.throwIfAborted();
        try {
          const store = await knowledge.open(id);
          const result = await store.readKnowledge({ query: term, limit: 2 });
          for (const fact of result.facts || []) {
            const preview = excerpt(fact.content, 460);
            if (preview) hits.push({ kind: "knowledge", path: text(fact.title, 120) || "项目知识", preview,
              advisory: true, warnings: fact.warnings || [] });
          }
        } catch { incomplete = true; }
      }
    }
    if (!term || /^(?:概况|概览|overview|summary)$/i.test(term)) {
      for (const path of README) {
        const preview = await smallRead(canonical, path, signal);
        if (preview) { hits.push({ kind: "file", path, line: 1, preview }); break; }
      }
    } else {
      const guard = await requiresGuardedFileSearch(canonical, canonical);
      const authorizePath = guard ? async path => {
        if (!allowedFile(relative(canonical, path))) throw Object.assign(new Error("Excluded path"), { code: "FILE_ACCESS_DENIED" });
        await verifyNativeFileTarget(canonical, path);
      } : null;
      const options = { workspaceRoot: canonical, requestedPath: ".", signal, timeoutMs: 3500, authorizePath,
        includeGlobs: [TEXT], excludeGlobs: EXCLUDES, maxResults: 8 };
      const filename = term.split(/[/\\]/).at(-1);
      if (/^[^\s:*?<>|]+\.[a-z0-9]{1,8}$/i.test(filename)) {
        try {
          const found = await findWorkspaceFiles({ ...options, query: filename });
          for (const match of found.results.slice(0, 2)) {
            const preview = await smallRead(canonical, match.path, signal);
            if (preview) hits.push({ kind: "file", path: match.path, line: 1, preview });
          }
        } catch (error) { if (signal?.aborted) throw error; incomplete = true; }
      }
      if (!hits.some(item => item.kind === "file")) {
        try {
          const found = await searchWorkspaceText({ ...options, query: term, caseSensitive: false, maxFileBytes: 600_000 });
          for (const match of found.results || []) {
            if (!allowedFile(match.path)) continue;
            const preview = excerpt(match.preview, 320);
            if (preview && preview !== "[redacted]") hits.push({ kind: "file", path: match.path, line: match.line, preview });
          }
          incomplete ||= Boolean(found.truncated);
        } catch (error) { if (signal?.aborted) throw error; incomplete = true; }
      }
    }
    signal?.throwIfAborted();
    return { status: hits.length ? "found" : "no_match", project: project.title, incomplete,
      sources: hits.slice(0, 7).map(hit => ({ project: project.title, ...hit })) };
  });
}
