// A retry continues the selected execution, even if it failed without the app
// restarting. `recoverable` is only a startup decoration, not the source of truth.
export function taskContinuationRequest(task, message) {
  if (message?.preJournalFailure && !message?.recoverable?.runId && !message?.retryCheckpointId && task?.id && message?.id && !message?.anchorRestoredAt) return { taskId: task.id, retryAssistantId: message.id, retrySourceUserId: message.sourceUserId || '', recoveryRunId: '', retryMode: 'resend', force: true };
  const recoveryRunId = message?.recoverable?.runId || message?.retryCheckpointId || message?.runId;
  if (!task?.id || !message?.id || !recoveryRunId || message.anchorRestoredAt) {
    throw new Error(message?.anchorRestoredAt
      ? '这一轮已回退，不能从旧检查点继续；请根据当前文件发起新要求。'
      : '找不到这一轮的运行记录，未从头重做；现有文件仍保留。');
  }
  return { taskId: task.id, retryAssistantId: message.id,
    retrySourceUserId: message.sourceUserId || '', recoveryRunId,
    retryMode: 'continue', force: true };
}

function taskRunEntries(runs, taskId) {
  if (!(runs instanceof Map) || !taskId) return [];
  return [...runs.entries()].filter(([, run]) => run?.taskId === taskId);
}

function activeTaskRuns(records, taskId) {
  return (Array.isArray(records) ? records : []).filter(
    (record) => record?.taskId === taskId,
  );
}

function removeRendererTaskRuns(runs, taskId) {
  const removedRunIds = [];
  for (const [runId] of taskRunEntries(runs, taskId)) {
    runs.delete(runId);
    removedRunIds.push(runId);
  }
  return removedRunIds;
}

/**
 * Reconcile renderer bookkeeping with the main-process Harness registry before
 * retrying a failed or interrupted turn. The main process is authoritative:
 * when it reports no active run for a task, a stale renderer entry must not
 * block the retry indefinitely.
 */
export async function prepareTaskRetry({
  taskId,
  rendererRuns,
  listActiveRuns,
  interruptRun,
  interruptActive = false,
  expectedRunId = '',
  canProceed = () => true,
  sleep = (milliseconds) =>
    new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds)),
  timeoutMs = 8_000,
  pollMs = 120,
}) {
  if (!taskId || !(rendererRuns instanceof Map)) {
    return { ready: false, reason: "invalid-task", removedRunIds: [] };
  }

  let mainSnapshot = null;
  if (typeof listActiveRuns === "function") {
    try {
      mainSnapshot = await listActiveRuns();
    } catch {
      return { ready: false, reason: "main-status-unavailable", removedRunIds: [] };
    }
    if (!Array.isArray(mainSnapshot)) return { ready: false, reason: "main-status-unavailable", removedRunIds: [] };
  }

  if (mainSnapshot !== null) {
    if (!canProceed()) return { ready: false, reason: "cancelled", removedRunIds: [] };
    let matchingMainRuns = activeTaskRuns(mainSnapshot, taskId);
    const hasNewerRun = () => expectedRunId && matchingMainRuns.some(run => run.runId !== expectedRunId);
    // Paused tools drain in place. Never cancel a command just to switch models.
    while (expectedRunId && !hasNewerRun() && matchingMainRuns.some(run =>
      run.paused && run.activeTools > 0 && !run.pendingApprovals && !run.pauseReasons?.includes('clarification'))) {
      await sleep(500);
      if (!canProceed()) return { ready: false, reason: 'cancelled', removedRunIds: [] };
      try {
        const snapshot = await listActiveRuns();
        if (!Array.isArray(snapshot)) throw new Error("Invalid active run snapshot");
        matchingMainRuns = activeTaskRuns(snapshot, taskId);
      } catch {
        return { ready: false, reason: 'main-status-unavailable', removedRunIds: [] };
      }
      if (!matchingMainRuns.length || !canProceed()) return { ready: false, reason: 'cancelled', removedRunIds: [] };
    }
    if (hasNewerRun()) return { ready: false, reason: 'task-still-active', removedRunIds: [] };
    if (!matchingMainRuns.length) {
      if (expectedRunId) return { ready: false, reason: 'cancelled', removedRunIds: [] };
      return {
        ready: true,
        reason: "main-confirmed-idle",
        removedRunIds: removeRendererTaskRuns(rendererRuns, taskId),
      };
    }

    // Retrying an older historical turn must never cancel a newer run in the
    // same task. Only an explicit checkpoint recovery may retire an active run.
    if (!interruptActive) {
      return {
        ready: false,
        reason: "task-still-active",
        removedRunIds: [],
      };
    }

    if (typeof interruptRun === "function") {
      const stopped = await Promise.allSettled(
        matchingMainRuns.map((run) => interruptRun(run.runId)),
      );
      if (expectedRunId && !stopped.some(result => result.status === 'fulfilled' && result.value === true)) {
        return { ready: false, reason: 'model-switch-not-paused', removedRunIds: [] };
      }
    }

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(pollMs);
      try {
        const snapshot = await listActiveRuns();
        if (!Array.isArray(snapshot)) throw new Error("Invalid active run snapshot");
        matchingMainRuns = activeTaskRuns(snapshot, taskId);
        if (hasNewerRun()) return { ready: false, reason: 'task-still-active', removedRunIds: [] };
      } catch {
        return {
          ready: false,
          reason: "main-status-unavailable",
          removedRunIds: [],
        };
      }
      if (!matchingMainRuns.length) {
        return {
          ready: true,
          reason: "main-run-stopped",
          removedRunIds: removeRendererTaskRuns(rendererRuns, taskId),
        };
      }
    }

    return {
      ready: false,
      reason: "main-run-still-active",
      removedRunIds: [],
    };
  }

  // Compatibility fallback for older preload bridges without activeRuns().
  if (expectedRunId) return { ready: false, reason: 'main-status-unavailable', removedRunIds: [] };
  if (!canProceed()) return { ready: false, reason: "cancelled", removedRunIds: [] };
  const localEntries = taskRunEntries(rendererRuns, taskId);
  if (!localEntries.length) {
    return { ready: true, reason: "renderer-idle", removedRunIds: [] };
  }
  if (!interruptActive) {
    return { ready: false, reason: "task-still-active", removedRunIds: [] };
  }
  if (typeof interruptRun !== "function") {
    return { ready: false, reason: "interrupt-unavailable", removedRunIds: [] };
  }
  await Promise.allSettled(
    localEntries.map(([runId]) => interruptRun(runId)),
  );
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!taskRunEntries(rendererRuns, taskId).length) {
      return { ready: true, reason: "renderer-run-stopped", removedRunIds: [] };
    }
    await sleep(pollMs);
  }
  return {
    ready: false,
    reason: "renderer-run-still-active",
    removedRunIds: [],
  };
}

/**
 * Execute the complete renderer-side retry transaction. A retry only counts as
 * successful after the old run has been reconciled and the replacement run
 * has actually been accepted by the renderer.
 */
export async function executeTaskRetry({
  taskId,
  rendererRuns,
  listActiveRuns,
  interruptRun,
  interruptActive = false,
  expectedRunId = '',
  canProceed,
  onReady,
  startRetry,
}) {
  try {
    const preparation = await prepareTaskRetry({
      taskId,
      rendererRuns,
      listActiveRuns,
      interruptRun,
      interruptActive,
      expectedRunId,
      canProceed,
    });
    if (!preparation.ready) {
      return {
        started: false,
        reason: preparation.reason,
        preparation,
      };
    }

    if (canProceed && !canProceed()) return { started: false, reason: "cancelled", preparation };
    await onReady?.(preparation);
    if (canProceed && !canProceed()) return { started: false, reason: "cancelled", preparation };
    if (typeof startRetry !== "function") {
      return {
        started: false,
        reason: "start-unavailable",
        preparation,
      };
    }
    const accepted = await startRetry(preparation);
    return {
      started: accepted === true,
      reason: accepted === true ? "started" : "start-rejected",
      preparation,
    };
  } catch (error) {
    return {
      started: false,
      reason: "retry-error",
      error,
    };
  }
}

export function hasRendererTaskRun(runs, taskId) {
  return taskRunEntries(runs, taskId).length > 0;
}
