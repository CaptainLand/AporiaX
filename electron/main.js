import { configureTrustedIpc, isTrustedAppUrl } from "./security/trusted-ipc.js";
import { handleTrustedIpc, assertTrustedIpcSender } from "./security/trusted-ipc.js";
import { roleSettingsStore } from './harness/role-settings.js';
import { appearanceRequest, appearanceStore } from './appearance/runtime.js';
import { effectiveRoleSettings } from '../shared/professional-roles.js';
import { controlWorker } from './runtime/worker-controls.js';
import { loadTaskContinuation } from './runtime/retry-continuation.js';
import { normalizeImageAttachment } from './runtime/conversation.js';
import { createProviderKeyReader } from './runtime/provider-key-rotation.js';
import { atomicWriteFile, serializeStorage } from './storage/atomic-file.js';
import { sweepDiskRetention } from './storage/disk-retention.js';
import {
  BrowserWindow,
  Menu,
  Notification,
  net,
  powerMonitor,
  app,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  safeStorage,
  shell,
} from "electron";
import { handleDesktopLink } from "./desktop-links.js";
import { registerWorkspaceFileMenu } from './workspace-file-menu.js';
import { registerWorkbench } from "./workbench/service.js";
import { createFileAccessSettings } from "./runtime/file-access-settings.js";
import { configureNativeFileAccess } from "./runtime/file-access-policy.js";
import { configureWorkspaceRecoveryDirectory } from './runtime/workspace-mutations.js';
import { configureModelResponseDiagnostics } from "./runtime/model-response-diagnostics.js";

export const fileAccessSettingsReady = app.whenReady().then(async () => {
  const settings = await createFileAccessSettings({ dataDirectory: app.getPath("userData") });
  configureNativeFileAccess(settings.policy);
  configureWorkspaceRecoveryDirectory(() => join(app.getPath('userData'), 'workspace-recovery'));
  return settings;
});
fileAccessSettingsReady.catch(() => undefined);
import { createTemporarySideChatService } from "./side-chat/temporary-service.js";
import { createTeamChatService } from './team-chat/service.js';
import { createMemberExecutor } from './team-chat/executor.js';
import { closeApprovalToast, approvalToastApprovalId } from "./approval-toast.js";
import { desktopApprovalGrant } from './runtime/approval-grants.js';
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rm,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import {
  listWorkspaceTree,
  readWorkspacePreview,
  restoreWorkspaceAnchor,
  revertWorkspaceChanges,
  runHarness,
  saveWorkspaceTextFile,
} from "./agent-runtime.js";
import { parseAttachment } from "./attachment-parser.js";
import { registerOcrIpc } from "./ocr/ipc.js";
import { attachBlobProtocol } from "./blob-protocol.js";
import { createTaskHistoryStore } from "./task-history-store.js";
import {
  APORIA_CLOUD_PROVIDER_ID,
  DEFAULT_DEEPSEEK_PROVIDER,
  createAporiaCloudProvider,
  discoverProviderModels,
  normalizeProviderInput,
  publicProviderSummary,
} from "./provider-config.js";
import { getDesktopAccountRuntime } from "./account/register-desktop-account-ipc.js";
import { createPersonalChatGPTService, PERSONAL_CHATGPT_PROVIDER_ID } from './personal-chatgpt/service.js';
import {
  getSandboxStatus,
  localSandboxRootPath,
  prepareSandbox,
} from "./sandbox-runtime.js";
import { createHarnessTaskRuntime } from "./harness/task-runtime.js";
import { maintainRunJournalStore } from "./run-store.js";
import { monitorTaskEnvironment } from "./runtime/environment-monitor.js";
import { createProjectUnderstandingStore } from "./project-understanding.js";
import { createKnowledgeWorkspace } from "./knowledge-projects.js";
import { setDesktopTrayImage } from "./desktop-background.js";
import { windowThemePalette } from "./window-theme.js";

const currentDirectory = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(currentDirectory, "..");
const isDevelopment = process.argv.includes("--dev");

let mainWindow = null;
let personalChatGPT = null;
function getPersonalChatGPT() {
  if (!personalChatGPT) personalChatGPT = createPersonalChatGPTService({
    directory: join(app.getPath('userData'), 'personal-chatgpt'), safeStorage,
    openExternal: url => shell.openExternal(url), enabled: !app.isPackaged,
    onChanged: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('providers:changed'); },
  });
  return personalChatGPT;
}
let quitRequested = false;
app.on('before-quit', () => { quitRequested = true; personalChatGPT?.dispose(); });
const applicationUrl = isDevelopment ? "http://127.0.0.1:5173/" : pathToFileURL(join(projectRoot, "dist", "index.html")).href;
configureTrustedIpc({ getWindow: () => mainWindow, expectedUrl: applicationUrl, development: isDevelopment });
const workbench = registerWorkbench(() => mainWindow);
let completionFlashTimer = null;
let currentWindowTheme = "light";
let currentWindowAppearance = "light";
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (hasSingleInstanceLock && process.argv.includes("--capture-next-model-response")) {
  configureModelResponseDiagnostics({ dataDirectory: () => app.getPath("userData"), requests: 1 });
}

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      if (app.isReady()) createMainWindow();
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
}
let externalRunSource = () => [];
let memberRunSource = () => [];
const allExternalRuns = () => [...externalRunSource(), ...memberRunSource()];
export function setDesktopExternalRunSource(source) {
  externalRunSource = typeof source === "function" ? source : () => [];
}

const harnessTaskRuntime = createHarnessTaskRuntime({
  dataDirectory: () => app.getPath("userData"),
  approvalGrantKey: desktopApprovalGrant,
  onIdle: () => {
    setImmediate(() => {
      if (
        process.platform !== "darwin" &&
        app.isReady() &&
        !harnessTaskRuntime.hasActiveRuns() &&
        allExternalRuns().length === 0 &&
        (!mainWindow || mainWindow.isDestroyed())
      ) {
        app.quit();
      }
    });
  },
});

function assertTrustedSender(event) { assertTrustedIpcSender(event); }

const sideChat = createTemporarySideChatService({
  dataDirectory: () => app.getPath("userData"),
  resolveProvider,
  loadTask: (taskId) => getTaskHistoryStore().loadTask(taskId),
  hydrateMessages: messages => hydrateHarnessMessages(messages),
  publish: (payload) => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send("side-chat:event", payload);
    }
  },
});
handleTrustedIpc(ipcMain, "side-chat:request", (event, input) => {
  assertTrustedSender(event);
  return sideChat.request(input);
});
app.on("before-quit", () => sideChat.dispose());

const memberExecutor = createMemberExecutor({ dataDirectory: () => app.getPath('userData'), resolveProvider,
  onActive: () => { if (app.isReady()) app.emit('aporiax:member-activity'); } });
const teamChat = createTeamChatService({
  dataDirectory: () => app.getPath('userData'), resolveProvider,
  executeJob: memberExecutor.executeJob,
  getJobResult: runId => memberExecutor.runtime.getRunResult(runId),
  respondJobApproval: (runId, approvalId, response) => memberExecutor.runtime.respondApproval(runId, approvalId, response),
  interruptJob: runId => memberExecutor.runtime.interrupt(runId),
  loadTask: id => getTaskHistoryStore().loadTask(id),
  loadTasks: () => getTaskHistoryStore().loadTasks(),
  loadRoles: async () => (await roleSettingsStore(app.getPath('userData'))).snapshot(),
  loadLive: async task => {
    const run = harnessTaskRuntime.listActiveRuns().find(run => run.taskId === task.id);
    if (!run) return null;
    let workers = [];
    try { workers = await controlWorker('list', { taskId: task.id, runId: run.runId }); }
    catch (error) { if (harnessTaskRuntime.getActiveRun(run.runId)?.phase !== 'preparing') return null; }
    return { ...run, workers };
  },
  publish: payload => {
    if (payload.type === 'member-jobs.updated') {
      app.emit('aporiax:member-activity');
      // The final notification is emitted after the report is durable.
      setImmediate(() => {
        if (process.platform !== 'darwin' && app.isReady() && !harnessTaskRuntime.hasActiveRuns() && allExternalRuns().length === 0 && (!mainWindow || mainWindow.isDestroyed())) app.quit();
      });
    }
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send('team-chat:event', payload);
  },
});
memberRunSource = () => teamChat.listMemberJobs();
export const listDesktopMemberRuns = () => memberRunSource();
handleTrustedIpc(ipcMain, 'team-chat:request', (_event, input) => teamChat.request(input));
app.on('before-quit', () => teamChat.dispose());

function getCredentialPath() {
  return join(app.getPath("userData"), "deepseek-credentials.json");
}

function getProviderStorePath() {
  return join(app.getPath("userData"), "aporiax-providers.json");
}

let taskHistoryStore = null;

function getTaskHistoryStore() {
  if (!taskHistoryStore) {
    taskHistoryStore = createTaskHistoryStore(app.getPath("userData"));
  }
  return taskHistoryStore;
}

export function getProjectUnderstandingDirectory() {
  return join(app.getPath("userData"), "project-understanding");
}

async function openProjectUnderstanding(workspacePath, knowledgeProjectId = "legacy") {
  if (
    typeof workspacePath !== "string" ||
    !workspacePath.trim() ||
    workspacePath.includes("\0")
  ) {
    throw new Error("A valid workspace directory is required.");
  }
  const workspaceRoot = await realpath(resolve(workspacePath));
  const stats = await lstat(workspaceRoot);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error("The workspace must be a real directory.");
  }
  if (knowledgeProjectId !== "legacy") return (await createKnowledgeWorkspace({ baseDirectory: getProjectUnderstandingDirectory(), workspaceRoot })).open(knowledgeProjectId);
  return createProjectUnderstandingStore({
    baseDirectory: getProjectUnderstandingDirectory(),
    workspaceRoot,
  });
}

function readStoredProviders() {
  return serializeStorage(getProviderStorePath(), readStoredProvidersUnlocked);
}

async function readStoredProvidersUnlocked() {
  try {
    const store = JSON.parse(
      await readFile(getProviderStorePath(), "utf8"),
    );
    return Array.isArray(store?.providers) ? store.providers : [];
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw new Error("Unable to read the saved model providers.", {
        cause: error,
      });
    }
  }

  try {
    const legacy = JSON.parse(
      await readFile(getCredentialPath(), "utf8"),
    );
    if (!legacy?.encryptedKey) return [];
    const migrated = [
      {
        ...DEFAULT_DEEPSEEK_PROVIDER,
        models: DEFAULT_DEEPSEEK_PROVIDER.models.map((model) => ({
          ...model,
        })),
        encryptedKey: legacy.encryptedKey,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];
    await writeStoredProviders(migrated);
    return migrated;
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw new Error("Unable to migrate the saved DeepSeek credential.", {
      cause: error,
    });
  }
}

async function writeStoredProviders(providers) {
  const serialized = JSON.stringify({
    version: 2,
    providers,
  });
  if (Buffer.byteLength(serialized, "utf8") > 2_000_000) {
    throw new Error("Provider configuration exceeds the storage limit.");
  }
  await atomicWriteFile(getProviderStorePath(), serialized);
}

async function loadProviderRecords() {
  const providers = await readStoredProviders();
  const environmentKey = String(
    process.env.DEEPSEEK_API_KEY || "",
  ).trim();
  if (!environmentKey) return providers;
  const index = providers.findIndex(
    (provider) => provider.id === DEFAULT_DEEPSEEK_PROVIDER.id,
  );
  if (index >= 0) {
    return providers.map((provider, providerIndex) =>
      providerIndex === index
        ? { ...provider, environmentKey: true }
        : provider,
    );
  }
  return [
    {
      ...DEFAULT_DEEPSEEK_PROVIDER,
      models: DEFAULT_DEEPSEEK_PROVIDER.models.map((model) => ({
        ...model,
      })),
      environmentKey: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    ...providers,
  ];
}

function decryptProviderKey(record) {
  if (record.environmentKey) {
    return String(process.env.DEEPSEEK_API_KEY || "").trim();
  }
  if (!record.encryptedKey) return "";
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error("Secure credential storage is unavailable on this device.");
  }
  return safeStorage.decryptString(
    Buffer.from(record.encryptedKey, "base64"),
  );
}

function publicAporiaCloudProvider() {
  const account = getDesktopAccountRuntime();
  return publicProviderSummary(
    createAporiaCloudProvider(account.modelGatewayBaseUrl),
  );
}

export async function resolveProvider(providerId) {
  if (providerId === PERSONAL_CHATGPT_PROVIDER_ID) return getPersonalChatGPT().resolveProvider();
  if (providerId === APORIA_CLOUD_PROVIDER_ID) {
    const account = getDesktopAccountRuntime();
    return {
      ...publicAporiaCloudProvider(),
      authenticatedFetch: (path, init) =>
        account.fetchModelGateway(path, init),
      getCloudQuota: async (modelId, signal) => {
        const response = await account.fetchModelGateway('/v1/capabilities', {
          signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(5_000)]),
        });
        if (!response.ok) { await response.body?.cancel(); return null; }
        const capabilities = await response.json();
        if (capabilities?.protocolVersion !== 1 || capabilities.modelGateway?.quotaAdmission !== 'actual-usage-v1') return null;
        return capabilities.models?.find(model => model.id === modelId)?.quota || null;
      },
    };
  }

  const providers = await loadProviderRecords();
  const selected =
    providers.find((provider) => provider.id === providerId) ||
    providers[0];
  if (!selected) {
    throw new Error("尚未配置模型 API，请先添加一个 Provider，或登录 Aporia Account 使用 Aporia Cloud。");
  }
  const provider = publicProviderSummary(selected);
  return { ...provider, readApiKey: createProviderKeyReader(provider, {
    loadProviders: loadProviderRecords, decryptKey: decryptProviderKey,
  }) };
}

function saveProvider(input) {
  return serializeStorage(getProviderStorePath(), () => saveProviderUnlocked(input));
}

async function saveProviderUnlocked(input) {
  if (input?.id === PERSONAL_CHATGPT_PROVIDER_ID || input?.kind === 'chatgpt-personal' || input?.source === 'chatgpt-personal') throw new Error('个人 ChatGPT 仅通过官方账号授权管理，不能作为 API Provider 修改。');
  if (input?.id === APORIA_CLOUD_PROVIDER_ID || input?.kind === "aporia-cloud") {
    throw new Error("Aporia Cloud 由 Aporia Account 管理，不能作为自定义 Provider 修改。");
  }
  const storedProviders = await readStoredProvidersUnlocked();
  const existing = storedProviders.find(
    (provider) => provider.id === input?.id,
  );
  if (existing?.environmentKey) {
    throw new Error("环境变量 Provider 不能在应用内修改。");
  }
  const normalized = normalizeProviderInput(input, existing);
  const apiKey = String(input?.apiKey || "").trim();
  if (apiKey.length > 2_000) {
    throw new Error("API Key 长度超过安全限制。");
  }
  let encryptedKey = existing?.encryptedKey || "";
  if (apiKey) {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error(
        "Secure credential storage is unavailable on this device.",
      );
    }
    encryptedKey = safeStorage
      .encryptString(apiKey)
      .toString("base64");
  }
  const nextRecord = {
    ...normalized,
    encryptedKey,
  };
  const nextProviders = existing
    ? storedProviders.map((provider) =>
        provider.id === existing.id ? nextRecord : provider,
      )
    : [...storedProviders, nextRecord];
  await writeStoredProviders(nextProviders);
  return publicProviderSummary(nextRecord);
}

function disableProviderNativeVision(providerId, modelId) {
  if (
    !providerId ||
    !modelId ||
    providerId === APORIA_CLOUD_PROVIDER_ID
  ) {
    return false;
  }
  return serializeStorage(getProviderStorePath(), async () => {
    const storedProviders = await readStoredProvidersUnlocked();
    const existing = storedProviders.find((provider) => provider.id === providerId);
    if (!existing) return false;
    const models = (existing.models || []).map((model) =>
      String(model?.id || "") === String(modelId)
        ? { ...model, imageInput: "text" }
        : model,
    );
    await saveProviderUnlocked({
      id: existing.id,
      name: existing.name,
      baseUrl: existing.baseUrl,
      models,
    });
    return true;
  });
}

function removeProvider(providerId) {
  return serializeStorage(getProviderStorePath(), () => removeProviderUnlocked(providerId));
}

async function removeProviderUnlocked(providerId) {
  if (providerId === PERSONAL_CHATGPT_PROVIDER_ID) throw new Error('请在个人 ChatGPT 页面断开账号。');
  if (providerId === APORIA_CLOUD_PROVIDER_ID) return false;
  const providers = await readStoredProvidersUnlocked();
  const nextProviders = providers.filter(
    (provider) => provider.id !== providerId,
  );
  if (nextProviders.length === providers.length) return false;
  await writeStoredProviders(nextProviders);
  return true;
}

async function loadApiKey() {
  try {
    return await (await resolveProvider("deepseek")).readApiKey?.() || null;
  } catch {
    return null;
  }
}

async function saveApiKey(apiKey) {
  return saveProvider({
    ...DEFAULT_DEEPSEEK_PROVIDER,
    apiKey,
  });
}

async function loadTasks() {
  try {
    return await getTaskHistoryStore().loadTasks();
  } catch (error) {
    throw new Error("Unable to read saved tasks.", { cause: error });
  }
}

async function saveTasks(tasks) {
  return Array.isArray(tasks)
    ? getTaskHistoryStore().saveTasks(tasks)
    : getTaskHistoryStore().saveIpcSnapshot(tasks?.tasks, { expectedRevision: tasks?.expectedRevision, deletedTaskIds: tasks?.deletedTaskIds });
}

export async function listDesktopWorkspaces() {
  return ((await loadTasks()) || []).filter(task => typeof task.workspacePath === "string" && task.workspacePath)
    .map(task => ({ path: task.workspacePath, label: task.workspaceName || "" }));
}

async function hydrateHarnessMessages(messages, options = {}) {
  try {
    return await getTaskHistoryStore().hydrateMessages(messages, options);
  } catch {
    return Array.isArray(messages) ? messages : [];
  }
}

function sendHarnessEvent(event, runId, payload) {
  if (payload.type === "process.output") return;
  if (!event?.sender || event.sender.isDestroyed()) return;
  event.sender.send("harness:event", { runId, ...payload });
}

function sendWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(
    "desktop:window-state",
    mainWindow.isMaximized(),
  );
}

function desktopShellIcon() {
  const candidates = [
    join(projectRoot, "build", "icon-dark.ico"),
    join(projectRoot, "dist", "aporiax-icon-dark.png"),
    join(projectRoot, "public", "aporiax-icon-dark.png"),
    join(projectRoot, "build", "icon.ico"),
  ];
  for (const iconPath of candidates) {
    if (!existsSync(iconPath)) continue;
    const image = nativeImage.createFromPath(iconPath);
    if (!image.isEmpty()) return image;
  }
  return nativeImage.createFromPath(join(projectRoot, "build", "icon.ico"));
}

function themedNativeIcon(_theme) {
  return desktopShellIcon();
}

function applyWindowTheme(theme) {
  const normalizedTheme = (typeof theme === 'object' ? theme?.base : theme) === "dark" ? "dark" : "light";
  const palette = windowThemePalette(theme);
  currentWindowTheme = normalizedTheme;
  currentWindowAppearance = typeof theme === "object" && theme ? { base: normalizedTheme, colors: theme.colors } : normalizedTheme;
  app.emit("aporiax:window-theme", currentWindowAppearance);
  const image = themedNativeIcon(normalizedTheme);
  if (!image.isEmpty()) {
    setDesktopTrayImage(image);
  }
  if (!mainWindow || mainWindow.isDestroyed()) return normalizedTheme;
  if (!image.isEmpty()) mainWindow.setIcon(image);
  mainWindow.setBackgroundColor(palette.backgroundColor);
  if (
    process.platform !== "darwin" &&
    typeof mainWindow.setTitleBarOverlay === "function"
  ) {
    mainWindow.setTitleBarOverlay({
      color: palette.color,
      symbolColor: palette.symbolColor,
      height: palette.height,
    });
  }
  return normalizedTheme;
}

export function focusTask(taskId, details = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  mainWindow.flashFrame(false);
  if (completionFlashTimer) {
    clearTimeout(completionFlashTimer);
    completionFlashTimer = null;
  }
  if (taskId) mainWindow.webContents.send("desktop:task-requested", { taskId, ...details });
}

function notifyTaskCompleted(payload) {
  const taskId =
    typeof payload?.taskId === "string" ? payload.taskId.slice(0, 100) : "";
  const title =
    typeof payload?.title === "string" && payload.title.trim()
      ? payload.title.trim().slice(0, 120)
      : "AporiaX · Task completed";
  const body =
    typeof payload?.body === "string"
      ? payload.body.trim().slice(0, 240)
      : "";

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.flashFrame(true);
    if (completionFlashTimer) clearTimeout(completionFlashTimer);
    completionFlashTimer = setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.flashFrame(false);
      }
      completionFlashTimer = null;
    }, 2400);
  }

  if (!Notification.isSupported()) {
    return { flashed: true, notified: false };
  }
  const notification = new Notification({
    title,
    body,
    icon: themedNativeIcon(currentWindowTheme),
    silent: false,
  });
  notification.on("click", () => focusTask(taskId));
  notification.show();
  return { flashed: true, notified: true };
}

function createMainWindow() {
  const palette = windowThemePalette(currentWindowTheme);
  mainWindow = new BrowserWindow({
    title: "AporiaX",
    width: 1500,
    height: 940,
    minWidth: 1040,
    minHeight: 680,
    show: false,
    titleBarStyle: "hidden",
    ...(process.platform !== "darwin"
      ? {
          titleBarOverlay: {
            color: palette.color,
            symbolColor: palette.symbolColor,
            height: palette.height,
          },
        }
      : {}),
    resizable: true,
    maximizable: true,
    minimizable: true,
    icon: themedNativeIcon(currentWindowTheme),
    backgroundColor: palette.backgroundColor,
    webPreferences: {
      preload: join(currentDirectory, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.setMenuBarVisibility(false);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!isTrustedAppUrl(url, applicationUrl, isDevelopment)) event.preventDefault();
  });

  mainWindow.on("maximize", sendWindowState);
  mainWindow.on("unmaximize", sendWindowState);
  mainWindow.on("focus", () => {
    mainWindow?.flashFrame(false);
    if (completionFlashTimer) {
      clearTimeout(completionFlashTimer);
      completionFlashTimer = null;
    }
  });
  mainWindow.webContents.on("did-finish-load", sendWindowState);

  mainWindow.once("ready-to-show", () => {
    mainWindow?.show();
  });
  let windowFlushState = "idle";
  const closingWindow = mainWindow;
  closingWindow.on("close", (event) => {
    if (closingWindow.webContents.isDestroyed() || windowFlushState === "done") return;
    if (event.defaultPrevented) {
      closingWindow.webContents.send("tasks:flush-request", "background");
      return;
    }
    event.preventDefault();
    if (windowFlushState === "flushing") return;
    windowFlushState = "flushing";
    const requestId = `close-flush-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const finishClose = () => {
      if (windowFlushState === "done") return;
      windowFlushState = "done";
      clearTimeout(timer);
      ipcMain.removeListener("tasks:flush-complete", onComplete);
      if (quitRequested) app.quit();
      else if (!closingWindow.isDestroyed()) closingWindow.close();
    };
    const onComplete = (replyEvent, replyId) => {
      if (replyId !== requestId) return;
      if (replyEvent.sender !== closingWindow.webContents) return;
      finishClose();
    };
    const timer = setTimeout(finishClose, 2500);
    ipcMain.on("tasks:flush-complete", onComplete);
    try {
      closingWindow.webContents.send("tasks:flush-request", requestId);
    } catch {
      finishClose();
    }
  });
  mainWindow.on("closed", () => {
    workbench.hide();
    mainWindow = null;
  });

  if (isDevelopment) {
    void mainWindow.loadURL("http://127.0.0.1:5173");
  } else {
    void mainWindow.loadFile(join(projectRoot, "dist", "index.html"));
  }
}

async function startHarnessTask(
  request,
  { clientId = "", onEvent = null, onResult = null, detached = false, signal: startupSignal = null,
    transformResult = null, strictProvider = false } = {},
) {
  const runId = typeof request?.runId === "string" ? request.runId : "";
  if (!runId || runId.length > 100) {
    throw new Error("A valid run id is required.");
  }
  if (harnessTaskRuntime.getActiveRun(runId)) {
    throw new Error("This Harness run is already active.");
  }

  const provider = await resolveProvider(request?.providerId);
  await fileAccessSettingsReady;
  if ((strictProvider || request?.providerId || request?.automaticRetry === true) && provider.id !== request?.providerId) {
    throw new Error("The authorized Provider is no longer configured.");
  }
  const recoveryContext = await loadTaskContinuation(request,
    id => harnessTaskRuntime.recoveryContext(id));
  const savedProfile = recoveryContext?.contexts?.[recoveryContext.runId]?.promptProfile ?? 0;
  const lazyHistoricalImages =
    provider.models?.find(model => model.id === request?.modelId)?.supportsTools !== false &&
    !request?.temporaryChat &&
    !request?.memberRole &&
    (!recoveryContext || savedProfile >= 3);
  const messages = await hydrateHarnessMessages(request?.messages, { lazyHistoricalImages });

  startupSignal?.throwIfAborted();
  return harnessTaskRuntime.start({
    runId,
    taskId: request?.taskId || "",
    clientId,
    detached,
    recoveryContext,
    metadata: {
      assistantId: request?.assistantId,
      sourceUserId: request?.sourceUserId,
      prompt: request?.prompt,
      workspacePath: request?.workspacePath,
      providerId: request?.providerId,
      modelId: request?.modelId,
    },
    onEvent,
    onResult,
    execute: async ({ signal, control, emit, requestApproval, clarification }) => {
      let result;
      try {
        const roleStore = await roleSettingsStore(app.getPath('userData'));
        const roleDefaults = roleStore.snapshot();
        const roleSettings = { ...effectiveRoleSettings(roleDefaults, {
          ...request.professionalRoles, builderLimit: request.professionalRoles?.builderLimit ?? request.builderLimit ?? roleDefaults.builderLimit,
        }), ...(roleDefaults.error ? { error: roleDefaults.error } : {}) };
        result = await runHarness({
          ...request,
          roleSettings,
          roleManagement: { ownerRunId: runId, store: roleStore, overrides: request.professionalRoles || {} },
          themeManagement: { ownerRunId: runId, store: await appearanceStore() },
          skillManagement: { ownerRunId: runId, userDataDirectory: app.getPath('userData') },
          builderLimit: roleSettings.builderLimit,
          resolveAgentModel: async (selection) => {
            let pair;
            try { pair = JSON.parse(selection); } catch { pair = [provider.id, selection]; }
            if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(value => typeof value === 'string')) throw new Error('角色模型配置无效。');
            const target = await resolveProvider(pair[0]);
            if (target.id !== pair[0]) throw new Error('角色使用的 Provider 已不存在。');
            const modelConfig = target.models.find(model => model.id === pair[1]);
            if (!modelConfig) throw new Error('角色使用的模型已不存在。');
            return { provider: target, modelId: modelConfig.id, modelConfig };
          },
          messages,
          provider,
          memoryDirectory: join(app.getPath("userData"), "project-memory"),
          sandboxDataDirectory: app.getPath("userData"),
          userSkillsDirectory: join(app.getPath("userData"), "skills"),
          understandingDirectory: getProjectUnderstandingDirectory(),
          recoveryContext,
          signal: startupSignal ? AbortSignal.any([signal, startupSignal]) : signal,
          control,
          onEvent: emit,
          requestApproval,
          clarification,
          hydrateHistory: lazyHistoricalImages ? hydrateHarnessMessages : null,
          resolveHistoryImage: async (attachment) => {
            const hydrated = await getTaskHistoryStore().hydrateAttachment(attachment);
            return hydrated?.hydrateError ? null : normalizeImageAttachment(hydrated);
          },
          onNativeVisionRejected: ({ providerId, modelId }) =>
            disableProviderNativeVision(providerId, modelId),
        });
      } catch (error) {
        if (!transformResult) throw error;
        result = { status: signal.aborted || startupSignal?.aborted ? "interrupted" : "failed",
          content: error?.message || "Harness run failed.", error: error?.code || "harness_failed", changes: [] };
      }
      return transformResult ? transformResult(result) : result;
    },
  });
}

handleTrustedIpc(ipcMain, 'agent-profiles:get', async () => (await roleSettingsStore(app.getPath('userData'))).snapshot());
handleTrustedIpc(ipcMain, 'appearance:request', (_event, input) => appearanceRequest(input, mainWindow));
handleTrustedIpc(ipcMain, 'agent-profiles:save', async (_event, value) => (await roleSettingsStore(app.getPath('userData'))).save(value));
for (const action of ['list', 'steer', 'stop']) handleTrustedIpc(ipcMain, `harness:agents:${action}`, (_event, value) => controlWorker(action, value));

handleTrustedIpc(ipcMain, "desktop:minimize", (event) => {
  assertTrustedSender(event);
  mainWindow?.minimize();
  return true;
});

handleTrustedIpc(ipcMain, "desktop:toggle-maximize", (event) => {
  assertTrustedSender(event);
  if (mainWindow?.isMaximized()) {
    mainWindow.unmaximize();
  } else {
    mainWindow?.maximize();
  }
  return Boolean(mainWindow?.isMaximized());
});

handleTrustedIpc(ipcMain, "desktop:close", (event) => {
  assertTrustedSender(event);
  mainWindow?.close();
  return true;
});

handleTrustedIpc(ipcMain, "desktop:is-maximized", (event) => {
  assertTrustedSender(event);
  return Boolean(mainWindow?.isMaximized());
});

handleTrustedIpc(ipcMain, "desktop:set-theme", (event, theme) => {
  assertTrustedSender(event);
  return applyWindowTheme(theme);
});

handleTrustedIpc(ipcMain, "desktop:task-completed", (event, payload) => {
  assertTrustedSender(event);
  return notifyTaskCompleted(payload);
});

handleTrustedIpc(ipcMain, "desktop:select-directory", async (event) => {
  assertTrustedSender(event);
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "选择 Agent 工作区",
    properties: ["openDirectory", "createDirectory"],
  });
  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }
  return result.filePaths[0];
});

handleTrustedIpc(ipcMain, "desktop:link", async (event, request) => {
  assertTrustedSender(event);
  try { return await handleDesktopLink(event, request); }
  catch (error) { return { ok: false, error: error.message }; }
});

handleTrustedIpc(ipcMain, "desktop:open-workspace", async (event, workspacePath) => {
  assertTrustedSender(event);
  if (
    typeof workspacePath !== "string" ||
    !workspacePath.trim() ||
    workspacePath.includes("\0")
  ) {
    throw new Error("A valid workspace directory is required.");
  }
  const verifiedPath = await realpath(resolve(workspacePath));
  const stats = await lstat(verifiedPath);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error("The workspace must be a real directory.");
  }
  const openError = await shell.openPath(verifiedPath);
  if (openError) throw new Error(openError);
  return true;
});

handleTrustedIpc(ipcMain, "tasks:load", async (event) => {
  assertTrustedSender(event);
  return loadTasks();
});

handleTrustedIpc(ipcMain, "tasks:snapshot", async (event) => {
  assertTrustedSender(event);
  return getTaskHistoryStore().loadSnapshot();
});
handleTrustedIpc(ipcMain, "tasks:diagnostics", (event) => {
  assertTrustedSender(event);
  return getTaskHistoryStore().diagnostics();
});

handleTrustedIpc(ipcMain, "tasks:save", async (event, tasks) => {
  assertTrustedSender(event);
  return saveTasks(tasks);
});

handleTrustedIpc(ipcMain, 
  "workspace:list-tree",
  async (event, workspacePath, requestedDirectory = ".") => {
    assertTrustedSender(event);
    return listWorkspaceTree(workspacePath, requestedDirectory);
  },
);

handleTrustedIpc(ipcMain, 
  "workspace:read-preview",
  async (event, workspacePath, requestedPath) => {
    assertTrustedSender(event);
    return readWorkspacePreview(workspacePath, requestedPath);
  },
);

handleTrustedIpc(ipcMain, "workspace:save-text", async (event, request) => {
  assertTrustedSender(event);
  return saveWorkspaceTextFile(request);
});
registerWorkspaceFileMenu({ handle: (channel, listener) => handleTrustedIpc(ipcMain, channel, listener), Menu, BrowserWindow, shell, clipboard, dialog });

handleTrustedIpc(ipcMain, "workspace:revert", async (event, request) => {
  assertTrustedSender(event);
  return revertWorkspaceChanges(request);
});

handleTrustedIpc(ipcMain, "workspace:restore-anchor", async (event, request) => {
  assertTrustedSender(event);
  return restoreWorkspaceAnchor(request);
});

handleTrustedIpc(ipcMain, "understanding:get", async (event, request) => {
  assertTrustedSender(event);
  return (await openProjectUnderstanding(typeof request === "string" ? request : request?.workspacePath, typeof request === "string" ? "legacy" : request?.knowledgeProjectId || "legacy")).snapshot();
});

handleTrustedIpc(ipcMain, "understanding:projects", async (event, request) => {
  assertTrustedSender(event);
  const legacy = await openProjectUnderstanding(request?.workspacePath);
  const workspace = await createKnowledgeWorkspace({ baseDirectory: getProjectUnderstandingDirectory(), workspaceRoot: legacy.snapshot().workspace });
  return workspace.list();
});

handleTrustedIpc(ipcMain, "understanding:create-project", async (event, request) => {
  assertTrustedSender(event);
  const legacy = await openProjectUnderstanding(request?.workspacePath);
  const workspace = await createKnowledgeWorkspace({ baseDirectory: getProjectUnderstandingDirectory(), workspaceRoot: legacy.snapshot().workspace });
  return workspace.create({ name: request?.name, description: request?.description, directory: request?.directory, taskId: request?.taskId });
});

handleTrustedIpc(ipcMain, "understanding:revert", async (event, request) => {
  assertTrustedSender(event);
  const store = await openProjectUnderstanding(request?.workspacePath, request?.knowledgeProjectId || "legacy");
  return store.revertTo(request?.revisionId, {
    taskId: request?.taskId,
  });
});

handleTrustedIpc(ipcMain, "understanding:settings", async (event, request) => {
  assertTrustedSender(event);
  const store = await openProjectUnderstanding(request?.workspacePath, request?.knowledgeProjectId || "legacy");
  return store.setSettings(request?.settings);
});

registerOcrIpc({ ipcMain, app, dialog, clipboard, assertTrustedSender, getBlob: (hash) => getTaskHistoryStore().readBlob(hash) });

handleTrustedIpc(ipcMain, "attachments:parse", async (event, request) => {
  assertTrustedSender(event);
  const parsed = await parseAttachment(request);
  try {
    const stored = await getTaskHistoryStore().putBlob(request?.data, {
      type: parsed.type || request?.type,
    });
    return { ...parsed, hash: stored.hash, size: stored.size };
  } catch {
    return parsed;
  }
});

handleTrustedIpc(ipcMain, "attachments:store", async (event, request) => {
  assertTrustedSender(event);
  return getTaskHistoryStore().putBlob(request?.data, {
    type: request?.type,
  });
});

export async function listDesktopProviders() {
  return [
    publicAporiaCloudProvider(),
    ...(!app.isPackaged ? [await getPersonalChatGPT().provider()] : []),
    ...(await loadProviderRecords()).map(publicProviderSummary),
  ];
}

handleTrustedIpc(ipcMain, "providers:list", async (event) => {
  assertTrustedSender(event);
  return listDesktopProviders();
});

handleTrustedIpc(ipcMain, "providers:discover", async (event, request) => {
  assertTrustedSender(event);
  if (request?.id === PERSONAL_CHATGPT_PROVIDER_ID) throw new Error('请在个人 ChatGPT 页面刷新账号模型。');
  if (request?.id === APORIA_CLOUD_PROVIDER_ID) {
    throw new Error("Aporia Cloud 模型目录由 Aporia Account 管理，无需手动发现。");
  }
  let apiKey = String(request?.apiKey || "").trim();
  if (!apiKey && request?.id) {
    const existing = (await loadProviderRecords()).find(
      (provider) => provider.id === request.id,
    );
    if (existing) apiKey = decryptProviderKey(existing);
  }
  return discoverProviderModels({
    baseUrl: request?.baseUrl,
    protocol: request?.protocol,
    apiKey,
  });
});

handleTrustedIpc(ipcMain, "providers:save", async (event, request) => {
  assertTrustedSender(event);
  return saveProvider(request);
});

handleTrustedIpc(ipcMain, "providers:remove", async (event, providerId) => {
  assertTrustedSender(event);
  return removeProvider(providerId);
});

// Explicit verbs only, main-frame IPC only; no token getters or arbitrary URL.
for (const action of ['status', 'startLogin', 'cancel', 'signOut', 'refreshModels']) {
  handleTrustedIpc(ipcMain, `personal-chatgpt:${action}`, async () => getPersonalChatGPT()[action]());
}

handleTrustedIpc(ipcMain, "sandbox:status", async (event) => {
  assertTrustedSender(event);
  return getSandboxStatus();
});

handleTrustedIpc(ipcMain, "sandbox:prepare", async (event) => {
  assertTrustedSender(event);
  return prepareSandbox({
    dataDirectory: app.getPath("userData"),
  });
});

handleTrustedIpc(ipcMain, "sandbox:open-recovery", async (event) => {
  assertTrustedSender(event);
  const directory = localSandboxRootPath(app.getPath("userData"));
  await mkdir(directory, { recursive: true });
  const error = await shell.openPath(directory);
  if (error) throw new Error(error);
  return true;
});

handleTrustedIpc(ipcMain, "harness:has-api-key", async (event) => {
  assertTrustedSender(event);
  if ((await loadProviderRecords()).length > 0) return true;
  const account = await getDesktopAccountRuntime().getSnapshot().catch(() => null);
  return account?.status === "authenticated";
});

handleTrustedIpc(ipcMain, "harness:save-api-key", async (event, apiKey) => {
  assertTrustedSender(event);
  await saveApiKey(apiKey);
  return true;
});

handleTrustedIpc(ipcMain, "harness:clear-api-key", async (event) => {
  assertTrustedSender(event);
  await rm(getCredentialPath(), { force: true });
  await removeProvider("deepseek");
  return true;
});

handleTrustedIpc(ipcMain, "harness:run", async (event, request) => {
  assertTrustedSender(event);
  const runId = typeof request?.runId === "string" ? request.runId : "";
  let timer, pending, lastSent = 0;
  const flush = () => {
    clearTimeout(timer);
    timer = null;
    if (!pending) return;
    lastSent = Date.now();
    const value = pending;
    pending = null;
    sendHarnessEvent(event, runId, value);
  };
  return startHarnessTask(request, {
    clientId: String(event.sender.id),
    onEvent: payload => {
      if (payload.type !== "witness.updated") return sendHarnessEvent(event, runId, payload);
      if (payload.elapsedOnly) return;
      pending = payload;
      const delay = 250 - (Date.now() - lastSent);
      if (delay <= 0 || /^(turn|control|approval|clarification)\./.test(payload.reason)) flush();
      else timer ||= setTimeout(flush, delay);
    },
  }).finally(flush);
});

handleTrustedIpc(ipcMain, "harness:interrupt", async (event, runId, selectedModel) => {
  assertTrustedSender(event);
  const clientId = String(event.sender.id);
  if (selectedModel != null) {
    if (typeof selectedModel.providerId !== 'string' || typeof selectedModel.modelId !== 'string') return false;
    const provider = await resolveProvider(selectedModel.providerId);
    if (provider.id !== selectedModel.providerId || !provider.models.some(model => model.id === selectedModel.modelId && !model.disabled)) return false;
    return harnessTaskRuntime.interrupt(runId, { clientId, pausedModelSwitch: selectedModel });
  }
  return harnessTaskRuntime.interrupt(runId, {
    clientId,
  });
});

handleTrustedIpc(ipcMain, "harness:pause", async (event, runId) => {
  assertTrustedSender(event);
  return harnessTaskRuntime.pause(runId, {
    clientId: String(event.sender.id),
  });
});

handleTrustedIpc(ipcMain, "harness:resume", async (event, runId) => {
  assertTrustedSender(event);
  return harnessTaskRuntime.resume(runId, {
    clientId: String(event.sender.id),
  });
});

handleTrustedIpc(ipcMain, "harness:steer", async (event, { runId, message }) => {
  assertTrustedSender(event);
  const [hydrated] = await hydrateHarnessMessages([message || {}]);
  return harnessTaskRuntime.steer(runId, { ...message, ...hydrated }, {
    clientId: String(event.sender.id),
  });
});

handleTrustedIpc(ipcMain, 
  "harness:approval-response",
  (event, { runId, approvalId, approved, scope = "once" }) => {
    assertTrustedSender(event);
    const accepted = harnessTaskRuntime.respondApproval(runId, approvalId, {
      approved,
      scope,
      clientId: String(event.sender.id),
    });
    if (accepted && approvalToastApprovalId() === approvalId) closeApprovalToast();
    return accepted;
  },
);

handleTrustedIpc(ipcMain, "harness:active-runs", (event) => {
  assertTrustedSender(event);
  return harnessTaskRuntime.listActiveRuns();
});

handleTrustedIpc(ipcMain, 'harness:model-usage', (event, { runId, taskId, afterSequence } = {}) => {
  assertTrustedSender(event);
  return harnessTaskRuntime.readModelUsage(runId, { taskId, afterSequence });
});

handleTrustedIpc(ipcMain, "harness:clarification-response", (event, { runId, questionId, answer } = {}) => {
  assertTrustedSender(event);
  return harnessTaskRuntime.respondClarification(runId, questionId, answer, { clientId: String(event.sender.id) });
});

handleTrustedIpc(ipcMain, "harness:recoverable-runs", async (event) => {
  assertTrustedSender(event);
  return harnessTaskRuntime.listRecoverableRuns();
});

handleTrustedIpc(ipcMain, 
  "harness:acknowledge-recovery",
  async (event, runId) => {
    assertTrustedSender(event);
    return harnessTaskRuntime.acknowledgeRecovery(runId);
  },
);

app.whenReady().then(() => {
  if (!hasSingleInstanceLock) return;
  const disposeEnvironment = monitorTaskEnvironment({ powerMonitor, net, runtime: harnessTaskRuntime });
  app.once("will-quit", disposeEnvironment);
  const disposeMemberEnvironment = monitorTaskEnvironment({ powerMonitor, net, runtime: memberExecutor.runtime });
  app.once('will-quit', disposeMemberEnvironment);
  const startupMaintenance = setTimeout(() => {
    if (!hasSingleInstanceLock || harnessTaskRuntime.hasActiveRuns() || allExternalRuns().length > 0) return;
    const userData = app.getPath("userData");
    const idleGuard = () => !harnessTaskRuntime.hasActiveRuns() && !memberExecutor.runtime.hasActiveRuns() && allExternalRuns().length === 0;
    void (async () => {
      // Sweep outer sandboxes, recovery dirs, orphan blobs and screenshots FIRST so low-disk users
      // reclaim headroom before SQLite copy-rebuild checks free space and avoid read/swap lock races.
      await sweepDiskRetention({ userData, idleGuard }).catch(error => console.warn("Disk retention failed", error?.code || error?.name));
      if (!idleGuard()) return;
      const mainResult = await maintainRunJournalStore(userData, {
        canMaintain: idleGuard,
        canRebuild: idleGuard,
      }).catch(error => {
        console.warn("Journal maintenance failed", error?.code || error?.name);
        return null;
      });
      if (mainResult?.rebuild?.reason === "insufficient-disk-space" && mainWindow && !mainWindow.isDestroyed()) {
        const { beforeBytes = 0, requiredBytes = 0, availableBytes = 0 } = mainResult.rebuild;
        try {
          mainWindow.webContents.send("desktop:storage-notice", {
            kind: "sqlite-rebuild-low-disk",
            beforeBytes,
            requiredBytes,
            availableBytes,
          });
        } catch {}
      }
      if (!idleGuard()) return;
      await maintainRunJournalStore(join(userData, "team-member-runtime"), {
        canMaintain: idleGuard,
        canRebuild: idleGuard,
      }).catch(error => console.warn("Team journal maintenance failed", error?.code || error?.name));
    })();
  }, 3_000);
  startupMaintenance.unref?.();
  app.once("will-quit", () => clearTimeout(startupMaintenance));
  if (process.platform === "win32") {
    // npm start loads the local build without --dev. Separate it from the
    // installed shortcut by packaging state, not by the Vite dev-server flag.
    app.setAppUserModelId(app.isPackaged ? "com.aporiax.desktop" : "com.aporiax.desktop.dev");
  }
  attachBlobProtocol(getTaskHistoryStore());
  createMainWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" && !harnessTaskRuntime.hasActiveRuns() && allExternalRuns().length === 0) {
    app.quit();
  }
});

export { harnessTaskRuntime, startHarnessTask };

export function getDesktopMainWindow() {
  return mainWindow;
}

export function getDesktopWindowTheme() {
  return currentWindowTheme;
}

export function getDesktopWindowAppearance() {
  return currentWindowAppearance;
}
