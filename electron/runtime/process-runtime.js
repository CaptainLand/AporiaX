import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { createHostFallbackEnvironment } from "../sandbox-runtime.js";
import { currentExecutionMode } from "../harness/agent-budget.js";
import { markToolPreflightFailure } from './durable-run.js';
import { taskPreviewOwner } from './task-preview-owner.js';

const MAX_LOG_CHARS = 400_000;
const MAX_INPUT_CHARS = 64_000;
const MAX_PROCESSES = 8;

function shellCommand(command) {
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot || "C:\\Windows";
    return {
      program: join(systemRoot, "System32", "cmd.exe"),
      // Match Node's CMD shell invocation: preserve inner executable/argument
      // quotes instead of applying CRT backslash escaping to a shell program.
      args: ["/d", "/s", "/c", `"${command}"`],
    };
  }
  return { program: "/bin/sh", args: ["-lc", command] };
}

function disposeChildStreams(child) {
  for (const stream of [child?.stdin, child?.stdout, child?.stderr]) {
    try {
      stream?.destroy();
    } catch {
      // Stream may already be closed by the child.
    }
  }
}

function terminateTree(child) {
  if (!child?.pid) return Promise.resolve();
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.once("error", () => resolve());
      killer.once("close", () => resolve());
    });
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // The process may already be gone.
    }
  }
  return Promise.resolve();
}

function publicState(record) {
  return {
    processId: record.id,
    pid: record.child.pid || null,
    command: record.command,
    cwd: record.cwd,
    status: record.status,
    exitCode: record.exitCode,
    signal: record.signal,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    requestedExecutionMode: record.requestedExecutionMode,
    executionBackend: record.executionBackend,
    ...(record.executionBackend === 'local-workspace' ? { writeback: false, projectCwd: record.projectCwd } : {}),
    cursor: record.baseOffset + record.output.length,
  };
}

export function createPersistentProcessManager({ emit = () => {} } = {}) {
  const processes = new Map();

  function recordFor(id) {
    const record = processes.get(String(id || ""));
    if (!record) throw markToolPreflightFailure(new Error("Unknown or expired managed process."));
    return record;
  }

  const notify = (record) => { for (const wake of [...(record.waiters || [])]) wake(); };

  function append(record, stream, text) {
    if (!text) return;
    record.output += `[${stream}] ${text}`;
    if (record.output.length > MAX_LOG_CHARS) {
      const removed = record.output.length - MAX_LOG_CHARS;
      record.output = record.output.slice(removed);
      record.baseOffset += removed;
    }
    notify(record);
    emit({
      type: "process.output",
      processId: record.id,
      stream,
      text: text.slice(0, 8_000),
    });
  }

  const api = {
    previewOwner: url => taskPreviewOwner(url, processes),
    start({ command, cwd, snapshot = null, executionMode = null, projectCwd = cwd }) {
      const normalized = String(command || "").trim();
      if (!normalized || normalized.length > 2_000) {
        throw new Error("Persistent command must be between 1 and 2000 characters.");
      }
      const activeCount = [...processes.values()].filter((record) => record.status === "running").length;
      if (activeCount >= MAX_PROCESSES) {
        throw new Error(`At most ${MAX_PROCESSES} persistent processes may run in one task.`);
      }
      const requestedExecutionMode = currentExecutionMode() || executionMode || "direct";
      if (requestedExecutionMode === "isolated") {
        throw new Error(
          "Persistent terminal processes do not silently fall back to Host in Isolated mode. Use a bounded run_command or switch this task to Direct/Safe mode.",
        );
      }
      if (requestedExecutionMode === 'safe' && !snapshot) throw new Error('Safe previews require a temporary workspace copy; no host fallback is allowed.');
      const shell = shellCommand(normalized);
      const child = spawn(shell.program, shell.args, {
        cwd: snapshot?.cwd || cwd,
        env: createHostFallbackEnvironment(process.env, "persistent-host"),
        shell: false,
        windowsVerbatimArguments: process.platform === "win32",
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const record = {
        id: `proc_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
        child,
        command: normalized,
        cwd: snapshot?.cwd || cwd,
        projectCwd,
        executionBackend: snapshot ? 'local-workspace' : 'host',
        status: "running",
        exitCode: null,
        signal: null,
        output: "",
        baseOffset: 0,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        requestedExecutionMode,
        waiters: new Set(),
      };
      processes.set(record.id, record);
      const flushOutput = [];
      for (const name of ["stdout", "stderr"]) {
        const stream = child[name], decoder = new StringDecoder("utf8");
        let flushed = false;
        const flush = () => {
          if (flushed) return;
          flushed = true;
          append(record, name, decoder.end());
        };
        flushOutput.push(flush);
        stream.on("data", (chunk) => append(record, name, decoder.write(chunk)));
        stream.once("end", flush);
        stream.once("close", flush);
        stream.on("error", (error) => {
          flush();
          append(record, `${name}-error`, `${error.message}\n`);
        });
      }
      child.stdin.on("error", (error) => append(record, "stdin-error", `${error.message}\n`));
      child.on("error", (error) => append(record, "error", `${error.message}\n`));
      child.on("close", (code, signal) => {
        for (const flush of flushOutput) flush();
        record.status = "exited";
        record.exitCode = typeof code === "number" ? code : null;
        record.signal = signal || null;
        record.finishedAt = new Date().toISOString();
        disposeChildStreams(child);
        notify(record);
        emit({ type: "process.exited", ...publicState(record) });
        const retired = [...processes.values()].filter(p => p.status === "exited" && !p.waiters?.size);
        for (const prior of retired.slice(0, -4)) {
          if (prior.output.length > 8192) {
            prior.baseOffset += prior.output.length - 8192;
            prior.output = prior.output.slice(-8192);
          }
        }
        for (const prior of retired.slice(0, -32)) processes.delete(prior.id);
        void snapshot?.close().catch(error => emit({ type: 'process.output', processId: record.id, stream: 'stderr', text: `Safe preview cleanup failed: ${error.message}` }));
      });
      emit({ type: "process.started", ...publicState(record) });
      return publicState(record);
    },

    read({ processId, cursor = 0, maxChars = 40_000 }) {
      const record = recordFor(processId);
      const requestedCursor = Math.max(0, Number(cursor) || 0);
      const start = Math.max(0, requestedCursor - record.baseOffset);
      const limit = Math.max(1, Math.min(80_000, Number(maxChars) || 40_000));
      const output = record.output.slice(start, start + limit);
      const nextCursor = record.baseOffset + start + output.length;
      return {
        ...publicState(record),
        output,
        cursor: nextCursor,
        cursorExpired: requestedCursor < record.baseOffset,
        hasMore: nextCursor < record.baseOffset + record.output.length,
      };
    },

    // Wait on the runtime's output/exit events instead of asking the model to
    // poll. Register then recheck to close the output-before-subscribe race.
    async wait({ processId, cursor = 0, maxChars = 40_000, timeoutMs = 30_000,
      until = "output", signal, onSteering } = {}) {
      if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 120_000 || !["output", "exit"].includes(until))
        throw new Error("Invalid process wait cursor, timeout or condition.");
      const record = recordFor(processId);
      if (record.waiters.size >= 32) throw new Error("Too many waits for this process.");
      signal?.throwIfAborted();
      return new Promise((resolveWait, rejectWait) => {
        let timer, unsubscribe, settled = false;
        const finish = (reason, error) => {
          if (settled) return;
          settled = true; clearTimeout(timer); record.waiters.delete(wake);
          signal?.removeEventListener("abort", abort); unsubscribe?.();
          if (error) rejectWait(error);
          else resolveWait({ ...api.read({ processId, cursor, maxChars }), waitReason: reason,
            ...(reason === "guidance" ? { skipped: true, reason: "New user guidance pending; replan before waiting again." } : {}) });
        };
        const wake = () => {
          if (record.status === "exited") finish("exit");
          else if (record.status === "stopping") finish("stopping");
          else if (until === "output" && (record.baseOffset + record.output.length > cursor || cursor < record.baseOffset)) finish("output");
        };
        const abort = () => finish("cancelled", Object.assign(new Error("Process wait interrupted."), { name: "AbortError" }));
        record.waiters.add(wake);
        signal?.addEventListener("abort", abort, { once: true });
        timer = setTimeout(() => finish("timeout"), timeoutMs);
        if (typeof onSteering === "function") {
          unsubscribe = onSteering(() => finish("guidance"));
          // A subscriber may synchronously report already-queued guidance.
          if (settled) unsubscribe?.();
        }
        if (signal?.aborted) abort(); else wake();
      });
    },

    canAnswerPrompt({ process_id: id, data }) {
      const record = processes.get(id);
      if (record?.status !== 'running' || !record.child.stdin?.writable || typeof data !== 'string') return false;
      // A single answer to a task-managed build/test, never a shell or a REPL.
      return /^(?:(?:npm|pnpm|yarn)(?:\.cmd)?\s+(?:run\s+)?(?:test|dev|build|start)|(?:pytest|cargo test|go test))(?:\s+[\w./:-]+)*$/i.test(record.command)
        && /^(?:y|yes|n|no|[0-9]{1,4})?\r?\n$/i.test(data);
    },

    write({ processId, data, close = false }) {
      const record = recordFor(processId);
      if (record.status !== "running" || !record.child.stdin?.writable) {
        throw new Error("Managed process stdin is no longer writable.");
      }
      const text = String(data ?? "");
      if (text.length > MAX_INPUT_CHARS) {
        throw new Error(`stdin payload must be at most ${MAX_INPUT_CHARS} characters.`);
      }
      record.child.stdin.write(text);
      if (close) record.child.stdin.end();
      return { ...publicState(record), bytesWritten: Buffer.byteLength(text), stdinClosed: Boolean(close) };
    },

    async kill(processId) {
      const record = recordFor(processId);
      if (record.status === "running") {
        record.status = "stopping";
        notify(record);
        await terminateTree(record.child);
        disposeChildStreams(record.child);
      }
      return publicState(record);
    },

    forget(processId) {
      const record = processes.get(processId);
      if (record && record.status !== "running") processes.delete(processId);
    },
    async closeAll() {
      await Promise.all([...processes.values()].map(async (record) => {
        if (record.status === "running" || record.status === "stopping") {
          record.status = "stopping"; notify(record);
          await terminateTree(record.child);
        }
        disposeChildStreams(record.child);
      }));
      processes.clear();
    },
  };
  return api;
}
