import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { dirname, extname, resolve } from 'node:path';
import { markToolPreflightFailure, runtimeRequestTrace, runtimeRunState, runtimeTemporaryRegistry } from './durable-run.js';
import { atomicWriteFile, serializeStorage } from '../storage/atomic-file.js';
import { currentLocalControlPolicy } from '../control/policy.js';
import { filePathInside, verifyNativeFileTarget } from './file-access-policy.js';
import { mutateWorkspaceFiles } from './workspace-mutations.js';

const temporaryCheckExtensions = new Set(['.js', '.mjs', '.cjs', '.py', '.ps1', '.sh', '.bat', '.cmd', '.html', '.htm']);
const maxTemporaryCheckBytes = 100_000;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const refused = (reason, message) => markToolPreflightFailure(Object.assign(new Error(`TEMPORARY_CHECK_REFUSED: ${reason}: ${message}`), { code: 'TEMPORARY_CHECK_REFUSED', reason }));
const ledger = () => runtimeRunState('temporary-check-files', () => new Map());
const registryLimit = 1024 * 1024;
const retention = 30 * 24 * 60 * 60 * 1000;
const identity = info => [info.dev, info.ino, info.birthtimeNs, info.mtimeNs, info.ctimeNs].join(':');
const regular = info => info.isFile() && !info.isSymbolicLink() && info.nlink === 1n && info.size <= BigInt(maxTemporaryCheckBytes);

// Only the host supplies the registry path. Never trust a workspace file, tool
// argument or replayed model receipt as proof that a file is disposable.
async function registry(root, target, operation, record) {
  const store = runtimeTemporaryRegistry();
  if (!store?.workspacePath || !runtimeRequestTrace().runId || currentLocalControlPolicy()) return null;
  const file = resolve(store.file);
  if (filePathInside(root, file) || !filePathInside(root, target)) return null;
  try {
    if (await realpath(store.workspacePath) !== root) return null;
    return await serializeStorage(file, async () => {
      const directory = dirname(file);
      if (operation === 'save') await mkdir(directory, { recursive: true, mode: 0o700 });
      if ((await lstat(directory)).isSymbolicLink() || filePathInside(root, await realpath(directory))) return null;
      let rows = [];
      try {
        const info = await lstat(file);
        if (!info.isFile() || info.nlink !== 1 || info.size > registryLimit) return null;
        const data = JSON.parse(await readFile(file, 'utf8'));
        if (data.version !== 1 || !Array.isArray(data.rows)) return null;
        rows = data.rows;
      } catch (error) {
        if (error.code !== 'ENOENT' || operation !== 'save') return null;
      }
      const now = Date.now();
      rows = rows.filter(r => Number.isSafeInteger(r?.createdAt) && r.createdAt <= now && now - r.createdAt < retention);
      const index = rows.findIndex(r => r.root === root && r.target === target);
      if (operation === 'lookup') return rows[index] || null;
      if (operation === 'forget' && (index < 0 || rows[index].identity !== record.identity)) return null;
      if (index >= 0) rows.splice(index, 1);
      if (operation === 'save') rows.push(record);
      // A bounded receipt cache, not a journal. Eviction never touches the files.
      rows = rows.slice(-512);
      let serialized = JSON.stringify({ version: 1, rows });
      while (Buffer.byteLength(serialized) > registryLimit) {
        if (rows.length < 2) return null;
        rows = rows.slice(Math.floor(rows.length / 2));
        serialized = JSON.stringify({ version: 1, rows });
      }
      await atomicWriteFile(file, serialized);
      return true;
    });
  } catch {
    // A missing, damaged or unwritable registry grants no cross-run authority.
    // In-run cleanup still uses the original trusted memory receipt.
    return null;
  }
}

function validateTemporaryCheckContent(target, content) {
  const extension = extname(target).toLowerCase();
  if (!temporaryCheckExtensions.has(extension)) throw refused('UNSUPPORTED_FILE_TYPE', `File type ${extension || '(no extension)'} cannot be registered. Supported temporary self-check scripts and HTML test pages: ${[...temporaryCheckExtensions].join(', ')}.`);
  if (typeof content !== 'string') throw refused('INVALID_CONTENT', 'Temporary self-check content must be a UTF-8 text string.');
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > maxTemporaryCheckBytes) throw refused('CONTENT_TOO_LARGE', `Temporary self-check content is ${bytes} UTF-8 bytes; the registration limit is ${maxTemporaryCheckBytes} bytes.`);
}

export async function prepareTemporaryCheckUpdate(workspaceRoot, path, before) {
  const records = ledger();
  if (!records?.size) return null;
  const root = await realpath(workspaceRoot), target = await verifyNativeFileTarget(root, path, { writable: true });
  const record = records.get(target);
  if (!record || record.root !== root || hash(Buffer.from(before || '')) !== record.hash) return null;
  const info = await lstat(target, { bigint: true });
  if (!regular(info) || identity(info) !== record.identity) return null;
  return { ...record, target };
}

export async function completeTemporaryCheckUpdate(receipt, after) {
  if (!receipt) return false;
  const records = ledger();
  if (records?.get(receipt.target)?.hash !== receipt.hash) return false;
  // A tracked compare-and-write may replace the inode. Revalidate its resulting
  // bytes; an external edit cannot renew the original deletion authority.
  records.delete(receipt.target);
  if (after == null || Buffer.byteLength(after) > maxTemporaryCheckBytes) {
    await registry(receipt.root, receipt.target, 'forget', receipt);
    return false;
  }
  try {
    await registerTemporaryCheck(receipt.root, receipt.target, after);
    return true;
  } catch { return false; }
}

export async function validateTemporaryCheckCreation(workspaceRoot, path, { created, content } = {}) {
  if (!ledger()) throw refused('NO_ACTIVE_TASK', 'Temporary self-check files require an active task.');
  const root = await realpath(workspaceRoot);
  const target = await verifyNativeFileTarget(root, path, { writable: true });
  if (!filePathInside(root, target) || target === root) throw refused('OUTSIDE_WORKSPACE', 'Only a workspace file can be registered for temporary cleanup.');
  if (!created && !await prepareTemporaryCheckUpdate(root, path, await readFile(target, 'utf8'))) throw refused('NOT_OWNED', 'Only a newly created workspace file or this task’s unchanged registered self-check file can be registered. Existing user files and externally changed files do not qualify.');
  validateTemporaryCheckContent(target, content);
  return target;
}

export async function registerTemporaryCheck(workspaceRoot, path, content) {
  const root = await realpath(workspaceRoot);
  const target = await verifyNativeFileTarget(root, path, { writable: true });
  const records = ledger();
  if (!records) throw refused('NO_ACTIVE_TASK', 'Temporary self-check files require an active task registration scope.');
  if (!filePathInside(root, target)) throw refused('OUTSIDE_WORKSPACE', 'Only a workspace file can be registered for temporary cleanup.');
  validateTemporaryCheckContent(target, content);
  const info = await lstat(target, { bigint: true });
  if (!regular(info)) throw refused('UNSAFE_FILE', 'Temporary cleanup requires one regular file with no symbolic or hard links.');
  const digest = hash(await readFile(target));
  if (digest !== hash(Buffer.from(content))) throw refused('CONTENT_CHANGED', 'File changed before registration; automatic cleanup authority was not granted.');
  const { taskId, runId } = runtimeRequestTrace();
  const record = { root, target, hash: digest, identity: identity(info), taskId, runId, createdAt: Date.now() };
  records.set(target, record);
  return Boolean(await registry(root, target, 'save', record));
}

export async function cleanupTemporaryCheck(workspaceRoot, path, { signal } = {}) {
  const root = await realpath(workspaceRoot);
  const target = await verifyNativeFileTarget(root, path, { writable: true });
  const records = ledger();
  const own = records?.get(target);
  const record = own || (records && await registry(root, target, 'lookup'));
  if (!record || record.root !== root || record.target !== target || !filePathInside(root, target) ||
      !temporaryCheckExtensions.has(extname(target).toLowerCase())) throw refused('NOT_REGISTERED', 'File was not registered for temporary cleanup in this workspace.');
  if (!own && (!record.runId || runtimeTemporaryRegistry()?.isRunning?.(record.runId) !== false))
    throw refused('OWNER_ACTIVE', 'The registering run may still be using this file.');
  const info = await lstat(target, { bigint: true });
  const bytes = regular(info) && identity(info) === record.identity ? await readFile(target) : null;
  if (!bytes || hash(bytes) !== record.hash) {
    records.delete(target);
    await registry(root, target, 'forget', record);
    throw refused('FILE_CHANGED', 'Registered self-check file was modified or replaced; automatic cleanup is not allowed.');
  }
  signal?.throwIfAborted();
  await mutateWorkspaceFiles({
    workspaceRoot: root, signal, edits: [{ path: target, before: bytes, after: null }],
    // The merge rechecks bytes after waiting for the workspace lock. Also
    // reject an identical replacement or new hard link at that boundary.
    beforeApply: async () => {
      const current = await lstat(target, { bigint: true });
      if (!regular(current) || identity(current) !== record.identity)
        throw refused('FILE_CHANGED', 'Registered file was replaced before cleanup; preserved.');
    },
  });
  records.delete(target);
  await registry(root, target, 'forget', record);
  return { path, deleted: true, recoverable: true, beforeContent: bytes.toString('utf8') };
}
