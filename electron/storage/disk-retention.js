import { lstat, readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { serializeStorage } from "./atomic-file.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const SHA256_RE = /^[a-f0-9]{64}$/;

function isSafeChild(parent, child) {
  const root = resolve(parent);
  const target = resolve(child);
  const norm = (value) => (process.platform === "win32" ? value.toLowerCase() : value);
  return norm(target) !== norm(root) && norm(target).startsWith(norm(root) + (process.platform === "win32" ? "\\" : "/"));
}

async function listEntriesSafe(directory) {
  try {
    if ((await lstat(directory)).isSymbolicLink()) throw new Error("Retention root is a link");
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return [];
    throw error;
  }
}

async function safeStat(filePath) {
  try {
    return await lstat(filePath);
  } catch {
    return null;
  }
}

async function safeRemove(parent, target) {
  if (!isSafeChild(parent, target)) throw new Error(`Refused to remove path outside ${parent}: ${target}`);
  const real = await realpath(target);
  if (resolve(real) !== resolve(target) || !isSafeChild(await realpath(parent), real)) throw Error("Retention path resolved outside its owner");
  await rm(target, { recursive: true, force: true });
}

export async function pruneWorkspaceRecoveryDirectory(
  recoveryDir,
  { now = Date.now(), ttlMs = 7 * DAY_MS, maxEntries = 200, fileVersionsTtlMs = 14 * DAY_MS, protectedVersions = new Set() } = {},
) {
  const result = { removedMergeDirs: 0, removedFileVersions: 0 };
  const entries = await listEntriesSafe(recoveryDir);
  if (!entries.length) return result;

  const mergeCandidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith("merge-recovery-")) {
      const full = join(recoveryDir, entry.name);
      const info = await safeStat(full);
      if (!info || info.isSymbolicLink()) continue;
      let status = "unknown";
      try {
        const manifest = JSON.parse(await readFile(join(full, "manifest.json"), "utf8"));
        status = String(manifest?.status || "unknown");
      } catch {
        status = "missing";
      }
      if (["committed", "rolled-back"].includes(status)) {
        mergeCandidates.push({ full, mtimeMs: info.mtimeMs });
      }
    }
  }
  mergeCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (let i = 0; i < mergeCandidates.length; i++) {
    const candidate = mergeCandidates[i];
    if (i >= maxEntries || now - candidate.mtimeMs > ttlMs) {
      await safeRemove(recoveryDir, candidate.full);
      result.removedMergeDirs += 1;
    }
  }

  const versionsDir = join(recoveryDir, "file-versions-v1");
  async function pruneVersions(dir, depth) {
    for (const entry of await listEntriesSafe(dir)) {
      const full = join(dir, entry.name);
      if (entry.isDirectory() && depth < 2 && SHA256_RE.test(entry.name)) await pruneVersions(full, depth + 1);
      if (!entry.isFile() || !/^[a-f0-9]{64}\.bin$/.test(entry.name) || protectedVersions.has(entry.name.slice(0,-4))) continue;
      const info = await safeStat(full);
      if (info && now - info.mtimeMs > fileVersionsTtlMs) {
        await safeRemove(versionsDir, full);
        result.removedFileVersions++;
      }
    }
  }
  if (protectedVersions) await pruneVersions(versionsDir, 0);

  return result;
}

export async function pruneLocalSandboxDirectory(
  localSandboxRoot,
  { now = Date.now(), ttlMs = 3 * DAY_MS, maxRetained = 6, activeGraceMs = 5 * 60 * 1000, excludePaths = [] } = {},
) {
  const result = { removed: 0, remaining: 0 };
  const entries = await listEntriesSafe(localSandboxRoot);
  if (!entries.length) return result;

  const excluded = new Set(
    (excludePaths || []).map((p) => {
      const resolved = resolve(String(p));
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    }),
  );

  const dirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
    const full = join(localSandboxRoot, entry.name);
    const key = process.platform === "win32" ? resolve(full).toLowerCase() : resolve(full);
    if (excluded.has(key)) continue;
    // A long-running command may not touch the directory for hours.
    try {
      const manifest = JSON.parse(await readFile(join(full, "recovery.json"), "utf8"));
      if (manifest.state !== "recovery-required" || !["command-failed", "timeout"].includes(manifest.reason)) continue;
    } catch { continue; }
    const info = await safeStat(full);
    if (!info || info.isSymbolicLink()) continue;
    dirs.push({ full, mtimeMs: info.mtimeMs });
  }

  dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (let i = 0; i < dirs.length; i++) {
    const candidate = dirs[i];
    const age = now - candidate.mtimeMs;
    const overCap = i >= maxRetained;
    const expired = age > ttlMs;
    // Never delete a brand-new sandbox created seconds ago unless we are over the hard cap.
    if ((expired || overCap) && age >= activeGraceMs) {
      try {
        await safeRemove(localSandboxRoot, candidate.full);
        result.removed += 1;
      } catch {
        // Locked by an active child process; leave intact.
      }
    }
  }
  result.remaining = Math.max(0, dirs.length - result.removed);
  return result;
}

function collectHashesFromValue(value, hashes) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectHashesFromValue(item, hashes);
    return;
  }
  if (typeof value.hash === "string" && SHA256_RE.test(value.hash)) {
    hashes.add(value.hash);
  }
  if (SHA256_RE.test(value.sha256)) hashes.add(value.sha256);
  for (const key of Object.keys(value)) {
    const child = value[key];
    if (child && typeof child === "object") collectHashesFromValue(child, hashes);
  }
}

export async function pruneTaskHistoryStoreDisk(
  storeRoot,
  { now = Date.now(), deletedTtlMs = 14 * DAY_MS, blobGraceMs = HOUR_MS, liveHashes = new Set(), removedIds = new Set() } = {},
) {
  const result = { removedDeletedTasks: 0, removedOrphanBlobs: 0, blobGcSkipped: false };
  const tasksDir = join(storeRoot, "tasks");
  const deletedDir = join(storeRoot, "deleted");
  const blobsDir = join(storeRoot, "blobs");

  // 1. Purge expired tombstones in deleted/ first.
  const deletedEntries = await listEntriesSafe(deletedDir);
  const keptDeletedFiles = [];
  for (const entry of deletedEntries) {
    if (!entry.isFile() || !/^[\w.-]{1,120}\.\d+\.json$/.test(entry.name)) continue;
    const full = join(deletedDir, entry.name);
    const info = await safeStat(full);
    if (!info || info.isSymbolicLink()) continue;
    if (now - Math.max(info.mtimeMs, info.ctimeMs) > deletedTtlMs) {
      await safeRemove(deletedDir, full);
      removedIds.add(entry.name.replace(/\.\d+\.json$/, ""));
      result.removedDeletedTasks += 1;
    } else {
      keptDeletedFiles.push(full);
    }
  }

  // 2. Mark-and-sweep orphan blobs. If any task file cannot be parsed, abort blob GC
  //    conservatively so we never delete an attachment belonging to a damaged task.
  const blobEntries = await listEntriesSafe(blobsDir);
  const taskEntries = await listEntriesSafe(tasksDir);
  for (const entry of taskEntries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const full = join(tasksDir, entry.name);
    try {
      const parsed = JSON.parse(await readFile(full, "utf8"));
      if (!parsed?.id || parsed.id + ".json" !== entry.name) throw Error("Invalid task identity");
      if ((parsed.version != null && parsed.version > 1) || (parsed.schemaVersion != null && parsed.schemaVersion > 1)) {
        throw Error("Unsupported future task schema version");
      }
      removedIds.delete(parsed.id);
      collectHashesFromValue(parsed, liveHashes);
    } catch {
      result.blobGcSkipped = true;
      return result;
    }
  }
  for (const full of keptDeletedFiles) {
    try {
      const parsed = JSON.parse(await readFile(full, "utf8"));
      if ((parsed?.version != null && parsed.version > 1) || (parsed?.schemaVersion != null && parsed?.schemaVersion > 1)) {
        throw Error("Unsupported future deleted task schema version");
      }
      collectHashesFromValue(parsed, liveHashes);
    } catch {
      result.blobGcSkipped = true;
      return result;
    }
  }

  for (const entry of blobEntries) {
    if (!entry.isFile()) continue;
    const isMeta = entry.name.endsWith(".json");
    const hash = isMeta ? entry.name.slice(0, -5) : entry.name;
    if (!SHA256_RE.test(hash) || liveHashes.has(hash)) continue;
    const full = join(blobsDir, entry.name);
    const info = await safeStat(full);
    if (!info || info.isSymbolicLink()) continue;
    if (now - info.mtimeMs < blobGraceMs) continue;
    await safeRemove(blobsDir, full);
    if (!isMeta) result.removedOrphanBlobs += 1;
  }

  return result;
}

export async function prunePrefixedEntries(
  parentDir,
  { prefix = "", extension = "", now = Date.now(), ttlMs = DAY_MS, maxEntries = 50, excludeNames = [] } = {},
) {
  let removed = 0;
  const entries = await listEntriesSafe(parentDir);
  if (!entries.length) return removed;
  const excluded = new Set(excludeNames || []);
  const candidates = [];
  for (const entry of entries) {
    if (excluded.has(entry.name)) continue;
    if (prefix && !entry.name.startsWith(prefix)) continue;
    if (extension ? !entry.isFile() || !entry.name.endsWith(extension) : !entry.isDirectory()) continue;
    const full = join(parentDir, entry.name);
    const info = await safeStat(full);
    if (!info || info.isSymbolicLink()) continue;
    candidates.push({ full, mtimeMs: info.mtimeMs });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i];
    if ((i >= maxEntries && now - item.mtimeMs > 5 * 60_000) || now - item.mtimeMs > ttlMs) {
      try {
        await safeRemove(parentDir, item.full);
        removed += 1;
      } catch {
        // Ignore locked entries.
      }
    }
  }
  return removed;
}

// Remove only this application's exact worktree registration, never prune
// unrelated registrations belonging to other checkouts in the repository.
export async function removeOwnedWorktree(parent, directory, source, builder = false) {
  if (dirname(resolve(directory)) !== resolve(parent) || !source) return false;
  if (builder && !/^aporiax-builder-[A-Za-z0-9]{6}$/.test(basename(directory))) return false;
  const path = join(directory, "workspace");
  if (await realpath(path) !== resolve(path) || await realpath(source) !== resolve(source)) return false;
  const info = await safeStat(join(path, ".git"));
  if (info?.isSymbolicLink()) return false;
  if (info?.isFile()) {
    const git = promisify(execFile);
    const options = { cwd: source, windowsHide: true, timeout: 15000 };
    const { stdout } = await git("git", ["worktree", "list", "--porcelain", "-z"], options);
    if (!stdout.split("\0").some(row => row.startsWith("worktree ") && resolve(row.slice(9)) === resolve(path))) return false;
    await git("git", ["-c", "core.hooksPath=", "worktree", "remove", "--force", path], options);
  } else if (builder && !(await safeStat(join(directory, "baseline")))?.isDirectory()) return false;
  await safeRemove(parent, directory);
  return true;
}

// A crashed temporary chat may hold the only copy of pending edits. Age alone
// is not consent to delete them. Compare every file against the recorded baseline.
async function cleanTemporaryCopies(parent, now, idle) {
  let count = 0;
  for (const entry of await listEntriesSafe(parent)) {
    if (!entry.isDirectory() || !/^fork-[a-zA-Z0-9]{6}$/.test(entry.name) || !idle()) continue;
    const dir = join(parent, entry.name), marker = join(dir, "baseline.json");
    try {
      const info = await lstat(marker);
      if (!info.isFile() || now - info.mtimeMs < DAY_MS || info.size > 16 * 1024 ** 2) continue;
      const record = JSON.parse(await readFile(marker, "utf8"));
      if (record.version !== 1 || !Array.isArray(record.files)) continue;
      const expected = new Map(record.files);
      const matches = async (path, prefix) => {
        if (!idle() || await realpath(path) !== resolve(path)) return false;
        for (const child of await readdir(path, { withFileTypes: true })) {
          const file = join(path, child.name), key = prefix + child.name;
          if (child.isDirectory()) {
            if (!await matches(file, key + "/")) return false;
          } else {
            if (!child.isFile() || !expected.has(key) || (await lstat(file)).size > 256 * 1024 ** 2 ||
                createHash("sha256").update(await readFile(file)).digest("hex") !== expected.get(key)) return false;
            expected.delete(key);
          }
        }
        return true;
      };
      if (await matches(join(dir, "workspace"), "") && !expected.size && idle()) {
        await safeRemove(parent, dir);
        count++;
      }
    } catch { /* Missing, damaged or busy copies remain recoverable. */ }
  }
  return count;
}

async function cleanWorktrees(parent, builder, now, exclusions, idle) {
  let count = 0;
  for (const entry of await listEntriesSafe(parent)) {
    if (!entry.isDirectory() || exclusions.includes(entry.name) || !idle()) continue;
    if (builder && !/^aporiax-builder-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
    const dir = join(parent, entry.name);
    try {
      const info = await lstat(dir);
      if (now - info.mtimeMs < (builder ? 14 : 7) * DAY_MS) continue;
      const marker = JSON.parse(await readFile(join(dir, builder ? "owner.json" : "workspace.json"), "utf8"));
      if (builder) {
        if (!Number.isSafeInteger(marker.pid) || marker.pid <= 0) continue;
        try { process.kill(marker.pid, 0); continue; } catch (e) { if (e.code !== "ESRCH") continue; }
      } else {
        if (marker.path !== join(dir, "workspace")) continue;
        const manifest = JSON.parse(await readFile(join(marker.path, ".aporiax-control-output", "manifest.json"), "utf8"));
        if (!Array.isArray(manifest.changes) || manifest.changes.some(change => change.patchOmitted)) continue;
        // Retain unapplied control workspaces that still hold pending changes.
        if (manifest.changes.length > 0 && manifest.applied !== true) continue;
      }
      if (idle() && await removeOwnedWorktree(parent, dir, marker.sourcePath, builder)) count++;
    } catch (e) { if (e.code !== "ENOENT") console.warn("Retained unavailable worktree", e.code || e.name); }
  }
  return count;
}

const KNOWN_CONTEXT_FORMATS = new Set(["json", "json-gzip", "gzip-json", "chunks-v1", "chunks-manifest-v2"]);

async function collectRunJournalHashes(dbPath, hashes) {
  const info = await safeStat(dbPath);
  if (!info) return true;
  if (!info.isFile()) return false;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name),
    );
    const extract = (text) => {
      if (typeof text !== "string" || !text) return;
      const matches = text.match(/[a-f0-9]{64}/g);
      if (matches) for (const hash of matches) hashes.add(hash);
    };
    if (tables.has("run_contexts")) {
      const cols = new Set(db.prepare("PRAGMA table_info(run_contexts)").all().map((c) => c.name));
      const selectFormat = cols.has("format") ? "format" : "'json-gzip' AS format";
      for (const row of db.prepare(`SELECT ${selectFormat}, payload FROM run_contexts`).all()) {
        const fmt = String(row.format || "json-gzip");
        if (!KNOWN_CONTEXT_FORMATS.has(fmt)) return false;
        if (row.payload) {
          const buf = Buffer.from(row.payload);
          if (fmt === "json-gzip" || fmt === "gzip-json") {
            extract(gunzipSync(buf).toString("utf8"));
          } else {
            extract(buf.toString("utf8"));
          }
        }
      }
    }
    if (tables.has("context_chunks")) {
      for (const row of db.prepare("SELECT payload FROM context_chunks").all()) {
        if (!row.payload) continue;
        try {
          extract(gunzipSync(Buffer.from(row.payload)).toString("utf8"));
        } catch {
          extract(Buffer.from(row.payload).toString("utf8"));
        }
      }
    }
    for (const [table, column] of [
      ["run_checkpoints", "payload_json"],
      ["run_results", "payload_json"],
      ["run_operations", "payload_json"],
    ]) {
      if (!tables.has(table)) continue;
      for (const row of db.prepare(`SELECT ${column} AS val FROM ${table}`).all()) {
        extract(row.val);
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch {}
  }
}

export async function sweepDiskRetention({
  userData,
  tempDir = tmpdir(),
  now = Date.now(),
  activeRunIds = [],
  idleGuard = () => true,
} = {}) {
  const summary = {
    workspaceRecovery: { removedMergeDirs: 0, removedFileVersions: 0 },
    fileRecovery: { removedMergeDirs: 0, removedFileVersions: 0 },
    localSandboxes: { removed: 0, remaining: 0 },
    teamLocalSandboxes: { removed: 0, remaining: 0 },
    taskHistory: { removedDeletedTasks: 0, removedOrphanBlobs: 0, blobGcSkipped: false },
    controlWorkspaces: 0,
    teamControlWorkspaces: 0,
    tempWorkspaces: 0,
    browserScreenshots: 0,
    orphanedBuilders: 0,
  };

  if (userData) {
    const safeRun = async (fn, fallback) => {
      if (!idleGuard()) return fallback;
      try { return await fn(); } catch (error) { console.warn("Retention skipped", error.code || error.name); return fallback; }
    };
    const root = join(userData, "aporiax-store"), liveHashes = new Set(), removedIds = new Set();
    summary.taskHistory = await safeRun(() => serializeStorage(root, () =>
      pruneTaskHistoryStoreDisk(root, { now, liveHashes, removedIds })), { ...summary.taskHistory, blobGcSkipped: true });
    const journalSafe = !summary.taskHistory.blobGcSkipped &&
      await collectRunJournalHashes(join(userData, "aporiax-runs.sqlite3"), liveHashes) &&
      await collectRunJournalHashes(join(userData, "team-member-runtime", "aporiax-runs.sqlite3"), liveHashes);
    const protectedVersions = summary.taskHistory.blobGcSkipped || !journalSafe ? null : liveHashes;
    summary.workspaceRecovery = await safeRun(
      () => pruneWorkspaceRecoveryDirectory(join(userData, "workspace-recovery"), { now, protectedVersions }),
      summary.workspaceRecovery,
    );
    summary.fileRecovery = await safeRun(
      () => pruneWorkspaceRecoveryDirectory(join(userData, "file-recovery"), { now, protectedVersions }),
      summary.fileRecovery,
    );
    summary.localSandboxes = await safeRun(
      () => pruneLocalSandboxDirectory(join(userData, "aporiax-local-sandbox"), { now }),
      summary.localSandboxes,
    );
    summary.teamLocalSandboxes = await safeRun(
      () => pruneLocalSandboxDirectory(join(userData, "team-member-data", "aporiax-local-sandbox"), { now }),
      summary.teamLocalSandboxes,
    );
    summary.browserMentions = await safeRun(() => prunePrefixedEntries(join(userData, "browser-mention-snapshots"),
      { extension: ".json", ttlMs: 30 * DAY_MS, maxEntries: Infinity, now }), 0);
    if (protectedVersions && removedIds.size) await safeRun(async () => {
      const side = join(userData, "side-chats");
      for (const entry of await listEntriesSafe(side)) {
        if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
        const path = join(side, entry.name);
        const session = JSON.parse(await readFile(path, "utf8"));
        if (idleGuard() && session.mode === "task" && removedIds.has(session.taskId)) await safeRemove(side, path);
      }
    });
    summary.controlWorkspaces = await safeRun(
      () => cleanWorktrees(join(userData, "local-control", "local-control-workspaces"), false, now, activeRunIds, idleGuard),
      0,
    );
    summary.teamControlWorkspaces = await safeRun(
      () => cleanWorktrees(join(userData, "team-member-data", "local-control-workspaces"), false, now, activeRunIds, idleGuard),
      0,
    );
    summary.tempWorkspaces = await safeRun(
      () => cleanTemporaryCopies(join(userData, "temporary-workspaces"), now, idleGuard),
      0,
    );
  }

  if (tempDir) {
    try {
      summary.browserScreenshots = await prunePrefixedEntries(join(tempDir, "aporiax-browser"), {
        extension: ".png", now, ttlMs: DAY_MS, maxEntries: 60,
      });
    } catch {}
    try {
      summary.orphanedBuilders = await cleanWorktrees(tempDir, true, now, [], idleGuard);
    } catch {}
  }

  return summary;
}
