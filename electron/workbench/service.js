import { handleTrustedIpc, assertTrustedIpcSender } from "../security/trusted-ipc.js";
import { app, clipboard, dialog, ipcMain } from "electron";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { WorkbenchBrowserSession } from "./browser-session.js";
import { createBrowserProfiles } from './browser-profiles.js';
import { installWorkbenchProvider } from "./runtime-provider.js";
import { createPersistentProcessManager } from "../runtime/process-runtime.js";
import { getVerifiedWorkspaceRoot, toWorkspaceRelativePath } from "../runtime/workspace-runtime.js";
import { checkWorkspaceFileLink, fileLinkError } from "../file-link-check.js";
import { readWorkbenchFile, searchWorkbenchFiles } from "./files.js";
import { createHtmlPreview } from "./html-preview.js";
import { acceptLayoutGeneration } from "./layout-token.js";
import { createWorkbenchGitService } from "./git-service.js";
import { getGitHubAuthStatus, githubLoginCommand } from "./git-setup.js";
import { appendTerminalOutput, readTerminalOutput, waitForTerminalOutput, wakeTerminalReaders } from "./terminal-buffer.js";
import { interactiveTerminalEnvironment } from "./terminal-environment.js";
import { readMentionContext } from "./mention-context.js";
import { samePreviewDocument } from '../runtime/preview-verification.js';
import { markToolPreflightFailure } from '../runtime/durable-run.js';

const require = createRequire(import.meta.url);
export function createWorkbenchService({ getWindow, confirmExternalRead = async (path) => {
  const result = await dialog.showMessageBox(getWindow(), {
    type: "question", title: "只读预览工作区外文件", message: "允许侧栏读取此文件一次？",
    detail: path + "\n\n仅用于本次预览，不允许修改，也不会授权整个目录。",
    buttons: ["取消", "允许只读预览"], defaultId: 0, cancelId: 0,
  });
  return result.response === 1;
} }) {
  const resources = new Map();
  const fileSearches = new Map();
  const browserProfiles = createBrowserProfiles(app.getPath('userData'));
  browserProfiles.ready.catch(() => {}); // reported by the next explicit request
  const activeRuns = new Set();
  const git = createWorkbenchGitService({
    recoveryDirectory: join(app.getPath("userData"), "git-conflict-recovery"),
    assertWorkspaceIdle(root) {
      const target = resolve(root).toLowerCase();
      if ([...activeRuns].some((context) => {
        const active = resolve(context.workspacePath).toLowerCase();
        return active === target || active.startsWith(target + "/") || active.startsWith(target + "\\");
      })) throw new Error("此工作区仍有 Agent 正在运行，请先停止任务或等待完成，再更换分支/拉取文件。");
    },
    confirmOperation: async ({ title, message, detail }) => {
      const result = await dialog.showMessageBox(getWindow(), { type: "question", title, message, detail,
        buttons: ["取消", "确认继续"], defaultId: 0, cancelId: 0 });
      return result.response === 1;
    },
    confirmPush: async (target) => {
    const result = await dialog.showMessageBox(getWindow(), {
      type: "question", title: "确认 Git 推送", message: `将 ${target.branch} 推送到 ${target.remote}？`,
      detail: `${target.url}\n${target.ref}\n\n这会上传提交中的文件内容。不会强制推送，也不会自动合并。`,
      buttons: ["取消", "确认推送"], defaultId: 0, cancelId: 0,
    });
    return result.response === 1;
  } });
  let visibleId = null;
  let hideEpoch = 0;
  let acceptedGeneration = 0;
  const publish = (state) => {
    const window = getWindow();
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send("workbench:event", state);
  };
  const scope = (r, input) => {
    if (!r) return null;
    if (r.taskId !== input.taskId || resolve(r.workspacePath || ".") !== resolve(input.workspacePath || ".")) return null;
    return r;
  };
  const reserve = (kind) => {
    // Closed resources are safe to forget; living resources must be explicitly stopped.
    for (const [id, r] of resources) if (r.closed) resources.delete(id);
    // Keep exited terminal logs available until the user closes their tabs.
    const matching = [...resources.values()].filter((r) => r.kind === kind || (kind === "browser" && r.view));
    if (matching.filter((r) => r.status !== "exited").length >= 12 || matching.length >= 24) throw new Error("会话数量已达上限，请先关闭不再使用的标签。");
  };
  function browser(context, owner = "user", ephemeral = false) {
    reserve("browser");
    const r = new WorkbenchBrowserSession({ ...context, owner, publish, profilePartition: ephemeral ? '' : browserProfiles.partition(context) });
    getWindow()?.contentView.addChildView(r.view);
    r.view.setVisible(false);
    resources.set(r.id, r); r.changed(); return r;
  }
  function state(r) { return r.state ? r.state() : { id: r.id, taskId: r.taskId, workspacePath: r.workspacePath, kind: r.kind,
    title: r.title, status: r.status, owner: r.owner, cwd: r.cwd, exitCode: r.exitCode, keepAlive: Boolean(r.keepAlive), present: Boolean(r.present) }; }
  function hideView(r) {
    if (!r?.view || r.closed) return;
    try { r.wc?.setAudioMuted?.(true); } catch { /* ignore */ }
    try { r.view.setVisible(false); } catch { /* Native view may already be gone. */ }
    try { getWindow()?.contentView.removeChildView(r.view); } catch { /* already detached */ }
  }
  function attachView(r, bounds) {
    const win = getWindow();
    if (!win || !r?.view || r.closed) return false;
    hideView(r);
    try {
      win.contentView.addChildView(r.view);
      r.view.setBounds(bounds);
      return true;
    } catch {
      return false;
    }
  }
  function revealView(r, bounds) {
    if (!r?.view || r.closed) return false;
    try {
      r.view.setBounds(bounds);
      r.view.setVisible(true);
      // Windows often skips compositing a WebContentsView that was attached
      // hidden at 1×1 and then shown at the same bounds. Nudge once.
      const nudged = {
        ...bounds,
        width: Math.max(1, bounds.width + (bounds.width > 1 ? -1 : 1)),
      };
      r.view.setBounds(nudged);
      r.view.setBounds(bounds);
      try { r.wc.setAudioMuted(false); } catch { /* ignore */ }
      return true;
    } catch {
      return false;
    }
  }
  function hide(generation) {
    const incoming = Number(generation);
    if (Number.isFinite(incoming)) {
      const token = acceptLayoutGeneration(incoming, acceptedGeneration);
      if (!token.apply) return false;
      acceptedGeneration = token.accepted;
    }
    hideEpoch += 1;
    const r = resources.get(visibleId);
    visibleId = null;
    hideView(r);
    return true;
  }
  async function terminal(context) {
    reserve("terminal");
    const cwd = await getVerifiedWorkspaceRoot(context.workspacePath);
    const pty = require("node-pty");
    const shell = process.platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : process.env.SHELL || "/bin/sh";
    const child = pty.spawn(shell, process.platform === "win32" ? ["-NoLogo"] : [], {
      name: "xterm-256color", cols: 100, rows: 28, cwd,
      // Bundled ConPTY closes the session without the legacy console-list helper race.
      ...(process.platform === "win32" ? { useConptyDll: true } : {}),
      env: interactiveTerminalEnvironment(),
    });
    let closePromise;
    let exited;
    const exitPromise = new Promise((done) => { exited = done; });
    const r = { ...context, id: `terminal_${randomUUID()}`, kind: "terminal", title: `${process.platform === "win32" ? "PowerShell" : shell.split("/").at(-1)} · ${cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd}`, status: "running",
      owner: "user", cwd, output: "", offset: 0, child, exitCode: null,
      close: () => {
        if (r.status === "exited") return Promise.resolve();
        if (closePromise) return closePromise;
        closePromise = (async () => {
          child.kill();
          let timer;
          try {
            await Promise.race([exitPromise, new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("终端关闭超时，请重试。")), 7000);
            })]);
          } finally { clearTimeout(timer); }
        })().catch((error) => { closePromise = null; throw error; });
        return closePromise;
      } };
    resources.set(r.id, r);
    child.onData((data) => {
      appendTerminalOutput(r, data);
      // Output is pulled using cursors, never repeated in saved conversation events.
    });
    child.onExit(({ exitCode }) => { r.status = "exited"; r.exitCode = exitCode; wakeTerminalReaders(r); exited(); publish(state(r)); });
    publish(state(r)); return state(r);
  }
  function browsersInScope(context) {
    const root = resolve(context.workspacePath || ".");
    return [...resources.values()].filter(
      (r) =>
        r.view &&
        !r.closed &&
        r.taskId === context.taskId &&
        resolve(r.workspacePath || ".") === root,
    );
  }
  async function openHtmlPreview(context, path, { present = false, automatic = false, root = context.workspacePath } = {}) {
    const preview = await createHtmlPreview(root, path, { automatic, trackVersion: automatic && context.localPreviewVerification });
    let created;
    try {
      const existing = !automatic && [...resources.values()].find(item =>
        scope(item, context) && !item.closed && item.owner === "user" && item.htmlPreviewPath === preview.path);
      const resource = existing || (created = browser(context, automatic ? 'agent' : 'user', true));
      if (existing) await preview.close();
      else {
        resource.htmlPreviewPath = preview.path;
        resource.htmlPreviewUrl = preview.url;
        resource.htmlPreviewFileVersion = preview.fileVersion;
        resource.wc.once("destroyed", () => { void preview.close(); });
      }
      if (automatic) {
        resource.automaticPreviewUrl = resource.htmlPreviewUrl;
        await resource.open({ url: resource.htmlPreviewUrl });
      } else await resource.userNavigate(resource.htmlPreviewUrl);
      if (present) {
        resource.present = true;
        resource.presentationId = randomUUID();
        resource.changed();
      }
      return resource.state();
    } catch (error) {
      await preview.close();
      if (created) {
        await created.close();
        getWindow()?.contentView.removeChildView(created.view);
        resources.delete(created.id);
      }
      throw error;
    }
  }
  function adoptBrowser(context) {
    // A worker's private page is not a user-owned tab that Main may borrow.
    const list = browsersInScope(context).filter(r => r.owner === "user");
    if (!list.length) return null;
    const preferred = list.find((r) => r.id === visibleId) || list.at(-1);
    preferred.claimForAgent?.();
    return preferred;
  }
  function acquire(context) {
    activeRuns.add(context);
    const ownedBrowsers = new Map();
    const runBrowsers = new Set();
    const automaticPreviews = new Set();
    const presentedPreviews = new Map();
    const borrowedBrowsers = new Set();
    const keepBrowser = (r, aborted = false) => borrowedBrowsers.has(r) || r.owner === "user" || r.owner === "handoff" ||
      Boolean(r.keepPreference ?? (r.keepAlive || (!aborted && r.delivered)));
    const lazy = (ownerId = "main") => {
      let r = ownedBrowsers.get(ownerId);
      if (r && !r.closed) return r;
      r = ownerId === "main" ? adoptBrowser(context) : null;
      if (r) borrowedBrowsers.add(r);
      if (!r) r = browser(context, "agent", ownerId !== 'main');
      ownedBrowsers.set(ownerId, r);
      runBrowsers.add(r);
      return r;
    };
    const facade = (ownerId) => ({ ...Object.fromEntries(["open", "snapshot", "click", "fill", "press", "select", "upload", "screenshot", "console", "network", "close"].map((method) => [method, async (...args) => {
      await browserProfiles.ready;
      let r = lazy(ownerId);
      const reopeningPresented = context.localPreviewVerification && ownerId === 'main' && method === 'open' &&
        presentedPreviews.has(r) && samePreviewDocument(r.htmlPreviewUrl, args[0]?.url);
      const version = reopeningPresented ? presentedPreviews.get(r) : null;
      if (version !== null && await r.htmlPreviewFileVersion.isCurrent(version) && r.owner === 'agent' && !r.wc.isDestroyed() &&
          !r.wc.isLoadingMainFrame() && samePreviewDocument(r.htmlPreviewUrl, r.wc.getURL())) {
        const snapshot = await r.snapshot();
        return { ...snapshot, lifecycle: { ...snapshot.lifecycle, survivesTask: keepBrowser(r) }, reusedPreview: true };
      }
      if (method === 'open' && r.automaticPreviewUrl && !r.containsAutomaticPreviewUrl(args[0]?.url)) {
        r = browser(context, 'agent', ownerId !== 'main');
        ownedBrowsers.set(ownerId, r); runBrowsers.add(r);
      }
      // On an explicit reload do not replace the previous generation until navigation succeeds.
      const reloadingVersion = reopeningPresented ? r.htmlPreviewFileVersion.begin() : null;
      const result = await r[method](...args);
      if (reloadingVersion !== null) presentedPreviews.set(r, reloadingVersion);
      return result?.lifecycle ? { ...result, lifecycle: { ...result.lifecycle, survivesTask: keepBrowser(r) } } : result;
    }])),
    bindAutomaticPreviewAction(toolName) {
      const method = { browser_click: 'click', browser_fill: 'fill', browser_select: 'select', browser_press: 'press' }[toolName];
      const r = ownedBrowsers.get(ownerId);
      if (!method || released || !automaticPreviews.has(r) || r.closed || r.owner !== 'agent' || !r.containsAutomaticPreviewUrl(r.wc.getURL())) return null;
      const control = r.controlRevision;
      return async input => {
        if ((r.serverOwner && !await r.serverOwner.current()) || released || r.controlRevision !== control ||
            r.closed || ownedBrowsers.get(ownerId) !== r || r.owner !== 'agent') {
          throw markToolPreflightFailure(Error('BROWSER_PREVIEW_SCOPE_CHANGED: Reopen the active task preview.'));
        }
        return r[method](input, { automatic: true });
      };
    } });
    const bindPreviewTest = async () => {
      const r = ownedBrowsers.get('main');
      if (!r || !automaticPreviews.has(r) || !r.htmlPreviewFileVersion) throw Error('Present a run-owned local HTML preview before using batch verification; otherwise use the existing single-step browser tools.');
      const version = presentedPreviews.get(r);
      const expectedDocument = r.htmlPreviewUrl, revision = r.navigationRevision, controlRevision = r.controlRevision;
      const assertActive = () => {
        if (released || ownedBrowsers.get('main') !== r || r.navigationRevision !== revision || r.controlRevision !== controlRevision)
          throw Error('BROWSER_PREVIEW_SCOPE_CHANGED: The original preview changed or was taken over.');
        r.assertAutomaticPreview(expectedDocument);
        if (r.wc.isLoadingMainFrame()) throw Error('BROWSER_PREVIEW_SCOPE_CHANGED: A page navigation has started.');
      };
      const assertCurrent = async () => {
        assertActive();
        if (!await r.htmlPreviewFileVersion.isCurrent(version)) throw Error('The workspace preview has changed. Reload the preview before verification.');
        assertActive();
      };
      await assertCurrent();
      const methodByTool = { browser_click: 'click', browser_select: 'select', browser_press: 'press' };
      const runtime = Object.fromEntries(Object.values(methodByTool).map(method => [method, async input => {
        await assertCurrent();
        const result = await r[method](input, { automatic: true, expectedDocument });
        assertActive();
        return result;
      }]));
      return { assertActive: assertCurrent, runtime: { ...runtime, bindAutomaticPreviewAction(tool) { assertActive(); return runtime[methodByTool[tool]] || null; } },
        async observe(input) { await assertCurrent(); const result = await r.observePreviewControl(input, expectedDocument); assertActive(); return result; } };
    };
    const browserRuntime = { ...facade(context.ownerId || 'main'), forOwner: facade,
      async openTaskUrl(input) {
        const id = context.ownerId || 'main';
        const current = ownedBrowsers.get(id);
        if (current?.automaticPreviewUrl && !current.closed && current.containsAutomaticPreviewUrl(input.url) &&
            (!current.serverOwner || await current.serverOwner.current())) return browserRuntime.open(input);
        const owner = await manager.previewOwner(input.url);
        if (!owner) return browserRuntime.open(input);
        if (released) throw Error('Browser session has ended.');
        const page = browser(context, 'agent', true);
        page.automaticPreviewUrl = owner.origin + '/';
        page.serverOwner = owner;
        runBrowsers.add(page);
        try {
          const snapshot = await page.open(input);
          if (released || !page.containsAutomaticPreviewUrl(snapshot.url) || !await owner.current())
            throw Error('BROWSER_PREVIEW_SCOPE_CHANGED: Local server ownership changed during navigation.');
          automaticPreviews.add(page); ownedBrowsers.set(id, page);
          return { ...snapshot, taskOwnedPreview: true };
        } catch (error) { await page.close(); throw error; }
      },
      async openWorkspaceHtml(root, path) {
        if (released) throw Error('Browser session has ended.');
        const result = await openHtmlPreview(context, path, { automatic: true, root });
        const page = resources.get(result.id);
        if (released) { await page.close(); throw Error('Browser session has ended.'); }
        const id = context.ownerId || 'main';
        const old = ownedBrowsers.get(id);
        automaticPreviews.add(page); runBrowsers.add(page); ownedBrowsers.set(id, page);
        if (page.htmlPreviewFileVersion) presentedPreviews.set(page, page.htmlPreviewFileVersion.revision);
        if (old && automaticPreviews.has(old) && !old.closed && !keepBrowser(old)) await old.close();
        return page.snapshot();
      },
      ...(context.localPreviewVerification && (context.ownerId || 'main') === 'main' ? { bindPreviewTest } : {}) };
    let released = false;
    const manager = createPersistentProcessManager({ emit: (event) => {
      if (!released) context.emit(event);
      if (!event.processId) return;
      if (event.type === "process.started") {
        const r = { ...context, id: event.processId, kind: "process", title: event.command, cwd: event.cwd, status: event.status, owner: "agent",
          keepAlive: false, present: false, manager, close: () => manager.kill(event.processId) };
        resources.set(r.id, r); publish(state(r));
      } else if (event.type === "process.exited") {
        const r = resources.get(event.processId);
        if (r) { r.status = event.status; r.exitCode = event.exitCode; publish(state(r)); }
      }
    } });
    const presentFile = (path, line = 1) => {
      const normalized = toWorkspaceRelativePath(context.workspacePath, path).replace(/^\.\//, "");
      if (!normalized || normalized.length > 1000 || /[\u0000-\u001f]/.test(normalized)) return;
      publish({
        id: `file:${normalized}`,
        kind: "file",
        path: normalized,
        title: normalized.split("/").at(-1),
        line: Math.max(1, Number(line) || 1),
        taskId: context.taskId,
        workspacePath: context.workspacePath,
        owner: "agent",
        status: "ready",
        present: true,
      });
    };
    const presentProcess = (processId) => {
      const r = resources.get(processId);
      if (!r || r.kind !== "process" || r.manager !== manager) return;
      r.present = true;
      publish(state(r));
      return { processId, owner: 'this-task', survivesTask: r.keepPreference !== false, stoppedOnAbort: !r.keepAlive, stoppedByClosing: true };
    };
    const presentBrowsers = () => {
      const r = ownedBrowsers.get("main");
      if (!r || r.closed) return false;
      r.present = true;
      // Deliver only Main's current page, not every private worker browser.
      // Screenshots use `present` too, but do not imply a lasting handoff.
      r.delivered = true;
      r.changed();
      return true;
    };
    const presentRunningProcesses = () => {
      for (const r of resources.values()) {
        if (r.manager !== manager || r.status !== "running") continue;
        r.present = true;
        publish(state(r));
      }
    };
    return {
      browserRuntime,
      processManager: manager,
      present: {
        file: presentFile,
        async html(path, { automaticPreview = false } = {}) {
          const result = await openHtmlPreview(context, path, { present: true, automatic: automaticPreview });
          if (context.localPreviewVerification) {
            const resource = resources.get(result.id);
            if (resource?.htmlPreviewFileVersion) presentedPreviews.set(resource, resource.htmlPreviewFileVersion.revision);
          }
          if (automaticPreview) {
            const r = resources.get(result.id);
            automaticPreviews.add(r); runBrowsers.add(r); ownedBrowsers.set(context.ownerId || 'main', r);
            r.delivered = true;
          }
          return result;
        },
        process: presentProcess,
        browser: presentBrowsers,
        live() {
          presentBrowsers();
          presentRunningProcesses();
        },
        lifecycle(url) {
          const page = [...resources.values()].find(r => r.htmlPreviewUrl === url);
          return page ? { owner: 'workbench-preview', survivesTask: true, stoppedByClosingTab: true }
            : { owner: 'external-or-unknown', survivesTask: 'unknown', stoppedByTask: false };
        },
      },
      async release({ aborted } = {}) {
        if (released) return;
        activeRuns.delete(context);
        released = true;
        const failures = [];
        const settle = async (operation) => { try { await operation(); } catch (error) { failures.push(error); } };
        for (const r of runBrowsers) {
          if (r.closed) continue;
          await settle(async () => {
            if (keepBrowser(r, aborted)) await r.takeover();
            else {
              if (visibleId === r.id) hide();
              await r.close();
              try { getWindow()?.contentView.removeChildView(r.view); } catch { /* already detached */ }
              resources.delete(r.id);
            }
          });
        }
        for (const r of resources.values()) if (r.manager === manager) {
          await settle(async () => {
            const keep = r.keepPreference ?? (r.keepAlive || (!aborted && r.present));
            if (keep) { r.owner = "user"; r.keepAlive = true; publish(state(r)); }
            else {
              await r.close();
              // Preserve delivered terminal logs, but do not accumulate hidden
              // test-process records after their task has finished.
              if (!r.present) { resources.delete(r.id); manager.forget(r.id); }
            }
          });
        }
        if (failures.length) throw new AggregateError(failures, `Failed to release ${failures.length} task resource(s): ${failures.map(error => error.message).join('; ')}`);
      },
    };
  }
  async function request(input = {}) {
    if (!input.taskId || typeof input.taskId !== "string" || input.taskId.length > 200) throw new Error("缺少任务标识。");
    const context = { taskId: input.taskId, workspacePath: String(input.workspacePath || "") };
    if (input.action === "mention") return readMentionContext(context, input.token, { resources, git });
    if (input.action === "list") {
      const root = resolve(context.workspacePath || ".");
      return [...resources.values()]
        .filter((r) => r.taskId === context.taskId && resolve(r.workspacePath || ".") === root)
        .map(state);
    }
    if (input.action === "file") return readWorkbenchFile(context.workspacePath, input.path, {
      authorizeExternal: input.approveExternal === true ? confirmExternalRead : undefined,
    });
    if (input.action === "file-check") return checkWorkspaceFileLink(context.workspacePath, input.path);
    if (input.action === 'cancel-search') {
      const active = fileSearches.get(context.taskId);
      if (active?.id === input.searchId) active.controller.abort();
      return true;
    }
    if (input.action === 'search') {
      fileSearches.get(context.taskId)?.controller.abort();
      const active = { id: input.searchId, controller: new AbortController() };
      fileSearches.set(context.taskId, active);
      try { return await searchWorkbenchFiles(context.workspacePath, input.query, { signal: active.controller.signal }); }
      finally { if (fileSearches.get(context.taskId) === active) fileSearches.delete(context.taskId); }
    }
    if (input.action === "git") return git.request({ ...input, workspacePath: context.workspacePath });
    if (input.action === "github-login") {
      const cwd = await getVerifiedWorkspaceRoot(context.workspacePath);
      const auth = await getGitHubAuthStatus({ cwd });
      if (!auth.available) throw new Error(auth.message);
      const resource = await terminal(context), session = resources.get(resource.id);
      session.title = "GitHub 登录";
      session.child.write(githubLoginCommand());
      publish(state(session)); return state(session);
    }
    if (input.action === "new-browser") { await browserProfiles.ready; return browser(context).state(); }
    if (input.action === "preview-html") {
      return openHtmlPreview(context, input.path);
    }
    if (input.action === "new-terminal") return terminal(context);
    if (input.action === "hide") { hide(input.generation); return true; }
    const r = scope(resources.get(input.id), context);
    if (!r) return { missing: true };
    if (input.action === 'remember-browser') {
      if (r.kind !== 'browser' || r.owner !== 'user' || r.htmlPreviewPath || typeof input.enabled !== 'boolean') throw Error('请先接管普通网页，再调整登录保存方式。');
      const peers = [...resources.values()].filter(item => item.wc?.session === r.wc.session && !item.closed);
      if (!input.enabled && peers.some(item => item.owner !== 'user')) throw Error('该浏览器仍在由 Agent 使用，请先接管后清除登录。');
      const currentUrl = r.wc.getURL(), session = r.wc.session;
      await browserProfiles.set(context, input.enabled);
      if (!input.enabled) {
        for (const peer of peers) { await peer.close(); getWindow()?.contentView.removeChildView(peer.view); resources.delete(peer.id); }
        await session.clearStorageData();
        await session.clearAuthCache();
      }
      const next = browser(context);
      try { if (/^https?:/.test(currentUrl)) await next.userNavigate(currentUrl); return next.state(); }
      catch (error) { await next.close(); resources.delete(next.id); throw error; }
    }
    if (input.action === "stop") {
      if (visibleId === r.id) hide();
      await r.close();
      if (r.view) getWindow()?.contentView.removeChildView(r.view);
      // Keep stopped logs readable until their tab is explicitly closed.
      if (r.view || input.dispose === true) resources.delete(r.id);
      return state(r);
    }
    if (input.action === "interrupt") {
      if (r.owner !== "user" || r.kind !== "terminal" || r.status !== "running") throw new Error("终端不可中断。");
      r.child.write("\x03"); return true;
    }
    if (input.action === "keep") { r.keepPreference = r.keepAlive = Boolean(input.value); publish(state(r)); return state(r); }
    if (input.action === "read") {
      if (r.kind === "process") return r.manager.read({ processId: r.id, cursor: input.cursor, maxChars: 80000 });
      if (r.kind !== "terminal") throw new Error("不是终端。");
      await waitForTerminalOutput(r, input.cursor, input.waitMs);
      return { ...state(r), ...readTerminalOutput(r, input.cursor), waitSupported: true };
    }
    if (["terminal-rename", "terminal-copy", "terminal-paste"].includes(input.action)) {
      if (r.kind !== "terminal" || r.owner !== "user") throw new Error("不是用户终端。");
      if (input.action === "terminal-paste") {
        const text = clipboard.readText();
        if (text.length > 60000) throw new Error("粘贴内容过大，请控制在 60,000 字符以内。");
        return { text };
      }
      if (typeof input.text !== "string" || input.text.length > (input.action === "terminal-copy" ? 1000000 : 80)) throw new Error("内容长度不受支持。");
      if (input.action === "terminal-copy") { clipboard.writeText(input.text); return true; }
      const title = input.text.trim();
      if (!title || /[\u0000-\u001f\u007f]/.test(title)) throw new Error("请输入有效的终端名称。");
      r.title = title; publish(state(r)); return state(r);
    }
    if (input.action === "write") {
      if (r.owner !== "user" || r.kind !== "terminal" || r.status !== "running" || typeof input.data !== "string" || input.data.length > 64000) throw new Error("终端不可输入。");
      r.child.write(input.data); return true;
    }
    if (input.action === "resize-terminal") {
      if (r.kind !== "terminal" || r.status !== "running") return false;
      r.child.resize(Math.max(20, Math.min(300, Math.round(input.cols) || 80)), Math.max(5, Math.min(150, Math.round(input.rows) || 24))); return true;
    }
    if (!r.view || r.closed) return { missing: true };
    if (input.action === "layout") {
      if (input.visible === false) {
        hide(input.generation);
        return false;
      }
      const token = acceptLayoutGeneration(input.generation, acceptedGeneration);
      if (Number.isFinite(Number(input.generation)) && !token.apply) return false;
      if (Number.isFinite(Number(input.generation))) acceptedGeneration = token.accepted;
      const epoch = hideEpoch;
      hideView(resources.get(visibleId));
      visibleId = null;
      const win = getWindow();
      if (!win) return false;
      const z = win.webContents.getZoomFactor(); const [w, h] = win.getContentSize();
      const box = input.rect || {}; const vals = ["x", "y", "width", "height"].map((k) => Number(box[k]) * z);
      if (!vals.every(Number.isFinite) || vals[2] < 1 || vals[3] < 1) throw new Error("无效视图尺寸。");
      const x = Math.max(0, Math.min(w - 1, Math.round(vals[0]))), y = Math.max(0, Math.min(h - 1, Math.round(vals[1])));
      const bounds = { x, y, width: Math.max(1, Math.min(w - x, Math.round(vals[2]))), height: Math.max(1, Math.min(h - y, Math.round(vals[3]))) };
      if (!attachView(r, bounds)) return false;
      await r.ready.catch(() => undefined);
      if (epoch !== hideEpoch || r.closed) {
        hideView(r);
        return false;
      }
      if (Number.isFinite(Number(input.generation))) {
        const latest = acceptLayoutGeneration(input.generation, acceptedGeneration);
        if (!latest.apply) {
          hideView(r);
          return false;
        }
      }
      await r.setViewport(bounds.width, bounds.height);
      if (epoch !== hideEpoch || r.closed) {
        hideView(r);
        return false;
      }
      if (!revealView(r, bounds)) return false;
      visibleId = r.id;
      return bounds;
    }
    if (input.action === "takeover") return r.takeover();
    if (input.action === "release") { await r.release(); return r.state(); }
    if (input.action === "navigate") return r.userNavigate(input.url);
    if (input.action === "console") return { entries: r.entries, network: r.problems };
    if (input.action === "history") {
      if (r.owner !== "user") throw new Error("请先接管浏览器。");
      if (input.direction === "back" && r.wc.navigationHistory.canGoBack()) r.wc.navigationHistory.goBack();
      if (input.direction === "forward" && r.wc.navigationHistory.canGoForward()) r.wc.navigationHistory.goForward();
      if (input.direction === "reload") r.wc.reload();
      return true;
    }
    throw new Error("未知工作台操作。");
  }
  return { request, acquire, hide, resources, async closeAll() {
    for (const active of fileSearches.values()) active.controller.abort();
    fileSearches.clear(); hide(); await Promise.all([...resources.values()].map((r) => r.close())); resources.clear();
  } };
}

export function registerWorkbench(getWindow) {
  const service = createWorkbenchService({ getWindow });
  installWorkbenchProvider(service);
  handleTrustedIpc(ipcMain, "workbench:request", (event, input) => {
    if (event.sender !== getWindow()?.webContents || event.senderFrame !== getWindow()?.webContents.mainFrame) throw new Error("Untrusted workbench sender.");
    return Promise.resolve(service.request(input)).catch((error) => {
      if (String(error?.message || "").includes("不属于当前任务")) return { missing: true };
      throw ['file', 'preview-html'].includes(input?.action) ? fileLinkError(error, input.path) : error;
    });
  });
  app.on("before-quit", () => { void service.closeAll(); });
  return service;
}
