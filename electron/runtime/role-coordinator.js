import { dependencyHandoff } from './subagent-contract.js';

export function acceptedDependencyReady(dep, use = 'changes', version) {
  const acceptance = dep?.result?.acceptance;
  if (!dep || dep.status === 'running' || acceptance?.status !== 'accepted' || acceptance.dependencyReady === false) return false;
  if (acceptance.reportId && acceptance.reportId !== dep.result.reportId) return false;
  if (use !== 'report' && acceptance.referenceOnly) return false;
  if (use === 'verified' && (!acceptance.verifiedCheck || (version !== undefined && acceptance.verifiedCheck.observedVersion !== version))) return false;
  // A report can satisfy a research edge without pretending provisional edits are installed.
  return use === 'report' || !(dep.role === 'builder' || dep.result.requiresIntegration) || dep.result.integrated === true;
}

export function createRoleCoordinator(records, signal, limits = { maxActive: 12, builderLimit: 6 }, currentVersion = () => undefined) {
  const listeners = new Set(), active = new Map();
  let totalActive = 0, builders = 0;
  const notify = () => { for (const listener of [...listeners]) listener(); };
  async function wait(check, childSignal) {
    while (true) {
      if (signal?.aborted || childSignal?.aborted) throw Object.assign(new Error('子 Agent 已停止。'), { name: 'AbortError' });
      if (check()) return;
      await new Promise((resolve, reject) => {
        const cleanup = () => { listeners.delete(wake); signal?.removeEventListener('abort', abort); childSignal?.removeEventListener('abort', abort); };
        const wake = () => { cleanup(); resolve(); };
        const abort = () => { cleanup(); reject(Object.assign(new Error('子 Agent 已停止。'), { name: 'AbortError' })); };
        listeners.add(wake); signal?.addEventListener('abort', abort, { once: true }); childSignal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted || childSignal?.aborted) abort();
      });
    }
  }
  return {
    notify,
    validate(ids, ownId) {
      if (!Array.isArray(ids) || ids.length > 12 || new Set(ids).size !== ids.length) throw new Error('依赖列表无效。');
      for (const id of ids) {
        if (id === ownId || !records.has(id)) throw new Error('依赖必须是本轮已创建的其他 Agent。');
        const seen = new Set();
        const visit = current => {
          if (current === ownId || seen.has(current)) throw new Error('Agent 依赖成环。');
          seen.add(current);
          for (const parent of records.get(current)?.input?.dependsOn || []) visit(parent);
          seen.delete(current);
        };
        visit(id);
      }
    },
    async enter(record, profile) {
      const writable = profile.template === 'builder' || Boolean(record.input.writeScopes?.length);
      if (writable && !limits.builderLimit) throw new Error('已在设置中关闭并行写入。');
      await wait(() => {
        const ready = (record.input.dependsOn || []).every(id => {
          const dep = records.get(id);
          const use = record.input.dependencyRequirements?.[id] || 'changes';
          if (acceptedDependencyReady(dep, use, use === 'verified' ? currentVersion() : undefined)) return true;
          if (dep?.result?.acceptance?.status === 'accepted' && use !== 'report' && (dep.result.acceptance.referenceOnly || use === 'verified')) throw Error(`DEPENDENCY_CHECK_REQUIRED: ${id}; recheck the condition or use a report-only dependency.`);
          if (!dep || ['failed', 'interrupted', 'cancelled', 'blocked', 'budget_exhausted', 'needs_input'].includes(dep.status) || dep.result?.acceptance?.status === 'needs_changes') throw new Error(`DEPENDENCY_BLOCKED: ${id}`);
          if (dep.result?.acceptance?.status === 'accepted' && (dep.role === 'builder' || dep.result?.requiresIntegration) && !dep.result.integrated && use !== 'report') throw Error(`DEPENDENCY_NOT_INTEGRATED: ${id}; use a report-only dependency explicitly or integrate the required edits.`);
          return false;
        });
        record.phase = ready ? 'queued' : 'waiting_dependencies';
        if (!ready || totalActive >= limits.maxActive || (profile.id !== 'subagent' && (active.get(profile.id) || 0) >= profile.concurrency) ||
          (writable && builders >= limits.builderLimit)) return false;
        // Check and reserve in the same synchronous turn. Woken waiters must
        // see the reservation before any of them can pass this predicate.
        active.set(profile.id, (active.get(profile.id) || 0) + 1);
        totalActive++; if (writable) builders++;
        record.session.dependencyReports = Object.fromEntries((record.input.dependsOn || []).map(id => [id, records.get(id).result.reportId]));
        record.session.dependencyHandoff = (record.input.dependsOn || []).map(id => dependencyHandoff(records.get(id)));
        return true;
      }, record.controller.signal);
      let released = false;
      const release = () => { if (!released) { released = true; totalActive--; if (writable) builders--; active.set(profile.id, active.get(profile.id) - 1); notify(); } };
      try {
        if (signal?.aborted || record.controller.signal.aborted) throw Object.assign(new Error('子 Agent 已停止。'), { name: 'AbortError' });
        this.assertDependencies(record);
      } catch (error) { release(); throw error; }
      notify();
      return release;
    },
    assertDependencies(record) {
      for (const [id, reportId] of Object.entries(record.session.dependencyReports || {})) {
        const dep = records.get(id);
        const use = record.input.dependencyRequirements?.[id] || 'changes';
        if (!acceptedDependencyReady(dep, use, use === 'verified' ? currentVersion() : undefined) || dep.result?.reportId !== reportId)
          throw new Error(`DEPENDENCY_CHANGED: ${id} 的已验收结果发生变化，请主 Agent 重新安排。`);
      }
    },
  };
}
