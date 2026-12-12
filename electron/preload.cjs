const { contextBridge, ipcRenderer } = require("electron");

const taskExecutionModes = new Map();
let taskRevision;
let durableTaskIds = new Set();
let taskSaveTail = Promise.resolve();
let historyReadOnly = true;

const normalizeExecutionMode = (value) =>
  ["direct", "safe", "isolated"].includes(value) ? value : "safe";
const rememberTaskExecutionModes = (tasks) => {
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (!task?.id) continue;
    taskExecutionModes.set(task.id, normalizeExecutionMode(task.executionMode));
  }
  return tasks;
};

contextBridge.exposeInMainWorld("desktop", {
  isElectron: true,
  agentProfiles: {
    get: () => ipcRenderer.invoke('agent-profiles:get'),
    save: value => ipcRenderer.invoke('agent-profiles:save', value),
    list: request => ipcRenderer.invoke('harness:agents:list', request),
    steer: request => ipcRenderer.invoke('harness:agents:steer', request),
    stop: request => ipcRenderer.invoke('harness:agents:stop', request),
  },
  control: {
    request: (input) => ipcRenderer.invoke("control:request", input),
    subscribe: (callback) => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on("control:event", listener);
      return () => ipcRenderer.removeListener("control:event", listener);
    },
  },
  sideChat: {
    request: (input) => ipcRenderer.invoke("side-chat:request", input),
    subscribe: (callback) => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on("side-chat:event", listener);
      return () => ipcRenderer.removeListener("side-chat:event", listener);
    },
  },
  teamChat: {
    request: input => ipcRenderer.invoke('team-chat:request', input),
    subscribe: callback => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on('team-chat:event', listener);
      return () => ipcRenderer.removeListener('team-chat:event', listener);
    },
  },
  workbench: {
    request: (input) => ipcRenderer.invoke("workbench:request", input),
    subscribe: (callback) => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on("workbench:event", listener);
      return () => ipcRenderer.removeListener("workbench:event", listener);
    },
  },
  links: { activate: (request) => ipcRenderer.invoke("desktop:link", request) },
  selectDirectory: () => ipcRenderer.invoke("desktop:select-directory"),
  openWorkspace: (workspacePath) =>
    ipcRenderer.invoke("desktop:open-workspace", workspacePath),
  theme: {
    set: (theme) => ipcRenderer.invoke("desktop:set-theme", theme),
  },
  appearance: {
    request: input => ipcRenderer.invoke('appearance:request', input),
    subscribe: callback => {
      const listener = (_event, value) => callback(value);
      ipcRenderer.on('appearance:changed', listener);
      return () => ipcRenderer.removeListener('appearance:changed', listener);
    },
  },
  account: {
    get: () => ipcRenderer.invoke("account:get"),
    signIn: () => ipcRenderer.invoke("account:sign-in"),
    openCenter: () => ipcRenderer.invoke("account:open-center"),
    getRequestHistory: (input) => ipcRenderer.invoke("account:request-history", input),
    refresh: () => ipcRenderer.invoke("account:refresh"),
    setAvatarTemplate: input => ipcRenderer.invoke("account:avatar-template",input),
    signOut: () => ipcRenderer.invoke("account:sign-out"),
  },
  communityMarket: {
    list: accountId => ipcRenderer.invoke("community:market-list", accountId),
    add: input => ipcRenderer.invoke("community:market-add", input),
    openCommunity: accountId => ipcRenderer.invoke("community:market-open", accountId),
    uploadOptions: accountId => ipcRenderer.invoke("community:market-upload-options", accountId),
    uploadPreview: input => ipcRenderer.invoke("community:market-upload-preview", input),
    submit: input => ipcRenderer.invoke("community:market-submit", input),
    mine: input => ipcRenderer.invoke("community:market-mine", input),
    manage: input => ipcRenderer.invoke("community:market-manage", input),
  },
  tasks: {
    load: async () => {
      await taskSaveTail.catch(() => {});
      const snapshot = await ipcRenderer.invoke("tasks:snapshot");
      taskRevision = snapshot.revision;
      historyReadOnly = snapshot.readOnly === true;
      durableTaskIds = new Set((snapshot.tasks || []).map((task) => task.id));
      return rememberTaskExecutionModes(snapshot.tasks);
    },
    diagnostics: () => ipcRenderer.invoke("tasks:diagnostics"),
    onStorageNotice: (listener) => {
      const handler = (_event, payload) => listener(payload);
      ipcRenderer.on("desktop:storage-notice", handler);
      return () => {
        ipcRenderer.removeListener("desktop:storage-notice", handler);
      };
    },
    patch: ({ tasks, deletedTaskIds }) => {
      const snapshot = { tasks, deletedTaskIds }; // contextBridge already passed a copy
      const operation = taskSaveTail.catch(() => {}).then(async () => {
        if (historyReadOnly || taskRevision === undefined) throw new Error("TASK_STORE_RECOVERY_REQUIRED: load history successfully before saving.");
        const result = await ipcRenderer.invoke("tasks:save", { ...snapshot, expectedRevision: taskRevision });
        if (Number.isSafeInteger(result.revision)) taskRevision = result.revision;
        const saved = new Set(result.saved);
        rememberTaskExecutionModes(snapshot.tasks.filter(task => saved.has(task.id)));
        for (const id of saved) durableTaskIds.add(id);
        for (const id of result.deleted || []) {
          durableTaskIds.delete(id);
          taskExecutionModes.delete(id);
        }
        return result;
      });
      taskSaveTail = operation;
      return operation;
    },
    save: (tasks) => {
      rememberTaskExecutionModes(tasks);
      const snapshot = tasks;
      const operation = taskSaveTail.catch(() => {}).then(async () => {
        if (historyReadOnly || taskRevision === undefined) throw new Error("TASK_STORE_RECOVERY_REQUIRED: load history successfully before saving.");
        const ids = new Set(snapshot.map((task) => task.id));
        const result = await ipcRenderer.invoke("tasks:save", { tasks: snapshot, expectedRevision: taskRevision,
          deletedTaskIds: [...durableTaskIds].filter((id) => !ids.has(id)) });
        if (Number.isSafeInteger(result.revision)) taskRevision = result.revision;
        if (result.ok) durableTaskIds = ids;
        else for (const id of result.saved || []) durableTaskIds.add(id);
        return result;
      });
      taskSaveTail = operation;
      return operation;
    },
    onFlushRequest: (listener) => {
      if (typeof listener !== "function") return () => {};
      const handler = (_event, requestId) => {
        void Promise.resolve()
          .then(() => listener())
          .catch(() => {})
          .finally(() => {
            ipcRenderer.send("tasks:flush-complete", requestId);
          });
      };
      ipcRenderer.on("tasks:flush-request", handler);
      return () => ipcRenderer.removeListener("tasks:flush-request", handler);
    },
  },
  workspace: {
    fileMenu: (request) => ipcRenderer.invoke('workspace:file-menu', request),
    listTree: (workspacePath, requestedDirectory = ".") =>
      ipcRenderer.invoke(
        "workspace:list-tree",
        workspacePath,
        requestedDirectory,
      ),
    readPreview: (workspacePath, requestedPath) =>
      ipcRenderer.invoke(
        "workspace:read-preview",
        workspacePath,
        requestedPath,
      ),
    saveText: (request) =>
      ipcRenderer.invoke("workspace:save-text", request),
    revert: (request) => ipcRenderer.invoke("workspace:revert", request),
    restoreAnchor: (request) =>
      ipcRenderer.invoke("workspace:restore-anchor", request),
  },
  understanding: {
    projects: (request) => ipcRenderer.invoke("understanding:projects", request),
    createProject: (request) => ipcRenderer.invoke("understanding:create-project", request),
    setSettings: (request) => ipcRenderer.invoke("understanding:settings", request),
    get: (workspacePath) =>
      ipcRenderer.invoke("understanding:get", workspacePath),
    revert: (request) =>
      ipcRenderer.invoke("understanding:revert", request),
  },
  attachments: {
    parse: (request) => ipcRenderer.invoke("attachments:parse", request),
    store: (request) => ipcRenderer.invoke("attachments:store", request),
  },
  ocr: { request: (input) => ipcRenderer.invoke("ocr:request", input) },
  personalChatGPT: {
    status: () => ipcRenderer.invoke('personal-chatgpt:status'),
    startLogin: () => ipcRenderer.invoke('personal-chatgpt:startLogin'),
    cancel: () => ipcRenderer.invoke('personal-chatgpt:cancel'),
    signOut: () => ipcRenderer.invoke('personal-chatgpt:signOut'),
    refreshModels: () => ipcRenderer.invoke('personal-chatgpt:refreshModels'),
  },
  providers: {
    list: () => ipcRenderer.invoke("providers:list"),
    onChanged: listener => {
      const handler = () => listener();
      ipcRenderer.on('providers:changed', handler);
      return () => ipcRenderer.removeListener('providers:changed', handler);
    },
    discover: (request) =>
      ipcRenderer.invoke("providers:discover", request),
    save: (request) => ipcRenderer.invoke("providers:save", request),
    remove: (providerId) =>
      ipcRenderer.invoke("providers:remove", providerId),
  },
  sandbox: {
    status: () => ipcRenderer.invoke("sandbox:status"),
    prepare: () => ipcRenderer.invoke("sandbox:prepare"),
    openRecovery: () => ipcRenderer.invoke("sandbox:open-recovery"),
  },
  core: {
    status: () => ipcRenderer.invoke("core:status"),
    capabilities: (request = {}) =>
      ipcRenderer.invoke("core:capabilities", request),
    agents: () => ipcRenderer.invoke("core:agents"),
    plugins: () => ipcRenderer.invoke("core:plugins"),
    skills: (request = {}) => ipcRenderer.invoke("core:skills", request),
    mcp: (request = {}) => ipcRenderer.invoke("core:mcp", request),
    library: (request = {}) => ipcRenderer.invoke("core:library", request),
    searchOnlineExtensions: (request) => ipcRenderer.invoke("core:library:search-online", request),
    onlineExtensionDetails: (request) => ipcRenderer.invoke("core:library:online-details", request),
    installOnlineSkill: (request) => ipcRenderer.invoke("core:library:install-online-skill", request),
    verifyLibrarySkill: (request) => ipcRenderer.invoke("core:library:verify-skill", request),
    installLibrarySkill: (request) =>
      ipcRenderer.invoke("core:library:install-skill", request),
    importLibrarySkill: () =>
      ipcRenderer.invoke("core:library:import-skill"),
    rollbackLibrarySkill: (request) => ipcRenderer.invoke("core:library:rollback-skill", request),
    toggleLibraryMcp: (request) => ipcRenderer.invoke("core:library:toggle-mcp", request),
    probeLibraryMcp: (request) => ipcRenderer.invoke("core:library:probe-mcp", request),
    removeLibrarySkill: (request) =>
      ipcRenderer.invoke("core:library:remove-skill", request),
    saveLibraryMcp: (request) =>
      ipcRenderer.invoke("core:library:save-mcp", request),
    importLibraryMcp: () =>
      ipcRenderer.invoke("core:library:import-mcp"),
    removeLibraryMcp: (request) =>
      ipcRenderer.invoke("core:library:remove-mcp", request),
    extensionPolicy: (request = {}) =>
      ipcRenderer.invoke("core:extension-policy", request),
    setExtensionPolicy: (request) =>
      ipcRenderer.invoke("core:set-extension-policy", request),
    sessions: () => ipcRenderer.invoke("core:sessions"),
    events: (request = {}) => ipcRenderer.invoke("core:events", request),
  },
  update: {
    status: () => ipcRenderer.invoke("update:status"),
    check: (request = {}) => ipcRenderer.invoke("update:check", request),
    download: () => ipcRenderer.invoke("update:download"),
    install: () => ipcRenderer.invoke("update:install"),
    openRelease: (request) => ipcRenderer.invoke("update:open-release", { source: request?.source || "github" }),
    subscribe: (callback) => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on("update:event", listener);
      return () => ipcRenderer.removeListener("update:event", listener);
    },
  },
  desktopPet: {
    status: () => ipcRenderer.invoke("desktop-pet:get"),
    setEnabled: enabled => ipcRenderer.invoke("desktop-pet:set", enabled),
    setLanguage: language => ipcRenderer.invoke("desktop-pet:language", language),
    contextResult: (requestId, context) => ipcRenderer.invoke("desktop-pet:context-result", requestId, context),
    onContextRequest: listener => {
      const handler = (_event, data) => listener(data);
      ipcRenderer.on("desktop-pet:context-request", handler);
      return () => ipcRenderer.removeListener("desktop-pet:context-request", handler);
    },
    subscribe: listener => {
      const handle = (_event, data) => listener(data);
      ipcRenderer.on("desktop-pet:preference", handle);
      return () => ipcRenderer.removeListener("desktop-pet:preference", handle);
    },
  },
  notifications: {
    taskCompleted: (payload) =>
      ipcRenderer.invoke("desktop:task-completed", payload),
    onTaskRequested: (listener) => {
      const handler = (_event, payload) => listener(payload);
      ipcRenderer.on("desktop:task-requested", handler);
      return () => {
        ipcRenderer.removeListener("desktop:task-requested", handler);
      };
    },
  },
  window: {
    minimize: () => ipcRenderer.invoke("desktop:minimize"),
    toggleMaximize: () => ipcRenderer.invoke("desktop:toggle-maximize"),
    close: () => ipcRenderer.invoke("desktop:close"),
    isMaximized: () => ipcRenderer.invoke("desktop:is-maximized"),
    onMaximizedChange: (listener) => {
      const handler = (_event, isMaximized) => listener(isMaximized);
      ipcRenderer.on("desktop:window-state", handler);
      return () => {
        ipcRenderer.removeListener("desktop:window-state", handler);
      };
    },
  },
  harness: {
    hasApiKey: () => ipcRenderer.invoke("harness:has-api-key"),
    saveApiKey: (apiKey) =>
      ipcRenderer.invoke("harness:save-api-key", apiKey),
    clearApiKey: () => ipcRenderer.invoke("harness:clear-api-key"),
    run: (request) =>
      ipcRenderer.invoke("harness:run", {
        ...request,
        executionMode: normalizeExecutionMode(
          request?.executionMode || taskExecutionModes.get(request?.taskId),
        ),
      }),
    interrupt: (runId, selectedModel) =>
      ipcRenderer.invoke("harness:interrupt", runId, selectedModel),
    pause: (runId) => ipcRenderer.invoke("harness:pause", runId),
    resume: (runId) => ipcRenderer.invoke("harness:resume", runId),
    steer: (request) => ipcRenderer.invoke("harness:steer", request),
    activeRuns: () => ipcRenderer.invoke("harness:active-runs"),
    modelUsage: (request) => ipcRenderer.invoke('harness:model-usage', request),
    recoverableRuns: () =>
      ipcRenderer.invoke("harness:recoverable-runs"),
    acknowledgeRecovery: (runId) =>
      ipcRenderer.invoke("harness:acknowledge-recovery", runId),
    respondToApproval: (response) =>
      ipcRenderer.invoke("harness:approval-response", response),
    respondToClarification: (response) =>
      ipcRenderer.invoke("harness:clarification-response", response),
    onEvent: (listener) => {
      const handler = (_event, payload) => listener(payload);
      ipcRenderer.on("harness:event", handler);
      return () => {
        ipcRenderer.removeListener("harness:event", handler);
      };
    },
  },
});
