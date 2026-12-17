import { readTextPage } from "./text-reader.js";
import { findWorkspaceFiles } from './workspace-file-search.js';
import { runIsolatedVerification } from './isolated-verification.js';
import { evaluateNumericData } from './numeric-check.js';
import { readBounded } from './task-acceptance.js';
import { mutateWorkspaceFiles, prepareFileDeletion } from "./workspace-mutations.js";
import { createWorkspaceArchive } from './workspace-archive.js';
import { prepareSafeProcessWorkspace } from '../sandbox-runtime.js';
import { markToolPreflightFailure, toolPreflightError } from './durable-run.js';
import { cleanupTemporaryCheck, registerTemporaryCheck, validateTemporaryCheckCreation, prepareTemporaryCheckUpdate, completeTemporaryCheckUpdate } from "./temporary-check-files.js";
import { readSkillResource, searchSkills } from "../skill-resources.js";
import { wordImageInfo } from "../word-images.js";
import { createHash } from "node:crypto";
import { lstat, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { extname, isAbsolute, relative, join, basename } from "node:path";
import { parseWorkspacePatch, applyWorkspacePatch } from './workspace-patch.js';
import {
  MAX_OFFICE_FILE_BYTES,
  OFFICE_CREATE_TOOL_NAMES,
  createOfficeArtifact,
  inspectOfficeArtifact,
  isOfficePath,
} from "../office-tools.js";
import { MAX_ATTACHMENT_BYTES, extractPdfText } from "../attachment-parser.js";
import { executeBrowserTool, isBrowserToolName } from "../browser-runtime.js";
import { isWebToolName } from './web-tools.js';
import {
  parseGitHubJson,
  runGitHubCli as defaultRunGitHubCli,
} from "./github-runtime.js";
import { installLanguageServer as defaultInstallLanguageServer } from "./lsp-installer.js";
import { toWorkspaceRelativePath } from "./workspace-runtime.js";
import { fileLinkError } from '../file-link-check.js';
import { getGitHubAuthStatus } from "../workbench/git-setup.js";
import { agentPresentationKind } from "../workbench/preview-path.js";
import { NATIVE_FILE_TOOLS, verifyNativeFileTarget, verifyExternalFileTarget, filePathInside, outsideFileAccessEnabled, requiresGuardedFileSearch } from "./file-access-policy.js";

function countExactOccurrences(content, searchText) {
  let count = 0;
  let offset = 0;
  while (offset <= content.length - searchText.length) {
    const index = content.indexOf(searchText, offset);
    if (index === -1) break;
    count += 1;
    offset = index + searchText.length;
  }
  return count;
}

function createAbortError() {
  const error = new Error("The run was interrupted.");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw createAbortError();
}

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

function paginateContent(content, input, maximumChars) {
  const limit = Math.max(1, Math.min(maximumChars, Number(input.limit) || 60_000));
  const hasLineRange = Number.isInteger(input.start_line) || Number.isInteger(input.end_line);
  if (hasLineRange) {
    const lines = String(content).replace(/\r\n/g, "\n").split("\n");
    const startLine = Math.max(1, Number(input.start_line) || 1);
    const endLine = Math.max(startLine, Math.min(lines.length, Number(input.end_line) || startLine + 999));
    const selected = lines.slice(startLine - 1, endLine).join("\n");
    const page = selected.slice(0, limit);
    const start = lines.slice(0, startLine - 1).reduce((sum, line) => sum + line.length + 1, 0);
    return {
      readRange: { start, end: start + page.length + (page.length === selected.length && endLine < lines.length ? 1 : 0) },
      content: page,
      startLine,
      endLine: startLine + page.split("\n").length - 1,
      totalLines: lines.length,
      truncated: page.length < selected.length || endLine < lines.length,
      hasMore: page.length < selected.length || endLine < lines.length,
      nextStartLine: page.length < selected.length
        ? startLine + page.split("\n").length - 1
        : endLine < lines.length ? endLine + 1 : null,
    };
  }
  const offset = Math.max(0, Number(input.offset) || 0);
  const page = String(content).slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  return {
    readRange: {
      start: String(content).slice(0, offset).replace(/\r\n/g, "\n").length,
      end: String(content).slice(0, nextOffset).replace(/\r\n/g, "\n").length,
    },
    content: page,
    offset,
    nextOffset: nextOffset < content.length ? nextOffset : null,
    totalChars: content.length,
    truncated: nextOffset < content.length,
    hasMore: nextOffset < content.length,
  };
}

function normalizeGitPath(value) {
  const path = String(value || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!path || isAbsolute(path) || path.includes("\0") || path.split("/").includes("..")) {
    throw new Error(`Unsafe Git path: ${path || "unknown"}`);
  }
  return path;
}

function normalizeGitToken(value, label, fallback = "") {
  const token = String(value || fallback).trim();
  if (!token || token.startsWith("-") || !/^[A-Za-z0-9._\/-]+$/.test(token)) {
    throw new Error(`Invalid ${label}.`);
  }
  return token;
}

function normalizeGitRemoteUrl(value) {
  const url = String(value || "").trim();
  if (!url || url.length > 2048 || url.startsWith("-") || /[\0\r\n]/.test(url)) {
    throw new Error("Invalid Git remote URL.");
  }
  return url;
}

function normalizeGitHubRepoName(value) {
  const name = String(value || "").trim();
  if (!name) return "";
  if (name.startsWith("-") || !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?$/.test(name)) {
    throw new Error("Invalid GitHub repository name.");
  }
  return name;
}

export function createNativeToolExecutor({
  verifyExistingTarget: workspaceVerifyExisting,
  verifyWritableTarget: workspaceVerifyWritable,
  searchWorkspaceText,
  calculateLineChanges,
  runGitCommand,
  runGitHubCli = defaultRunGitHubCli,
  installLanguageServer = defaultInstallLanguageServer,
  limits = {},
} = {}) {
  for (const [name, value] of Object.entries({
    verifyExistingTarget: workspaceVerifyExisting,
    verifyWritableTarget: workspaceVerifyWritable,
    searchWorkspaceText,
    calculateLineChanges,
    runGitCommand,
    runGitHubCli,
    installLanguageServer,
  })) {
    if (typeof value !== "function") {
      throw new Error(`Native tool executor requires ${name}.`);
    }
  }

  const maxFileReadChars = Number(limits.maxFileReadChars) || 120_000;
  const maxFileWriteChars = Number(limits.maxFileWriteChars) || 200_000;
  const maxDirectoryEntries = Number(limits.maxDirectoryEntries) || 200;
  const maxCommandChars = Number(limits.maxCommandChars) || 2_000;
  const maxCommandOutputChars = Number(limits.maxCommandOutputChars) || 80_000;
  const maxSearchResults = Number(limits.maxSearchResults) || 200;
  const maxPatchTextChars = Number(limits.maxPatchTextChars) || 120_000;
  const maxPatchedFileChars = Number(limits.maxPatchedFileChars) || maxFileWriteChars * 6;
  const maxGitDiffChars = Number(limits.maxGitDiffChars) || 120_000;

  return async function executeAuthorizedTool({
    toolCall,
    onSteering,
    toolName = toolCall.function.name,
    input,
    workspaceRoot,
    userSkillsDirectory = "",
    signal,
    sandboxExecutor,
    sandboxStatus = null,
    workspaceArchive = null,
    automaticPreviewAction = null,
    automaticPreview = false,
    localHtml = false,
    permissionDecision = null,
    sandboxDataDirectory = null,
    dependencyWorkspaceRoot = workspaceRoot,
    safeDependencySession = null,
    browserRuntime = null,
    webRuntime = null,
    processManager = null,
    lspManager = null,
    workbenchPresent = null,
    browserPresentationAllowed = true,
    roleTools = null,
    appearanceTools = null,
    skillInstaller = null,
    onSearchProgress = null,
  }) {
    throwIfAborted(signal);
    if (toolName === 'install_workspace_skill') {
      if (!skillInstaller) throw Error('技能安装仅限当前桌面主 Agent。');
      return { modelResult: await skillInstaller(input) };
    }
    if (["list_aporiax_themes", "create_aporiax_theme"].includes(toolName)) {
      if (!appearanceTools) throw new Error('外观工具仅限桌面主 Agent。');
      return { modelResult: await appearanceTools(toolName, input) };
    }
    if (["list_agent_roles", "manage_agent_role"].includes(toolName)) {
      if (!roleTools) throw new Error('角色管理仅限当前桌面主 Agent。');
      return { modelResult: await roleTools(toolName, input) };
    }
    const verifyExistingTarget = NATIVE_FILE_TOOLS.has(toolName)
      ? (root, path) => verifyNativeFileTarget(root, path) : workspaceVerifyExisting;
    const verifyWritableTarget = NATIVE_FILE_TOOLS.has(toolName)
      ? (root, path) => verifyNativeFileTarget(root, path, { writable: true }) : workspaceVerifyWritable;

    if (toolName === "read_skill_resource") {
      return { modelResult: await readSkillResource({ workspaceRoot, userSkillsDirectory }, input) };
    }
    if (toolName === "search_skills") {
      return { modelResult: await searchSkills({ workspaceRoot, userSkillsDirectory }, input) };
    }
    if (toolName === 'verify_numeric_data') {
      const bytes = await readBounded(workspaceRoot, input.path);
      return { modelResult: { ...evaluateNumericData(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), input), path: input.path, sha256: createHash('sha256').update(bytes).digest('hex'), checkedAt: new Date().toISOString() } };
    }

    if (isWebToolName(toolName)) {
      if (!webRuntime) throw new Error('AporiaX Web runtime is unavailable.');
      return { modelResult: await webRuntime.execute(toolName, input, { signal }) };
    }
    if (isBrowserToolName(toolName)) {
      if (toolName === 'browser_open' && localHtml) {
        if (!browserRuntime?.openWorkspaceHtml) throw Error('Workspace HTML previews require the desktop workbench.');
        return { modelResult: await browserRuntime.openWorkspaceHtml(workspaceRoot, input.url.trim()) };
      }
      if (toolName === 'browser_open' && automaticPreview && browserRuntime?.openTaskUrl)
        return { modelResult: await browserRuntime.openTaskUrl(input) };
      if (toolName === 'browser_select' && (!Array.isArray(input.values) || !input.values.length || input.values.length > 30 || input.values.some(value => typeof value !== 'string'))) throw Error('Invalid select values.');
      if (automaticPreviewAction) return { modelResult: await automaticPreviewAction(input) };
      if (toolName === 'browser_upload') {
        if (input.mode !== undefined && !['input', 'drop'].includes(input.mode)) throw Error('Invalid upload mode.');
        if (!Array.isArray(input.paths) || !input.paths.length || input.paths.length > 8) throw Error('Choose between one and eight workspace files.');
        const files = []; let total = 0;
        for (const path of input.paths) {
          const target = await workspaceVerifyExisting(workspaceRoot, path);
          const bytes = await readBounded(workspaceRoot, path, 16 * 1024 * 1024);
          if ((total += bytes.length) > 32 * 1024 * 1024) throw Error('Upload files exceed the 32 MB total limit.');
          const mimeType = ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.pdf': 'application/pdf', '.txt': 'text/plain', '.json': 'application/json', '.csv': 'text/csv' })[extname(target).toLowerCase()] || 'application/octet-stream';
          files.push({ name: basename(target), mimeType, bytes: bytes.length, data: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex') });
        }
        input = { ...input, files };
      }
      return {
        modelResult: await executeBrowserTool(browserRuntime, toolName, input),
      };
    }

    if (toolName === "list_directory") {
      const directoryPath = await verifyExistingTarget(workspaceRoot, input.path);
      const directoryStats = await lstat(directoryPath);
      if (!directoryStats.isDirectory()) {
        throw new Error("The requested path is not a directory.");
      }
      const entries = await readdir(directoryPath, { withFileTypes: true });
      return {
        modelResult: {
          path: input.path,
          entries: entries.slice(0, maxDirectoryEntries).map((entry) => ({
            name: entry.name,
            type: entry.isDirectory()
              ? "directory"
              : entry.isFile()
                ? "file"
                : "other",
          })),
          truncated: entries.length > maxDirectoryEntries,
        },
      };
    }

    if (OFFICE_CREATE_TOOL_NAMES.has(toolName)) {
      const filePath = await verifyWritableTarget(workspaceRoot, input.path);
      let previousBuffer = Buffer.alloc(0);
      let created = true;
      try {
        previousBuffer = await readFile(filePath);
        created = false;
        if (previousBuffer.length > MAX_OFFICE_FILE_BYTES) {
          throw new Error(
            `Existing Office file exceeds the ${Math.floor(MAX_OFFICE_FILE_BYTES / 1_000_000)} MB checkpoint limit.`,
          );
        }
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      const wordImages = new Map();
      if (toolName === "create_word_document") {
        let totalImageBytes = 0;
        for (const block of input.blocks || []) {
          if (block?.type !== "image" || wordImages.has(block.path)) continue;
          if (wordImages.size >= 20) throw new Error("Word documents support at most 20 distinct images.");
          const imagePath = await verifyExistingTarget(workspaceRoot, block.path);
          const stats = await lstat(imagePath);
          if (!stats.isFile() || stats.size > MAX_OFFICE_FILE_BYTES) throw new Error("Invalid or oversized Word image.");
          const data = await readFile(imagePath);
          totalImageBytes += data.length;
          if (totalImageBytes > MAX_OFFICE_FILE_BYTES) throw new Error("Word images exceed the 8 MB total limit.");
          wordImages.set(block.path, wordImageInfo(data));
        }
      }
      const generated = await createOfficeArtifact(toolName, { ...input, _wordImages: wordImages });
      throwIfAborted(signal);
      await mutateWorkspaceFiles({ workspaceRoot, signal, edits: [{ path: filePath, before: created ? null : previousBuffer, after: generated.buffer }] });
      return {
        modelResult: {
          path: generated.path,
          bytesWritten: generated.buffer.length,
          created,
          artifact: generated.artifact,
          additions: 0,
          deletions: 0,
        },
        change: {
          path: generated.path,
          beforeContent: previousBuffer.toString("base64"),
          afterContent: generated.buffer.toString("base64"),
          beforeMissing: created,
          afterMissing: false,
          binary: true,
          artifact: generated.artifact,
          created,
          reverted: false,
          additions: 0,
          deletions: 0,
        },
      };
    }

    if (toolName === "inspect_office_file") {
      if (!isOfficePath(input.path)) {
        throw new Error("Only .docx, .pptx, and .xlsx files can be inspected.");
      }
      const filePath = await verifyExistingTarget(workspaceRoot, input.path);
      const fileStats = await lstat(filePath);
      if (!fileStats.isFile()) {
        throw new Error("The requested path is not a file.");
      }
      if (fileStats.size > MAX_OFFICE_FILE_BYTES) {
        throw new Error(
          `Office inspection is limited to ${Math.floor(MAX_OFFICE_FILE_BYTES / 1_000_000)} MB.`,
        );
      }
      const inspection = await inspectOfficeArtifact(input.path, await readFile(filePath));
      return { modelResult: { path: input.path, inspection } };
    }

    if (toolName === "read_file" || toolName === "read_external_file") {
      if (isOfficePath(input.path)) {
        throw new Error("Office files are binary. Use inspect_office_file instead of read_file.");
      }
      let filePath;
      if (toolName === "read_external_file") {
        filePath = await verifyExternalFileTarget(workspaceRoot, input.path);
      } else {
        filePath = await verifyExistingTarget(workspaceRoot, input.path);
      }
      const fileStats = await lstat(filePath);
      if (!fileStats.isFile()) {
        throw new Error("The requested path is not a file.");
      }
      if (extname(input.path).toLowerCase() === ".pdf") {
        if (fileStats.size > MAX_ATTACHMENT_BYTES) {
          throw new Error("PDF reading is limited to 8 MB.");
        }
        const requestedEnd = Math.min(
          1_000_000,
          Math.max(60_000, (Number(input.offset) || 0) + (Number(input.limit) || 60_000)),
        );
        const pdfBuffer = await readFile(filePath);
        const pdf = await extractPdfText(pdfBuffer, {
          maxChars: requestedEnd,
        });
        const page = paginateContent(pdf.content, input, maxFileReadChars);
        return {
          modelResult: {
            path: input.path,
            ...pdf,
            ...page,
            sha256: sha256(pdfBuffer),
            external: toolName === "read_external_file" || !filePathInside(workspaceRoot, filePath),
            content: pdf.requiresOcr
              ? `${page.content}\n\n[系统提示：该 PDF 没有可提取文本，可能是扫描件，需要 OCR。]`
              : page.content,
          },
        };
      }
      const page = await readTextPage(filePath, input, maxFileReadChars, signal);
      return { modelResult: { path: input.path, ...page, external: toolName === "read_external_file" || !filePathInside(workspaceRoot, filePath) } };
    }

    if (toolName === "search_text" || toolName === 'find_files') {
      const searchPath = await verifyExistingTarget(workspaceRoot, input.path || ".");
      const external = !filePathInside(workspaceRoot, searchPath);
      const maxResults = Number.isInteger(input.max_results)
        ? Math.min(maxSearchResults, Math.max(1, input.max_results))
        : 80;
      const guarded = await requiresGuardedFileSearch(workspaceRoot, searchPath);
      const search = toolName === 'find_files' ? findWorkspaceFiles : searchWorkspaceText;
      const result = await search({
          workspaceRoot: external ? searchPath : workspaceRoot,
          requestedPath: external ? "." : input.path || ".",
          authorizePath: guarded ? path => verifyNativeFileTarget(workspaceRoot, path) : null,
          query: input.query,
          caseSensitive: Boolean(input.case_sensitive),
          maxResults,
          mode: input.mode || "literal",
          includeGlobs: input.include_glob || [],
          excludeGlobs: input.exclude_glob || [],
          signal,
          onProgress: onSearchProgress,
          ...(toolName === 'find_files' ? { refresh: input.refresh === true } : {}),
        });
      return { modelResult: { ...result, path: input.path || ".", external,
        results: external ? result.results.map(entry => ({ ...entry, path: join(searchPath, entry.path) })) : result.results } };
    }

    if (toolName === "cleanup_temporary_check") {
      const result = await cleanupTemporaryCheck(workspaceRoot, input.path, { signal });
      const { beforeContent, ...modelResult } = result;
      return { modelResult, change: { path: input.path, beforeContent, afterContent: "", beforeMissing: false,
        afterMissing: true, deleted: true, ...calculateLineChanges(beforeContent, "") } };
    }

    let fileMutationCommitted = false;
    try {
    if (toolName === "write_file") {
      if (
        typeof input.content !== "string" ||
        input.content.length > maxFileWriteChars
      ) {
        throw new Error(
          `File content must be at most ${maxFileWriteChars} characters.`,
        );
      }
      const filePath = await verifyWritableTarget(workspaceRoot, input.path);
      let previousContent = "";
      let created = true;
      try {
        previousContent = await readFile(filePath, "utf8");
        created = false;
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      if (input.temporary_self_check === true) await validateTemporaryCheckCreation(workspaceRoot, input.path, { created, content: input.content });
      const temporaryUpdate = created ? null : await prepareTemporaryCheckUpdate(workspaceRoot, input.path, previousContent);
      const lineChanges = calculateLineChanges(previousContent, input.content);
      throwIfAborted(signal);
      fileMutationCommitted = true;
      await mutateWorkspaceFiles({ workspaceRoot, signal, edits: [{ path: filePath, before: created ? null : Buffer.from(previousContent), after: Buffer.from(input.content) }] });
      const temporaryRetained = await completeTemporaryCheckUpdate(temporaryUpdate, input.content);
      const newRegistration = input.temporary_self_check === true && created;
      const persistent = newRegistration && await registerTemporaryCheck(workspaceRoot, input.path, input.content);
      return {
        modelResult: {
          path: input.path,
          bytesWritten: Buffer.byteLength(input.content, "utf8"),
          created,
          ...(temporaryUpdate ? { temporarySelfCheck: temporaryRetained, cleanupTool: temporaryRetained ? 'cleanup_temporary_check' : null } : {}),
          ...(newRegistration ? { temporarySelfCheck: true, cleanupTool: "cleanup_temporary_check",
            cleanupScope: persistent ? "workspace" : "current_run" } : {}),
          ...lineChanges,
        },
        change: {
          path: input.path,
          beforeContent: previousContent,
          afterContent: input.content,
          beforeMissing: created,
          afterMissing: false,
          created,
          reverted: false,
          ...lineChanges,
        },
      };
    }

    if (toolName === 'delete_file') {
      const { filePath, previous, beforeContent, binary, sha256, bytes, fileBacked } = await prepareFileDeletion(workspaceRoot, input, { signal });
      let recovery = null;
      if (!input.dry_run) { fileMutationCommitted = true; recovery = await mutateWorkspaceFiles({ workspaceRoot, signal, edits: [{ path: filePath, before: previous, after: null }] }); }
      return { modelResult: { path: input.path, deleted: !input.dry_run, dryRun: Boolean(input.dry_run), bytes, sha256, recoverable: recovery?.status === 'committed' },
        ...(input.dry_run ? {} : { change: { path: input.path, beforeContent, afterContent: '', beforeMissing: false, afterMissing: true, deleted: true, created: false, reverted: false, binary,
          ...(fileBacked ? { source: 'file-deletion', fileSnapshot: { manifestPath: recovery.manifestPath, sha256, bytes }, artifact: { label: '文件快照' }, additions: 0, deletions: 0 } : calculateLineChanges(beforeContent, '')) } }) };
    }
    if (toolName === "apply_patch") {
      if (typeof input.patch === "string" && input.patch.trim()) {
        if (input.patch.length > maxPatchTextChars) {
          throw new Error(`Unified patch must be at most ${maxPatchTextChars} characters.`);
        }
        const filePatches = parseWorkspacePatch(input.patch);
        if (!filePatches.length || filePatches.length > 50) {
          throw new Error("Unified patch must contain between 1 and 50 file patches.");
        }
        const prepared = [];
        for (const filePatch of filePatches) {
          const path = filePatch.path;
          if (!path || (!outsideFileAccessEnabled() && (isAbsolute(path) || path.split("/").includes("..")))) {
            throw new Error(`Unsafe unified patch path: ${path || "unknown"}`);
          }
          const filePath = await verifyWritableTarget(workspaceRoot, path);
          let previousContent = "";
          let created = filePatch.kind === 'add';
          const deleted = filePatch.kind === 'delete';
          try {
            previousContent = await readFile(filePath, "utf8");
            if (created) throw new Error('PATCH_TARGET_EXISTS: Add File cannot overwrite an existing file. Use Update File.');
            created = false;
          } catch (error) {
            if (error?.code !== "ENOENT" || !created) throw error;
          }
          if (input.expected_sha256 && filePatches.length === 1 && sha256(previousContent) !== input.expected_sha256.toLowerCase()) {
            throw new Error("Patch precondition failed because the file SHA-256 changed.");
          }
          const nextContent = applyWorkspacePatch(previousContent, filePatch);
          if (nextContent === false) {
            throw new Error(`Unified patch context did not match: ${path}`);
          }
          if (nextContent.length > maxPatchedFileChars) {
            throw new Error(`Patched file exceeds ${maxPatchedFileChars} characters: ${path}`);
          }
          const lineChanges = calculateLineChanges(previousContent, nextContent);
          prepared.push({
            temporaryUpdate: created ? null : await prepareTemporaryCheckUpdate(workspaceRoot, path, previousContent),
            path,
            filePath,
            previousContent,
            nextContent,
            created,
            deleted,
            change: {
              path,
              beforeContent: previousContent,
              afterContent: nextContent,
              beforeMissing: created,
              afterMissing: deleted,
              deleted,
              created,
              reverted: false,
              ...lineChanges,
            },
          });
        }
        if (!input.dry_run) {
          fileMutationCommitted = true;
          await mutateWorkspaceFiles({ workspaceRoot, signal, edits: prepared.map((item) => ({
            path: item.filePath,
            before: item.created ? null : Buffer.from(item.previousContent),
            after: item.deleted ? null : Buffer.from(item.nextContent),
          })) });
          for (const item of prepared) await completeTemporaryCheckUpdate(item.temporaryUpdate, item.deleted ? null : item.nextContent);
        }
        return {
          modelResult: {
            path: prepared.length === 1 ? prepared[0].path : null,
            dryRun: Boolean(input.dry_run),
            files: prepared.map((item) => ({
              path: item.path,
              created: item.created,
              deleted: item.deleted,
              ...calculateLineChanges(item.previousContent, item.nextContent),
            })),
          },
          ...(input.dry_run ? {} : { changes: prepared.map((item) => item.change) }),
        };
      }
      if (
        typeof input.old_text !== "string" ||
        !input.old_text ||
        typeof input.new_text !== "string" ||
        input.old_text.length > maxPatchTextChars ||
        input.new_text.length > maxPatchTextChars
      ) {
        throw new Error(
          `Patch text must be non-empty and at most ${maxPatchTextChars} characters.`,
        );
      }
      const filePath = await verifyWritableTarget(workspaceRoot, input.path);
      const previousContent = await readFile(filePath, "utf8");
      if (input.expected_sha256 && sha256(previousContent) !== input.expected_sha256.toLowerCase()) {
        throw new Error("Patch precondition failed because the file SHA-256 changed.");
      }
      const occurrences = countExactOccurrences(previousContent, input.old_text);
      if (occurrences === 0) {
        throw new Error("Patch failed because old_text was not found.");
      }
      if (!input.replace_all && occurrences !== 1) {
        throw new Error(
          `Patch is ambiguous because old_text occurs ${occurrences} times.`,
        );
      }
      const nextContent = input.replace_all
        ? previousContent.split(input.old_text).join(input.new_text)
        : previousContent.replace(input.old_text, input.new_text);
      if (nextContent.length > maxPatchedFileChars) {
        throw new Error(
          `Patched file must be at most ${maxPatchedFileChars} characters.`,
        );
      }
      const lineChanges = calculateLineChanges(previousContent, nextContent);
      if (!input.dry_run) {
        const temporaryUpdate = await prepareTemporaryCheckUpdate(workspaceRoot, input.path, previousContent);
        throwIfAborted(signal);
        fileMutationCommitted = true;
        await mutateWorkspaceFiles({ workspaceRoot, signal, edits: [{ path: filePath, before: Buffer.from(previousContent), after: Buffer.from(nextContent) }] });
        await completeTemporaryCheckUpdate(temporaryUpdate, nextContent);
      }
      return {
        modelResult: {
          path: input.path,
          replacements: input.replace_all ? occurrences : 1,
          dryRun: Boolean(input.dry_run),
          bytesWritten: Buffer.byteLength(nextContent, "utf8"),
          created: false,
          ...lineChanges,
        },
        ...(input.dry_run ? {} : { change: {
          path: input.path,
          beforeContent: previousContent,
          afterContent: nextContent,
          beforeMissing: false,
          afterMissing: false,
          created: false,
          reverted: false,
          ...lineChanges,
        } }),
      };
    }

    } catch (error) {
      if (!fileMutationCommitted) markToolPreflightFailure(error);
      throw error;
    }

    if (toolName === "lsp") {
      if (!lspManager) throw new Error("LSP runtime is unavailable for this task.");
      return { modelResult: await lspManager.execute(input) };
    }

    if (toolName === "lsp_install") {
      return { modelResult: await installLanguageServer({ language: input.language, signal }) };
    }

    if (toolName === 'verify_project') {
      return { modelResult: await runIsolatedVerification({ workspaceRoot, dependencyWorkspaceRoot, input, signal, sandboxStatus }) };
    }
    if (toolName === "run_command") {
      if (input.timeout_ms !== undefined && (!Number.isSafeInteger(input.timeout_ms) || input.timeout_ms < 1 || input.timeout_ms > 2147483647)) throw Error('Invalid command timeout_ms.');
      if (
        typeof input.command !== "string" ||
        !input.command.trim() ||
        input.command.length > maxCommandChars
      ) {
        throw new Error(
          `Command must be between 1 and ${maxCommandChars} characters.`,
        );
      }
      const commandDirectory = await verifyExistingTarget(
        workspaceRoot,
        input.cwd || ".",
      );
      const commandDirectoryStats = await lstat(commandDirectory);
      if (!commandDirectoryStats.isDirectory()) {
        throw new Error("The command working directory is not a directory.");
      }
      if (workspaceArchive) {
        const timeout = input.timeout_ms == null ? null : AbortSignal.timeout(input.timeout_ms);
        const archiveSignal = timeout && signal ? AbortSignal.any([signal, timeout]) : timeout || signal;
        const output = await createWorkspaceArchive({ archive: workspaceArchive, workspaceRoot, cwd: commandDirectory, signal: archiveSignal });
        return { modelResult: { command: input.command.trim(), cwd: input.cwd || '.', exitCode: 0,
          stdout: `Created ${output.path} (${output.files} files)`, stderr: '', timedOut: false,
          backend: 'native-archive', ...output } };
      }
      const result = await sandboxExecutor({
        command: input.command.trim(),
        workspaceRoot,
        cwd: commandDirectory,
        signal,
        sandboxStatus,
        timeoutMs: input.timeout_ms ?? null,
        dependencyWorkspaceRoot,
      });
      return {
        modelResult: {
          command: input.command.trim(),
          cwd: input.cwd || ".",
          ...result,
        },
      };
    }

    if (toolName === "start_process") {
      if (!processManager) throw new Error("Persistent terminal runtime is unavailable.");
      if (typeof input.command !== "string" || !input.command.trim() || input.command.length > maxCommandChars) {
        throw new Error(`Command must be between 1 and ${maxCommandChars} characters.`);
      }
      const commandDirectory = await verifyExistingTarget(workspaceRoot, input.cwd || ".");
      if (!(await lstat(commandDirectory)).isDirectory()) {
        throw new Error("The process working directory is not a directory.");
      }
      const executionMode = permissionDecision?.backend.mode;
      let snapshot = null;
      if (executionMode === 'safe') {
        try { snapshot = await prepareSafeProcessWorkspace({ workspaceRoot, cwd: commandDirectory, signal, localSandboxBaseDirectory: sandboxDataDirectory,
          dependencySession: safeDependencySession, dependencyWorkspaceRoot }); }
        catch (error) { if (error?.name === 'AbortError') throw error; throw toolPreflightError('SAFE_PREVIEW_COPY_FAILED', error.message); }
      }
      try {
        throwIfAborted(signal);
        return { modelResult: processManager.start({ command: input.command.trim(), cwd: commandDirectory, snapshot, executionMode, projectCwd: commandDirectory }) };
      } catch (error) { await snapshot?.close().catch(() => {}); throw error; }
    }

    if (toolName === "read_process") {
      if (!processManager) throw new Error("Persistent terminal runtime is unavailable.");
      return {
        modelResult: processManager.read({
          processId: input.process_id,
          cursor: input.cursor,
          maxChars: input.max_chars,
        }),
      };
    }

    if (toolName === "wait_process") {
      if (!processManager?.wait) throw new Error("Process wait runtime is unavailable.");
      return { modelResult: await processManager.wait({ processId: input.process_id, cursor: input.cursor ?? 0,
        maxChars: input.max_chars, timeoutMs: input.timeout_ms ?? 30000, until: input.until || "output", signal,
        onSteering }) };
    }

    if (toolName === "write_stdin") {
      if (!processManager) throw new Error("Persistent terminal runtime is unavailable.");
      return {
        modelResult: processManager.write({
          processId: input.process_id,
          data: input.data,
          close: input.close,
        }),
      };
    }

    if (toolName === "kill_process") {
      if (!processManager) throw new Error("Persistent terminal runtime is unavailable.");
      return { modelResult: await processManager.kill(input.process_id) };
    }

    if (toolName === "present_to_user") {
      if (!workbenchPresent) {
        return {
          modelResult: {
            presented: false,
            reason: "Workbench presentation is only available in the AporiaX desktop app.",
          },
        };
      }
      const files = [];
      if (typeof input.path === "string" && input.path.trim()) files.push(input.path.trim());
      if (Array.isArray(input.files)) {
        for (const value of input.files) {
          if (typeof value === "string" && value.trim()) files.push(value.trim());
        }
      }
      const uniqueFiles = [...new Set(files)].slice(0, 8);
      const processId = typeof input.process_id === "string" ? input.process_id.trim() : "";
      const url = typeof input.url === "string" ? input.url.trim() : "";
      if (!uniqueFiles.length && !processId && !url && input.show_browser !== true) {
        throw new Error("Specify files, a process, or a browser page to show the user.");
      }
      const presented = { files: [], processId: null, browser: false, url: "", htmlPreviews: [], linkOnly: [] };
      for (const path of uniqueFiles) {
        try {
          const verified = await verifyExistingTarget(workspaceRoot, path);
          if (!(await lstat(verified)).isFile()) throw new Error("The target is not a file.");
        }
        catch (error) { throw fileLinkError(error, path); }
        const relativePath = toWorkspaceRelativePath(workspaceRoot, path);
        const kind = agentPresentationKind(relativePath);
        if (kind === "browser" && browserPresentationAllowed && workbenchPresent.html) {
          try {
            const preview = await workbenchPresent.html(relativePath, { automaticPreview });
            if (!preview?.url) throw new Error("HTML preview did not open.");
            presented.browser = true;
            presented.htmlPreviews.push({ path: relativePath, previewUrl: preview.url, verifiedInteractions: false });
          } catch (error) {
            throwIfAborted(signal);
            presented.linkOnly.push({ path: relativePath, reason: error.message || "HTML preview unavailable." });
          }
        } else if (kind === "document" && workbenchPresent.file) {
          workbenchPresent.file(relativePath, input.line);
          presented.files.push(relativePath);
        } else {
          presented.linkOnly.push({ path: relativePath, reason: kind === "link" ?
            "Source files are not opened automatically. Return a clickable workspace-relative Markdown link." :
            "Preview unavailable. Return a clickable workspace-relative Markdown link." });
        }
      }
      if (processId) {
        const lifecycle = workbenchPresent.process?.(processId);
        if (lifecycle) presented.processLifecycle = lifecycle;
        if (lifecycle) presented.processId = processId;
      }
      if (!browserPresentationAllowed && (url || input.show_browser === true)) {
        presented.browserUnavailable = "Browser presentation is disabled by the task policy.";
      } else if (url) {
        if (!browserRuntime) throw new Error("AporiaX Browser runtime is unavailable.");
        if (automaticPreview && browserRuntime.openTaskUrl) await browserRuntime.openTaskUrl({ url });
        else await browserRuntime.open({ url });
        presented.browser = Boolean(workbenchPresent.browser?.()) || presented.browser;
        presented.url = url;
        presented.previewLifecycle = workbenchPresent.lifecycle?.(url) || { owner: 'external-or-unknown', survivesTask: 'unknown', stoppedByTask: false };
      }
      if (browserPresentationAllowed && !url && input.show_browser === true) {
        presented.browser = Boolean(workbenchPresent.browser?.()) || presented.browser;
      }
      return { modelResult: { presented: Boolean(presented.browser || presented.processId || presented.files.length), ...presented } };
    }

    if (toolName === "git_status") {
      const result = await runGitCommand({
        args: ["status", "--short", "--branch", "--untracked-files=all"],
        cwd: workspaceRoot,
        signal,
      });
      if (result.exitCode !== 0) {
        if (/not a git repository/i.test(result.stderr)) {
          return {
            modelResult: {
              applicable: false,
              skipped: true,
              reason: "当前工作区不是 Git 仓库",
            },
          };
        }
        throw new Error(
          result.stderr.trim() ||
            "Unable to read Git status. The workspace may not be a repository.",
        );
      }
      return {
        modelResult: {
          branchAndChanges: result.stdout.trim(),
          clean: !result.stdout
            .split(/\r?\n/)
            .some((line) => line && !line.startsWith("##")),
          truncated: result.stdout.length >= maxCommandOutputChars,
        },
      };
    }

    if (toolName === "git_diff") {
      let requestedPath = null;
      if (input.path !== undefined) {
        if (
          typeof input.path !== "string" ||
          !input.path.trim() ||
          input.path.includes("\0")
        ) {
          throw new Error("Git diff path must be a workspace-relative path.");
        }
        const verifiedPath = await verifyExistingTarget(workspaceRoot, input.path);
        requestedPath = relative(workspaceRoot, verifiedPath).replace(/\\/g, "/");
      }
      const args = [
        "diff",
        "--no-ext-diff",
        "--no-color",
        ...(input.staged ? ["--cached"] : []),
        ...(requestedPath ? ["--", requestedPath] : []),
      ];
      const result = await runGitCommand({ args, cwd: workspaceRoot, signal });
      if (result.exitCode !== 0) {
        throw new Error(
          result.stderr.trim() ||
            "Unable to read Git diff. The workspace may not be a repository.",
        );
      }
      return {
        modelResult: {
          path: requestedPath,
          staged: Boolean(input.staged),
          diff: result.stdout.slice(0, maxGitDiffChars),
          truncated: result.stdout.length > maxGitDiffChars,
        },
      };
    }


    if (toolName === "git_log") {
      const maxCount = Math.max(1, Math.min(100, Number(input.max_count) || 20));
      const result = await runGitCommand({ args: ["log", "--oneline", "--decorate", "--max-count=" + maxCount], cwd: workspaceRoot, signal });
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Unable to read Git log.");
      return { modelResult: { log: result.stdout.trim(), maxCount } };
    }

    if (toolName === "git_init") {
      const existing = await runGitCommand({ args: ["rev-parse", "--is-inside-work-tree"], cwd: workspaceRoot, signal });
      if (existing.exitCode === 0 && existing.stdout.trim() === "true") {
        return { modelResult: { initialized: false, alreadyRepository: true } };
      }
      const initialBranch = normalizeGitToken(input.initial_branch, "initial branch", "main");
      let result = await runGitCommand({ args: ["init", "-b", initialBranch], cwd: workspaceRoot, signal });
      if (result.exitCode !== 0 && /unknown option|usage:/i.test(result.stderr)) {
        result = await runGitCommand({ args: ["init"], cwd: workspaceRoot, signal });
        if (result.exitCode === 0) {
          const rename = await runGitCommand({ args: ["branch", "-M", initialBranch], cwd: workspaceRoot, signal });
          if (rename.exitCode !== 0) throw new Error(rename.stderr.trim() || "Unable to set the initial Git branch.");
        }
      }
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Unable to initialize Git repository.");
      return { modelResult: { initialized: true, alreadyRepository: false, initialBranch, output: result.stdout.trim() || result.stderr.trim() } };
    }

    if (toolName === "git_stage") {
      const paths = [...new Set((Array.isArray(input.paths) ? input.paths : []).map(normalizeGitPath))];
      if (!paths.length) throw new Error("git_stage requires at least one explicit path.");
      const staged = await runGitCommand({ args: ["add", "--", ...paths], cwd: workspaceRoot, signal });
      if (staged.exitCode !== 0) throw new Error(staged.stderr.trim() || "Unable to stage Git paths.");
      const summary = await runGitCommand({ args: ["diff", "--cached", "--name-status"], cwd: workspaceRoot, signal });
      return { modelResult: { paths, staged: summary.stdout.trim() } };
    }

    if (toolName === "git_commit") {
      const message = String(input.message || "").trim();
      if (!message || message.length > 4_000) throw new Error("Commit message must be between 1 and 4000 characters.");
      const stagedCheck = await runGitCommand({ args: ["diff", "--cached", "--quiet"], cwd: workspaceRoot, signal });
      if (stagedCheck.exitCode === 0) throw new Error("No staged changes are available to commit. Use git_stage first.");
      if (stagedCheck.exitCode !== 1) throw new Error(stagedCheck.stderr.trim() || "Unable to inspect staged changes.");
      const result = await runGitCommand({ args: ["commit", "-m", message], cwd: workspaceRoot, signal });
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Git commit failed.");
      return { modelResult: { committed: true, message, output: result.stdout.trim() || result.stderr.trim() } };
    }

    if (toolName === "git_create_branch") {
      const name = normalizeGitToken(input.name, "branch name");
      const check = await runGitCommand({ args: ["check-ref-format", "--branch", name], cwd: workspaceRoot, signal });
      if (check.exitCode !== 0) throw new Error(check.stderr.trim() || "Invalid Git branch name.");
      const result = await runGitCommand({ args: ["switch", "-c", name], cwd: workspaceRoot, signal });
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Unable to create Git branch.");
      return { modelResult: { created: true, branch: name, output: result.stdout.trim() || result.stderr.trim() } };
    }

    if (toolName === "git_remote_list") {
      const result = await runGitCommand({ args: ["remote", "-v"], cwd: workspaceRoot, signal });
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Unable to list Git remotes.");
      return { modelResult: { remotes: result.stdout.trim() } };
    }

    if (toolName === "git_remote_add") {
      const remote = normalizeGitToken(input.remote, "remote name");
      const url = normalizeGitRemoteUrl(input.url);
      const result = await runGitCommand({ args: ["remote", "add", remote, url], cwd: workspaceRoot, signal });
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Unable to add Git remote.");
      return { modelResult: { added: true, remote, url } };
    }

    if (toolName === "git_pull") {
      const status = await runGitCommand({ args: ["status", "--porcelain"], cwd: workspaceRoot, signal });
      if (status.exitCode !== 0) throw new Error(status.stderr.trim() || "Unable to inspect workspace before pull.");
      if (status.stdout.trim()) throw new Error("git_pull requires a clean working tree. Commit or stash local changes first.");
      const strategy = input.strategy === "rebase" ? "rebase" : "ff-only";
      const args = ["pull", strategy === "rebase" ? "--rebase" : "--ff-only"];
      if (input.remote) args.push(normalizeGitToken(input.remote, "remote name"));
      if (input.branch) args.push(normalizeGitToken(input.branch, "branch name"));
      const result = await runGitCommand({ args, cwd: workspaceRoot, signal });
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Git pull failed.");
      return { modelResult: { pulled: true, strategy, output: result.stdout.trim() || result.stderr.trim() } };
    }

    if (toolName === "git_push") {
      const remote = normalizeGitToken(input.remote, "remote name", "origin");
      let branch = input.branch ? normalizeGitToken(input.branch, "branch name") : "";
      if (!branch) {
        const current = await runGitCommand({ args: ["rev-parse", "--abbrev-ref", "HEAD"], cwd: workspaceRoot, signal });
        if (current.exitCode !== 0) throw new Error(current.stderr.trim() || "Unable to resolve current branch.");
        branch = normalizeGitToken(current.stdout.trim(), "current branch");
        if (branch === "HEAD") throw new Error("Cannot push from a detached HEAD without an explicit branch.");
      }
      const args = ["push", ...(input.set_upstream ? ["--set-upstream"] : []), remote, branch];
      const result = await runGitCommand({ args, cwd: workspaceRoot, signal });
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Git push failed.");
      return { modelResult: { pushed: true, remote, branch, setUpstream: Boolean(input.set_upstream), output: result.stdout.trim() || result.stderr.trim() } };
    }

    if (toolName === "github_auth_status") {
      return { modelResult: await getGitHubAuthStatus({ cwd: workspaceRoot, signal, run: runGitHubCli }) };
    }

    if (toolName === "github_repo_create") {
      const inside = await runGitCommand({ args: ["rev-parse", "--is-inside-work-tree"], cwd: workspaceRoot, signal });
      if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
        throw new Error("github_repo_create requires a local Git repository. Use git_init first.");
      }
      const name = normalizeGitHubRepoName(input.name);
      const visibility = ["public", "internal"].includes(input.visibility) ? input.visibility : "private";
      const remote = normalizeGitToken(input.remote, "remote name", "origin");
      const description = String(input.description || "").trim();
      const args = ["repo", "create"];
      if (name) args.push(name);
      args.push("--source", ".", "--" + visibility, "--remote", remote);
      if (description) args.push("--description", description.slice(0, 500));
      const result = await runGitHubCli({ args, cwd: workspaceRoot, signal });
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "GitHub repository creation failed.");
      const view = await runGitHubCli({ args: ["repo", "view", "--json", "nameWithOwner,url,visibility,defaultBranchRef"], cwd: workspaceRoot, signal });
      return {
        modelResult: {
          created: true,
          remote,
          visibility,
          repository: view.exitCode === 0 ? parseGitHubJson(view.stdout, "gh repo view") : null,
          output: result.stdout.trim() || result.stderr.trim(),
        },
      };
    }

    if (toolName === "github_pr_create") {
      const title = String(input.title || "").trim();
      const body = String(input.body || "");
      if (!title || title.length > 240 || body.length > 20_000) throw new Error("Invalid pull request title or body.");
      const args = ["pr", "create", "--title", title, "--body", body];
      if (input.base) args.push("--base", normalizeGitToken(input.base, "base branch"));
      if (input.head) args.push("--head", normalizeGitToken(input.head, "head branch"));
      if (input.draft) args.push("--draft");
      const result = await runGitHubCli({ args, cwd: workspaceRoot, signal });
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "GitHub pull request creation failed.");
      return { modelResult: { created: true, title, url: result.stdout.trim(), draft: Boolean(input.draft) } };
    }

    if (toolName === "github_pr_view") {
      const args = ["pr", "view"];
      if (Number.isInteger(input.number) && input.number > 0) args.push(String(input.number));
      args.push("--json", "number,title,state,url,headRefName,baseRefName,isDraft,mergeable");
      const result = await runGitHubCli({ args, cwd: workspaceRoot, signal });
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Unable to read GitHub pull request.");
      return { modelResult: { pullRequest: parseGitHubJson(result.stdout, "gh pr view") } };
    }

    if (toolName === "github_pr_checks") {
      const args = ["pr", "checks"];
      if (Number.isInteger(input.number) && input.number > 0) args.push(String(input.number));
      const result = await runGitHubCli({ args, cwd: workspaceRoot, signal });
      return { modelResult: { checks: result.stdout.trim(), diagnostics: result.stderr.trim(), exitCode: result.exitCode, passing: result.exitCode === 0 } };
    }

    throw new Error(`Unsupported tool: ${toolName}`);
  };
}
