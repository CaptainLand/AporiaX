import { handleTrustedIpc, assertTrustedIpcSender } from "./security/trusted-ipc.js";
import { roleSettingsStore } from './harness/role-settings.js';
import { effectiveRoleSettings } from '../shared/professional-roles.js';
import "./gpu-guard.js";
import { app, dialog, ipcMain } from "electron";
import { join } from "node:path";
import { readWorkbenchMention } from "./workbench/runtime-provider.js";
import { createFrozenBrowserMentionReader } from "./workbench/mention-snapshots.js";
import { registerBlobScheme } from "./blob-protocol.js";

registerBlobScheme();
import "./account/register-desktop-account-ipc.js";
import { installDesktopBackground } from "./desktop-background.js";
import { installDesktopPet } from "./desktop-pet/index.js";
import { installAppUpdate } from "./app-update.js";
import { approvalToastApprovalId, closeApprovalToast, showApprovalToast, showClarificationToast, closeClarificationToast } from "./approval-toast.js";
import { createHarnessKernel } from "./harness/kernel.js";
import { isNetworkToolName } from './runtime/web-tools.js';
import { createHarnessCoreServer } from "./harness/core-server.js";
import { createDesktopLocalControl, desktopControlBridgePath, createControlActivityTracker } from "./control/desktop-runtime.js";
import { setDefaultHarnessEventBus } from "./harness/event-bus.js";
import {
  capabilityAvailability,
  extensionSourceEnabled,
  loadExtensionPolicy,
  setExtensionSourceEnabled,
} from "./harness/extension-policy.js";
import {
  planAgentBudget,
  runWithAgentBudget,
} from "./harness/agent-budget.js";
import {
  TOOL_DEFINITIONS,
  TOOL_RISKS,
} from "./runtime/native-tool-catalog.js";
import { prepareVisionProxyRequest, getCloudVisionCapability, describeBrowserScreenshot } from "./vision-proxy.js";
import { configureBrowserVisionProxy } from './runtime/browser-evidence.js';
configureBrowserVisionProxy(describeBrowserScreenshot);
import { exposeVisionProxyCapabilities } from "./vision-proxy-core.js";
import {
  prepareWorkspaceMentionMessage,
  prepareWorkspaceMentionRequest,
} from "./workspace-mentions.js";
import {
  prepareSkillMessage,
  prepareSkillRequest,
  skillActivationSummary,
} from "./skill-runtime.js";
import {
  loadMcpConfiguration,
  publicMcpServerSummary,
} from "./mcp-config.js";
import { selectMentionedMcpServers, installMcpSteeringProvider, selectConfiguredMcpServers } from "./mcp-mentions.js";
import {
  extensionLibrarySnapshot,
  importMcpConfiguration,
  importUserSkill,
  installCatalogSkill,
  removeMcpServer,
  removeUserSkill,
  saveMcpServer,
  rollbackUserSkill,
  setMcpServerEnabled,
  probeMcpServer,
} from "./extension-library.js";
import { createExtensionDiscovery, verifyInstalledSkill } from "./extension-discovery.js";
const extensionDiscovery = createExtensionDiscovery();
handleTrustedIpc(ipcMain, "core:library:search-online", (_event, request = {}) => extensionDiscovery.search(request));
handleTrustedIpc(ipcMain, "core:library:online-details", (_event, request = {}) => extensionDiscovery.details(request));
handleTrustedIpc(ipcMain, "core:library:install-online-skill", (_event, request = {}) => extensionDiscovery.install({ userDataDirectory: app.getPath("userData"), ticket: request.ticket }));
handleTrustedIpc(ipcMain, "core:library:verify-skill", (_event, request = {}) => verifyInstalledSkill({ userDataDirectory: app.getPath("userData"), name: request.name }));

const desktopBackground = installDesktopBackground();
const externalActivity = createControlActivityTracker();
const desktopRuns = () => [...externalActivity.combined(kernel?.taskRuntime?.listActiveRuns() || []), ...(desktopMainForMembers?.listDesktopMemberRuns() || [])];
let desktopMainForMembers = null;
installAppUpdate({
  getActiveRunCount: () => desktopRuns().length,
});
const activeRunMetadata = new Map();
let kernel = null;
let desktopPet = null;

function nativeToolDescriptors() {
  return TOOL_DEFINITIONS.map((definition) => {
    const name = definition.function.name;
    return {
      definition,
      risk: TOOL_RISKS[name],
      source: isNetworkToolName(name) ? "browser" : "native",
    };
  });
}

function skillRuntimeOptions(workspacePath = "") {
  return {
    registry: kernel?.skills || null,
    workspacePath,
    userSkillsDirectory: join(app.getPath("userData"), "skills"),
  };
}

function mcpConfigurationOptions(workspacePath = "") {
  return {
    userDataDirectory: app.getPath("userData"),
    workspacePath,
  };
}

function extensionPolicyOptions(workspacePath = "") {
  return {
    userDataDirectory: app.getPath("userData"),
    workspacePath,
  };
}

function seedSkillOriginalContent(request = {}) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  const targetIndex = request?.sourceUserId
    ? messages.findIndex(
        (message) =>
          message?.role === "user" && message?.id === request.sourceUserId,
      )
    : -1;
  const userIndex =
    targetIndex >= 0
      ? targetIndex
      : messages.findLastIndex((message) => message?.role === "user");
  if (userIndex < 0) return request;
  const nextMessages = [...messages];
  nextMessages[userIndex] = {
    ...messages[userIndex],
    skillOriginalContent: String(messages[userIndex]?.skillOriginalContent ?? messages[userIndex]?.content ?? ""),
  };
  return { ...request, messages: nextMessages };
}

function emitSkillStatus(event, request, activatedSkills = [], unresolved = []) {
  const runId = String(request?.runId || "").trim();
  if (!runId || (!activatedSkills.length && !unresolved.length)) return;
  const payload = {
    type: activatedSkills.length ? "skill.activated" : "skill.unresolved",
    taskId: request?.taskId || null,
    assistantId: request?.assistantId || null,
    skills: activatedSkills,
    unresolved,
  };
  if (event?.sender && !event.sender.isDestroyed()) {
    event.sender.send("harness:event", { runId, ...payload });
  }
  kernel?.events.emit({ runId, ...payload });
}

async function prepareHarnessRunRequest(event, request = {}) {
  const workspacePath = String(request?.workspacePath || "").trim();
  const policy = await loadExtensionPolicy(extensionPolicyOptions(workspacePath));
  const seededRequest = seedSkillOriginalContent(request);
  const visionPreparedRequest = await prepareVisionProxyRequest(seededRequest);
  const mentionPreparedRequest = await prepareWorkspaceMentionRequest(visionPreparedRequest, {
    readContext: createFrozenBrowserMentionReader({
      directory: join(app.getPath("userData"), "browser-mention-snapshots"),
      taskId: request.taskId, workspacePath, retry: Boolean(request.retry || request.recoveryRunId),
      readContext: (token) => readWorkbenchMention({ taskId: request.taskId, workspacePath }, token),
    }),
  });
  const skillPreparedRequest = extensionSourceEnabled(policy, "skill")
    ? await prepareSkillRequest(
        mentionPreparedRequest,
        skillRuntimeOptions(workspacePath),
      )
    : mentionPreparedRequest;
  emitSkillStatus(
    event,
    skillPreparedRequest,
    skillActivationSummary(skillPreparedRequest),
    skillPreparedRequest?.unresolvedSkills || [],
  );
  const mcpConfiguration = await loadMcpConfiguration(
    mcpConfigurationOptions(workspacePath),
  );
  const mcpSelection = selectMentionedMcpServers(
    skillPreparedRequest,
    mcpConfiguration.servers,
  );
  return {
    ...skillPreparedRequest,
    mcpServers: extensionSourceEnabled(policy, "mcp")
      ? mcpSelection.servers
      : [],
    mcpConfigErrors: [
      ...mcpConfiguration.errors,
      ...mcpSelection.unresolved.map(
        (id) => `Mentioned MCP server is not available: ${id}`,
      ),
    ],
    activatedMcpServers: mcpSelection.mentions,
    extensionPolicy: policy.effective,
    capabilityRegistry: kernel?.capabilitiesRegistry || null,
  };
}

installMcpSteeringProvider(async (request, currentServers) => {
  const workspacePath = String(request.workspacePath || "");
  const policy = await loadExtensionPolicy(extensionPolicyOptions(workspacePath));
  if (!extensionSourceEnabled(policy, "mcp")) return { servers: [], unresolved: [], retryServerIds: [] };
  const configuration = await loadMcpConfiguration(mcpConfigurationOptions(workspacePath));
  return selectConfiguredMcpServers(request, currentServers, configuration.servers);
});

const nativeHandle = ipcMain.handle.bind(ipcMain);
const originalHandle = ipcMain.handle;
ipcMain.handle = function budgetAwareHandle(channel, listener) {
  if (channel === "providers:list") {
    return nativeHandle(channel, async (...args) => {
      const records = await listener(...args);
      const cloud = records.some((provider) => provider.id === "aporia-cloud");
      const visionCapability = cloud ? await getCloudVisionCapability() : null;
      return exposeVisionProxyCapabilities(records.map((provider) => provider.id === "aporia-cloud"
        ? { ...provider, visionCapability } : provider));
    });
  }
  if (channel === "harness:steer") {
    return nativeHandle(channel, async (event, request = {}) => {
      assertTrustedIpcSender(event);
      const runId = String(request?.runId || "").trim();
      const metadata = activeRunMetadata.get(runId);
      const workspacePath = metadata?.workspacePath || kernel?.taskRuntime?.getActiveRun(runId)?.workspacePath || "";
      if (!request?.message) {
        return listener(event, request);
      }
      const policy = await loadExtensionPolicy(extensionPolicyOptions(workspacePath));
      const mentionedMessage = await prepareWorkspaceMentionMessage(
        request.message,
        workspacePath,
        { readContext: createFrozenBrowserMentionReader({
          directory: join(app.getPath("userData"), "browser-mention-snapshots"),
          taskId: metadata?.taskId, workspacePath,
          readContext: (token) => readWorkbenchMention({ taskId: metadata?.taskId, workspacePath }, token),
        }) },
      );
      const message = extensionSourceEnabled(policy, "skill")
        ? await prepareSkillMessage(
            mentionedMessage,
            workspacePath,
            skillRuntimeOptions(workspacePath),
          )
        : mentionedMessage;
      const skills = (message?.activatedSkills || []).map((skill) => ({
        name: skill.name,
        title: skill.title,
        source: skill.source,
        reason: skill.reason,
        tools: [...(skill.tools || [])],
      }));
      emitSkillStatus(
        event,
        {
          ...request,
          taskId: metadata?.taskId,
          assistantId: metadata?.assistantId,
        },
        skills,
        message?.unresolvedSkills || [],
      );
      return listener(event, { ...request, message });
    });
  }
  if (channel !== "harness:run") return nativeHandle(channel, listener);
  return nativeHandle(channel, async (event, request) => {
    assertTrustedIpcSender(event);
    const clientId = String(event.sender.id);
    const roleDefaults = (await roleSettingsStore(app.getPath('userData'))).snapshot();
    const settings = effectiveRoleSettings(roleDefaults, { ...request?.professionalRoles,
      builderLimit: request?.professionalRoles?.builderLimit ?? request?.builderLimit ?? roleDefaults.builderLimit });
    const budget = planAgentBudget({ ...request, builderLimit: settings.builderLimit,
      agentBudget: { ...request?.agentBudget, maxActiveSubagents: Math.min(request?.agentBudget?.maxActiveSubagents ?? settings.maxActive, settings.maxActive) } });
    const runId = String(request?.runId || "").trim();
    const workspacePath = String(request?.workspacePath || "").trim();
    desktopBackground.runStarted(runId);
    if (runId) {
      activeRunMetadata.set(runId, {
        workspacePath,
        taskId: request?.taskId || null,
        assistantId: request?.assistantId || null,
        taskTitle: request?.taskTitle,
        goal: request?.prompt,
      });
    }
    try {
      const preparedRequest = await prepareHarnessRunRequest(event, request);
      return await runWithAgentBudget(budget, {}, () =>
        listener(event, preparedRequest),
      );
    } catch (error) {
      if (runId && !kernel?.taskRuntime?.getActiveRun(runId)) {
        desktopPet?.noticeResult({ runId, taskId: request?.taskId, clientId,
          result: { status: "failed", replyDelivered: false } });
      }
      throw error;
    } finally {
      activeRunMetadata.delete(runId);
      desktopBackground.runFinished(runId);
    }
  });
};

const desktopMain = await import("./main.js");
desktopMainForMembers = desktopMain;
app.on('aporiax:member-activity', () => desktopBackground.refresh());
ipcMain.handle = originalHandle;

kernel = createHarnessKernel({
  toolDescriptors: nativeToolDescriptors(),
  taskRuntime: desktopMain.harnessTaskRuntime,
});
setDefaultHarnessEventBus(kernel.events);
desktopPet = installDesktopPet({
  runtime: desktopMain.harnessTaskRuntime, events: kernel.events,
  getWindowAppearance: desktopMain.getDesktopWindowAppearance,
  getMainWindow: desktopMain.getDesktopMainWindow,
  getRunMetadata: runId => activeRunMetadata.get(runId),
  openTask: desktopMain.focusTask,
  resolveProvider: desktopMain.resolveProvider,
  knowledgeDirectory: desktopMain.getProjectUnderstandingDirectory,
});
desktopMain.setDesktopExternalRunSource(() => externalActivity.listRuns());
desktopBackground.setRunSource(desktopRuns);
desktopMain.harnessTaskRuntime.subscribeActiveRuns(() => desktopBackground.refresh());
const notifiedQuestions = new Set();
const remindClarification = (event) => {
  const question = event.questions?.find(item => item.status === "pending");
  if (!question) { closeClarificationToast(event.runId); return; }
  const key = event.runId + ":" + question.id;
  if (notifiedQuestions.has(key)) return;
  notifiedQuestions.add(key);
  if (notifiedQuestions.size > 200) notifiedQuestions.delete(notifiedQuestions.values().next().value);
  showClarificationToast({ question, theme: desktopMain.getDesktopWindowTheme?.() || "light",
    onOpen: () => {
      const window = desktopMain.getDesktopMainWindow?.();
      if (!window || window.isDestroyed()) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      const external = desktopMain.harnessTaskRuntime.getActiveRun(event.runId)?.clientId?.startsWith("external:");
      if (external) window.webContents.send("control:event", { type: "open", runId: event.runId });
      else window.webContents.send("desktop:task-requested", { taskId: question.taskId, clarificationId: question.id });
    },
  });
};
kernel.events.on("clarification.required", remindClarification);
kernel.events.on("clarification.updated", remindClarification);
let clarificationActiveRuns = new Set();
desktopMain.harnessTaskRuntime.subscribeActiveRuns(() => {
  const runs = desktopMain.harnessTaskRuntime.listActiveRuns();
  const next = new Set(runs.map(run => run.runId));
  for (const runId of clarificationActiveRuns) if (!next.has(runId)) closeClarificationToast(runId);
  clarificationActiveRuns = next;
  if (!runs.some(run => run.clarifications?.some(q => q.status === "pending"))) closeClarificationToast();
});
kernel.events.on("approval.required", (event) => {
  const approval = event.approval || {};
  showApprovalToast({
    approval,
    theme: desktopMain.getDesktopWindowTheme?.() || "light",
    onDecide: (approved, scope) => {
      if (approved && approval.kind === 'agent-role-change') {
        // The compact toast cannot show the full role diff. Open the review
        // surface instead of granting a hidden persistent settings change.
        const window = desktopMain.getDesktopMainWindow?.();
        if (window && !window.isDestroyed()) {
          if (window.isMinimized()) window.restore();
          window.show(); window.focus();
          window.webContents.send('desktop:task-requested', { taskId: event.taskId || desktopMain.harnessTaskRuntime.getActiveRun(event.runId)?.taskId });
        }
        return;
      }
      const accepted = desktopMain.harnessTaskRuntime.respondApproval(event.runId, approval.id, {
        approved,
        scope,
      });
      if (!accepted) return;
      const window = desktopMain.getDesktopMainWindow?.();
      if (window && !window.isDestroyed()) {
        window.webContents.send("harness:event", {
          type: "approval.resolved",
          runId: event.runId,
          taskId: event.taskId,
          approved,
          approval: { id: approval.id },
        });
      }
    },
  });
});
kernel.events.on('approval.resolved', event => {
  if (event.approval?.id && event.approval.id === approvalToastApprovalId()) closeApprovalToast();
});
desktopMain.harnessTaskRuntime.setTaskStarter(async (request, context = {}) => {
  const budget = planAgentBudget(request || {});
  const preparedRequest = await prepareHarnessRunRequest(null, request);
  return runWithAgentBudget(budget, {}, () =>
    desktopMain.startHarnessTask(preparedRequest, context),
  );
});
const coreServer = createHarnessCoreServer({ kernel });
const localControlReady = app.whenReady().then(async () => createDesktopLocalControl({
  fileAccessSettings: await desktopMain.fileAccessSettingsReady,
  dataDirectory: app.getPath("userData"), taskRuntime: desktopMain.harnessTaskRuntime,
  startHarnessTask: desktopMain.startHarnessTask, listProviders: desktopMain.listDesktopProviders,
  listWorkspaces: desktopMain.listDesktopWorkspaces,
  capabilityRegistry: kernel.capabilitiesRegistry, execPath: process.execPath,
  bridgePath: desktopControlBridgePath({ isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath, appPath: app.getAppPath() }),
  onEvent: (payload) => {
    externalActivity.observe(payload);
    if (payload.run) desktopBackground.refresh();
    const window = desktopMain.getDesktopMainWindow?.();
    if (window && !window.isDestroyed()) window.webContents.send("control:event", payload);
  },
}));
// Keep startup failures observable through the settings IPC without producing
// an unhandled rejection before the user opens the panel.
localControlReady.catch(() => undefined);
handleTrustedIpc(ipcMain, "control:request", async (_event, request) => (await localControlReady).request(request));

handleTrustedIpc(ipcMain, "core:status", () => ({
  running: Boolean(coreServer.url),
  url: coreServer.url,
  capabilities: kernel.capabilities(),
  capabilitySummary: kernel.capabilitiesRegistry.summary(),
}));
handleTrustedIpc(ipcMain, "core:capabilities", async (_event, request = {}) => {
  const workspacePath = String(request?.workspacePath || "").trim();
  const policy = await loadExtensionPolicy(extensionPolicyOptions(workspacePath));
  const capabilities = kernel.capabilitiesRegistry.list({
    kind: request?.kind || "",
    source: request?.source || "",
    scopeId: request?.scopeId || "",
  }).map((capability) => ({
    ...capability,
    availability: capabilityAvailability(capability, policy),
  }));
  return {
    capabilities,
    summary: kernel.capabilitiesRegistry.summary(),
    policy,
  };
});
handleTrustedIpc(ipcMain, "core:agents", () => ({ agents: kernel.agents.list() }));
handleTrustedIpc(ipcMain, "core:plugins", () => ({ plugins: kernel.plugins.list() }));
handleTrustedIpc(ipcMain, "core:extension-policy", async (_event, request = {}) => {
  const workspacePath = String(request?.workspacePath || "").trim();
  return loadExtensionPolicy(extensionPolicyOptions(workspacePath));
});
handleTrustedIpc(ipcMain, "core:set-extension-policy", async (_event, request = {}) => {
  await setExtensionSourceEnabled({
    userDataDirectory: app.getPath("userData"),
    source: request?.source,
    enabled: request?.enabled,
  });
  const workspacePath = String(request?.workspacePath || "").trim();
  return loadExtensionPolicy(extensionPolicyOptions(workspacePath));
});
handleTrustedIpc(ipcMain, "core:skills", async (_event, request = {}) => {
  const workspacePath = String(request?.workspacePath || "").trim();
  const policy = await loadExtensionPolicy(extensionPolicyOptions(workspacePath));
  const userSkillsDirectory = join(app.getPath("userData"), "skills");
  const projectSkillsDirectory = workspacePath
    ? join(workspacePath, ".aporiax", "skills")
    : null;
  const skills = await kernel.skills.discover({
    workspacePath,
    userSkillsDirectory,
  });
  const scopeId = `skills:${workspacePath || "global"}`;
  kernel.capabilitiesRegistry.unregisterScope(scopeId);
  if (extensionSourceEnabled(policy, "skill")) {
    for (const skill of skills) {
      kernel.capabilitiesRegistry.upsert({
        kind: "skill",
        source: "skill",
        name: skill.name,
        title: skill.title || skill.name,
        description: skill.description || "",
        risk: "none",
        scopeId,
        tags: [skill.source || "skill", skill.auto ? "auto" : "manual"],
        metadata: {
          auto: Boolean(skill.auto),
          tools: [...(skill.tools || [])],
        },
      });
    }
  }
  return {
    skills,
    diagnostics: skills.diagnostics || [],
    enabled: extensionSourceEnabled(policy, "skill"),
    policy,
    userSkillsDirectory,
    projectSkillsDirectory,
    manualInvocation: "@skill:name or /skill:name",
  };
});
handleTrustedIpc(ipcMain, "core:mcp", async (_event, request = {}) => {
  const workspacePath = String(request?.workspacePath || "").trim();
  const policy = await loadExtensionPolicy(extensionPolicyOptions(workspacePath));
  const configuration = await loadMcpConfiguration(
    mcpConfigurationOptions(workspacePath),
  );
  return {
    servers: extensionSourceEnabled(policy, "mcp")
      ? configuration.servers.map(publicMcpServerSummary)
      : [],
    allServers: configuration.allServers.map(publicMcpServerSummary),
    enabled: extensionSourceEnabled(policy, "mcp"),
    policy,
    errors: configuration.errors,
    userConfigPath: configuration.userConfigPath,
    projectConfigPath: configuration.projectConfigPath,
    projectSelection: configuration.projectSelection,
  };
});
handleTrustedIpc(ipcMain, "core:library", async (_event, request = {}) =>
  extensionLibrarySnapshot({
    userDataDirectory: app.getPath("userData"),
    workspacePath: String(request?.workspacePath || "").trim(),
  }),
);
handleTrustedIpc(ipcMain, "core:library:install-skill", async (_event, request = {}) =>
  installCatalogSkill({
    userDataDirectory: app.getPath("userData"),
    catalogId: request?.catalogId,
  }),
);
handleTrustedIpc(ipcMain, "core:library:import-skill", async () => {
  const selection = await dialog.showOpenDialog({
    title: "Import AporiaX Skill folder",
    properties: ["openDirectory"],
  });
  if (selection.canceled || !selection.filePaths[0]) return { canceled: true };
  return importUserSkill({
    userDataDirectory: app.getPath("userData"),
    sourceDirectory: selection.filePaths[0],
  });
});
handleTrustedIpc(ipcMain, "core:library:rollback-skill", async (_event, request = {}) => rollbackUserSkill({ userDataDirectory: app.getPath("userData"), name: request.name }));
handleTrustedIpc(ipcMain, "core:library:toggle-mcp", async (_event, request = {}) => setMcpServerEnabled({ userDataDirectory: app.getPath("userData"), id: request.id, enabled: request.enabled }));
handleTrustedIpc(ipcMain, "core:library:probe-mcp", async (_event, request = {}) => probeMcpServer({ userDataDirectory: app.getPath("userData"), id: request.id }));
handleTrustedIpc(ipcMain, "core:library:remove-skill", async (_event, request = {}) =>
  removeUserSkill({
    userDataDirectory: app.getPath("userData"),
    name: request?.name,
  }),
);
handleTrustedIpc(ipcMain, "core:library:save-mcp", async (_event, request = {}) =>
  saveMcpServer({
    userDataDirectory: app.getPath("userData"),
    server: request?.server,
    createOnly: request?.createOnly === true,
  }),
);
handleTrustedIpc(ipcMain, "core:library:import-mcp", async () => {
  const selection = await dialog.showOpenDialog({
    title: "Import MCP configuration",
    properties: ["openFile"],
    filters: [{ name: "JSON configuration", extensions: ["json"] }],
  });
  if (selection.canceled || !selection.filePaths[0]) return { canceled: true };
  return importMcpConfiguration({
    userDataDirectory: app.getPath("userData"),
    sourcePath: selection.filePaths[0],
  });
});
handleTrustedIpc(ipcMain, "core:library:remove-mcp", async (_event, request = {}) =>
  removeMcpServer({
    userDataDirectory: app.getPath("userData"),
    id: request?.id,
  }),
);
handleTrustedIpc(ipcMain, "core:sessions", () => ({ sessions: kernel.sessions.list() }));
handleTrustedIpc(ipcMain, "core:events", (_event, request = {}) => ({
  events: kernel.events.history(request),
}));
handleTrustedIpc(ipcMain, "core:tasks", () => desktopMain.harnessTaskRuntime.snapshot());
handleTrustedIpc(ipcMain, "core:agent-budget", (_event, request = {}) => ({
  budget: planAgentBudget(request),
}));
handleTrustedIpc(ipcMain, "desktop:background-status", () => desktopBackground.snapshot());

app.whenReady().then(() => coreServer.listen()).catch(() => undefined);
app.on("before-quit", () => {
  coreServer.close().catch(() => undefined);
  localControlReady.then(control => control.shutdown()).catch(() => undefined);
});

export {
  kernel as harnessKernel,
  coreServer as harnessCoreServer,
  desktopBackground,
};
