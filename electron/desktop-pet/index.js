import { app, BrowserWindow, dialog, ipcMain, Menu, screen } from "electron";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { petContextText, sanitizePetTaskSummary } from "../../shared/desktop-pet-task-context.js";
import { handleTrustedIpc } from "../security/trusted-ipc.js";
import { atomicWriteFile, serializeStorage } from "../storage/atomic-file.js";
import { PET_DOCK_PULL, petAtSide, petDockFrame, petDockSide, petDragDelta, petLabels,
  petOutcome, petSnapshot, petTarget, placePet, placePetChat } from "./state.js";
import { createDesktopPetChat } from "./chat.js";
import { createDesktopPetChatStore } from "./chat-store.js";
import { petProgressView, summarizePetWitness } from "./progress.js";
import { createPetProgressWindow } from "./progress-window.js";
import { readRecentPetTaskHistory } from "./task-history.js";
import { petChatTheme } from "./theme.js";

const pageUrl = new URL("./pet.html", import.meta.url);
const chatUrl = new URL("./pet.html?surface=chat", import.meta.url);
const label = (name, language) => petLabels[name][language === "en" ? 1 : 0];
const size = { width: 120, height: 118 };
const REVEAL_INSET = 24;
const savedPoint = value => Number.isSafeInteger(value?.x) && Number.isSafeInteger(value?.y)
  ? { x: value.x, y: value.y } : null;
const workAreaFor = bounds => screen.getDisplayMatching(bounds).workArea;

const watch = ["approval.required", "approval.resolved", "clarification.required", "clarification.updated"];

export function installDesktopPet({ runtime, events, getMainWindow, getRunMetadata, openTask, resolveProvider, knowledgeDirectory, createProvider,
  getWindowAppearance = () => "dark" }) {
  const supported = process.platform === "win32";
  let enabled = false, disposed = false, language = "zh-CN";
  let pet = null, loadedWindow = null, lastWire = "", refreshQueued = false, host = null;
  let windowBounds = null, menu = null;
  let dockSide = null;
  let dragBounds = null, composer = null, pendingContext = null, moveTween = null;
  let chatTheme = petChatTheme(getWindowAppearance());
  let celebration = "", animationTimer = null;
  let chatMood = "", chatWasBusy = false, chatReplyTimer = null;
  let outcomes = [], unsubscribers = [];
  let activeProgressRuns = new Set();
  const progressByRun = new Map();
  const seenResults = new Set();
  const prefPath = () => join(app.getPath("userData"), "desktop-pet.json");
  const writePreferences = value => atomicWriteFile(prefPath(), JSON.stringify({
    enabled: value, position: savedPoint(windowBounds), dockSide,
  }));
  const persistPlacement = () => {
    void serializeStorage(prefPath(), () => writePreferences(enabled)).catch(() => undefined);
  };
  const owner = () => {
    const main = getMainWindow();
    return main && !main.isDestroyed() ? String(main.webContents.id) : "";
  };
  const chat = createDesktopPetChat({ readContext, resolveProvider, knowledgeDirectory, createProvider,
    storage: createDesktopPetChatStore(() => app.getPath("userData")),
    publish: value => {
      if (composer?.ready && !composer.window.isDestroyed()) composer.window.webContents.send("desktop-pet:chat", value);
      const isBusy = Boolean(value?.busy);
      if (isBusy) {
        clearTimeout(chatReplyTimer);
        chatReplyTimer = null;
        if (chatMood !== "thinking") { chatMood = "thinking"; queueRefresh(); }
      } else if (chatWasBusy) {
        const last = value?.messages?.at(-1);
        if (last?.role === "assistant" && last.status === "done") {
          chatMood = "replied";
          clearTimeout(chatReplyTimer);
          chatReplyTimer = setTimeout(() => {
            chatReplyTimer = null;
            if (chatMood === "replied") { chatMood = ""; queueRefresh(); }
          }, 900);
          chatReplyTimer.unref?.();
          queueRefresh();
        } else if (chatMood) {
          chatMood = "";
          queueRefresh();
        }
      } else if (chatMood === "thinking") {
        chatMood = "";
        queueRefresh();
      }
      chatWasBusy = isBusy;
    },
    publishPreview: value => {
      if (composer?.ready && !composer.window.isDestroyed()) composer.window.webContents.send("desktop-pet:chat-preview", value);
    },
    readTaskContext,
    readDialogue: async ({ query, signal }) => (await readContext({ projects: false, dialogueQuery: query, signal }))?.dialogue,
  });
  const status = () => ({ supported, enabled });
  const snapshot = () => petSnapshot({
    runs: runtime.listActiveRuns(), approvals: runtime.getPendingApprovals(), outcomes,
    owner: owner(), lookup: getRunMetadata, celebration,
  });
  const progressWindow = createPetProgressWindow({
    getAnchor: () => !dragBounds && pet && !pet.isDestroyed() && pet.isVisible() ? pet.getBounds() : null,
    getView: () => {
      const view = snapshot();
      return petProgressView(view, progressByRun.get(view.progressRunId), language);
    },
  });
  const sendStatus = () => {
    const main = getMainWindow();
    if (main && !main.isDestroyed()) main.webContents.send("desktop-pet:preference", status());
  };
  const publish = () => {
    if (!pet || pet.isDestroyed()) return;
    const { state, pending, unread } = snapshot();
    const payload = { state, pending, unread, language, dockSide, chatMood };
    const wire = JSON.stringify(payload);
    if (lastWire !== wire) {
      pet.webContents.send("desktop-pet:state", payload);
      lastWire = wire;
    }
    if (composer?.ready && composer.language !== language) sendComposerLayout();
    progressWindow.refresh();
  };
  function queueRefresh() {
    if (!enabled || disposed || refreshQueued) return;
    refreshQueued = true;
    queueMicrotask(() => {
      refreshQueued = false;
      if (enabled && !disposed) {
        try { publish(); } catch { /* An observer must never take down the task process. */ }
      }
    });
  }
  function stopAnimation() {
    clearTimeout(animationTimer);
    animationTimer = null;
    celebration = "";
  }
  function noticeResult(delivery) {
    if (!enabled || disposed || !delivery.taskId || delivery.clientId !== owner() || seenResults.has(delivery.runId)) return;
    const kind = petOutcome(delivery.result);
    if (!kind) return;
    seenResults.add(delivery.runId);
    if (seenResults.size > 64) seenResults.delete(seenResults.values().next().value);
    outcomes = [
      petTarget(delivery, getRunMetadata, kind),
      ...outcomes.filter(item => item.taskId !== delivery.taskId),
    ].slice(0, 8);
    if (kind === "complete" && !celebration) {
      celebration = delivery.runId;
      animationTimer = setTimeout(() => { stopAnimation(); queueRefresh(); }, 3150);
      animationTimer.unref?.();
    }
    queueRefresh();
  }
  function onActive(runs) {
    const mainId = owner();
    activeProgressRuns = new Set(runs.filter(run => mainId && run.clientId === mainId && run.taskId).map(run => run.runId));
    for (const id of progressByRun.keys()) if (!activeProgressRuns.has(id)) progressByRun.delete(id);
    // A newer attempt supersedes an older notice for the same task.
    outcomes = outcomes.filter(item => !runs.some(run =>
      run.clientId === owner() && run.taskId === item.taskId && run.runId !== item.runId));
    queueRefresh();
  }
  function onWitness(event) {
    if (!activeProgressRuns.has(event.runId) || !event.witness) return;
    const next = summarizePetWitness(event.witness);
    const previous = progressByRun.get(event.runId);
    if (previous && Object.keys(next).every(key => next[key] === previous[key])) return;
    progressByRun.set(event.runId, next);
    if (progressWindow.hovering) queueRefresh();
  }
  function watchRuntime() {
    unsubscribers = [
      runtime.subscribeActiveRuns(onActive),
      runtime.subscribeRunFinished(noticeResult),
      events.on("witness.updated", onWitness),
      ...watch.map(type => events.on(type, queueRefresh)),
    ];
  }
  function stopWatching() {
    for (const unsubscribe of unsubscribers) unsubscribe();
    unsubscribers = [];
    seenResults.clear();
    activeProgressRuns.clear();
    progressByRun.clear();
    stopAnimation();
    outcomes = [];
  }
  const syncVisibility = () => {
    if (!pet || pet.isDestroyed() || loadedWindow !== pet) return;
    if (host && !host.isDestroyed() && host.isFullScreen()) {
      progressWindow.hover(false);
      pet.hide();
      if (composer?.ready && !composer.window.isDestroyed()) composer.window.hide();
    } else {
      if (!pet.isVisible()) pet.showInactive();
      if (composer?.ready && !composer.window.isDestroyed() && !composer.window.isVisible()) composer.window.showInactive();
    }
  };
  const detachHost = () => {
    if (host && !host.isDestroyed()) {
      host.removeListener("enter-full-screen", syncVisibility);
      host.removeListener("leave-full-screen", syncVisibility);
    }
    host = null;
  };
  const attachHost = () => {
    const next = getMainWindow();
    if (host === next) return;
    detachHost();
    if (next && !next.isDestroyed()) {
      host = next;
      host.on("enter-full-screen", syncVisibility);
      host.on("leave-full-screen", syncVisibility);
    }
  };
  const clampPosition = () => {
    if (!pet || pet.isDestroyed()) return;
    const bounds = pet.getBounds();
    applyCompactBounds(dockSide ? windowBounds : bounds);
    if (composer?.detached && !composer.window.isDestroyed()) positionComposer(composer.window.getBounds());
  };
  function compactFrame(anchor, area) {
    windowBounds = dockSide ? petAtSide(area, anchor, dockSide) : placePet(area, anchor);
    return dockSide ? petDockFrame(area, windowBounds, dockSide) : windowBounds;
  }
  function cancelMoveTween() {
    if (!moveTween) return;
    clearInterval(moveTween);
    moveTween = null;
  }
  function stopDragPolling(drag = dragBounds) {
    if (drag?.pollTimer) {
      clearInterval(drag.pollTimer);
      drag.pollTimer = null;
    }
  }
  function animatePetTo(target, { duration = 150, onComplete } = {}) {
    cancelMoveTween();
    if (!pet || pet.isDestroyed()) return;
    const from = pet.getBounds();
    const dx = target.x - from.x;
    const dy = target.y - from.y;
    if ((Math.abs(dx) <= 1 && Math.abs(dy) <= 1) || from.width !== target.width || from.height !== target.height) {
      movePet(target);
      onComplete?.();
      return;
    }
    const startAt = performance.now();
    moveTween = setInterval(() => {
      if (!pet || pet.isDestroyed() || dragBounds) {
        cancelMoveTween();
        return;
      }
      const progress = Math.min(1, (performance.now() - startAt) / duration);
      const eased = 1 - Math.pow(1 - progress, 3);
      movePet({
        ...target,
        x: Math.round(from.x + dx * eased),
        y: Math.round(from.y + dy * eased),
      });
      if (progress >= 1) {
        cancelMoveTween();
        onComplete?.();
      }
    }, 16);
    moveTween.unref?.();
  }
  function applyCompactBounds(anchor) {
    cancelMoveTween();
    movePet(compactFrame(anchor, workAreaFor(anchor)));
    queueRefresh();
  }
  function movePet(bounds) {
    pet.setBounds(bounds);
    if (composer && !composer.detached) positionComposer();
  }
  function positionComposer(detachedAt) {
    if (!composer || composer.window.isDestroyed() || !pet || pet.isDestroyed()) return;
    const anchor = pet.getBounds();
    const frame = placePetChat(workAreaFor(detachedAt || anchor), anchor, { expanded: composer.expanded, detachedAt });
    const current = composer.window.getBounds();
    if (frame.x !== current.x || frame.y !== current.y || frame.width !== current.width || frame.height !== current.height) {
      composer.window.setBounds(frame);
    }
  }
  const closePet = () => {
    cancelMoveTween();
    stopDragPolling();
    clearTimeout(chatReplyTimer);
    chatReplyTimer = null;
    chatMood = "";
    chatWasBusy = false;
    progressWindow.close();
    closeComposer();
    const window = pet;
    pet = null;
    loadedWindow = null;
    if (window && !window.isDestroyed()) {
      windowBounds = dockSide ? windowBounds : window.getBounds();
      menu?.closePopup(window);
      window.destroy();
    }
    dragBounds = null;
    menu = null;
    lastWire = "";
  };
  function createWindow() {
    if (pet || disposed || !enabled) return;
    attachHost();
    const display = windowBounds ? screen.getDisplayMatching(windowBounds) : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const window = new BrowserWindow({
      ...compactFrame(windowBounds || size, display.workArea),
      title: "AporiaX",
      show: false, frame: false, transparent: true, backgroundColor: "#00000000",
      hasShadow: false, skipTaskbar: true, alwaysOnTop: true,
      resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
      webPreferences: {
        preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
        sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false,
      },
    });
    pet = window;
    window.setMenu(null);
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", event => event.preventDefault());
    window.webContents.on("will-attach-webview", event => event.preventDefault());
    window.webContents.on("did-finish-load", () => {
      if (window !== pet) return;
      loadedWindow = window;
      lastWire = "";
      publish();
      // Transparent Electron windows do not always emit ready-to-show on Windows.
      syncVisibility();
    });
    const disableBrokenWindow = () => {
      if (pet === window && enabled && !disposed) void setEnabled(false).catch(() => {
        enabled = false;
        closePet();
        stopWatching();
        detachHost();
        sendStatus();
      });
    };
    window.on("closed", () => {
      if (pet === window) { disableBrokenWindow(); pet = null; loadedWindow = null; lastWire = ""; }
    });
    window.webContents.on("render-process-gone", disableBrokenWindow);
    void window.loadFile(fileURLToPath(pageUrl)).catch(disableBrokenWindow);
  }
  async function applyEnabled(value) {
    if (!supported || disposed || enabled === value) return status();
    await writePreferences(value);
    if (disposed) return status();
    enabled = value;
    if (enabled) {
      try { createWindow(); watchRuntime(); }
      catch (error) {
        enabled = false;
        closePet();
        stopWatching();
        await writePreferences(false).catch(() => undefined);
        sendStatus();
        throw error;
      }
    } else {
      closePet();
      stopWatching();
      detachHost();
    }
    sendStatus();
    return status();
  }
  const ready = app.whenReady().then(async () => {
    if (!supported || disposed) return;
    try {
      const preferences = JSON.parse(await readFile(prefPath(), "utf8"));
      enabled = preferences?.enabled === true;
      const position = savedPoint(preferences?.position);
      if (position) {
        windowBounds = { ...size, ...position };
        if (["left", "right"].includes(preferences.dockSide)) dockSide = preferences.dockSide;
      }
      if (disposed) return;
      if (enabled) { createWindow(); watchRuntime(); }
    } catch {
      enabled = false;
      closePet();
      stopWatching();
      detachHost();
    }
    if (!disposed) for (const event of ["display-added", "display-removed", "display-metrics-changed"]) screen.on(event, clampPosition);
  });
  async function setEnabled(value) {
    await ready;
    if (!supported || disposed) return status();
    return serializeStorage(prefPath(), () => applyEnabled(value));
  }
  function goTo(item) {
    // Revalidate menu entries that might have expired while the menu was open.
    if (item && !snapshot().targets.some(current => current.key === item.key)) return;
    progressWindow.hover(false);
    if (item?.key.startsWith("result:")) {
      outcomes = outcomes.filter(result => result.key !== item.key);
      if (celebration === item.runId) stopAnimation();
      queueRefresh();
    }
    openTask(item?.taskId, item ? {
      source: "desktop-pet", assistantId: item.assistantId,
      clarificationId: item.clarificationId, approvalId: item.approvalId,
    } : {});
  }
  function openMenu(current) {
    if (!pet || pet.isDestroyed() || menu) return;
    progressWindow.hover(false);
    const template = current.targets.map((item, index) => ({
      // Electron uses & for accelerators; keep user-created titles literal.
      label: `${label(item.kind, language)} · ${(item.title || `${language === "en" ? "Task" : "任务"} ${index + 1}`).replaceAll("&", "&&")}`,
      click: () => goTo(item),
    }));
    if (template.length) template.push({ type: "separator" });
    template.push(
      { label: label("send", language), click: openComposer },
      { label: label("open", language), click: () => goTo(null) },
      { label: label("close", language), click: () => void setEnabled(false).catch(() => undefined) },
    );
    const nextMenu = Menu.buildFromTemplate(template);
    menu = nextMenu;
    nextMenu.popup({ window: pet, callback: () => { if (menu === nextMenu) menu = null; } });
  }
  function trustedWindow(event, window, url) {
    const sender = window && !window.isDestroyed() && window.webContents;
    return Boolean(enabled && !disposed && sender && event.sender === sender &&
      event.senderFrame && event.senderFrame === sender.mainFrame && event.senderFrame.url === url.href);
  }
  const trustedPet = event => trustedWindow(event, pet, pageUrl);
  const trustedComposer = event => composer?.ready && trustedWindow(event, composer.window, chatUrl);
  async function readTaskContext({ scope, signal, language: lang }) {
    const currentOwner = owner();
    if (!currentOwner) return null;
    const approvals = runtime.getPendingApprovals();
    const finished = new Set(outcomes.map(item => item.runId));
    const active = scope === "recent" || scope === "completed" ? [] : runtime.listActiveRuns()
      .filter(run => run.clientId === currentOwner && run.taskId && !finished.has(run.runId))
      .map(run => {
        const meta = getRunMetadata(run.runId);
        const pending = approvals.filter(approval => approval.runId === run.runId).length +
          (run.clarifications || []).filter(question => question.status === "pending").length;
        const witness = progressByRun.get(run.runId) || { action: run.phase === "preparing" ? "preparing" : "working" };
        const state = pending ? "attention" : run.paused ? "rest" : "working";
        const folder = meta?.workspacePath || run.workspacePath;
        const project = typeof folder === "string" ? basename(folder) : "";
        return { title: petContextText(meta?.taskTitle, 100), project: petContextText(project, 100),
          goal: petContextText(meta?.goal), pending, status: state,
          progress: petProgressView({ state, pending, activeCount: 1 }, witness, lang)?.text || "",
          step: witness?.step || "" };
      }).filter(item => scope !== "waiting" || item.pending > 0);
    let recent = [];
    if (scope === "recent" || scope === "completed") {
      const context = await readContext({ projects: false, taskQuery: scope, signal });
      signal.throwIfAborted();
      const hasRendererHistory = Array.isArray(context?.recentTasks);
      recent = (hasRendererHistory ? context.recentTasks : []).slice(0, 3).map(sanitizePetTaskSummary)
        .filter(item => item.status && (scope !== "completed" || item.status === "completed"));
      if (!recent.length) {
        // The renderer can be loading the main workspace or still awaiting
        // its checkpoint. A committed run is independently readable.
        let stored = null;
        try { stored = await readRecentPetTaskHistory(app.getPath("userData"), scope, signal); }
        catch { signal.throwIfAborted(); }
        if (stored) recent = stored;
        else if (!hasRendererHistory) return null;
      }
    }
    return { active, recent };
  }
  function readContext({ projects, taskQuery, dialogueQuery, signal }) {
    const main = getMainWindow();
    if (!main || main.isDestroyed() || signal.aborted || pendingContext) return Promise.resolve(null);
    return new Promise(resolve => {
      const requestId = randomUUID();
      const finish = value => {
        if (pendingContext?.requestId !== requestId) return;
        pendingContext = null;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        resolve(value);
      };
      const cancel = () => finish(null);
      const timer = setTimeout(cancel, dialogueQuery?.action === "search" ? 12000 : 4000);
      timer.unref?.();
      pendingContext = { requestId, finish };
      signal.addEventListener("abort", cancel, { once: true });
      try { main.webContents.send("desktop-pet:context-request", { requestId, projects,
        ...(taskQuery ? { taskQuery } : {}), ...(dialogueQuery ? { dialogueQuery } : {}) }); }
      catch { cancel(); }
    });
  }
  function openComposer() {
    if (!enabled || !pet || pet.isDestroyed() || !pet.isVisible()) return;
    progressWindow.hover(false);
    if (composer) {
      if (composer.ready && !composer.window.isDestroyed()) {
        syncVisibility();
        if (composer.window.isVisible()) composer.window.focus();
      }
      return;
    }
    const anchor = pet.getBounds();
    const window = new BrowserWindow({
      ...placePetChat(workAreaFor(anchor), anchor),
      title: "AporiaX Chat", show: false, frame: false, transparent: true,
      backgroundColor: "#00000000", hasShadow: false, skipTaskbar: true, alwaysOnTop: true,
      resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
      webPreferences: { preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
        sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false },
    });
    composer = { window, expanded: false, detached: false, ready: false };
    window.setMenu(null);
    window.on("page-title-updated", event => event.preventDefault());
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", event => event.preventDefault());
    window.webContents.on("will-attach-webview", event => event.preventDefault());
    window.webContents.once("did-finish-load", async () => {
      const history = await chat.open();
      if (composer?.window !== window || composer.ready) return;
      composer.expanded = history.messages.length > 0 || history.storageError;
      if (composer.expanded) positionComposer();
      composer.ready = true;
      sendComposerLayout();
      window.webContents.send("desktop-pet:chat", history);
      syncVisibility();
      if (window.isVisible()) window.focus();
    });
    const closeIfCurrent = () => { if (composer?.window === window) closeComposer(); };
    window.once("closed", closeIfCurrent);
    window.webContents.on("render-process-gone", closeIfCurrent);
    void window.loadURL(chatUrl.href).catch(closeIfCurrent);
  }
  function composerOrigin() {
    if (!composer || composer.window.isDestroyed() || !pet || pet.isDestroyed()) return "bottom";
    const c = composer.window.getBounds();
    const p = pet.getBounds();
    if (c.x + c.width <= p.x + 8) return "right";
    if (c.x >= p.x + p.width - 8) return "left";
    if (c.y + c.height <= p.y + 8) return "bottom";
    return "top";
  }
  function sendComposerLayout() {
    if (!composer?.ready || composer.window.isDestroyed()) return;
    composer.language = language;
    composer.window.webContents.send("desktop-pet:composer", { compact: !composer.expanded, language, theme: chatTheme, origin: composerOrigin() });
  }
  function onWindowTheme(value) {
    const next = petChatTheme(value);
    if (Object.keys(next).every(key => next[key] === chatTheme[key])) return;
    chatTheme = next;
    sendComposerLayout();
  }
  function expandComposer() {
    if (!composer || composer.expanded || !pet || pet.isDestroyed()) return;
    composer.expanded = true;
    positionComposer(composer.detached ? composer.window.getBounds() : undefined);
    sendComposerLayout();
  }
  function closeComposer() {
    if (!composer) return;
    const window = composer.window;
    composer = null;
    if (dragBounds?.window === window) { stopDragPolling(); dragBounds = null; }
    chat.flush();
    if (!window.isDestroyed()) window.destroy();
  }
  function revealDock() {
    if (!dockSide) return;
    progressWindow.hover(false);
    const anchor = petAtSide(workAreaFor(windowBounds), windowBounds, dockSide, REVEAL_INSET);
    dockSide = null;
    applyCompactBounds(anchor);
    persistPlacement();
  }
  async function confirmChatReset() {
    const current = composer;
    if (current.resetting) return;
    current.resetting = true;
    try {
      const en = language === "en";
      const { response } = await dialog.showMessageBox(current.window, {
        type: "warning", defaultId: 0, cancelId: 0,
        message: en ? "Clear this chat?" : "清空这段聊天？",
        detail: en ? "This removes the conversation and draft saved on this device." : "这会清空本机保存的聊天记录和草稿。",
        buttons: en ? ["Cancel", "Clear chat"] : ["取消", "清空聊天"],
      });
      if (response === 1 && composer === current) chat.reset();
    } finally { current.resetting = false; }
  }
  function action(event, mode, value) {
    if (trustedComposer(event)) {
      if (mode === "chat-draft") chat.setDraft(value);
      if (mode === "close-composer") { chat.setDraft(value); closeComposer(); }
      if (mode === "stop-chat") chat.stop();
      if (mode === "reset-chat") void confirmChatReset().catch(() => undefined);
      return;
    }
    if (!trustedPet(event)) return;
    if (mode === "chat") return openComposer();
    if (mode === "reveal") return revealDock();
    if (mode !== "open" && mode !== "menu") return;
    const current = snapshot();
    if (mode === "menu" || current.targets.length > 1) openMenu(current);
    else if (current.targets[0]) goTo(current.targets[0]);
  }
  function applyDragDelta(drag, x, y) {
    if (drag.lastX === x && drag.lastY === y) return;
    drag.lastX = x;
    drag.lastY = y;
    if (drag.type === "dock" && dockSide) {
      if (petDragDelta(drag.side, x) < PET_DOCK_PULL) {
        windowBounds = petAtSide(drag.area, { ...drag.anchor, y: drag.anchor.y + y }, drag.side);
        movePet(petDockFrame(drag.area, windowBounds, drag.side));
        return;
      }
      // Keep using the original compact anchor and global pointer delta
      // after expanding so the mascot follows the same held gesture.
      dockSide = null;
      queueRefresh();
    }
    const base = drag.anchor || drag.frame;
    const desired = { ...base, x: base.x + x, y: base.y + y };
    if (drag.type === "chat") {
      composer.detached = true;
      positionComposer(desired);
    } else {
      movePet(placePet(workAreaFor(desired), desired));
    }
  }
  function drag(event, phase, dx, dy) {
    const isChat = trustedComposer(event);
    const window = isChat ? composer.window : trustedPet(event) ? pet : null;
    if (!window || menu) return;
    if (phase === "start") {
      cancelMoveTween();
      stopDragPolling();
      progressWindow.hover(false);
      const frame = window.getBounds();
      let startCursor = null;
      try { startCursor = screen.getCursorScreenPoint(); } catch { startCursor = null; }
      const nextDrag = {
        window,
        frame,
        type: isChat ? "chat" : dockSide ? "dock" : "pet",
        startCursor,
        nativeCursorActive: false,
        lastX: 0,
        lastY: 0,
        pollTimer: null,
        ...(dockSide && !isChat ? { side: dockSide, anchor: windowBounds, area: workAreaFor(frame) } : {}),
      };
      if (startCursor) {
        nextDrag.pollTimer = setInterval(() => {
          if (dragBounds !== nextDrag || nextDrag.window.isDestroyed()) {
            stopDragPolling(nextDrag);
            return;
          }
          let cursor;
          try { cursor = screen.getCursorScreenPoint(); } catch { return; }
          const cx = Math.round(cursor.x - startCursor.x);
          const cy = Math.round(cursor.y - startCursor.y);
          if (!nextDrag.nativeCursorActive && cx === 0 && cy === 0) return;
          nextDrag.nativeCursorActive = true;
          applyDragDelta(nextDrag, cx, cy);
        }, 12);
        nextDrag.pollTimer.unref?.();
      }
      dragBounds = nextDrag;
      return;
    }
    const drag = dragBounds;
    if (!drag || drag.window !== window) return;
    if (phase === "move" && Number.isFinite(dx) && Number.isFinite(dy) &&
        Math.abs(dx) <= 65536 && Math.abs(dy) <= 65536) {
      if (drag.nativeCursorActive && drag.startCursor) {
        let cursor;
        try { cursor = screen.getCursorScreenPoint(); } catch { cursor = null; }
        if (cursor) {
          applyDragDelta(drag, Math.round(cursor.x - drag.startCursor.x), Math.round(cursor.y - drag.startCursor.y));
          return;
        }
      }
      applyDragDelta(drag, Math.round(dx), Math.round(dy));
    }
    if (phase === "end" || phase === "cancel") {
      stopDragPolling(drag);
      dragBounds = null;
      if (drag.type === "chat") return;
      const bounds = window.getBounds();
      if (!dockSide) {
        const area = workAreaFor(bounds);
        const nextDock = phase === "end" ? petDockSide(area, bounds) : null;
        if (nextDock) {
          const edgeTarget = petAtSide(area, bounds, nextDock, 0);
          animatePetTo(edgeTarget, {
            duration: 135,
            onComplete: () => {
              if (!pet || pet.isDestroyed() || dragBounds) return;
              dockSide = nextDock;
              applyCompactBounds(edgeTarget);
              persistPlacement();
            },
          });
          return;
        }
        applyCompactBounds(bounds);
      }
      persistPlacement();
    }
  }
  function onProgressHover(event, hovering) {
    if (!trustedPet(event) || typeof hovering !== "boolean") return;
    progressWindow.hover(hovering && !dragBounds && !menu);
  }
  ipcMain.on("desktop-pet:action", action);
  ipcMain.on("desktop-pet:drag", drag);
  ipcMain.on("desktop-pet:progress-hover", onProgressHover);
  app.on("aporiax:window-theme", onWindowTheme);
  ipcMain.handle("desktop-pet:submit", (event, value) => {
    if (!trustedComposer(event) || !chat.send(value, language)) return false;
    expandComposer();
    return true;
  });
  handleTrustedIpc(ipcMain, "desktop-pet:get", async () => { await ready; return status(); });
  handleTrustedIpc(ipcMain, "desktop-pet:set", (_event, value) => {
    if (typeof value !== "boolean") throw new TypeError("Expected a desktop pet toggle.");
    return setEnabled(value);
  });
  handleTrustedIpc(ipcMain, "desktop-pet:language", (_event, value) => {
    language = value === "en" ? "en" : "zh-CN";
    queueRefresh();
  });
  handleTrustedIpc(ipcMain, "desktop-pet:context-result", (_event, requestId, value) => {
    if (pendingContext?.requestId === requestId) pendingContext.finish(value);
  });
  app.once("before-quit", event => {
    disposed = true;
    const save = chat.shutdown();
    closePet();
    stopWatching();
    detachHost();
    ipcMain.removeListener("desktop-pet:action", action);
    ipcMain.removeListener("desktop-pet:drag", drag);
    ipcMain.removeListener("desktop-pet:progress-hover", onProgressHover);
    app.removeListener("aporiax:window-theme", onWindowTheme);
    ipcMain.removeHandler("desktop-pet:submit");
    if (supported && app.isReady()) for (const event of ["display-added", "display-removed", "display-metrics-changed"]) screen.removeListener(event, clampPosition);
    if (save) {
      event.preventDefault();
      void save.finally(() => app.quit());
    }
  });
  return { noticeResult };
}
