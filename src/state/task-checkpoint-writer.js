// The renderer owns immutable task references; compare them before crossing
// the context bridge, where even unchanged objects would be cloned.
export function createTaskCheckpointWriter({
  baseline = [], save, onResult, onError, onCommitted,
  delay = 350, maxWait = 15_000, retryDelays = [1_000, 3_000], retryCooldown = 30_000,
  schedule = setTimeout, cancel = clearTimeout, now = Date.now,
}) {
  const durable = new Map(baseline.map(task => [task.id, task]));
  const removed = new Set();
  const rejected = new WeakSet();
  const corruptIds = new Set();
  let current = baseline;
  let timer = null;
  let retrying = false;
  let inFlight = false;
  let inFlightPromise = null;
  let flushRequested = false;
  let activeFlushes = 0;
  let closing = false;
  let disposePending = false;
  let dirtySince = null;
  let stopped = false;
  let disposed = false;
  let retries = 0;
  let nextAttemptAt = 0;

  const clearTimer = () => {
    if (timer !== null) cancel(timer);
    timer = null;
  };
  const pendingDiff = (snapshot = current) => {
    const tasks = snapshot.filter(task => !removed.has(task.id) &&
      durable.get(task.id) !== task && !rejected.has(task) && !corruptIds.has(task.id));
    const deletedTaskIds = [...removed].filter(id => durable.has(id));
    return { tasks, deletedTaskIds };
  };
  const hasPendingWork = () => {
    const { tasks, deletedTaskIds } = pendingDiff();
    return tasks.length > 0 || deletedTaskIds.length > 0;
  };
  const queue = (wait = delay, backoff = false) => {
    if (disposed || closing || stopped || inFlight) return;
    const timestamp = now();
    if (!backoff && dirtySince === null) dirtySince = timestamp;
    const remainingCooldown = nextAttemptAt - timestamp;
    if (remainingCooldown > wait) { wait = remainingCooldown; backoff = true; }
    if (!backoff && maxWait > 0 && dirtySince !== null) {
      const remainingMax = Math.max(0, dirtySince + maxWait - timestamp);
      wait = Math.min(wait, remainingMax);
    }
    clearTimer();
    retrying = backoff;
    timer = schedule(() => {
      timer = null;
      retrying = false;
      void flushInternal();
    }, wait);
  };

  async function flushInternal() {
    if (disposed || stopped || inFlight) return { retry: false, stopped };
    const submitted = current;
    const { tasks, deletedTaskIds } = pendingDiff(submitted);
    for (const id of removed) if (!durable.has(id)) removed.delete(id);
    if (!tasks.length && !deletedTaskIds.length) {
      dirtySince = null;
      flushRequested = false;
      return { retry: false, stopped };
    }

    inFlight = true;
    dirtySince = null;
    let retry = false;
    const run = (async () => {
      try {
        const result = await save({ tasks, deletedTaskIds });
        if (disposed) return { retry: false, stopped };
        const saved = new Set(result.saved);
        const deleted = new Set(result.deleted);
        for (const task of tasks) if (saved.has(task.id)) durable.set(task.id, task);
        for (const id of deleted) {
          durable.delete(id);
          removed.delete(id);
        }
        for (const failure of result.failed || []) {
          if (failure.code === "TASK_FILE_CORRUPT") {
            corruptIds.add(failure.id);
          } else if (failure.code === "TASK_JSON_TOO_LARGE") {
            const task = tasks.find(item => item.id === failure.id);
            if (task) rejected.add(task);
          } else retry = true;
        }
        if (tasks.some(task => !saved.has(task.id) && !rejected.has(task) && !corruptIds.has(task.id))) retry = true;
        if (result.ok === false && !disposePending) onResult?.(result);
        if (result.ok !== false && deletedTaskIds.some(id => !deleted.has(id))) {
          // The ID may already be absent (e.g. the previous acknowledgement was lost).
          for (const id of deletedTaskIds) { durable.delete(id); removed.delete(id); }
        }
        if (result.ok !== false && !disposePending && submitted.every(task => durable.get(task.id) === task)) {
          onCommitted?.(submitted);
        }
      } catch (error) {
        if (disposed) return { retry: false, stopped };
        stopped = /TASK_STORE_(?:REVISION_CONFLICT|RECOVERY_REQUIRED)/.test(String(error?.message || error));
        retry = !stopped;
        if (!disposePending && (stopped || retries === retryDelays.length)) onError?.(error);
      } finally {
        inFlight = false;
        inFlightPromise = null;
      }
      if (retry && retries < retryDelays.length) {
        flushRequested = false;
        queue(retryDelays[retries++], true);
      } else if (!retry) {
        retries = 0;
        nextAttemptAt = 0;
        const moreWork = hasPendingWork();
        const immediate = flushRequested;
        flushRequested = false;
        // After a partial save, send a pending explicit deletion separately
        // rather than retrying the same permanently invalid task version.
        if (moreWork) {
          if (immediate && !disposed && !stopped) return flushInternal();
          if (!closing && !disposePending) queue();
        }
      } else {
        flushRequested = false;
        nextAttemptAt = now() + retryCooldown;
        if (current !== submitted && !closing && !disposePending) queue();
      }
      return { retry, stopped };
    })();
    inFlightPromise = run;
    return run;
  }

  async function flush() {
    if (disposed || stopped) return;
    activeFlushes += 1;
    clearTimer();
    retrying = false;
    try {
      while (!disposed && !stopped) {
        if (inFlight && inFlightPromise) {
          flushRequested = true;
          const outcome = await inFlightPromise;
          if (outcome?.retry || outcome?.stopped) break;
          continue;
        }
        if (!hasPendingWork()) break;
        const outcome = await flushInternal();
        if (outcome?.retry || outcome?.stopped) break;
      }
    } finally {
      activeFlushes = Math.max(0, activeFlushes - 1);
      if (activeFlushes === 0 && disposePending) {
        disposePending = false;
        disposed = true;
        flushRequested = false;
        clearTimer();
      }
    }
  }

  async function close() {
    closing = true;
    clearTimer();
    try {
      await flush();
    } finally {
      disposePending = false;
      disposed = true;
      flushRequested = false;
      clearTimer();
    }
  }

  return {
    update(tasks) {
      if (disposed || closing || tasks === current) return;
      current = tasks;
      if (dirtySince === null) dirtySince = now();
      if (!inFlight && !retrying) queue();
    },
    remove(id) {
      if (disposed || closing) return;
      removed.add(id);
      if (dirtySince === null) dirtySince = now();
      if (!inFlight) queue();
    },
    flush,
    close,
    dispose() {
      closing = true;
      clearTimer();
      if (activeFlushes > 0) {
        disposePending = true;
        return;
      }
      disposed = true;
      flushRequested = false;
    },
  };
}
