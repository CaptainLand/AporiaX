import { projectCloudProvider } from "../shared/cloud-availability.js";
import { ProviderProtocolFields } from "./settings/ProviderProtocolFields.jsx";
import { PersonalChatGPTPanel } from './settings/PersonalChatGPTPanel.jsx';
import './settings/personal-chatgpt.css';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ScrollFadeSurface } from './components/ScrollFadeSurface.jsx';
import { ProjectUnderstandingPanel } from "./understanding/ProjectUnderstandingPanel.jsx";
import { TaskKnowledgeControls } from "./understanding/TaskKnowledgeControls.jsx";
import { AppUpdateControls, AppUpdateToast, AppUpdateSidebar, updateToastKey } from "./settings/AppUpdateControls.jsx";
import { buildAnchorRestoreNotice } from "../electron/anchor-restore-notice.js";
import { taskApprovalMode } from "./state/approval-mode.js";
import { currentStoppedRun, dismissStoppedRunNotice, hasTaskReply, isStoppedRunNotice } from './state/task-outcome-view.js';
import { preserveDeliveredReply } from '../shared/reply-delivery.js';
import { taskExecutionMode } from "./state/execution-mode.js";
import { reasoningState } from './models/reasoning-state.js';
import { providerModelsById, buildProviderModels } from "./state/provider-models.js";
import { taskModelChanged } from "../shared/task-model-selection.js";
import { adoptPendingSteering, queueUnconsumedGuidance } from "./state/steering-messages.js";
import { formatRecoverableNotice, mergeRecoverableRunsWithSummary } from "./state/recoverable-runs.js";
import { projectMessagesForHarnessIpc } from "./state/harness-ipc-messages.js";
import { ModelVisionSettings } from "./settings/ModelVisionSettings.jsx";
import { createRoot } from "react-dom/client";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { diffLines } from "diff";
import {
  AlertTriangle,
  ArrowUp,
  ArrowRight,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Ellipsis,
  Eye,
  FileCode2,
  FileText,
  Files,
  Folder,
  FolderOpen,
  HardDrive,
  History,
  ImagePlus,
  Info,
  KeyRound,
  Languages,
  Link2,
  LoaderCircle,
  LockKeyhole,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  PanelRightClose,
  Palette,
  Pause,
  Play,
  Plus,
  Puzzle,
  RotateCcw,
  Search,
  Settings2,
  ShieldCheck,
  Square,
  SquarePen,
  Store,
  Moon,
  Sun,
  Trash2,
  Undo2,
  Users,
  X,
  Zap,
} from "lucide-react";
import {
  ApprovalCard,
  DiffReviewPanel,
  FileExplorerPanel,
  UserAttachments,
} from "./agent-components";
import {
  buildWitnessRouteBlocks,
  closeRunningRouteEntries,
  collectTaskRouteRuns,
  enrichRouteEntries,
  getRouteToolMeta,
  summarizeRoutePrompt,
  updateRunAssistant,
} from "./p0-model";
import WelcomeOverlay from "./welcome/WelcomeOverlay.jsx";
import { FORCE_WELCOME_EACH_LAUNCH } from "./welcome/welcome-flags.js";
import {
  I18nProvider,
  LanguageSwitch,
  useI18n,
} from "./i18n";
import {
  Composer,
  isImageAttachment,
} from "./composer/Composer.jsx";
import { Conversation, LONG_CONVERSATION_MESSAGES, RouteView } from "./conversation/ConversationViews.jsx";
import { captureThreadPosition, restoreThreadPosition } from "./conversation/thread-scroll.js";
import { ConversationSelectionMenu } from "./conversation/ConversationSelectionMenu.jsx";
import { WorkbenchLayout } from "./workbench/WorkbenchLayout.jsx";
import { WorkspaceFilePreview } from "./workbench/WorkspaceFilePreview.jsx";
import { CollapsedDropRail } from "./workbench/CollapsedDropRail.jsx";
import { WorkbenchContext, useWorkbench } from "./workbench/use-workbench.js";
import { SettingsPanel } from "./settings/SettingsPanel.jsx";
import { PermissionsSettings } from "./settings/PermissionsSettings.jsx";
import { NewTaskPermissions } from "./settings/NewTaskPermissions.jsx";
import { useTaskApprovalChoice } from "./settings/ApproveAllWarning.jsx";
import { CommunityMarketSettings } from "./settings/CommunityMarketSettings.jsx";
import { CreativePluginsSettings } from "./settings/CreativePluginsSettings.jsx";
import { ExtensionsSettings } from "./settings/ExtensionsSettings.jsx";
import { ProfessionalRolesSettings } from './settings/ProfessionalRolesSettings.jsx';
import { LocalAccountPanel } from "./account/LocalAccountPanel.jsx";
import { AccountSettings } from './settings/AccountSettings.jsx';
import { PersonalizationSettings } from './settings/PersonalizationSettings.jsx';
import './settings/dark-settings.css';
import { useAppearance } from './appearance/useAppearance.js';
import { ExternalControlPanel } from "./control/ExternalControlPanel.jsx";
import { AccountProvider, useAccount } from "./account/AccountContext.jsx";
import { ModelSetupActions } from "./models/ModelSetupActions.jsx";
import { TutorialLink } from "./help/TutorialLink.jsx";
import { IconButton, Switch } from "./components/Controls.jsx";
import {
  resolveDesktopPetModel,
  getAvailableModels,
  getDefaultTaskConfig,
  getModel,
} from "./models/model-catalog.js";
import {
  DEFAULT_BUILDER_LIMIT,
  normalizeBuilderCount,
} from "../electron/harness/builder-count.js";
import {
  replaceAssistantForRetry,
  serializeDesktopTaskPreview,
  serializeTaskCache,
  updateTaskMessageById,
} from "./state/task-store-core.js";
import { createTaskCheckpointWriter } from "./state/task-checkpoint-writer.js";
import { recentPetTaskSummaries } from "../shared/desktop-pet-task-context.js";
import { createDesktopPetDialogueIndex } from "./state/desktop-pet-dialogue-index.js";
import {
  executeTaskRetry,
  hasRendererTaskRun,
  taskContinuationRequest,
} from "./state/run-retry-core.js";
import { useTaskStore } from "./state/useTaskStore.js";
import { useHarnessEvents } from "./hooks/useHarnessEvents.js";
import { AUTO_RETRY_KEY, AUTO_RETRY_MAX, autoRetryDelay, canResumeAutomatically, createAutoRetryQueue, normalizeAutoRetry } from "./state/automatic-retry.js";
import { CREATIVE_PLUGINS, CREATIVE_PLUGINS_KEY, isCreativePluginEnabled, normalizeCreativePlugins } from "./state/creative-plugins.js";
import "./styles.css";
import "./settings/provider-workbench.css";
import "./settings/general-workbench.css";
import "./settings/settings-finishing.css";
import "./motion.css";

const AgentOffice = React.lazy(() => import('./office/AgentOffice.jsx'));

const STORAGE_KEY = "aporiax.tasks.v1";
const DESKTOP_TASK_PREVIEW_KEY = "aporiax.desktop-task-preview.v1";
const SIDEBAR_COLLAPSED_KEY = "aporiax.sidebar-collapsed.v1";
const SESSION_UI_KEY = "aporiax.session-ui.v1";
const SETTINGS_PANEL_WIDTH_KEY = "aporiax.settings-panel-width.v1";
// Keep the legacy panel implementation, but do not expose it in the UI.
const TASK_SETTINGS_SIDEBAR_ENABLED = false;
const FILES_PANEL_WIDTH_KEY = "aporiax.files-panel-width.v1";
const THEME_STORAGE_KEY = "aporiax.theme.v2";
const WORKSPACE_ANCHOR_VISIBLE_KEY = "aporiax.workspace-anchor-visible.v1";
const SESSION_VIEWS = new Set([
  "dialogue",
  "route",
  "workspace",
  "understanding",
  "office",
]);
const DEFAULT_SETTINGS_PANEL_WIDTH = 320;
const DEFAULT_FILES_PANEL_WIDTH = 520;
const APP_ICON_LIGHT_URL = `${import.meta.env.BASE_URL}aporiax-icon.png`;
const APP_ICON_DARK_URL = `${import.meta.env.BASE_URL}aporiax-icon-dark.png`;

function AppGlyph() {
  return (
    <>
      <img
        className="theme-icon-light"
        src={APP_ICON_LIGHT_URL}
        alt=""
        aria-hidden="true"
      />
      <img
        className="theme-icon-dark"
        src={APP_ICON_DARK_URL}
        alt=""
        aria-hidden="true"
      />
      <span className="app-glyph-themed" aria-hidden="true" />
    </>
  );
}

function mergeRecoverableRuns(tasks, records, tr) {
  if (!Array.isArray(records) || records.length === 0) return tasks;
  const byTask = new Map();
  for (const record of records) {
    if (!record?.taskId || !record?.assistantId) continue;
    const bucket = byTask.get(record.taskId) || [];
    bucket.push(record);
    byTask.set(record.taskId, bucket);
  }
  return tasks.map((task) => {
    const recoverable = byTask.get(task.id) || [];
    if (!recoverable.length) return task;
    let messages = [...task.messages];
    for (const record of recoverable) {
      const recovery = {
        runId: record.runId,
        startedAt: record.startedAt || null,
        workspacePath: record.workspacePath || task.workspacePath,
      };
      const existingIndex = messages.findIndex(
        (message) => message.id === record.assistantId,
      );
      const recoveryContent = tr(
        "AporiaX 上次退出时这项任务仍在执行。运行日志和工作区修改已保留，可以从当前检查点恢复。",
        "This task was still running when AporiaX last closed. Its run journal and workspace changes were preserved, so it can resume from the current checkpoint.",
      );
      if (existingIndex >= 0) {
        messages[existingIndex] = {
          ...messages[existingIndex],
          status: ["failed", "partial", "blocked", "needs_input"].includes(record.status) ? record.status : "interrupted",
          error: record.status === "failed" || Boolean(messages[existingIndex].error),
          content: messages[existingIndex].content || recoveryContent,
          prompt: messages[existingIndex].prompt || record.prompt,
          sourceUserId:
            messages[existingIndex].sourceUserId || record.sourceUserId,
          recoverable: recovery,
          clarifications: record.clarifications?.length ? record.clarifications : messages[existingIndex].clarifications,
        };
        continue;
      }
      messages.push({
        id: record.assistantId,
        role: "assistant",
        status: ["failed", "partial", "blocked", "needs_input"].includes(record.status) ? record.status : "interrupted",
        error: record.status === "failed",
        content: recoveryContent,
        prompt: record.prompt || "",
        sourceUserId: record.sourceUserId || "",
        route: [],
        steps: [],
        changes: [],
        recoverable: recovery,
        clarifications: record.clarifications || [],
        createdAt: record.startedAt || new Date().toISOString(),
      });
    }
    return { ...task, messages };
  });
}

function migrateLegacyLocalStorage() {
  const migrations = [
    ["deepagent.tasks.v1", STORAGE_KEY],
    ["deepagent.sidebar-collapsed.v1", SIDEBAR_COLLAPSED_KEY],
    ["deepagent.settings-panel-width.v1", SETTINGS_PANEL_WIDTH_KEY],
    ["deepagent.files-panel-width.v1", FILES_PANEL_WIDTH_KEY],
  ];
  for (const [legacyKey, currentKey] of migrations) {
    if (
      localStorage.getItem(currentKey) === null &&
      localStorage.getItem(legacyKey) !== null
    ) {
      localStorage.setItem(currentKey, localStorage.getItem(legacyKey));
    }
  }
}

migrateLegacyLocalStorage();

function readSavedTheme() {
  return localStorage.getItem(THEME_STORAGE_KEY) === "dark"
    ? "dark"
    : "light";
}

function readPanelWidth(storageKey, fallback, minimum, maximum) {
  const saved = Number(localStorage.getItem(storageKey));
  if (!Number.isFinite(saved)) return fallback;
  return Math.min(maximum, Math.max(minimum, saved));
}

function readSessionUi() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SESSION_UI_KEY) || "null");
    if (!parsed || typeof parsed !== "object") return null;
    return {
      welcomeDismissed: parsed.welcomeDismissed === true,
      taskId: typeof parsed.taskId === "string" ? parsed.taskId : "",
      view: SESSION_VIEWS.has(parsed.view) ? parsed.view : "dialogue",
      workspaceFocusPath:
        typeof parsed.workspaceFocusPath === "string"
          ? parsed.workspaceFocusPath
          : "",
      scrollTop: Math.max(0, Number(parsed.scrollTop) || 0),
      stickToBottom: parsed.stickToBottom === true,
      scrollAnchor: typeof parsed.scrollAnchor?.id === "string" && Number.isFinite(parsed.scrollAnchor.offset)
        ? { id: parsed.scrollAnchor.id, offset: parsed.scrollAnchor.offset } : null,
    };
  } catch {
    return null;
  }
}

function writeSessionUi(patch) {
  if (!patch || typeof patch !== "object") return;
  try {
    const current = readSessionUi() || {
      welcomeDismissed: false,
      taskId: "",
      view: "dialogue",
      workspaceFocusPath: "",
      scrollTop: 0,
      stickToBottom: true,
    };
    localStorage.setItem(
      SESSION_UI_KEY,
      JSON.stringify({ ...current, ...patch }),
    );
  } catch {
    // Session restoration is best-effort.
  }
}

function chooseRestoredTaskId(tasks, preferredId) {
  const records = Array.isArray(tasks) ? tasks : [];
  if (preferredId && records.some((task) => task.id === preferredId)) {
    return preferredId;
  }
  return records[0]?.id || null;
}

function readSavedTasks(key = STORAGE_KEY) {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || "[]");
    return normalizeTaskProjects(Array.isArray(saved) ? saved : []);
  } catch {
    return [];
  }
}

function readStartupTasks() {
  return readSavedTasks(window.desktop?.tasks?.patch && localStorage.getItem(DESKTOP_TASK_PREVIEW_KEY) !== null
    ? DESKTOP_TASK_PREVIEW_KEY : STORAGE_KEY);
}

function cacheTasksLocally(tasks) {
  try {
    const snapshot = serializeTaskCache(tasks, {
      maxTasks: Number.MAX_SAFE_INTEGER,
    });
    localStorage.setItem(STORAGE_KEY, snapshot.json);
  } catch {
    try {
      const fallback = serializeTaskCache(tasks, {
        maxBytes: 0,
        maxTasks: 20,
      });
      localStorage.setItem(STORAGE_KEY, fallback.json);
    } catch {
      // Desktop persistence remains authoritative when browser quota is full.
    }
  }
}

function getFolderName(folderPath) {
  if (!folderPath) return "";
  const parts = folderPath.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts.at(-1) || folderPath;
}

function normalizeWorkspacePath(folderPath) {
  return String(folderPath || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
}

function projectIdForWorkspace(workspacePath) {
  const normalized = normalizeWorkspacePath(workspacePath);
  return normalized ? `workspace:${normalized}` : "workspace:unbound";
}

function normalizeTaskProjects(tasks) {
  return (tasks || []).map((task) => task.workspaceName && task.projectId ? task : ({
    ...task,
    workspaceName:
      task.workspaceName ||
      getFolderName(task.workspacePath) ||
      "No workspace",
    projectId:
      task.projectId || projectIdForWorkspace(task.workspacePath),
  }));
}

function buildWorkspaceProjects(tasks) {
  const projects = new Map();
  for (const task of tasks || []) {
    const projectId = task.projectId || projectIdForWorkspace(task.workspacePath);
    const current = projects.get(projectId) || {
      id: projectId,
      name:
        task.workspaceName ||
        getFolderName(task.workspacePath) ||
        "No workspace",
      path: task.workspacePath || null,
      tasks: [],
    };
    current.tasks.push(task);
    projects.set(projectId, current);
  }
  return [...projects.values()];
}

function AppTitlebar({ onOpenSettings, onOpenControl }) {
  const { tr } = useI18n();
  return (
    <header className="titlebar">
      <button
        className="titlebar-brand"
        type="button"
        onClick={onOpenSettings}
        aria-label={tr("打开 AporiaX 设置", "Open AporiaX settings")}
        title={tr("打开设置", "Open settings")}
      >
        <span className="brand-mark">
          <AppGlyph />
        </span>
        <span>AporiaX</span>
      </button>
      <button className="titlebar-control-entry" type="button" onClick={onOpenControl}>
        <Link2 size={14} />
        {tr("外部连接", "External connections")}
      </button>
      <div className="titlebar-drag" />
    </header>
  );
}

// Stable handlers still dispatch to the latest render (no stale task closures).
function memoPanel(Panel) {
  const Memo = React.memo(Panel);
  return function StablePanel(props) {
    const latest = useRef(props);
    const callbacks = useRef({});
    latest.current = props;
    const values = { ...props };
    for (const [key,value] of Object.entries(props)) if (typeof value === "function")
      values[key] = callbacks.current[key] ||= (...args) => latest.current[key]?.(...args);
    return <Memo {...values} />;
  };
}
function useAnimatedClose(onClose, duration = 135) {
  const [closing, setClosing] = useState(false);
  const timerRef = useRef(0);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => () => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
  }, []);
  const requestClose = () => {
    if (closing) return;
    if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
      closeRef.current?.();
      return;
    }
    setClosing(true);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = 0;
      closeRef.current?.();
    }, duration);
  };
  return [closing, requestClose];
}
const StableSidebar = memoPanel(Sidebar);
const StableComposer = memoPanel(Composer);

function useTaskMetadata(task) {
  const ref = useRef();
  const { messages, ...metadata } = task;
  const previous = ref.current;
  if (!previous || Object.keys(metadata).length !== Object.keys(previous).length ||
      Object.keys(metadata).some(k => metadata[k] !== previous[k])) ref.current = metadata;
  return ref.current;
}

function Sidebar({
  tasks,
  activeTaskId,
  onSelectTask,
  onNewTask,
  onRenameTask,
  onDeleteTask,
  onToggleKnowledge,
  onNotice,
  runningTaskIds,
  searchOpen,
  onToggleSearch,
  onOpenAccountSettings,
  collapsed = false,
}) {
  const { tr } = useI18n();
  const [query, setQuery] = useState("");
  const [contextMenu, setContextMenu] = useState(null);
  const [renameTask, setRenameTask] = useState(null);
  const [deleteTask, setDeleteTask] = useState(null);
  const [collapsedProjects, setCollapsedProjects] = useState(
    () => new Set(),
  );
  const searchRef = useRef(null);
  const contextMenuRef = useRef(null);
  const taskListRef = useRef(null);
  const filteredTasks = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return tasks;
    return tasks.filter((task) =>
      `${task.title} ${task.workspaceName}`.toLowerCase().includes(keyword),
    );
  }, [query, tasks]);
  const projects = useMemo(
    () => buildWorkspaceProjects(filteredTasks),
    [filteredTasks],
  );

  useEffect(() => {
    if (searchOpen) searchRef.current?.focus();
    if (!searchOpen) setQuery("");
  }, [searchOpen]);

  useEffect(() => {
    if (!contextMenu) return undefined;
    const closeMenu = (event) => {
      if (!contextMenuRef.current?.contains(event.target)) {
        setContextMenu(null);
      }
    };
    const closeOnEscape = (event) => {
      if (event.key === "Escape") setContextMenu(null);
    };
    window.addEventListener("pointerdown", closeMenu);
    window.addEventListener("keydown", closeOnEscape);
    window.addEventListener("resize", closeMenu);
    return () => {
      window.removeEventListener("pointerdown", closeMenu);
      window.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener("resize", closeMenu);
    };
  }, [contextMenu]);

  const contextTask = tasks.find(
    (task) => task.id === contextMenu?.taskId,
  );

  const copyTaskWorkspace = async (task) => {
    if (!task?.workspacePath) return;
    try {
      await navigator.clipboard.writeText(task.workspacePath);
      onNotice(tr("工作目录路径已复制", "Workspace path copied"));
    } catch {
      onNotice(
        tr(
          "无法复制工作目录路径",
          "Unable to copy the workspace path",
        ),
      );
    }
    setContextMenu(null);
  };

  const openTaskWorkspace = async (task) => {
    if (!task?.workspacePath || !window.desktop?.openWorkspace) return;
    try {
      await window.desktop.openWorkspace(task.workspacePath);
    } catch {
      onNotice(
        tr("无法打开工作目录", "Unable to open the workspace"),
      );
    }
    setContextMenu(null);
  };

  return (
    <aside className="sidebar" data-collapsed={collapsed ? "true" : undefined} aria-hidden={collapsed || undefined}>
      <div className="sidebar-top">
        <div className="sidebar-heading">
          <span>{tr("项目", "Projects")}</span>
          <IconButton label={tr("搜索项目或任务", "Search projects or tasks")} onClick={onToggleSearch}>
            <Search size={16} />
          </IconButton>
        </div>

        <button className="new-task-button" onClick={() => onNewTask()}>
          <SquarePen size={17} />
          <span>{tr("新建任务", "New task")}</span>
          <span className="new-task-shortcut">Ctrl N</span>
        </button>

        {searchOpen && (
          <div className="sidebar-search">
            <Search size={15} />
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={tr("搜索项目或任务", "Search projects or tasks")}
              aria-label={tr("搜索项目或任务", "Search projects or tasks")}
            />
            {query && (
              <button aria-label={tr("清空搜索", "Clear search")} onClick={() => setQuery("")}>
                <X size={14} />
              </button>
            )}
          </div>
        )}
      </div>

      <ScrollFadeSurface scrollRef={taskListRef} className="task-list-surface">
      <div className="task-list" ref={taskListRef}>
        {projects.length ? (
          projects.map((project) => {
            const collapsed = collapsedProjects.has(project.id) && !query;
            return (
              <section className="sidebar-project" key={project.id}>
                <div className="sidebar-project-row">
                  <button
                    className="sidebar-project-toggle"
                    type="button"
                    aria-expanded={!collapsed}
                    onClick={() =>
                      setCollapsedProjects((current) => {
                        const next = new Set(current);
                        if (next.has(project.id)) next.delete(project.id);
                        else next.add(project.id);
                        return next;
                      })
                    }
                    title={project.path || project.name}
                  >
                    {collapsed ? (
                      <Folder size={14} aria-hidden="true" />
                    ) : (
                      <FolderOpen size={14} aria-hidden="true" />
                    )}
                    <span>
                      {project.path
                        ? project.name
                        : tr("无工作区", "No workspace")}
                    </span>
                  </button>
                  <button
                    className="sidebar-project-add"
                    type="button"
                    aria-label={tr(
                      "在 {name} 中新建任务",
                      "New task in {name}",
                      { name: project.name },
                    )}
                    title={tr("在此项目中新建任务", "New task in this project")}
                    onClick={() => onNewTask(project.id)}
                  >
                    <Plus size={14} />
                  </button>
                </div>
                {!collapsed && (
                  <div className="sidebar-project-tasks">
                    {project.tasks.map((task) => (
                      <button
                        key={task.id}
                        className={`task-item ${task.id === activeTaskId ? "active" : ""}`}
                        title={task.title}
                        aria-current={task.id === activeTaskId ? "page" : undefined}
                        onClick={() => {
                          setContextMenu(null);
                          onSelectTask(task.id);
                        }}
                        onContextMenu={(event) => {
                          event.preventDefault();
                          onSelectTask(task.id);
                          setContextMenu({
                            taskId: task.id,
                            x: Math.min(
                              event.clientX,
                              Math.max(10, window.innerWidth - 218),
                            ),
                            y: Math.min(
                              event.clientY,
                              Math.max(10, window.innerHeight - 230),
                            ),
                          });
                        }}
                      >
                        <span className="task-item-copy">
                          <span className="task-item-title">{task.title}</span>
                        </span>
                        {runningTaskIds.has(task.id) && (
                          <LoaderCircle className="spin task-running" size={13} />
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </section>
            );
          })
        ) : (
          <div className="sidebar-empty">
            {tasks.length
              ? tr("没有匹配的任务", "No matching tasks")
              : tr("暂无任务", "No tasks yet")}
          </div>
        )}
      </div>
      </ScrollFadeSurface>
      <AppUpdateSidebar />
      <LocalAccountPanel onOpenAccountSettings={onOpenAccountSettings} />
      {contextTask && contextMenu && (
        <div
          ref={contextMenuRef}
          className="sidebar-task-context-menu"
          role="menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
        >
          <span className="sidebar-context-title" title={contextTask.title}>
            {contextTask.title}
          </span>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setRenameTask(contextTask);
              setContextMenu(null);
            }}
          >
            <SquarePen size={15} />
            {tr("重命名任务", "Rename task")}
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!contextTask.workspacePath}
            onClick={() => void copyTaskWorkspace(contextTask)}
          >
            <Copy size={15} />
            {tr("复制工作目录路径", "Copy workspace path")}
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!contextTask.workspacePath}
            onClick={() => void openTaskWorkspace(contextTask)}
          >
            <FolderOpen size={15} />
            {tr("在资源管理器中打开", "Open in File Explorer")}
          </button>
          <div className="sidebar-context-divider" />
          {onToggleKnowledge && <button type="button" role="menuitem" disabled={!contextTask.workspacePath} onClick={() => { onToggleKnowledge(contextTask.id); setContextMenu(null); }}>
            <Brain size={15} />{contextTask.knowledgeEnabled ? tr("关闭项目知识", "Disable project knowledge") : tr("开启项目知识", "Enable project knowledge")}
          </button>}
          <button
            className="danger"
            type="button"
            role="menuitem"
            disabled={runningTaskIds.has(contextTask.id)}
            onClick={() => {
              setDeleteTask(contextTask);
              setContextMenu(null);
            }}
          >
            <Trash2 size={15} />
            {runningTaskIds.has(contextTask.id)
              ? tr("运行中，无法删除", "Running; cannot delete")
              : tr("删除任务", "Delete task")}
          </button>
        </div>
      )}
      {renameTask && (
        <RenameTaskModal
          task={renameTask}
          onClose={() => setRenameTask(null)}
          onRename={(title) => {
            onRenameTask(renameTask.id, title);
            setRenameTask(null);
          }}
        />
      )}
      {deleteTask && (
        <DeleteTaskModal
          task={deleteTask}
          onClose={() => setDeleteTask(null)}
          onDelete={() => {
            onDeleteTask(deleteTask.id);
            setDeleteTask(null);
          }}
        />
      )}
    </aside>
  );
}

function NewTaskModal({
  providers,
  showProjectKnowledge,
  projects = [],
  initialProjectId = "",
  onClose,
  onCreate,
  onNotice,
}) {
  const { tr } = useI18n();
  const initialProject = projects.find(
    (project) => project.id === initialProjectId && project.path,
  );
  const [projectId, setProjectId] = useState(initialProject?.id || "");
  const [workspacePath, setWorkspacePath] = useState(
    initialProject?.path || "",
  );
  const [workspaceName, setWorkspaceName] = useState(
    initialProject?.name || "",
  );
  const [title, setTitle] = useState("");
  const [config, setConfig] = useState(() =>
    getDefaultTaskConfig(providers),
  );
  const approvalMode = taskApprovalMode(config);
  const { selectApproval, warning: approvalWarning } = useTaskApprovalChoice(
    { id: "new-task-draft", executionMode: config.executionMode },
    approvalMode,
    patch => setConfig(current => ({ ...current, ...patch })),
  );
  const [selectingFolder, setSelectingFolder] = useState(false);
  const [knowledge, setKnowledge] = useState({ knowledgeEnabled: false, knowledgeProjectId: "" });
  useEffect(() => { setKnowledge({ knowledgeEnabled: false, knowledgeProjectId: "" }); }, [workspacePath]);
  const titleRef = useRef(null);
  const hasModels = getAvailableModels(providers).length > 0;
  const [closing, requestClose] = useAnimatedClose(onClose);

  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === "Escape" && !approvalWarning && !event.defaultPrevented) requestClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, approvalWarning, closing]);

  const selectWorkspace = async () => {
    setSelectingFolder(true);
    try {
      if (window.desktop?.selectDirectory) {
        const result = await window.desktop.selectDirectory();
        const selectedPath =
          typeof result === "string" ? result : result?.path;
        if (selectedPath) {
          setProjectId("");
          setWorkspacePath(selectedPath);
          setWorkspaceName(result?.name || getFolderName(selectedPath));
          setTimeout(() => titleRef.current?.focus(), 0);
        }
        return;
      }

      if (window.showDirectoryPicker) {
        const handle = await window.showDirectoryPicker();
        setProjectId("");
        setWorkspacePath(handle.name);
        setWorkspaceName(handle.name);
        setTimeout(() => titleRef.current?.focus(), 0);
        return;
      }

      onNotice(tr("请在 Electron 桌面端选择工作目录。", "Choose a workspace in the Electron desktop app."));
    } catch (error) {
      if (error?.name !== "AbortError") {
        onNotice(tr("无法读取所选目录，请重试。", "Unable to read that folder. Try again."));
      }
    } finally {
      setSelectingFolder(false);
    }
  };

  const submit = (event) => {
    event.preventDefault();
    const trimmedTitle = title.trim();
    if ((!workspacePath && !trimmedTitle) || !hasModels || approvalWarning) return;
    onCreate({
      ...config,
      approvalMode,
      ...knowledge,
      title:
        trimmedTitle ||
        (workspaceName
          ? tr("{name} 中的新任务", "New task in {name}", { name: workspaceName })
          : tr("新任务", "New task")),
      workspacePath: workspacePath || null,
      workspaceName: workspaceName || tr("无工作区", "No workspace"),
      projectId:
        projectId || projectIdForWorkspace(workspacePath),
      permission: workspacePath ? config.permission : "read-only",
    });
  };

  return (
    <div
      className="modal-backdrop"
      data-closing={closing ? "true" : undefined}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <form className="new-task-modal" onSubmit={submit}>
        <div className="modal-header">
          <h2>{tr("新建任务", "New task")}</h2>
          <IconButton label={tr("关闭", "Close")} type="button" onClick={requestClose}>
            <X size={18} />
          </IconButton>
        </div>

        <div className="modal-body">
          {projects.length > 0 && (
            <section className="form-section">
              <label className="field-label" htmlFor="task-project">
                {tr("所属项目", "Project")}
              </label>
              <select
                id="task-project"
                className="text-field project-select"
                value={projectId}
                onChange={(event) => {
                  const nextProject = projects.find(
                    (project) => project.id === event.target.value,
                  );
                  setProjectId(nextProject?.id || "");
                  setWorkspacePath(nextProject?.path || "");
                  setWorkspaceName(nextProject?.name || "");
                }}
              >
                <option value="">
                  {tr("选择新的工作区…", "Choose a new workspace…")}
                </option>
                {projects
                  .filter((project) => project.path)
                  .map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name} · {project.tasks.length} {tr("个任务", "tasks")}
                    </option>
                  ))}
              </select>
              <p className="field-hint">
                {tr(
                  "同一工作区可以包含多个任务和独立的知识项目。",
                  "A workspace can contain multiple tasks and independent knowledge projects.",
                )}
              </p>
            </section>
          )}
          <section className="form-section">
            <label className="field-label">
              {tr("项目工作区", "Project workspace")}
            </label>
            <button
              className={`workspace-picker ${workspacePath ? "has-value" : ""}`}
              type="button"
              onClick={selectWorkspace}
              disabled={selectingFolder}
            >
              <span className="workspace-picker-icon">
                {workspacePath ? <FolderOpen size={20} /> : <Folder size={20} />}
              </span>
              <span className="workspace-picker-copy">
                <span>
                  {workspaceName ||
                    (selectingFolder
                      ? tr("正在打开目录…", "Opening folder…")
                      : tr("选择一个本地文件夹", "Choose a local folder"))}
                </span>
                {workspacePath && <small>{workspacePath}</small>}
              </span>
              <span className="workspace-picker-action">
                {workspacePath ? tr("更改", "Change") : tr("浏览", "Browse")}
              </span>
            </button>
          </section>

          <section className="form-section">
            <label className="field-label" htmlFor="task-title">
              {tr("任务名称", "Task name")} <span>{tr("可选", "Optional")}</span>
            </label>
            <input
              id="task-title"
              ref={titleRef}
              className="text-field"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={
                workspaceName
                  ? tr("{name} 中的新任务", "New task in {name}", { name: workspaceName })
                  : tr("例如：实现登录页面", "For example: build a sign-in page")
              }
              maxLength={80}
            />
          </section>

          {showProjectKnowledge && <TaskKnowledgeControls workspacePath={workspacePath} enabled={knowledge.knowledgeEnabled} projectId={knowledge.knowledgeProjectId} onChange={(patch) => setKnowledge((current) => ({ ...current, ...patch }))} />}

          <NewTaskPermissions hasWorkspace={Boolean(workspacePath)} permission={config.permission} approvalMode={approvalMode}
            onPermission={permission => setConfig(current => ({ ...current, permission }))} onApproval={selectApproval} />
        </div>

        <div className="modal-footer">
          <button className="secondary-button" type="button" onClick={requestClose}>
            {tr("取消", "Cancel")}
          </button>
          <button
            className="primary-button"
            type="submit"
            disabled={
              !hasModels || (!workspacePath && !title.trim())
            }
          >
            {tr("创建任务", "Create task")}
          </button>
        </div>
      </form>
      {approvalWarning}
    </div>
  );
}

function EmptyState({ onNewTask }) {
  const { tr } = useI18n();
  return (
    <main className="empty-state">
      <h1>{tr("从一个疑问开始。", "Begin with an aporia.")}</h1>
      <button className="primary-button large" onClick={onNewTask}>
        <Plus size={17} />
        {tr("新建任务", "New task")}
      </button>
      <div className="empty-state-meta">
        <span>
          <HardDrive size={14} />
          {tr("本地工作区", "Local workspace")}
        </span>
        <span>
          <LockKeyhole size={14} />
          {tr("权限可控", "Controlled access")}
        </span>
      </div>
    </main>
  );
}

function RenameTaskModal({ task, onClose, onRename }) {
  const { tr } = useI18n();
  const [title, setTitle] = useState(task.title || "");
  const inputRef = useRef(null);
  const [closing, requestClose] = useAnimatedClose(onClose);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === "Escape") requestClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, closing]);

  const submit = (event) => {
    event.preventDefault();
    const nextTitle = title.trim();
    if (!nextTitle) return;
    onRename(nextTitle);
  };

  return (
    <div
      className="modal-backdrop"
      data-closing={closing ? "true" : undefined}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <form className="rename-task-modal" onSubmit={submit}>
        <div className="modal-header">
          <div>
            <h2>{tr("重命名任务", "Rename task")}</h2>
            <p>{tr("任务记录和工作目录不会发生变化。", "Task history and workspace will not change.")}</p>
          </div>
          <IconButton label={tr("关闭", "Close")} type="button" onClick={requestClose}>
            <X size={18} />
          </IconButton>
        </div>
        <div className="api-key-body">
          <label className="field-label" htmlFor="rename-task-title">
            {tr("任务名称", "Task name")}
          </label>
          <input
            id="rename-task-title"
            ref={inputRef}
            className="text-field"
            value={title}
            maxLength={80}
            onChange={(event) => setTitle(event.target.value)}
          />
        </div>
        <div className="modal-footer">
          <button className="secondary-button" type="button" onClick={requestClose}>
            {tr("取消", "Cancel")}
          </button>
          <button className="primary-button" type="submit" disabled={!title.trim()}>
            {tr("保存", "Save")}
          </button>
        </div>
      </form>
    </div>
  );
}

function DeleteTaskModal({ task, onClose, onDelete }) {
  const { tr } = useI18n();
  const [closing, requestClose] = useAnimatedClose(onClose);

  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === "Escape") requestClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, closing]);

  return (
    <div
      className="modal-backdrop delete-task-backdrop"
      data-closing={closing ? "true" : undefined}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <section
        className="delete-task-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-task-title"
      >
        <div className="delete-task-heading">
          <span>
            <Trash2 size={18} />
          </span>
          <div>
            <h2 id="delete-task-title">
              {tr("删除这个任务？", "Delete this task?")}
            </h2>
            <p>{task.title}</p>
          </div>
        </div>
        <p className="delete-task-description">
          {tr(
            "任务对话、Route 记录和文件检查点将从 AporiaX 中移除。工作区中的真实文件不会被删除或回退。",
            "The conversation, Route history, and file checkpoints will be removed from AporiaX. Files in the workspace will not be deleted or reverted.",
          )}
        </p>
        <div className="delete-task-actions">
          <button className="secondary-button" type="button" onClick={requestClose}>
            {tr("取消", "Cancel")}
          </button>
          <button className="delete-task-confirm" type="button" onClick={onDelete}>
            {tr("删除任务", "Delete task")}
          </button>
        </div>
      </section>
    </div>
  );
}

function PanelResizer({ panelName, width, minimum, maximum, onResize }) {
  const { tr } = useI18n();
  const startResize = (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;
    document.body.classList.add("panel-is-resizing");

    const handlePointerMove = (moveEvent) => {
      const nextWidth = startWidth + startX - moveEvent.clientX;
      onResize(Math.min(maximum, Math.max(minimum, nextWidth)));
    };
    const finishResize = () => {
      document.body.classList.remove("panel-is-resizing");
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", finishResize);
      window.removeEventListener("pointercancel", finishResize);
    };
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", finishResize);
    window.addEventListener("pointercancel", finishResize);
  };

  const handleKeyDown = (event) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      onResize(Math.min(maximum, width + 16));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      onResize(Math.max(minimum, width - 16));
    }
  };

  return (
    <div
      className="panel-resizer"
      role="separator"
      aria-label={tr("调整面板宽度", "Resize panel")}
      aria-orientation="vertical"
      aria-valuemin={minimum}
      aria-valuemax={maximum}
      aria-valuenow={Math.round(width)}
      tabIndex={0}
      onDoubleClick={() =>
        onResize(
          panelName === "settings"
            ? DEFAULT_SETTINGS_PANEL_WIDTH
            : DEFAULT_FILES_PANEL_WIDTH,
        )
      }
      onKeyDown={handleKeyDown}
      onPointerDown={startResize}
    >
      <span />
    </div>
  );
}

function collectTaskAnchors(task) {
  const userMessages = new Map(
    (task.messages || [])
      .filter((message) => message.role === "user")
      .map((message) => [message.id, message]),
  );

  return (task.messages || [])
    .filter(
      (message) =>
        message.role === "assistant" &&
        Array.isArray(message.changes) &&
        message.changes.length > 0,
    )
    .map((message, index) => {
      const source = userMessages.get(message.sourceUserId);
      const activeChanges = message.changes.filter(
        (change) => !change.reverted,
      );
      return {
        id: message.id,
        number: index + 1,
        prompt:
          message.prompt?.trim() ||
          source?.content?.trim() ||
          "AporiaX task",
        createdAt:
          message.anchor?.startedAt ||
          message.createdAt ||
          message.completedAt,
        completedAt:
          message.anchor?.completedAt || message.completedAt,
        status: message.anchor?.status || message.status || "completed",
        changes: message.changes,
        activeChanges,
        snapshotComplete:
          message.anchor?.snapshotComplete !== false,
        warning: message.anchor?.warning || "",
        restoredAt: message.anchorRestoredAt || "",
      };
    });
}

function AnchorHistory({
  task,
  isRunning,
  onRestore,
}) {
  const { tr } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [confirmId, setConfirmId] = useState("");
  const [restoringId, setRestoringId] = useState("");
  const anchors = useMemo(() => collectTaskAnchors(task), [task]);
  const visibleAnchors = expanded
    ? [...anchors].reverse()
    : anchors.length
      ? [anchors.at(-1)]
      : [];

  const requestRestore = async (anchor) => {
    if (confirmId !== anchor.id) {
      setConfirmId(anchor.id);
      return;
    }
    setRestoringId(anchor.id);
    try {
      const result = await onRestore(anchor.id);
      if (result?.success) {
        setConfirmId("");
      }
    } finally {
      setRestoringId("");
    }
  };

  if (!anchors.length) {
    return (
      <section className="anchor-history empty">
        <div className="anchor-history-heading">
          <span className="anchor-history-mark">
            <History size={16} />
          </span>
          <div>
            <strong>Anchor</strong>
            <span>
              {tr(
                "完成一次会修改文件的任务后，这里会保留跨轮快照。",
                "Cross-turn snapshots appear after a task changes files.",
              )}
            </span>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className={`anchor-history ${expanded ? "expanded" : ""}`}>
      <button
        className="anchor-history-heading"
        type="button"
        onClick={() => {
          setExpanded((open) => !open);
          setConfirmId("");
        }}
        aria-expanded={expanded}
      >
        <span className="anchor-history-mark">
          <History size={16} />
        </span>
        <div>
          <strong>Anchor</strong>
          <span>
            {tr(
              "{count} 个跨轮快照 · 恢复前会检查后续改动",
              "{count} cross-turn snapshot(s) · conflicts are checked before restore",
              { count: anchors.length },
            )}
          </span>
        </div>
        <ChevronDown size={15} />
      </button>

      <div className="anchor-history-list">
        {visibleAnchors.map((anchor) => {
          const anchorIndex = anchors.findIndex(
            (candidate) => candidate.id === anchor.id,
          );
          const affected = anchors
            .slice(anchorIndex)
            .filter((candidate) => candidate.activeChanges.length > 0);
          const affectedFiles = new Set(
            affected.flatMap((candidate) =>
              candidate.activeChanges.map((change) => change.path),
            ),
          );
          const restoring = restoringId === anchor.id;
          const restored = anchor.activeChanges.length === 0;
          return (
            <article
              className={`anchor-history-item ${restored ? "restored" : ""}`}
              key={anchor.id}
            >
              <span className="anchor-index">
                {String(anchor.number).padStart(2, "0")}
              </span>
              <div className="anchor-copy">
                <strong title={anchor.prompt}>{anchor.prompt}</strong>
                <span>
                  {tr(
                    "{count} 个文件 · {status}",
                    "{count} file(s) · {status}",
                    {
                      count: anchor.changes.length,
                      status: restored
                        ? tr("已恢复", "restored")
                        : anchor.snapshotComplete
                          ? tr("快照完整", "snapshot ready")
                          : tr("部分快照", "partial snapshot"),
                    },
                  )}
                </span>
                {anchor.warning && (
                  <em title={anchor.warning}>
                    {tr("部分文件未进入快照", "Some files were not captured")}
                  </em>
                )}
                {confirmId === anchor.id && !restored && (
                  <span className="anchor-confirm-copy">
                    {tr(
                      "将回到本轮开始前，并撤销其后的 {turns} 轮、共 {files} 个文件。工作区若有额外改动，恢复会安全停止。",
                      "Return to the state before this turn, reverting {turns} turn(s) across {files} file(s). Restore stops safely if later edits are detected.",
                      {
                        turns: affected.length,
                        files: affectedFiles.size,
                      },
                    )}
                  </span>
                )}
              </div>
              <div className="anchor-actions">
                {confirmId === anchor.id && !restored && (
                  <button
                    type="button"
                    className="anchor-cancel"
                    disabled={restoring}
                    onClick={() => setConfirmId("")}
                  >
                    {tr("取消", "Cancel")}
                  </button>
                )}
                <button
                  type="button"
                  className={confirmId === anchor.id ? "confirm" : ""}
                  disabled={isRunning || restoring || restored}
                  onClick={() => void requestRestore(anchor)}
                >
                  {restoring ? (
                    <LoaderCircle className="spin" size={14} />
                  ) : restored ? (
                    <Check size={14} />
                  ) : (
                    <Undo2 size={14} />
                  )}
                  {restored
                    ? tr("已恢复", "Restored")
                    : confirmId === anchor.id
                      ? tr("确认恢复", "Confirm restore")
                      : tr("恢复到这里", "Restore here")}
                </button>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}


function TaskWorkspace({
  task,
  creativePlugins,
  roleCreationRequest,
  onRoleCreationConsumed,
  clarificationFocus,
  providers,
  sidebarCollapsed,
  onToggleSidebar,
  settingsOpen,
  coverBrowser = false,
  onToggleSettings,
  onSend,
  onStop,
  onPause,
  onResume,
  onRetry,
  onDismissStoppedNotice,
  pendingAutomaticRetry,
  onCancelAutomaticRetry,
  onRevert,
  onRestoreAnchor,
  onRestoreTurnAnchor,
  onConfirmChanges,
  onSaveChanges,
  approval,
  approvalResponding,
  onRespondApproval,
  onUpdateTask,
  isRunning,
  isPaused,
  onManageProviders,
  sandboxStatus,
  sandboxPreparing,
  onPrepareSandbox,
  onSelectWorkspace,
  onNotice,
  onDeleteTask,
  theme,
  onToggleTheme,
  restoredSession = null,
  onPersistSession,
  storageReady = true,
}) {
  const { tr } = useI18n();
  const viewEnabled = view => isCreativePluginEnabled(creativePlugins, view);
  const restoreForTask = restoredSession?.taskId === task.id && viewEnabled(restoredSession.view);
  const workbench = useWorkbench(task, creativePlugins);
  const composerTask = useTaskMetadata(task);
  const [viewState, setViewState] = useState(() => {
    const view = restoreForTask ? restoredSession.view : "dialogue";
    return { taskId: task.id, view, visited: new Set([view]) };
  });
  const sameViewTask = viewState.taskId === task.id;
  const activeView = sameViewTask && viewEnabled(viewState.view) ? viewState.view : "dialogue";
  const hasVisitedView = view => viewEnabled(view) && (view === activeView || (sameViewTask && viewState.visited.has(view)));
  const setActiveView = requestedView => setViewState(current => {
    const view = viewEnabled(requestedView) ? requestedView : "dialogue";
    if (current.taskId === task.id && current.view === view) return current;
    return { taskId: task.id, view, visited: new Set([...(current.taskId === task.id ? current.visited : []), view]) };
  });
  const [fullHistoryTasks, setFullHistoryTasks] = useState(() => new Set());
  const longConversation = task.messages.length >= LONG_CONVERSATION_MESSAGES;
  const deferOffscreenTurns = longConversation && !fullHistoryTasks.has(task.id);
  // Consent is per task and per app session; never reopen WebGL automatically after a crash.
  const [enabledOfficeTasks, setEnabledOfficeTasks] = useState(() => new Set());
  const [workspaceFocusPath, setWorkspaceFocusPath] = useState(() =>
    restoreForTask ? restoredSession.workspaceFocusPath || "" : "",
  );
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [viewMenu, setViewMenu] = useState(null);
  const [quoteRequest, setQuoteRequest] = useState(null);
  useEffect(() => {
    if (!roleCreationRequest || roleCreationRequest.taskId !== task.id) return;
    setActiveView('dialogue');
    setQuoteRequest(roleCreationRequest);
    onRoleCreationConsumed();
  }, [roleCreationRequest, task.id]);
  const [selectionMenuOpen, setSelectionMenuOpen] = useState(false);
  const [knowledgeDialogOpen, setKnowledgeDialogOpen] = useState(false);
  const [routeDialogOpen, setRouteDialogOpen] = useState(false);
  useEffect(() => {
    setViewState(current => {
      const view = viewEnabled(current.view) ? current.view : "dialogue";
      const visited = new Set([...current.visited].filter(viewEnabled));
      if (view === current.view && visited.size === current.visited.size) return current;
      return { ...current, view, visited: visited.add(view) };
    });
    setViewMenu(current => current && !viewEnabled(current.id) ? null : current);
    if (!viewEnabled("office")) setEnabledOfficeTasks(current => current.size ? new Set() : current);
    if (!viewEnabled("understanding")) setKnowledgeDialogOpen(false);
    if (!viewEnabled("route")) setRouteDialogOpen(false);
  }, [creativePlugins]);
  const [anchorVisible, setAnchorVisible] = useState(() => {
    try { return localStorage.getItem(WORKSPACE_ANCHOR_VISIBLE_KEY) === "true"; }
    catch { return false; }
  });
  const [settingsPanelWidth, setSettingsPanelWidth] = useState(() =>
    readPanelWidth(
      SETTINGS_PANEL_WIDTH_KEY,
      DEFAULT_SETTINGS_PANEL_WIDTH,
      260,
      620,
    ),
  );
  const moreMenuRef = useRef(null);
  const threadBodyRef = useRef(null);
  const handledNotificationFocus = useRef(null);
  const viewScrollMemoryRef = useRef((() => {
    const memory = new Map();
    if (restoreForTask) {
      memory.set(`${task.id}:${restoredSession.view}`, {
        top: restoredSession.scrollTop,
        stickToBottom: restoredSession.stickToBottom,
        anchor: restoredSession.scrollAnchor,
      });
    }
    return memory;
  })());
  const dialogueFollowRef = useRef(
    restoreForTask ? restoredSession.stickToBottom : true,
  );
  const restoreOnceRef = useRef(true);
  const scrollScopeRef = useRef(null);
  const scrollFrameRef = useRef(null);
  const pendingScrollRestore = useRef(null);
  const persistTimerRef = useRef(null);
  const latestMessage = task.messages.at(-1);
  const latestMessageContentLength =
    latestMessage?.role === "assistant"
      ? latestMessage.content?.length || 0
      : 0;
  const latestWitnessRevision =
    latestMessage?.role === "assistant"
      ? latestMessage.witness?.revision || 0
      : 0;

  useEffect(() => {
    setMoreMenuOpen(false);
    setRenameOpen(false);
    setDeleteOpen(false);
    if (restoreOnceRef.current && restoredSession?.taskId === task.id) {
      restoreOnceRef.current = false;
      setActiveView(restoredSession.view || "dialogue");
      setWorkspaceFocusPath(restoredSession.workspaceFocusPath || "");
      return;
    }
    if (
      restoreOnceRef.current &&
      restoredSession?.taskId &&
      restoredSession.taskId !== task.id &&
      !storageReady
    ) {
      return;
    }
    restoreOnceRef.current = false;
    if (!sameViewTask) {
      setActiveView("dialogue");
      setWorkspaceFocusPath("");
    }
  }, [task.id, storageReady]);

  const rememberThreadPosition = () => {
    const body = threadBodyRef.current;
    if (!body) return null;
    const memory = captureThreadPosition(body, activeView === "dialogue" && longConversation);
    viewScrollMemoryRef.current.set(`${task.id}:${activeView}`, memory);
    if (activeView === "dialogue") dialogueFollowRef.current = memory.stickToBottom;
    return memory;
  };

  const flushSession = () => {
    if (!onPersistSession) return;
    const memory = rememberThreadPosition();
    onPersistSession({
      taskId: task.id,
      view: activeView,
      workspaceFocusPath,
      ...(memory ? { scrollTop: memory.top, stickToBottom: memory.stickToBottom, scrollAnchor: memory.anchor } : {}),
    });
  };

  const scheduleSessionFlush = () => {
    if (!onPersistSession) return;
    window.clearTimeout(persistTimerRef.current);
    persistTimerRef.current = window.setTimeout(flushSession, 200);
  };

  useEffect(() => {
    const handleHide = () => flushSession();
    const handleVisibility = () => {
      if (document.visibilityState === "hidden") handleHide();
    };
    window.addEventListener("pagehide", handleHide);
    window.addEventListener("beforeunload", handleHide);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.clearTimeout(persistTimerRef.current);
      window.removeEventListener("pagehide", handleHide);
      window.removeEventListener("beforeunload", handleHide);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [task.id, activeView, workspaceFocusPath]);

  useEffect(() => {
    localStorage.setItem(
      SETTINGS_PANEL_WIDTH_KEY,
      String(Math.round(settingsPanelWidth)),
    );
  }, [settingsPanelWidth]);

  const scrollScope = `${task.id}:${activeView}`;
  const dialoguePaintMode = activeView === "dialogue" && deferOffscreenTurns;
  useLayoutEffect(() => {
    scrollScopeRef.current = scrollScope;
    const memory = viewScrollMemoryRef.current.get(scrollScope);
    const body = threadBodyRef.current;
    const dialogue = activeView === "dialogue";
    const waitForMeasuredTurns = dialogue && longConversation && memory?.anchor && !memory.stickToBottom;
    const previousOverflowAnchor = body?.style.overflowAnchor;
    let frame;
    function stopRestoring() {
      window.cancelAnimationFrame(frame);
      if (pendingScrollRestore.current !== stopRestoring) return;
      pendingScrollRestore.current = null;
      body.style.overflowAnchor = previousOverflowAnchor;
    }
    // A skipped turn initially has an estimated height. Re-check the same
    // anchor as the viewport gets real geometry, without fighting user input.
    if (body && waitForMeasuredTurns) {
      pendingScrollRestore.current = stopRestoring;
      body.style.overflowAnchor = "none";
    }
    restoreThreadPosition(body, memory, dialogue);
    if (activeView === "dialogue") dialogueFollowRef.current = memory?.stickToBottom ?? true;
    let pass = 0;
    const settle = () => {
      if (pendingScrollRestore.current === stopRestoring) {
        const moved = restoreThreadPosition(body, memory, dialogue);
        if (++pass < 4 && (pass === 1 || moved > 1)) {
          frame = window.requestAnimationFrame(settle);
          return;
        }
        stopRestoring();
      }
      flushSession();
    };
    frame = window.requestAnimationFrame(settle);
    return () => {
      stopRestoring();
      if (scrollFrameRef.current !== null) {
        window.cancelAnimationFrame(scrollFrameRef.current);
        scrollFrameRef.current = null;
      }
    };
  }, [scrollScope, dialoguePaintMode]);

  useEffect(() => {
    if (activeView !== "dialogue" || !dialogueFollowRef.current) {
      return undefined;
    }
    const frame = window.requestAnimationFrame(() => {
      const body = threadBodyRef.current;
      if (body) body.scrollTop = body.scrollHeight;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [
    activeView,
    isRunning,
    latestMessageContentLength,
    latestWitnessRevision,
    task.messages.length,
  ]);

  useEffect(() => {
    if (!moreMenuOpen) return undefined;
    const handlePointerDown = (event) => {
      if (!moreMenuRef.current?.contains(event.target)) {
        setMoreMenuOpen(false);
      }
    };
    const handleKeyDown = (event) => {
      if (event.key === "Escape") setMoreMenuOpen(false);
    };
    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [moreMenuOpen]);

  useEffect(() => {
    if (!viewMenu) return undefined;
    const close = (event) => {
      if (event.type === "keydown" && event.key !== "Escape") return;
      setViewMenu(null);
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", close);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", close);
    };
  }, [viewMenu]);

  const switchView = (nextView) => {
    if (nextView === activeView || !viewEnabled(nextView)) return;
    rememberThreadPosition();
    setActiveView(nextView);
  };

  const showFilesPanel = () => {
    switchView("workspace");
    if (settingsOpen) onToggleSettings();
    setMoreMenuOpen(false);
  };

  const openInSidebar = (viewId) => {
    if (!viewEnabled(viewId)) { setViewMenu(null); return; }
    if (["workspace", "understanding"].includes(viewId) && !task.workspacePath) {
      onSelectWorkspace();
      setViewMenu(null);
      return;
    }
    workbench.open(viewId);
    setViewMenu(null);
  };

  const toggleSidebar = () => {
    if (workbench.layout.open) workbench.collapse();
    else workbench.expand();
  };

  const showSettingsPanel = () => {
    if (!TASK_SETTINGS_SIDEBAR_ENABLED) return;
    if (!settingsOpen) onToggleSettings();
    setMoreMenuOpen(false);
  };

  const copyWorkspacePath = async () => {
    if (!task.workspacePath) return;
    try {
      await navigator.clipboard.writeText(task.workspacePath);
      onNotice(tr("工作目录路径已复制", "Workspace path copied"));
    } catch {
      onNotice(tr("无法复制工作目录路径", "Unable to copy the workspace path"));
    }
    setMoreMenuOpen(false);
  };

  const openWorkspace = async () => {
    if (!task.workspacePath || !window.desktop?.openWorkspace) {
      onNotice(tr("当前工作目录无法在资源管理器中打开", "This workspace cannot be opened in File Explorer"));
      return;
    }
    try {
      await window.desktop.openWorkspace(task.workspacePath);
    } catch {
      onNotice(tr("无法打开工作目录", "Unable to open the workspace"));
    }
    setMoreMenuOpen(false);
  };

  const toggleAnchor = () => {
    const next = !anchorVisible;
    setAnchorVisible(next);
    try { localStorage.setItem(WORKSPACE_ANCHOR_VISIBLE_KEY, String(next)); }
    catch { onNotice(tr("显示设置未能保存，重启后会恢复默认。", "Display preference could not be saved; it will reset after restart.")); }
  };

  useEffect(() => {
    if (clarificationFocus?.taskId !== task.id || handledNotificationFocus.current === clarificationFocus) return;
    if (activeView !== "dialogue") {
      setActiveView("dialogue");
      return;
    }
    const frame = requestAnimationFrame(() => {
      handledNotificationFocus.current = clarificationFocus;
      const { questionId, approvalId, assistantId } = clarificationFocus;
      const thread = threadBodyRef.current?.querySelector(".dialogue-panel.active");
      const card = questionId ? document.getElementById("clarification-" + questionId)
        : approvalId ? thread?.querySelector(`[data-approval-id="${CSS.escape(approvalId)}"]`) || thread?.querySelector(".approval-card")
        : null;
      const turn = assistantId && thread?.querySelector(`[data-thread-turn="${CSS.escape(assistantId)}"]`);
      if (card || turn) {
        pendingScrollRestore.current?.();
        (card || turn).scrollIntoView({ block: "center" });
      }
      if (questionId) card?.querySelector("input, textarea, button")?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [clarificationFocus, task.id, activeView]);
  const anchorToggle = <button className="workspace-anchor-toggle" type="button" aria-pressed={anchorVisible} aria-label={anchorVisible ? tr("隐藏 Anchor 快照", "Hide Anchor snapshots") : tr("显示 Anchor 快照", "Show Anchor snapshots")} title={anchorVisible ? tr("隐藏 Anchor 快照", "Hide Anchor snapshots") : tr("显示 Anchor 快照", "Show Anchor snapshots")} onClick={toggleAnchor}><History size={14} /><span>Anchor</span></button>;

  const workbenchBuiltins = {
    route: (
      <RouteView
        onContinueAgent={(content) => onSend(content, [], { taskId: task.id })}
        onDialogChange={setRouteDialogOpen}
        key={task.id}
        task={task}
        isRunning={isRunning}
        approval={approval}
        approvalResponding={approvalResponding}
        onRespondApproval={onRespondApproval}
        onRevert={onRevert}
        onSaveChanges={onSaveChanges}
        onNotice={onNotice}
      />
    ),
    workspace: (
      <div className="workspace-view-stack workspace-tree-only">
        <FileExplorerPanel
          key={workbench.key}
          workspacePath={task.workspacePath}
          embedded
          initialPath={workspaceFocusPath}
          onNotice={onNotice}
          onOpenFile={(path) => workbench.openFile(path)}
        />
      </div>
    ),
    understanding: (
      <ProjectUnderstandingPanel
        onDialogChange={setKnowledgeDialogOpen}
        onUpdateTask={onUpdateTask}
        isRunning={isRunning}
        task={task}
        refreshToken={task.understandingRevision || 0}
        onNotice={onNotice}
        onOpenFile={(path) => workbench.openFile(path)}
      />
    ),
  };

  const benchRef = useRef(workbench);
  benchRef.current = workbench;
  const linkActions = useMemo(() => ({
    task: { id: task.id },
    openHref: (...args) => benchRef.current.openHref(...args),
    openFile: (...args) => benchRef.current.openFile(...args),
    addFileToChat: path => {
      setActiveView('dialogue');
      setQuoteRequest({ taskId: task.id, kind: 'file', path });
    },
  }), [task.id]);
  return (
    <WorkbenchContext.Provider value={linkActions}>
    <div className={`task-workspace${workbench.layout.open ? " workbench-open" : ""}`}>
      <section className="thread">
        <header className="thread-header">
          <div className="thread-heading">
            <IconButton
              label={sidebarCollapsed ? tr("展开任务侧栏", "Expand task sidebar") : tr("收起任务侧栏", "Collapse task sidebar")}
              className="thread-header-button"
              onClick={onToggleSidebar}
            >
              {sidebarCollapsed ? (
                <PanelLeftOpen size={17} />
              ) : (
                <PanelLeftClose size={17} />
              )}
            </IconButton>
            {(viewEnabled("workspace") || !task.workspacePath) && <IconButton
              label={
                task.workspacePath
                  ? tr("浏览工作区文件", "Browse workspace files")
                  : tr("绑定工作目录", "Bind workspace")
              }
              className={`thread-header-button thread-folder-button ${activeView === "workspace" ? "active" : ""}`}
              title={task.workspacePath
                ? `${task.workspaceName || getFolderName(task.workspacePath)}\n${task.workspacePath}`
                : tr("绑定工作目录", "Bind workspace")}
              onClick={() => {
                if (!task.workspacePath) {
                  onSelectWorkspace();
                  return;
                }
                showFilesPanel();
              }}
            >
              {activeView === "workspace" ? (
                <FolderOpen size={17} />
              ) : (
                <Folder size={17} />
              )}
            </IconButton>}
            <div className="thread-heading-copy">
              <h1>{task.title}</h1>
            </div>
          </div>
          <div className="thread-actions">
            <IconButton
              label={
                theme === "dark"
                  ? tr("切换为日间模式", "Switch to light mode")
                  : tr("切换为夜间模式", "Switch to dark mode")
              }
              className={`theme-toggle ${theme === "dark" ? "active" : ""}`}
              onClick={onToggleTheme}
            >
              {theme === "dark" ? <Sun size={17} /> : <Moon size={17} />}
            </IconButton>
            <IconButton
              label={
                workbench.layout.open
                  ? tr("收起工作侧栏", "Collapse workbench sidebar")
                  : tr("打开工作侧栏", "Open workbench sidebar")
              }
              className={workbench.layout.open ? "active" : ""}
              onClick={toggleSidebar}
            >
              <PanelRight size={17} />
            </IconButton>
            {TASK_SETTINGS_SIDEBAR_ENABLED && <IconButton
              label={settingsOpen ? tr("关闭任务设置", "Close task settings") : tr("打开任务设置", "Open task settings")}
              className={settingsOpen ? "active" : ""}
              onClick={() => {
                onToggleSettings();
              }}
            >
              <Settings2 size={18} />
            </IconButton>}
            <div className="task-more-menu-wrap" ref={moreMenuRef}>
              <IconButton
                label={tr("更多操作", "More actions")}
                className={moreMenuOpen ? "active" : ""}
                aria-expanded={moreMenuOpen}
                aria-haspopup="menu"
                onClick={() => setMoreMenuOpen((open) => !open)}
              >
                <Ellipsis size={18} />
              </IconButton>
              {moreMenuOpen && (
                <div className="task-more-menu" role="menu">
                  {longConversation && <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      rememberThreadPosition();
                      setFullHistoryTasks(current => {
                        const next = new Set(current);
                        if (next.has(task.id)) next.delete(task.id);
                        else next.add(task.id);
                        return next;
                      });
                      setMoreMenuOpen(false);
                    }}
                  >
                    <MessageSquare size={15} />
                    {deferOffscreenTurns ? tr("完整渲染对话", "Render full conversation") : tr("启用长对话流畅模式", "Optimize long conversations")}
                  </button>}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setRenameOpen(true);
                      setMoreMenuOpen(false);
                    }}
                  >
                    <SquarePen size={15} />
                    {tr("重命名任务", "Rename task")}
                  </button>
                  {viewEnabled("workspace") && <button
                    type="button"
                    role="menuitem"
                    disabled={!task.workspacePath}
                    onClick={showFilesPanel}
                  >
                    <Files size={15} />
                    {tr("文件与代码", "Files and code")}
                  </button>}
                  {TASK_SETTINGS_SIDEBAR_ENABLED && <button type="button" role="menuitem" onClick={showSettingsPanel}>
                    <Settings2 size={15} />
                    {tr("任务设置", "Task settings")}
                  </button>}
                  <div className="task-more-menu-divider" />
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!task.workspacePath}
                    onClick={copyWorkspacePath}
                  >
                    <Copy size={15} />
                    {tr("复制工作目录路径", "Copy workspace path")}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!task.workspacePath}
                    onClick={openWorkspace}
                  >
                    <HardDrive size={15} />
                    {tr("在资源管理器中打开", "Open in File Explorer")}
                  </button>
                  <div className="task-more-menu-divider" />
                  <button
                    className="danger"
                    type="button"
                    role="menuitem"
                    disabled={isRunning}
                    onClick={() => {
                      setDeleteOpen(true);
                      setMoreMenuOpen(false);
                    }}
                  >
                    <Trash2 size={15} />
                    {isRunning
                      ? tr("任务运行中，无法删除", "Cannot delete a running task")
                      : tr("删除任务", "Delete task")}
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>

        <nav className="thread-view-tabs" aria-label={tr("任务视图", "Task views")}>
          {[
            { id: "dialogue", label: tr("对话", "Dialogue") },
            ...CREATIVE_PLUGINS.filter(plugin => viewEnabled(plugin.id)).map(plugin => ({ id: plugin.id, label: tr(plugin.zh, plugin.en) })),
          ].map((view) => (
            <button
              className={activeView === view.id ? "active" : ""}
              type="button"
              key={view.id}
              onClick={() => {
                if (
                  ["workspace", "understanding"].includes(view.id) &&
                  !task.workspacePath
                ) {
                  onSelectWorkspace();
                  return;
                }
                switchView(view.id);
              }}
              onContextMenu={(event) => {
                if (["dialogue", "office"].includes(view.id)) return;
                event.preventDefault();
                if (
                  ["workspace", "understanding"].includes(view.id) &&
                  !task.workspacePath
                ) {
                  onSelectWorkspace();
                  return;
                }
                setViewMenu({ id: view.id, x: event.clientX, y: event.clientY });
              }}
            >
              {view.label}
              {view.id === "route" && isRunning && <span />}
            </button>
          ))}
        </nav>
        {viewMenu ? (
          <div
            className="task-more-menu thread-view-context-menu"
            role="menu"
            style={{ left: viewMenu.x, top: viewMenu.y }}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => openInSidebar(viewMenu.id)}
            >
              <PanelRight size={15} />
              {tr("在侧栏打开", "Open in sidebar")}
            </button>
          </div>
        ) : null}

        <ScrollFadeSurface scrollRef={threadBodyRef} enabled={activeView === 'dialogue'} fadeBottom={false} className="thread-scroll-surface">
        <div
          ref={threadBodyRef}
          className={`thread-body ${activeView}-mode`}
          onWheelCapture={() => pendingScrollRestore.current?.()}
          onPointerDownCapture={() => pendingScrollRestore.current?.()}
          onTouchStartCapture={() => pendingScrollRestore.current?.()}
          onKeyDownCapture={event => {
            if (["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " "].includes(event.key)) {
              pendingScrollRestore.current?.();
            }
          }}
          onScroll={(event) => {
            if (pendingScrollRestore.current) return;
            const body = event.currentTarget;
            if (activeView === "dialogue") {
              dialogueFollowRef.current =
                body.scrollHeight - body.clientHeight - body.scrollTop < 72;
            }
            if (scrollFrameRef.current === null) {
              const scrolledScope = scrollScope;
              scrollFrameRef.current = window.requestAnimationFrame(() => {
                scrollFrameRef.current = null;
                if (scrollScopeRef.current === scrolledScope) rememberThreadPosition();
              });
            }
            scheduleSessionFlush();
          }}
        >
          {hasVisitedView("dialogue") && <div
            className={`thread-view-panel dialogue-panel ${
              activeView === "dialogue" ? "active" : ""
            }`}
            aria-hidden={activeView !== "dialogue"}
          >
            <ConversationSelectionMenu key={task.id} onNotice={onNotice} onOpenChange={setSelectionMenuOpen} onQuote={(text) => setQuoteRequest({ taskId: task.id, text })}>
            <Conversation
              task={task}
              deferOffscreenTurns={deferOffscreenTurns}
              isRunning={isRunning}
              approval={approval}
              approvalResponding={approvalResponding}
              onRespondApproval={onRespondApproval}
              onRetry={onRetry}
              onDismissStoppedNotice={storageReady ? onDismissStoppedNotice : null}
              onRevert={onRevert}
              onRestoreTurnAnchor={onRestoreTurnAnchor}
              onConfirmChanges={onConfirmChanges}
              onSaveChanges={onSaveChanges}
              onNotice={onNotice}
            />
            </ConversationSelectionMenu>
          </div>}
          {hasVisitedView("route") && <div
            key={`${task.id}:route`}
            className={`thread-view-panel route-panel ${
              activeView === "route" ? "active" : ""
            }`}
            aria-hidden={activeView !== "route"}
          >
            <RouteView
              isVisible={activeView === "route"}
              onContinueAgent={(content) => onSend(content, [], { taskId: task.id })}
              onDialogChange={setRouteDialogOpen}
              key={task.id}
              task={task}
              isRunning={isRunning}
              approval={approval}
              approvalResponding={approvalResponding}
              onRespondApproval={onRespondApproval}
              onRevert={onRevert}
              onSaveChanges={onSaveChanges}
              onNotice={onNotice}
            />
          </div>}
          {hasVisitedView("workspace") && <div
            key={`${task.id}:workspace`}
            className={`thread-view-panel workspace-panel ${
              activeView === "workspace" ? "active" : ""
            }`}
            aria-hidden={activeView !== "workspace"}
          >
            <div className="workspace-view-stack">
              {anchorVisible && <AnchorHistory
                task={task}
                isRunning={isRunning}
                onRestore={onRestoreAnchor}
              />}
              <FileExplorerPanel
                key={workbench.key}
                workspacePath={task.workspacePath}
                embedded
                headerActions={anchorToggle}
                initialPath={workspaceFocusPath}
                onNotice={onNotice}
                renderPreview={(path, revision) => <WorkspaceFilePreview path={path} revision={revision} task={task} workbench={workbench} onNotice={onNotice} />}
              />
            </div>
          </div>}
          {hasVisitedView("understanding") && <div
            key={`${task.id}:understanding`}
            className={`thread-view-panel understanding-panel ${
              activeView === "understanding" ? "active" : ""
            }`}
            aria-hidden={activeView !== "understanding"}
          >
            <ProjectUnderstandingPanel
              onDialogChange={setKnowledgeDialogOpen}
              onUpdateTask={onUpdateTask}
              isRunning={isRunning}
              task={task}
              refreshToken={task.understandingRevision || 0}
              onNotice={onNotice}
              onOpenFile={(path) => {
                if (!viewEnabled("workspace")) { void workbench.openFile(path); return; }
                setWorkspaceFocusPath(path);
                switchView("workspace");
              }}
            />
          </div>}
          {activeView === "office" && <div className="thread-view-panel office-panel active">
            {enabledOfficeTasks.has(task.id) ? <React.Suspense fallback={<p role="status">{tr("正在打开工位…", "Opening the office…")}</p>}>
              <AgentOffice key={task.id} task={task} isRunning={isRunning} isPaused={isPaused} approval={approval} theme={theme}
                onChat={roleId => workbench.open('teamchat', { roomId: roleId ? `role:${roleId}` : '', revision: Date.now() })}
                onBack={() => switchView("dialogue")} onRoute={viewEnabled("route") ? () => switchView("route") : undefined}
                onSend={onSend} onStop={onStop} onPause={onPause} onResume={onResume} />
            </React.Suspense> : <section className="office-opt-in" aria-label={tr("Agent 工位实验功能", "Agent office experiment")}>
              <div className="office-opt-in-content">
                <p>{tr("Agent 工位仍是实验功能，可能卡顿或闪退；开启仅对当前任务和本次启动有效。", "Agent office is experimental and may slow down or crash; enabling applies only to this task and app session.")}</p>
                <button type="button" onClick={() => setEnabledOfficeTasks(current => new Set([...current, task.id]))}>{tr("开启 Agent 工位", "Enable Agent office")}</button>
              </div>
            </section>}
          </div>}
        </div>
        </ScrollFadeSurface>

        {activeView === "understanding" && <div className="knowledge-return"><span>{isRunning ? tr("任务仍在运行，可随时返回对话", "Task is running. Return to chat at any time.") : tr("按知识项目独立保存，任务按需读取", "Saved per project; read by tasks on demand")}</span><button type="button" onClick={() => switchView("dialogue")}><MessageSquare size={14} />{tr("返回对话", "Back to chat")}</button></div>}
        {pendingAutomaticRetry && <div className="knowledge-return" data-testid="automatic-retry-pending">
          <span role="status">{tr("等待自动续跑（{attempt}/{limit}）", "Waiting to resume automatically ({attempt}/{limit})", pendingAutomaticRetry)}</span>
          <button type="button" onClick={onCancelAutomaticRetry}>{tr("取消自动重试", "Cancel auto-retry")}</button>
        </div>}
        <StableComposer
          quoteRequest={quoteRequest}
          collapsed={["understanding", "office"].includes(activeView)}
          task={composerTask}
          providers={providers}
          onSend={onSend}
          onStop={onStop}
          onPause={onPause}
          onResume={onResume}
          onUpdateTask={onUpdateTask}
          onNotice={onNotice}
          onManageProviders={onManageProviders}
          isRunning={isRunning}
          isPaused={isPaused}
          queuedCount={task.messages.filter(
            (message) => message.role === "user" && message.queued,
          ).length}
          pendingSteeringCount={task.messages.filter(
            (message) =>
              message.role === "user" &&
              message.steeringStatus === "pending",
          ).length}
        />
      </section>

      {workbench.layout.open ? (
        <WorkbenchLayout
          workbench={workbench}
          overlaying={coverBrowser || settingsOpen || renameOpen || deleteOpen || moreMenuOpen || Boolean(viewMenu) || selectionMenuOpen || knowledgeDialogOpen || routeDialogOpen}
          onNotice={onNotice}
          onNeedWorkspace={onSelectWorkspace}
          builtins={workbenchBuiltins}
          sideChat={{ providers, isRunning, isPaused, onManageProviders, onSendToMain: (content) => onSend(content, [], { taskId: task.id }) }}
        />
      ) : (
        <CollapsedDropRail workbench={workbench} onNotice={onNotice} />
      )}

      {TASK_SETTINGS_SIDEBAR_ENABLED && settingsOpen ? (
        <>
          <PanelResizer
            panelName="settings"
            width={settingsPanelWidth}
            minimum={260}
            maximum={620}
            onResize={setSettingsPanelWidth}
          />
          <SettingsPanel
            task={task}
            providers={providers}
            onClose={onToggleSettings}
            onUpdateTask={onUpdateTask}
            onManageProviders={onManageProviders}
            sandboxStatus={sandboxStatus}
            sandboxPreparing={sandboxPreparing}
            onPrepareSandbox={onPrepareSandbox}
            onSelectWorkspace={onSelectWorkspace}
            style={{ flexBasis: `${settingsPanelWidth}px` }}
          />
        </>
      ) : null}
      {renameOpen && (
        <RenameTaskModal
          task={task}
          onClose={() => setRenameOpen(false)}
          onRename={(title) => {
            onUpdateTask({ title });
            setRenameOpen(false);
            onNotice(tr("任务已重命名", "Task renamed"));
          }}
        />
      )}
      {deleteOpen && (
        <DeleteTaskModal
          task={task}
          onClose={() => setDeleteOpen(false)}
          onDelete={() => {
            onDeleteTask(task.id);
            setDeleteOpen(false);
          }}
        />
      )}
    </div>
    </WorkbenchContext.Provider>
  );
}

function Toast({ message }) {
  if (!message) return null;
  return <div className="toast" role="status" aria-live="polite">{message}</div>;
}

function summarizeCompletionContent(content, fallback) {
  const clean = String(content || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/^[\s>*#\-+`]+/gm, "")
    .replace(/[*_~`|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return fallback;
  return clean.length > 220
    ? `${clean.slice(0, 220).trimEnd()}…`
    : clean;
}

function TaskCompletionToast({
  notification,
  onOpen,
  onClose,
}) {
  const { tr } = useI18n();
  if (!notification) return null;
  return (
    <aside
      className="task-completion-toast"
      role="status"
      aria-live="polite"
    >
      <span className="task-completion-icon">
        <Check size={16} />
      </span>
      <div className="task-completion-copy">
        <span>{tr("任务完成", "Task completed")}</span>
        <strong>{notification.title}</strong>
        <p>{notification.summary}</p>
        <button type="button" onClick={onOpen}>
          {tr("查看任务", "View task")}
          <ArrowRight size={13} />
        </button>
      </div>
      <button
        className="task-completion-close"
        type="button"
        aria-label={tr("关闭完成通知", "Dismiss completion notification")}
        onClick={onClose}
      >
        <X size={15} />
      </button>
    </aside>
  );
}

function emptyProviderForm() {
  return {
    id: "",
    name: "",
    baseUrl: "",
    apiKey: "",
    modelsText: "",
    modelsById: {},
    protocol: "chat-completions",
    maxOutputTokens: 8192,
    anthropicThinking: "adaptive",
    thinkingBudget: 2048,
  };
}

const PROVIDER_PRESETS = [
  {
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    protocol: "deepseek-chat",
  },
  {
    name: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    protocol: "responses",
  },
  {
    name: "Anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    protocol: "anthropic-messages",
  },
  {
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
  },
  {
    name: "Ollama",
    baseUrl: "http://localhost:11434/v1",
  },
];

function providerToForm(provider) {
  return {
    modelsById: providerModelsById(provider.models || []),
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    protocol: provider.protocol || "chat-completions",
    maxOutputTokens: provider.maxOutputTokens || 8192,
    anthropicThinking: provider.anthropicThinking || "adaptive",
    thinkingBudget: provider.thinkingBudget || 2048,
    apiKey: "",
    modelsText: (provider.models || [])
      .map((model) => model.id)
      .join("\n"),
  };
}

function cleanIpcError(error, fallback) {
  return String(error?.message || fallback)
    .replace(/^Error invoking remote method '[^']+':\s*/i, "")
    .replace(/^Error:\s*/i, "");
}

function ProviderManagerModal({
  providers,
  onClose,
  onChanged,
  onNotice,
  onSaved,
  embedded = false,
  startAdding = false,
}) {
  const { tr } = useI18n();
  const customProviders = providers.filter((provider) => !provider.managed && provider.id !== "aporia-cloud");
  const hasPersonalChatGPT = providers.some(provider => provider.id === 'chatgpt-personal');
  const [personalSelected, setPersonalSelected] = useState(!startAdding && !customProviders.length && hasPersonalChatGPT);
  const [form, setForm] = useState(() =>
    !startAdding && customProviders[0] ? providerToForm(customProviders[0]) : emptyProviderForm(),
  );
  const [saving, setSaving] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [error, setError] = useState("");
  const nameRef = useRef(null);
  const editingProvider = providers.find(
    (provider) => provider.id === form.id,
  );

  useEffect(() => {
    nameRef.current?.focus();
    const handleKeyDown = (event) => {
      if (event.key === "Escape" && !saving && !discovering) onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, saving, discovering]);

  const modelIds = form.modelsText
    .split(/[\r\n,]+/)
    .map((value) => value.trim())
    .filter(Boolean);

  const discoverModels = async () => {
    if (!form.baseUrl.trim() || discovering) return;
    setDiscovering(true);
    setError("");
    try {
      const result = await window.desktop.providers.discover({
        id: form.id || undefined,
        baseUrl: form.baseUrl,
        protocol: form.protocol,
        apiKey: form.apiKey,
      });
      setForm((current) => ({
        ...current,
        name: current.name.trim()
          ? current.name
          : result.suggestedName,
        baseUrl: result.baseUrl,
        modelsById: Object.fromEntries(result.models.map((model) => [model.id, {
          ...model,
          ...(current.modelsById?.[model.id]?.imageInput === "text"
            ? { imageInput: "text" } : {}),
        }])),
        modelsText: result.models
          .map((model) => model.id)
          .join("\n"),
      }));
      onNotice(tr("已识别 {count} 个模型", "Discovered {count} model(s)", { count: result.models.length }));
    } catch (discoverError) {
      setError(
        cleanIpcError(
          discoverError,
          tr("无法自动发现模型，可以手动填写模型 ID。", "Unable to discover models automatically. Enter model IDs manually."),
        ),
      );
    } finally {
      setDiscovering(false);
    }
  };

  const submit = async (event) => {
    event.preventDefault();
    if (personalSelected) return;
    if (
      !form.baseUrl.trim() ||
      !modelIds.length ||
      saving
    ) {
      return;
    }
    setSaving(true);
    setError("");
    try {
      const wasEditing = Boolean(form.id);
      const savedProvider = await window.desktop.providers.save({
        id: form.id || undefined,
        name: form.name,
        baseUrl: form.baseUrl,
        protocol: form.protocol,
        apiKey: form.apiKey,
        models: buildProviderModels(modelIds, form.modelsById),
        maxOutputTokens: Number(form.maxOutputTokens),
        anthropicThinking: form.anthropicThinking,
        thinkingBudget: Number(form.thinkingBudget),
      });
      const nextProviders = await onChanged();
      setForm(providerToForm(savedProvider));
      onNotice(wasEditing ? tr("Provider 已更新", "Provider updated") : tr("Provider 已添加", "Provider added"));
      onSaved?.({
        created: !wasEditing,
        provider: savedProvider,
        providers: nextProviders,
      });
    } catch (saveError) {
      setError(cleanIpcError(saveError, tr("保存 Provider 失败。", "Failed to save the provider.")));
    } finally {
      setSaving(false);
    }
  };

  const removeCurrentProvider = async () => {
    if (
      !editingProvider ||
      editingProvider.environmentKey ||
      !window.confirm(
        tr(
          "移除 {name}？已有任务记录不会被删除，但需要重新选择模型。",
          "Remove {name}? Existing task history will remain, but you will need to choose another model.",
          { name: editingProvider.name },
        ),
      )
    ) {
      return;
    }
    setSaving(true);
    setError("");
    try {
      await window.desktop.providers.remove(editingProvider.id);
      await onChanged();
      setForm(emptyProviderForm());
      onNotice(tr("Provider 已移除", "Provider removed"));
    } catch (removeError) {
      setError(cleanIpcError(removeError, tr("移除 Provider 失败。", "Failed to remove the provider.")));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className={
        embedded ? "provider-manager-embedded-host" : "modal-backdrop"
      }
    >
      <form
        className={`provider-manager-modal provider-workbench ${embedded ? "embedded" : ""}`}
        onSubmit={submit}
      >
        {!embedded && (
          <div className="modal-header">
            <div>
              <h2>{tr("模型 Provider", "Model providers")}</h2>
              <p>{tr("选择兼容或原生协议，添加 Provider 并为任务选择模型。", "Choose compatible or native protocols and select a provider/model per task.")}</p>
            </div>
            <IconButton label={tr("关闭", "Close")} type="button" onClick={onClose}>
              <X size={18} />
            </IconButton>
          </div>
        )}

        {embedded && <header className="provider-workbench-header">
          <div><h3>{tr("模型与 API", "Models & APIs")}</h3><small>{tr("{count} 个自定义服务", "{count} custom service(s)", { count: customProviders.length })}</small></div>
          <ModelSetupActions compact />
        </header>}
        <div className="provider-manager-body">
          <aside className="provider-list" aria-label={tr("模型服务", "Model services")}>
            {hasPersonalChatGPT && <button type="button" className={personalSelected ? 'active' : ''} aria-pressed={personalSelected} onClick={() => setPersonalSelected(true)}>
              <span><strong>{tr('个人 ChatGPT', 'Personal ChatGPT')}</strong><small>{tr('账号授权 · 本地', 'Account authorization · Local')}</small></span>
              {personalSelected && <Check size={14} />}
            </button>}
            <button
              className={!personalSelected && !form.id ? "active add-provider" : "add-provider"}
              type="button"
              onClick={() => {
                setPersonalSelected(false);
                setForm(emptyProviderForm());
                setError("");
              }}
            >
              <Plus size={15} />
              {tr("新增 API", "Add API")}
            </button>
            {customProviders.map((provider) => (
              <button
                className={!personalSelected && form.id === provider.id ? "active" : ""}
                type="button"
                key={provider.id}
                aria-pressed={!personalSelected && form.id === provider.id}
                onClick={() => {
                  setPersonalSelected(false);
                  setForm(providerToForm(provider));
                  setError("");
                }}
              >
                <span>
                  <strong>{provider.name}</strong>
                  <small>{tr("{count} 个模型", "{count} model(s)", { count: provider.models?.length || 0 })}</small>
                </span>
                {!personalSelected && form.id === provider.id && <Check size={14} />}
              </button>
            ))}
          </aside>

          <div className="provider-editor">
            {personalSelected ? <PersonalChatGPTPanel onChanged={onChanged} /> : <>
            {!embedded && <ModelSetupActions compact />}
            {!editingProvider && (
              <div className="provider-presets">
                <span>{tr("常用服务", "Common services")}</span>
                <div>
                  {PROVIDER_PRESETS.map((preset) => (
                    <button
                      type="button"
                      key={preset.name}
                      className={
                        form.baseUrl === preset.baseUrl ? "active" : ""
                      }
                      onClick={() => {
                        setForm((current) => ({
                          ...current,
                          name: preset.name,
                          baseUrl: preset.baseUrl,
                          protocol: preset.protocol || "chat-completions",
                          modelsText: "",
                          modelsById: {},
                        }));
                        setError("");
                      }}
                    >
                      {preset.name}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <section className="provider-section provider-connection">
            <h4>{tr("连接配置", "Connection")}</h4>
            <div className="provider-form-grid">
              <label>
                <span>{tr("名称（可选）", "Name (optional)")}</span>
                <input
                  ref={nameRef}
                  className="text-field"
                  value={form.name}
                  maxLength={80}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      name: event.target.value,
                    }))
                  }
                  placeholder={tr("例如 OpenAI、OpenRouter、本地 Ollama", "For example: OpenAI, OpenRouter, or local Ollama")}
                />
              </label>
              <label>
                <span>API Base URL</span>
                <input
                  className="text-field"
                  value={form.baseUrl}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      baseUrl: event.target.value,
                    }))
                  }
                  placeholder="https://api.example.com/v1"
                />
              </label>
              <ProviderProtocolFields form={form} setForm={setForm} />
              <label className="provider-key-field">
                <span>
                  {editingProvider?.hasApiKey
                    ? tr("替换 API Key（可选）", "Replace API key (optional)")
                    : tr("API Key", "API key")}
                </span>
                <input
                  className="text-field"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={form.apiKey}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      apiKey: event.target.value,
                    }))
                  }
                  placeholder={
                    editingProvider?.hasApiKey
                      ? tr("已安全保存；留空保持不变", "Stored securely; leave blank to keep it")
                      : tr("云服务通常必填；本地无鉴权服务可留空", "Usually required for cloud services; optional for unauthenticated local APIs")
                  }
                />
              </label>
            </div>
            </section>

            <section className="provider-section provider-model-section">
            <div className="provider-model-heading">
              <div>
                <strong>{tr("模型 ID", "Model IDs")}</strong>
                <span>{tr("自动发现，或每行填写一个模型。", "Discover automatically, or enter one model per line.")}</span>
              </div>
              <button
                className="secondary-button"
                type="button"
                disabled={!form.baseUrl.trim() || discovering}
                onClick={() => void discoverModels()}
              >
                {discovering ? (
                  <LoaderCircle className="spin" size={14} />
                ) : (
                  <Search size={14} />
                )}
                {tr("自动发现", "Discover")}
              </button>
            </div>
            <textarea
              className="provider-models-input"
              value={form.modelsText}
              onChange={(event) =>
                setForm((current) => ({
                  ...current,
                  modelsText: event.target.value,
                }))
              }
              placeholder={"gpt-5.2\nqwen3-coder\nmy-local-model"}
              spellCheck={false}
            />
            <div className="provider-detection-summary">
              <span>{tr("{count} 个模型", "{count} model(s)", { count: modelIds.length })}</span>
            </div>
            <ModelVisionSettings modelIds={modelIds} modelsById={form.modelsById}
              onChange={(modelsById) => setForm((current) => ({ ...current, modelsById }))} />
            </section>
            {error && <p className="api-key-error">{error}</p>}
            </>}
          </div>
        </div>

        <div className="modal-footer api-key-footer">
          {!personalSelected && editingProvider && !editingProvider.environmentKey ? (
            <button
              className="danger-text-button"
              type="button"
              disabled={saving}
              onClick={() => void removeCurrentProvider()}
            >
              <Trash2 size={14} />
              {tr("移除 Provider", "Remove provider")}
            </button>
          ) : (
            <span />
          )}
          <div className="modal-footer-actions">
            <button
              className="secondary-button"
              type="button"
              onClick={onClose}
            >
              {embedded ? tr("返回通用设置", "Back to General") : tr("关闭", "Close")}
            </button>
            {!personalSelected && <button
              className="primary-button"
              type="submit"
              disabled={
                !form.baseUrl.trim() ||
                !modelIds.length ||
                saving
              }
            >
              {saving && <LoaderCircle className="spin" size={14} />}
              {form.id ? tr("保存修改", "Save changes") : tr("添加 Provider", "Add provider")}
            </button>}
          </div>
        </div>
      </form>
    </div>
  );
}

function ApplicationSettingsModal({
  task,
  creativePlugins,
  onCreativePluginChange,
  automaticRetry,
  onAutomaticRetryChange,
  onUpdateTask,
  onCreateRoleWithAgent,
  onCreateThemeWithAgent,
  appearance,
  initialSection = "general",
  startAddingProvider = false,
  theme,
  onThemeChange,
  providers,
  sandboxStatus,
  sandboxPreparing,
  onPrepareSandbox,
  workspacePath = "",
  onProvidersChanged,
  onProviderSaved,
  onNotice,
  onClose,
}) {
  const { tr } = useI18n();
  const [section, setSection] = useState(initialSection);
  const [closing, setClosing] = useState(false);
  const closeTimerRef = useRef(0);
  const requestClose = () => {
    if (closing) return;
    const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    if (reduced) {
      onClose();
      return;
    }
    setClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = 0;
      onClose();
    }, 135);
  };

  useEffect(() => () => {
    if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
  }, []);

  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === "Escape") requestClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, closing]);

  return (
    <div
      className="modal-backdrop application-settings-backdrop"
      data-closing={closing ? "true" : undefined}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <section
        className="application-settings-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="application-settings-title"
      >
        <header className="application-settings-header">
          <div>
            <span className="application-settings-mark">
              <AppGlyph />
            </span>
            <div>
              <h2 id="application-settings-title">
                {tr("AporiaX 设置", "AporiaX Settings")}
              </h2>
              <p>{tr("应用偏好与本地能力", "Application preferences and local capabilities")}</p>
            </div>
          </div>
          <IconButton label={tr("关闭设置", "Close settings")} onClick={requestClose}>
            <X size={18} />
          </IconButton>
        </header>

        <div className="application-settings-body">
          <nav
            className="application-settings-nav"
            aria-label={tr("设置分类", "Settings sections")}
          >
            <button
              type="button"
              className={section === "general" ? "active" : ""}
              onClick={() => setSection("general")}
            >
              <Settings2 size={16} />
              {tr("通用", "General")}
            </button>
            <button
              type="button"
              className={section === "models" ? "active" : ""}
              onClick={() => setSection("models")}
            >
              <KeyRound size={16} />
              {tr("模型与 API", "Models & APIs")}
            </button>
            <button type="button" className={section === 'account' ? 'active' : ''} onClick={() => setSection('account')}>
              <Users size={16} />{tr('账户', 'Account')}
            </button>
            <button type="button" className={section === 'personalization' ? 'active' : ''} onClick={() => setSection('personalization')}>
              <Palette size={16} />{tr('个性化', 'Personalization')}
            </button>
            <button
              type="button"
              className={section === "extensions" ? "active" : ""}
              onClick={() => setSection("extensions")}
            >
              <Zap size={16} />
              {tr("扩展与能力", "Extensions")}
            </button>
            <button type="button" className={section === 'agents' ? 'active' : ''} onClick={() => setSection('agents')}>
              <Users size={16} />{tr('专业角色', 'Professional roles')}
            </button>
            <button type="button" className={section === 'permissions' ? 'active' : ''} onClick={() => setSection('permissions')}>
              <ShieldCheck size={16} />{tr('权限与审批', 'Permissions & approvals')}
            </button>
            <button type="button" className={section === 'creative-plugins' ? 'active' : ''} onClick={() => setSection('creative-plugins')}>
              <Puzzle size={16} />{tr('创意插件', 'Creative plugins')}
            </button>
            <button type="button" className={section === 'community-market' ? 'active' : ''} onClick={() => setSection('community-market')}>
              <Store size={16} />{tr('社区插件市场', 'Community Marketplace')}
            </button>
            <button
              type="button"
              className={section === "about" ? "active" : ""}
              onClick={() => setSection("about")}
            >
              <Info size={16} />
              {tr("关于", "About")}
            </button>
          </nav>

          <main className={`application-settings-content ${section}-section`}>
            <div key={section} className="settings-section-stage">
            {section === 'personalization' ? <PersonalizationSettings appearance={appearance} theme={theme} onCreateWithAgent={onCreateThemeWithAgent} /> : section === 'account' ? <AccountSettings /> : section === "permissions" ? (
              <PermissionsSettings task={task} onUpdateTask={onUpdateTask} sandboxStatus={sandboxStatus} sandboxPreparing={sandboxPreparing} onPrepareSandbox={onPrepareSandbox} />
            ) : section === "creative-plugins" ? <CreativePluginsSettings preferences={creativePlugins} onChange={onCreativePluginChange} /> : section === "community-market" ? <CommunityMarketSettings /> : section === "agents" ? (
              <ProfessionalRolesSettings task={task} providers={providers} onUpdateTask={onUpdateTask} onCreateWithAgent={onCreateRoleWithAgent} />
            ) : section === "general" ? (
              <>
                <div className="application-settings-intro">
                  <h3>{tr("通用", "General")}</h3>
                </div>

                <section className="preference-card">
                  <div className="preference-card-heading">
                    <span>
                      <Languages size={17} />
                    </span>
                    <div>
                      <strong>{tr("界面语言", "Interface language")}</strong>
                      <p>
                        {tr(
                          "影响应用界面和之后生成的回复，不改写已有内容。",
                          "Applies to the interface and future replies without rewriting existing content.",
                        )}
                      </p>
                    </div>
                  </div>
                  <LanguageSwitch />
                </section>

                <section className="preference-card appearance-preference">
                  <div className="preference-card-heading">
                    <span>
                      <Palette size={17} />
                    </span>
                    <div>
                      <strong>{tr("外观", "Appearance")}</strong>
                      <p>{tr("选择适合当前环境的界面明暗。", "Choose the appearance that fits your environment.")}</p>
                    </div>
                  </div>
                  <div
                    className="appearance-options"
                    role="group"
                    aria-label={tr("外观主题", "Appearance theme")}
                  >
                    <button
                      type="button"
                      className={theme === "light" ? "active" : ""}
                      onClick={() => onThemeChange("light")}
                    >
                      <Sun size={16} />
                      <span>{tr("日间", "Light")}</span>
                      {theme === "light" && <Check size={14} />}
                    </button>
                    <button
                      type="button"
                      className={theme === "dark" ? "active" : ""}
                      onClick={() => onThemeChange("dark")}
                    >
                      <Moon size={16} />
                      <span>{tr("夜间", "Dark")}</span>
                      {theme === "dark" && <Check size={14} />}
                    </button>
                  </div>
                </section>

                <section className="preference-card auto-retry-preference">
                  <div className="auto-retry-heading">
                    <div className="preference-card-heading">
                      <span><RotateCcw size={17} /></span>
                      <div>
                        <strong>{tr("任务自动重试", "Automatic task retry")}</strong>
                        <p>{tr("仅控制整轮任务失败后从检查点自动续跑的次数（不含首次运行）。断网重连等待与单次请求临时恢复由运行控制独立处理，不消耗此处次数；登录失效、额度不足或手动停止不会自动重试。退出应用后停止重试。", "Controls only full-turn checkpoint auto-retries after failure (excluding the initial run). Network reconnect waits and single-request recovery are handled separately and do not consume this count; auth failures, quota exhaustion, and manual stops never auto-retry. Retries stop when you quit.")}</p>
                      </div>
                    </div>
                    <Switch checked={automaticRetry.enabled} label={tr("启用自动重试", "Enable automatic retry")}
                      onChange={enabled => onAutomaticRetryChange({ ...automaticRetry, enabled })} />
                  </div>
                  <div className="auto-retry-limit" data-enabled={automaticRetry.enabled}>
                    <div className="auto-retry-limit-label">
                      <span>{tr("最多重试次数", "Maximum retries")}</span>
                      <small>{tr("不含首次运行", "Excludes the initial run")}</small>
                    </div>
                    <div className="auto-retry-counts" role="group" aria-label={tr("最多重试次数（不含首次）", "Maximum retries (excluding the initial run)")}>
                      {Array.from({ length: AUTO_RETRY_MAX }, (_, index) => index + 1).map(attempts => (
                        <button key={attempts} type="button" disabled={!automaticRetry.enabled} aria-pressed={automaticRetry.attempts === attempts}
                          aria-label={tr("{count} 次", "{count} retries", { count: attempts })}
                          onClick={() => onAutomaticRetryChange({ ...automaticRetry, attempts })}>
                          {attempts}
                        </button>
                      ))}
                    </div>
                  </div>
                </section>

                <section className="preference-card">
                  <div className="preference-card-heading">
                    <span>
                      <Brain size={17} />
                    </span>
                    <div>
                      <strong>{tr("模型服务", "Model services")}</strong>
                      <p>
                        {providers.length
                          ? tr(
                              "已连接 {providers} 个 Provider，共 {models} 个模型。",
                              "{providers} provider(s) connected with {models} model(s).",
                              {
                                providers: providers.length,
                                models: providers.reduce(
                                  (count, provider) =>
                                    count + (provider.models?.length || 0),
                                  0,
                                ),
                              },
                            )
                          : tr(
                              "尚未添加模型 Provider。",
                              "No model provider has been added yet.",
                            )}
                      </p>
                    </div>
                  </div>
                  <button
                    className="preference-action"
                    type="button"
                    onClick={() => setSection("models")}
                  >
                    {tr("管理", "Manage")}
                    <ArrowRight size={14} />
                  </button>
                </section>

                <section className="preference-card">
                  <div className="preference-card-heading">
                    <span
                      className={
                        sandboxStatus?.available ||
                        sandboxStatus?.localAvailable
                          ? "ready"
                          : ""
                      }
                    >
                      <ShieldCheck size={17} />
                    </span>
                    <div>
                      <strong>{tr("本地执行边界", "Local execution boundary")}</strong>
                      <p>
                        {sandboxStatus?.available
                          ? tr(
                              "Docker 强隔离已就绪：默认断网、只读系统，仅工作区可写。",
                              "Docker strong isolation is ready: offline by default, read-only system, workspace-only writes.",
                            )
                          : tr(
                              "默认使用本地临时工作区自动执行。Docker 可有可无，仅用于加强系统级安全隔离。",
                              "Commands run automatically in a local temporary workspace. Docker is optional and only adds stronger system isolation.",
                            )}
                      </p>
                    </div>
                  </div>
                  <span className="preference-status">
                    {sandboxStatus?.available
                      ? tr("强隔离", "Strong isolation")
                      : tr("本地沙箱", "Local sandbox")}
                  </span>
                </section>
              </>
            ) : section === "models" ? (
              <ProviderManagerModal
                embedded
                startAdding={startAddingProvider}
                providers={providers}
                onClose={() => setSection("general")}
                onChanged={onProvidersChanged}
                onSaved={onProviderSaved}
                onNotice={onNotice}
              />
            ) : section === "extensions" ? (
              <ExtensionsSettings
                workspacePath={workspacePath}
                onNotice={onNotice}
              />
            ) : (
              <section className="application-about">
                <span className="application-about-mark">
                  <AppGlyph />
                </span>
                <span className="application-about-kicker">AporiaX</span>
                <h3>Every problem begins with an aporia.</h3>
                <p>每个答案，都始于一个尚未解开的疑问。</p>
                <div className="application-about-principles">
                  <div>
                    <strong>Route</strong>
                    <span>{tr("看见行动路径", "See the path of action")}</span>
                  </div>
                  <div>
                    <strong>Evidence</strong>
                    <span>{tr("保留判断依据", "Preserve the evidence")}</span>
                  </div>
                  <div>
                    <strong>Anchor</strong>
                    <span>{tr("跨轮快照，安全回退", "Cross-turn snapshots, safe return")}</span>
                  </div>
                </div>
                <div className="application-author-credit">
                  <strong>
                    {tr(
                      "由 SeaLandX 设计与开发",
                      "Designed and built by SeaLandX",
                    )}
                  </strong>
                </div>
                <TutorialLink />
                <AppUpdateControls />
                <span className="application-preview-label">
                  {tr("本地优先 · Preview", "Local-first · Preview")}
                </span>
              </section>
            )}
            </div>
          </main>
        </div>
      </section>
    </div>
  );
}

function App() {
  const { language, tr } = useI18n();
  useEffect(() => { void window.desktop?.desktopPet?.setLanguage?.(language)?.catch(() => undefined); }, [language]);
  const [tasks, setTasks, taskStore] = useTaskStore(readStartupTasks);
  const [creativePlugins, setCreativePlugins] = useState(() => {
    try { return normalizeCreativePlugins(JSON.parse(localStorage.getItem(CREATIVE_PLUGINS_KEY))); }
    catch { return normalizeCreativePlugins(null); }
  });
  const creativePluginsRef = useRef(creativePlugins);
  const projectKnowledgeEnabled = isCreativePluginEnabled(creativePlugins, "understanding");
  const [automaticRetry, setAutomaticRetry] = useState(() => {
    try { return normalizeAutoRetry(JSON.parse(localStorage.getItem(AUTO_RETRY_KEY))); }
    catch { return normalizeAutoRetry(null); }
  });
  const autoRetrySettings = useRef(automaticRetry);
  const [pendingAutomaticRetries, setPendingAutomaticRetries] = useState({});
  const automaticRetryQueue = useRef(null);
  const launchAutomaticRetry = useRef(null);
  if (!automaticRetryQueue.current) automaticRetryQueue.current = createAutoRetryQueue({
    onChange(taskId, pending) {
      setPendingAutomaticRetries(current => {
        const next = { ...current };
        if (pending) next[taskId] = pending;
        else delete next[taskId];
        return next;
      });
    },
  });
  useEffect(() => () => automaticRetryQueue.current.clear(), []);
  const changeAutomaticRetry = value => {
    const next = normalizeAutoRetry(value);
    autoRetrySettings.current = next;
    setAutomaticRetry(next);
    automaticRetryQueue.current.clear();
    try { localStorage.setItem(AUTO_RETRY_KEY, JSON.stringify(next)); } catch { /* session preference still applies */ }
  };
  const [sessionUi] = useState(readSessionUi);
  const [clarificationFocus, setClarificationFocus] = useState(null);
  const [desktopTaskRequest, setDesktopTaskRequest] = useState(null);
  const [activeTaskId, setActiveTaskId] = useState(
    () => chooseRestoredTaskId(tasks, sessionUi?.taskId),
  );
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [newTaskProjectId, setNewTaskProjectId] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [externalControlOpen, setExternalControlOpen] = useState(false);
  const [externalControlRunId, setExternalControlRunId] = useState("");
  useEffect(() => {
    const unsubscribe = window.desktop?.control?.subscribe?.((event) => {
      if (event?.type !== "open") return;
      setExternalControlRunId(event.runId || "");
      setExternalControlOpen(true);
    });
    return typeof unsubscribe === "function" ? unsubscribe : undefined;
  }, []);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "1",
  );
  const [sidebarRendered, setSidebarRendered] = useState(() => !sidebarCollapsed);
  useEffect(() => {
    if (!sidebarCollapsed) {
      setSidebarRendered(true);
      return undefined;
    }
    const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    if (reduced) {
      setSidebarRendered(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setSidebarRendered(false), 185);
    return () => window.clearTimeout(timer);
  }, [sidebarCollapsed]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    const unsubscribe = window.desktop?.tasks?.onStorageNotice?.((payload) => {
      if (payload?.kind !== "sqlite-rebuild-low-disk") return;
      const beforeGb = ((Number(payload.beforeBytes) || 0) / (1024 ** 3)).toFixed(1);
      const neededMb = Math.max(128, Math.ceil((Number(payload.requiredBytes) || 0) / (1024 ** 2)));
      setNotice(
        tr(
          "运行日志库当前占用约 {size} GB，因磁盘剩余空间不足已暂缓压缩；腾出约 {need} MB 空间后重启即可自动释放。",
          "The run journal currently uses ~{size} GB and skipped compaction due to low disk space; free ~{need} MB and restart to reclaim it automatically.",
          { size: beforeGb, need: neededMb },
        ),
      );
    });
    return typeof unsubscribe === "function" ? unsubscribe : undefined;
  }, [tr]);
  const changeCreativePlugin = (id, enabled) => {
    const next = normalizeCreativePlugins({ ...creativePluginsRef.current, [id]: enabled });
    creativePluginsRef.current = next;
    setCreativePlugins(next);
    try { localStorage.setItem(CREATIVE_PLUGINS_KEY, JSON.stringify(next)); }
    catch { setNotice(tr("插件设置未能保存，仅在本次运行中生效。", "Plugin settings could not be saved. They apply only for this session.")); }
  };
  const [completionNotice, setCompletionNotice] = useState(null);
  const [providerRecords, setProviders] = useState([]);
  const { account } = useAccount();
  const providers = useMemo(() => providerRecords.map(provider => projectCloudProvider(provider, account)), [providerRecords, account]);
  const [startAddingProvider, setStartAddingProvider] = useState(false);
  const [providersReady, setProvidersReady] = useState(false);
  const [resumeNewTaskAfterProvider, setResumeNewTaskAfterProvider] =
    useState(false);
  const [applicationSettingsOpen, setApplicationSettingsOpen] =
    useState(false);
  const [applicationSettingsSection, setApplicationSettingsSection] =
    useState("general");
  const [roleCreationRequest, setRoleCreationRequest] = useState(null);
  const [sandboxStatus, setSandboxStatus] = useState(null);
  const [sandboxPreparing, setSandboxPreparing] = useState(false);
  const [runningTaskIds, setRunningTaskIds] = useState(() => new Set());
  const [activeRunIdsByTask, setActiveRunIdsByTask] = useState({});
  const [pausedTaskIds, setPausedTaskIds] = useState(() => new Set());
  // Witness is now the visible, append-only run monitor. Keep the legacy
  // event branches inert until they are removed from the renderer protocol.
  const setRunStatus = () => {};
  const [approvalsByTask, setApprovalsByTask] = useState({});
  const [approvalResponding, setApprovalResponding] = useState(false);
  const [storageReady, setStorageReady] = useState(false);
  const [theme, setTheme] = useState(readSavedTheme);
  const appearance = useAppearance(theme, setTheme);
  const [welcomeOpen, setWelcomeOpen] = useState(
    () => FORCE_WELCOME_EACH_LAUNCH || !sessionUi?.welcomeDismissed,
  );
  const [updateNotice, setUpdateNotice] = useState(null);
  const dismissedUpdateKeyRef = useRef("");
  const runsRef = useRef(new Map());
  const tasksRef = useRef(tasks);
  const taskCheckpoint = useRef(null);

  const activeTask = tasks.find((task) => task.id === activeTaskId) || null;
  const projectCatalog = useRef([]);
  const fields = ["id","title","workspaceName","workspacePath","projectId","knowledgeEnabled","knowledgeProjectId","createdAt"];
  if (tasks.length !== projectCatalog.current.length || tasks.some((task,i) => fields.some(key => projectCatalog.current[i][key] !== task[key])))
    projectCatalog.current = tasks.map(task => Object.fromEntries(fields.map(key => [key, task[key]])));
  const projectTasks = projectCatalog.current;
  const projects = useMemo(() => buildWorkspaceProjects(projectTasks), [projectTasks]);
  const desktopPetContext = useRef(null);
  const desktopPetDialogue = useRef(null);
  desktopPetContext.current = (includeProjects, taskQuery, dialogueQuery) => {
    if (dialogueQuery) {
      if (!storageReady && window.desktop?.tasks) return { dialogue: { status: "history_not_ready" } };
      desktopPetDialogue.current ||= createDesktopPetDialogueIndex();
      return desktopPetDialogue.current.lookup(buildWorkspaceProjects(tasksRef.current), dialogueQuery, activeTaskId).then(dialogue => ({ dialogue }));
    }
    if (taskQuery === "recent" || taskQuery === "completed") {
      return { recentTasks: recentPetTaskSummaries(tasksRef.current, taskQuery) };
    }
    if (includeProjects) return {
      // Only the existing project index, never task messages, results, or drafts.
      projects: projects.filter(project => project.path).slice(0, 300).map(project => ({
        path: project.path, name: project.name,
        aliases: project.tasks.slice(-16).map(task => task.title),
        knowledgeIds: isCreativePluginEnabled(creativePlugins, "understanding")
          ? [...new Set(project.tasks.filter(task => task.knowledgeEnabled && task.knowledgeProjectId).map(task => task.knowledgeProjectId))].slice(0, 8)
          : [],
      })),
    };
    return resolveDesktopPetModel(providers, activeTask);
  };
  useEffect(() => {
    const api = window.desktop?.desktopPet;
    return api?.onContextRequest?.(({ requestId, projects: includeProjects, taskQuery, dialogueQuery }) => {
      void Promise.resolve()
        .then(() => desktopPetContext.current(includeProjects === true, taskQuery, dialogueQuery))
        .catch(() => null)
        .then(value => api.contextResult(requestId, value))
        .catch(() => undefined);
    });
  }, []);
  const activeRunId = activeTaskId
    ? activeRunIdsByTask[activeTaskId] || null
    : null;
  const runPaused = activeTaskId ? pausedTaskIds.has(activeTaskId) : false;
  const approval = activeTaskId
    ? approvalsByTask[activeTaskId]?.[0] || null
    : null;
  const setTaskPaused = (taskId, paused) => {
    if (!taskId) return;
    setPausedTaskIds((current) => {
      const next = new Set(current);
      if (paused) next.add(taskId);
      else next.delete(taskId);
      return next;
    });
  };
  const setTaskApproval = (taskId, nextApproval, resolvedId = '') => {
    if (!taskId) return;
    setApprovalsByTask((current) => {
      const next = { ...current };
      const pending = current[taskId] || [];
      const queue = nextApproval ? [...pending.filter(item => item.id !== nextApproval.id), nextApproval]
        : resolvedId ? pending.filter(item => item.id !== resolvedId) : [];
      if (queue.length) next[taskId] = queue;
      else delete next[taskId];
      return next;
    });
  };

  const openApplicationSettings = (section = "general", addProvider = false) => {
    setStartAddingProvider(addProvider);
    setApplicationSettingsSection(section);
    setApplicationSettingsOpen(true);
  };

  const requestNewTask = (projectId = "") => {
    const requestedProjectId =
      typeof projectId === "string"
        ? projectId
        : activeTask?.projectId || "";
    setNewTaskProjectId(
      requestedProjectId || activeTask?.projectId || "",
    );
    if (!providersReady) {
      setNotice(tr("正在加载模型配置，请稍候", "Loading model configuration"));
      return;
    }
    if (!getAvailableModels(providers).length) {
      setResumeNewTaskAfterProvider(true);
      setNewTaskOpen(false);
      openApplicationSettings("models");
      setNotice(
        tr(
          "先连接一个模型 API，保存后会继续创建任务",
          "Connect a model API first. Task creation will continue after you save it.",
        ),
      );
      return;
    }
    setResumeNewTaskAfterProvider(false);
    setNewTaskOpen(true);
  };

  const reloadProviders = async () => {
    if (!window.desktop?.providers?.list) {
      setProviders([]);
      setProvidersReady(true);
      return [];
    }
    try {
      const nextProviders = await window.desktop.providers.list();
      setProviders(nextProviders);
      return nextProviders;
    } finally {
      setProvidersReady(true);
    }
  };

  const refreshSandboxStatus = async () => {
    if (!window.desktop?.sandbox?.status) return null;
    try {
      const status = await window.desktop.sandbox.status();
      setSandboxStatus(status);
      return status;
    } catch (error) {
      const status = {
        available: false,
        state: "error",
        detail: cleanIpcError(error, tr("无法检测命令沙箱", "Unable to inspect the command sandbox")),
      };
      setSandboxStatus(status);
      return status;
    }
  };

  useEffect(() => window.desktop?.providers?.onChanged?.(() => {
    void reloadProviders().catch(() => {});
  }), []);

  useEffect(() => {
    tasksRef.current = tasks;
  }, [tasks]);


  useEffect(() => {
    // The desktop bridge refreshes its bounded preview after durable commits.
    // This legacy cache is only used by the browser / older bridges.
    if (window.desktop?.tasks?.patch) return undefined;
    const timeout = window.setTimeout(() => {
      cacheTasksLocally(tasks);
    }, 750);
    return () => window.clearTimeout(timeout);
  }, [tasks]);

  useEffect(() => {
    localStorage.setItem(
      SIDEBAR_COLLAPSED_KEY,
      sidebarCollapsed ? "1" : "0",
    );
  }, [sidebarCollapsed]);

  useEffect(() => {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute(
        "content",
        theme === "dark" ? "#14161a" : "#f3f4f6",
      );
  }, [theme]);

  useEffect(() => {
    let active = true;
    let previewTimer;
    const queueDesktopPreview = (snapshot) => {
      if (!active) return;
      window.clearTimeout(previewTimer);
      previewTimer = window.setTimeout(() => {
        try {
          localStorage.setItem(DESKTOP_TASK_PREVIEW_KEY, serializeDesktopTaskPreview(snapshot));
        } catch { /* Desktop history remains authoritative. */ }
      }, 10_000);
    };
    const hydrateTasks = async () => {
      let historyLoaded = false;
      if (!window.desktop?.tasks) {
        if (active) setStorageReady(true);
        return;
      }
      try {
        const desktopTasks = window.desktop.tasks;
        const [storedTasks, recoverableRuns = []] = await Promise.all([
          desktopTasks.load(), window.desktop.harness?.recoverableRuns?.(),
        ]);
        const historyDiagnostics = await desktopTasks.diagnostics?.() || [];
        if (!active) return;
        const writable = !historyDiagnostics.some((item) => item.code === "TASK_INDEX_CORRUPT");
        if (!writable) {
          setNotice(tr("部分历史需要恢复，原始文件已保留；请勿用缓存覆盖。", "Some history needs recovery. Original files were preserved; do not replace them with cached data."));
          return;
        }
        // A missing disk store can import a legacy browser cache once.
        // Never import a desktop preview or replace an intentional empty store.
        const importedTasks = storedTasks === null && historyDiagnostics.length === 0 &&
          localStorage.getItem(DESKTOP_TASK_PREVIEW_KEY) === null ? readSavedTasks() : [];
        let hydratedTasks = storedTasks ?? importedTasks;
        if (!desktopTasks.patch && importedTasks.length) await desktopTasks.save(importedTasks);
        const recoverySummary = mergeRecoverableRunsWithSummary(
          hydratedTasks || [],
          recoverableRuns,
          tr,
        );
        hydratedTasks = normalizeTaskProjects(recoverySummary.tasks);
        if (!active) return;
        if (desktopTasks.patch) {
          taskCheckpoint.current = createTaskCheckpointWriter({
            baseline: storedTasks ?? [],
            save: (patch) => desktopTasks.patch(patch),
            onCommitted: historyDiagnostics.length ? undefined : queueDesktopPreview,
            onResult: (result) => reportTaskSaveResult(result),
            onError: (error) => reportTaskSaveError(error),
          });
          if (storedTasks !== null && !historyDiagnostics.length) queueDesktopPreview(storedTasks);
        }
        historyLoaded = true;
        setTasks(hydratedTasks);
        setActiveTaskId(
          chooseRestoredTaskId(hydratedTasks, sessionUi?.taskId),
        );
        if (historyDiagnostics.length) {
          setNotice(tr("部分历史需要恢复，原始文件已保留；请勿用缓存覆盖。", "Some history needs recovery. Original files were preserved; do not replace them with cached data."));
        } else if (recoverySummary.mergedTaskCount > 0) {
          setNotice(formatRecoverableNotice(recoverySummary, tr));
        }
      } catch {
        if (active) setNotice(tr("任务历史加载失败，缓存仅供查看；已暂停自动保存以保护原件。", "History failed to load. Cache is view-only; automatic saving is paused to preserve the originals."));
      } finally {
        if (active) setStorageReady(historyLoaded);
      }
    };
    void hydrateTasks();
    const handleBeforeUnload = () => { void taskCheckpoint.current?.flush?.(); };
    const unsubscribeFlushRequest = window.desktop?.tasks?.onFlushRequest?.(
      () => taskCheckpoint.current?.flush?.(),
    );
    window.addEventListener("beforeunload", handleBeforeUnload);
    window.addEventListener("pagehide", handleBeforeUnload);
    return () => {
      active = false;
      unsubscribeFlushRequest?.();
      window.removeEventListener("beforeunload", handleBeforeUnload);
      window.removeEventListener("pagehide", handleBeforeUnload);
      const writer = taskCheckpoint.current;
      taskCheckpoint.current = null;
      void writer?.close?.();
      window.clearTimeout(previewTimer);
    };
  }, []);

  useEffect(() => {
    if (activeTaskId) writeSessionUi({ taskId: activeTaskId });
  }, [activeTaskId]);

  function reportTaskSaveResult(result) {
    if (result?.ok !== false) return;
    const failed = result.failed || [];
    const oversized = failed.filter(item => item.code === "TASK_JSON_TOO_LARGE");
    if (oversized.length && oversized.length === failed.length) {
      setNotice(tr(
        "有 {count} 个任务超过 200 MB，本次未保存这些任务，原有记录仍保留。",
        "{count} task(s) exceeded 200 MB and were not saved. Existing records were preserved.",
        { count: oversized.length },
      ));
    } else if (failed.length) {
      reportTaskSaveError();
    }
  }

  function reportTaskSaveError(error) {
    if (/TASK_STORE_(?:REVISION_CONFLICT|RECOVERY_REQUIRED)/.test(String(error?.message || error))) {
      setNotice(tr("任务历史已变化或需要恢复。为保护原件，已暂停自动保存，请重新打开应用后核对。", "Task history changed or needs recovery. Autosave was paused to protect the originals. Reopen the app and check your history."));
      return;
    }
    setNotice(tr("任务检查点保存失败", "Failed to save the task checkpoint"));
  }

  useEffect(() => {
    if (!storageReady || !window.desktop?.tasks) return undefined;
    if (taskCheckpoint.current) {
      taskCheckpoint.current.update(tasks);
      return undefined;
    }
    const timeout = window.setTimeout(() => {
      void window.desktop.tasks.save(tasks).then(reportTaskSaveResult).catch(reportTaskSaveError);
    }, 350);
    return () => window.clearTimeout(timeout);
  }, [storageReady, tasks]);

  useEffect(() => {
    void reloadProviders().catch(() => {
      setProviders([]);
      setProvidersReady(true);
      setNotice(tr("模型 Provider 加载失败", "Failed to load model providers"));
    });
    void refreshSandboxStatus();
  }, []);

  useEffect(() => {
    if (!providersReady || !providers.length) return;
    setTasks((current) => {
      let changed = false;
      const next = current.map((task) => {
        const selection = getModel(
          providers,
          task.providerId,
          task.modelId,
        );
        if (!selection.providerId && !selection.id) return task;
        if (
          (task.providerId || "") === (selection.providerId || "") &&
          (task.modelId || "") === (selection.id || "")
        ) {
          return task;
        }
        changed = true;
        return {
          ...task,
          providerId: selection.providerId,
          modelId: selection.id,
          thinking: selection.supportsThinking
            ? task.thinking
            : false,
        };
      });
      return changed ? next : current;
    });
  }, [providersReady, providers]);

  useHarnessEvents({
    language,
    tr,
    runsRef,
    setTasks,
    setRunPaused: setTaskPaused,
    setRunStatus,
    setSandboxStatus,
    setApproval: setTaskApproval,
    normalizeWorkspacePath,
    onNativeVisionDisabled: () => {
      void reloadProviders();
      setNotice(
        tr(
          "该模型看图失败，已改为无视觉",
          "This model failed to read images; vision was turned off",
        ),
      );
    },
  });

  useEffect(() => {
    return window.desktop?.notifications?.onTaskRequested?.(setDesktopTaskRequest);
  }, []);

  useEffect(() => {
    if (!desktopTaskRequest) return;
    const { taskId, clarificationId, approvalId, assistantId, source } = desktopTaskRequest;
    const taskExists = tasksRef.current.some(task => task.id === taskId);
    if (!taskExists && !storageReady) return; // A reminder may arrive during task history hydration.
    setDesktopTaskRequest(null);
    if (!taskExists) return;
    setActiveTaskId(taskId);
    if (clarificationId || source === "desktop-pet") {
      setClarificationFocus({ taskId, questionId: clarificationId, approvalId, assistantId, at: Date.now() });
    }
    if (source === "desktop-pet") {
      setApplicationSettingsOpen(false);
      setExternalControlOpen(false);
    }
    writeSessionUi({ welcomeDismissed: true, taskId });
    setWelcomeOpen(false);
  }, [desktopTaskRequest, storageReady]);

  useEffect(() => {
    if (!notice) return undefined;
    const timeout = window.setTimeout(() => setNotice(""), 3200);
    return () => window.clearTimeout(timeout);
  }, [notice]);

  useEffect(() => {
    if (!window.desktop?.update?.check) return undefined;
    const check = () => { void window.desktop.update.check({ force: false }).catch(() => {}); };
    const timeout = window.setTimeout(check, 2_000);
    const interval = window.setInterval(check, 30 * 60_000);
    window.addEventListener("online", check);
    window.addEventListener("focus", check);
    return () => {
      window.clearTimeout(timeout); window.clearInterval(interval);
      window.removeEventListener("online", check); window.removeEventListener("focus", check);
    };
  }, []);

  useEffect(() => {
    if (!window.desktop?.update?.subscribe) return undefined;
    return window.desktop.update.subscribe((next) => {
      if (next?.phase !== "available" && next?.phase !== "downloaded") { setUpdateNotice(null); return; }
      const key = updateToastKey(next);
      if (!key || dismissedUpdateKeyRef.current === key) return;
      setUpdateNotice(next);
    });
  }, []);

  useEffect(() => {
    if (!completionNotice) return undefined;
    const timeout = window.setTimeout(
      () => setCompletionNotice(null),
      10_000,
    );
    return () => window.clearTimeout(timeout);
  }, [completionNotice]);

  useEffect(() => {
    const handleKeyDown = (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "n") {
        event.preventDefault();
        requestNewTask();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "b") {
        event.preventDefault();
        setSidebarCollapsed((current) => !current);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeTask?.projectId, providers, providersReady, tr]);

  const updateActiveTask = (patch) => {
    if (activeRunId && patch.providerId && patch.modelId && taskModelChanged(runsRef.current.get(activeRunId), patch)) {
      setNotice(tr("模型已选择。暂停后点继续，可用这个模型接着做。", "Model selected. Pause and resume to continue this turn with it."));
    }
    const normalizedPatch =
      Object.prototype.hasOwnProperty.call(patch, "workspacePath")
        ? {
            ...patch,
            workspaceName:
              patch.workspaceName ||
              getFolderName(patch.workspacePath) ||
              tr("无工作区", "No workspace"),
            projectId: projectIdForWorkspace(patch.workspacePath),
            knowledgeEnabled: false,
            knowledgeProjectId: "",
          }
        : patch;
    setTasks((current) =>
      current.map((task) =>
        task.id === activeTaskId
          ? { ...task, ...normalizedPatch }
          : task,
      ),
    );
  };

  const renameTaskById = (taskId, title) => {
    const nextTitle = String(title || "").trim();
    if (!nextTitle) return false;
    setTasks((current) =>
      current.map((task) =>
        task.id === taskId ? { ...task, title: nextTitle } : task,
      ),
    );
    setNotice(tr("任务已重命名", "Task renamed"));
    return true;
  };

  const createTask = (input) => {
    const task = {
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      messages: [],
      ...input,
      projectId:
        input.projectId || projectIdForWorkspace(input.workspacePath),
    };
    setTasks((current) => [task, ...current]);
    setActiveTaskId(task.id);
    setNewTaskOpen(false);
    setSettingsOpen(false);
    setNotice(tr("任务已创建", "Task created"));
  };

  const deleteTask = (taskId) => {
    if (!storageReady && window.desktop?.tasks?.patch) return false;
    if (runningTaskIds.has(taskId)) {
      setNotice(
        tr(
          "任务正在运行，请先停止任务再删除。",
          "This task is running. Stop it before deleting.",
        ),
      );
      return false;
    }
    const currentTasks = tasksRef.current;
    const taskIndex = currentTasks.findIndex((task) => task.id === taskId);
    if (taskIndex < 0) return false;
    automaticRetryQueue.current.cancel(taskId);
    const remainingTasks = currentTasks.filter((task) => task.id !== taskId);
    const nextActiveTask =
      remainingTasks[Math.min(taskIndex, remainingTasks.length - 1)] ||
      remainingTasks[0] ||
      null;
    taskCheckpoint.current?.remove(taskId);
    setTasks(remainingTasks);
    setActiveTaskId((current) =>
      current === taskId ? nextActiveTask?.id || null : current,
    );
    setSettingsOpen(false);
    setNotice(tr("任务已删除，工作区文件保持不变", "Task deleted; workspace files were left unchanged"));
    return true;
  };

  const sendRef = useRef(null);
  const dispatchQueued = taskId => {
    const next = taskStore.getSnapshot().find(t => t.id === taskId)?.messages.find(m => m.role === 'user' && m.queued);
    if (!next || hasRendererTaskRun(runsRef.current, taskId)) return false;
    queueMicrotask(() => {
      if (!hasRendererTaskRun(runsRef.current, taskId))
        sendRef.current?.("", [], { force: true, taskId, userMessageId: next.id });
    });
    return true;
  };
  const sendMessage = (content, attachments = [], request = {}) => {
    if (typeof window.desktop?.harness?.run !== "function") {
      setNotice(tr("请在 Electron 桌面端运行 Harness", "Run the Harness in the Electron desktop app"));
      return false;
    }
    if (!providers.length) {
      openApplicationSettings("models");
      setNotice(tr("请先添加一个模型 Provider", "Add a model provider first"));
      return false;
    }
    const targetTask = request.taskId
      ? taskStore.getSnapshot().find((task) => task.id === request.taskId)
      : activeTask;
    if (!targetTask) return false;
    if (request.force && [...runsRef.current.values()].some(run => run.taskId === targetTask.id && run.modelHandoff)) return false;
    if (!request.automaticRetryAttempt) automaticRetryQueue.current.cancel(targetTask.id);
    const targetRunEntry = [...runsRef.current.entries()].find(
      ([, run]) => run.taskId === targetTask.id,
    );
    const targetRunId = targetRunEntry?.[0] || null;

    if (targetRunId && !request.force) {
      const steeringOwner = targetRunEntry[1];
      const createdAt = new Date().toISOString();
      if (
        window.desktop.harness.steer
      ) {
        const steeringMessage = {
          id: crypto.randomUUID(),
          role: "user",
          content,
          attachments,
          steeringStatus: "pending",
          steeringRunId: targetRunId,
          createdAt,
        };
        setTasks((current) =>
          current.map((task) =>
            task.id === targetTask.id
              ? {
                  ...task,
                  messages: [...task.messages, steeringMessage],
                }
              : task,
          ),
        );
        void window.desktop.harness
          .steer({
            runId: targetRunId,
            message: steeringMessage,
          })
          .then((accepted) => {
            if (accepted) return;
            throw new Error("The active run no longer accepts steering.");
          })
          .catch(() => {
            setTasks((current) =>
              current.map((task) =>
                task.id === targetTask.id
                  ? {
                      ...task,
                      messages: task.messages.map((message) =>
                        message.id === steeringMessage.id && message.steeringStatus === "pending" && !message.queued
                          ? {
                              ...message,
                              steeringStatus: "failed",
                              ...(steeringOwner.autoRetryCancelled ? {} : { queued: true, queuedAt: new Date().toISOString() }),
                            }
                          : message,
                      ),
                    }
                  : task,
              ),
            );
            if (steeringOwner.autoRetryCancelled || steeringOwner.modelHandoff) return;
            if (dispatchQueued(targetTask.id)) return;
            setNotice(
              tr(
                "即时纠偏未能接入，已自动转入下一轮队列",
                "Live steering could not be applied and was queued for the next turn",
              ),
            );
          });
        setNotice(
          tr(
            "新要求已发送：立即调整模型生成，已开始的操作完成后接入",
            "Guidance sent: redirecting generation; in-flight operations finish first",
          ),
        );
        return true;
      }
      const queuedMessage = {
        id: crypto.randomUUID(),
        role: "user",
        content,
        attachments,
        queued: true,
        queuedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      };
      setTasks((current) =>
        current.map((task) =>
          task.id === targetTask.id
            ? {
                ...task,
                messages: [...task.messages, queuedMessage],
              }
            : task,
        ),
      );
      setNotice(
        tr(
          "追问已加入队列，当前任务结束后自动继续",
          "Follow-up queued and will run after the current task",
        ),
      );
      return true;
    }

    const selectedModel = getModel(providers, targetTask.providerId, targetTask.modelId);
    if (!selectedModel.id || selectedModel.disabled) {
      setNotice(selectedModel.disabledReasonZh || selectedModel.disabledReasonEn
        ? `${tr(selectedModel.disabledReasonZh || "模型暂不可用", selectedModel.disabledReasonEn || "Model unavailable")}${tr("。输入内容已保留。", ". Your draft is kept.")}`
        : tr("请先登录 Aporia Cloud，或在模型选择中添加自己的 API。输入内容已保留。", "Sign in to Aporia Cloud or add your own API in the model picker. Your draft is kept."));
      return false;
    }

    const runId = crypto.randomUUID();
    const assistantId = crypto.randomUUID();
    const retryAssistantId = request.retryAssistantId || "";
    const recoveryRunId = request.recoveryRunId || "";
    const retrySource = retryAssistantId
      ? targetTask.messages.find(
          (message) =>
            message.role === "user" &&
            message.id === request.retrySourceUserId,
        )
      : null;
    const queuedSource = request.userMessageId
      ? targetTask.messages.find(
          (message) =>
            message.id === request.userMessageId && message.queued,
        )
      : null;
    if (request.userMessageId && !queuedSource) return false;
    const userMessage = retrySource
      ? {
          ...retrySource,
          content: content || retrySource.content,
          attachments,
          retriedAt: new Date().toISOString(),
        }
      : queuedSource
      ? {
          ...queuedSource,
          queued: false,
          steeringStatus: null,
          startedAt: new Date().toISOString(),
        }
      : {
          id: crypto.randomUUID(),
          role: "user",
          content,
          attachments,
          createdAt: new Date().toISOString(),
        };
    const assistantMessage = {
      id: assistantId,
      runId,
      role: "assistant",
      status: "running",
      content: "",
      prompt: userMessage.content,
      sourceUserId: userMessage.id,
      steps: [],
      changes: [],
      route: [
        {
          id: `${runId}-route-start`,
          stage: "route",
          title: tr("理解任务并准备行动", "Understand the task and prepare actions"),
          status: "running",
          startedAt: new Date().toISOString(),
        },
      ],
      witness: null,
      retryOfAssistantId: retryAssistantId || null,
      recoveryOfRunId: recoveryRunId || null,
      createdAt: new Date().toISOString(),
    };
    setTasks((current) =>
      current.map((task) =>
        task.id === targetTask.id
          ? {
              ...task,
              messages: adoptPendingSteering(retryAssistantId
                ? retrySource
                  ? replaceAssistantForRetry(
                      task,
                      retryAssistantId,
                      assistantMessage,
                    ).messages
                  : [
                      ...task.messages.filter(
                        (message) => message.id !== retryAssistantId,
                      ),
                      userMessage,
                      assistantMessage,
                    ]
                : queuedSource
                ? [
                    ...task.messages.map((message) =>
                      message.id === userMessage.id
                        ? userMessage
                        : message,
                    ),
                    assistantMessage,
                  ]
                : [
                    ...task.messages,
                    userMessage,
                    assistantMessage,
                  ], runId),
            }
          : task,
      ),
    );
    runsRef.current.set(runId, {
      taskId: targetTask.id,
      workspacePath: targetTask.workspacePath,
      assistantId,
      providerId: selectedModel.providerId,
      modelId: selectedModel.id,
      routeCounter: 0,
      approvalMode: taskApprovalMode(targetTask),
    });
    setRunningTaskIds((current) => new Set(current).add(targetTask.id));
    setActiveRunIdsByTask((current) => ({
      ...current,
      [targetTask.id]: runId,
    }));
    setTaskPaused(targetTask.id, false);
    setTaskApproval(targetTask.id, null);
    setRunStatus({
      title: tr("正在启动 Harness", "Starting Harness"),
      detail: tr("正在加载项目指令与任务上下文", "Loading project instructions and task context"),
    });

    let terminalResult;
    void Promise.resolve()
      .then(() => window.desktop.harness.run({
        runId,
        recoveryRunId: recoveryRunId || undefined,
        retryMode: request.retryMode,
        ...(request.automaticRetryAttempt ? { automaticRetry: true, automaticRetryAttempt: request.automaticRetryAttempt, automaticRetryLimit: autoRetrySettings.current.attempts } : {}),
        retry: Boolean(retryAssistantId || recoveryRunId),
        taskId: targetTask.id,
        taskTitle: targetTask.title,
        assistantId,
        sourceUserId: userMessage.id,
        prompt: userMessage.content,
        workspacePath: targetTask.workspacePath,
        knowledgeEnabled: isCreativePluginEnabled(creativePluginsRef.current, "understanding") && targetTask.knowledgeEnabled === true,
        knowledgeProjectId: targetTask.knowledgeProjectId || "",
        providerId: selectedModel.providerId,
        modelId: selectedModel.id,
        thinking: reasoningState(selectedModel, targetTask).thinking,
        effort: reasoningState(selectedModel, targetTask).effort,
        permission: targetTask.permission,
        taskContract: targetTask.taskContract,
        loopPolicy: targetTask.loopPolicy,
        executionMode: taskExecutionMode(targetTask.executionMode),
        approvalMode: taskApprovalMode(targetTask),
        builderLimit: normalizeBuilderCount(targetTask.builderLimit, null),
        professionalRoles: targetTask.professionalRoles,
        language,
        messages: (() => {
          const pendingSteering = targetTask.messages.filter(
            (message) =>
              message.role === "user" &&
              message.steeringStatus === "pending" &&
              !message.queued &&
              !message.supersededByRetryId &&
              message.id !== userMessage.id,
          );
          const pendingIds = new Set(pendingSteering.map((message) => message.id));
          return projectMessagesForHarnessIpc([
            ...targetTask.messages.filter(
              (message) =>
                !message.queued &&
                !message.supersededByRetryId &&
                message.id !== userMessage.id &&
                message.id !== retryAssistantId &&
                !pendingIds.has(message.id),
            ),
            userMessage,
            ...pendingSteering,
          ]);
        })(),
      }))
      .then((result) => {
        terminalResult = result;
        setTasks((current) =>
          current.map((task) =>
            task.id === targetTask.id
              ? {
                  ...task,
                  understandingRevision:
                    result.understanding?.currentRevision ||
                    task.understandingRevision ||
                    0,
                  messages: task.messages.map((message) =>
                    message.id === assistantId
                      ? {
                          ...message,
                          status: result.status || "completed",
                          error: Boolean(result.error),
                          replyDelivered: result.replyDelivered,
                          replySource: result.replySource || null,
                          runIssues: result.runIssues || [],
                           content: result.content,
                          deliveryDetails: result.deliveryDetails || null,
                          steps: result.steps || [],
                          changes: result.changes || [],
                          anchor: result.anchor || null,
                          route: enrichRouteEntries(
                             closeRunningRouteEntries(
                               message.route,
                               new Date().toISOString(),
                             ),
                             result.steps || [],
                             result,
                           ),
                          usage: result.usage || null,
                          cumulativeUsage: result.cumulativeUsage || null,
                          usageHistoryComplete: result.usageHistoryComplete,
                          subagents: result.subagents || message.subagents || [],
                          instructionFiles:
                            result.instructionFiles || [],
                          permissionConfigFile:
                            result.permissionConfigFile || null,
                          provider:
                            result.provider || targetTask.providerId,
                          providerName:
                            result.providerName || "",
                          model: result.model || targetTask.modelId,
                          sandbox: result.sandbox || null,
                          tools: result.tools || [],
                          selfCheck: result.selfCheck || null,
                          taskBrief: result.taskBrief || null,
                          rollingContext: result.rollingContext || null,
                          acceptance: result.acceptance || null,
                          strategy: result.strategy || null,
                          loopMetrics: result.loopMetrics || null,
                          understanding: result.understanding || null,
                          plan: result.plan || message.plan || null,
                          contextCheckpoints:
                            result.contextCheckpoints ||
                            message.contextCheckpoints ||
                            [],
                          witness:
                            result.witness || message.witness || null,
                          completedAt: new Date().toISOString(),
                        }
                      : message,
                  ),
                }
              : task,
          ),
        );
        // Explain unfinished work in the reply, not another automatic warning.
        // Actual runtime/storage failures remain visible.
        if (!hasTaskReply(result) && (result.error || result.status === "failed")) {
          setNotice(tr("Harness 运行失败", "Harness run failed"));
        } else if (result.status === "completed" && hasTaskReply(result)) {
          const summary = summarizeCompletionContent(
            result.content,
            tr(
              "任务已经完成，打开任务查看完整结果。",
              "The task is complete. Open it to view the full result.",
            ),
          );
          setCompletionNotice({
            taskId: targetTask.id,
            title: targetTask.title,
            summary,
          });
          void window.desktop?.notifications?.taskCompleted?.({
            taskId: targetTask.id,
            title: `AporiaX · ${targetTask.title}`,
            body: summary,
          });
        }
      })
      .catch((error) => {
        const delivered = runsRef.current.get(runId)?.replyDelivered;
        const cleanMessage = String(error?.message || tr("Harness 运行失败", "Harness run failed"))
          .replace(/^Error invoking remote method '[^']+':\s*/i, "")
          .replace(/^Error:\s*/i, "");
        setTasks((current) =>
          current.map((task) =>
            task.id === targetTask.id
              ? {
                  ...task,
                  messages: task.messages.map((message) =>
                    message.id === assistantId
                      ? preserveDeliveredReply(message, { code: 'RUNTIME_CONNECTION_FAILED', message: cleanMessage },
                          tr('回答已保留，但任务连接随后中断，记录可能未完整保存。', 'The reply is preserved, but the task connection closed; its record may be incomplete.')) || {
                          ...message,
                          status: "failed",
                          error: true,
                          // IPC may reject before the replacement journal exists.
                          // The durable parent follows resumedByRunId if admission did finish.
                          ...(recoveryRunId ? { retryCheckpointId: recoveryRunId } : (!runsRef.current.get(runId)?.journaled ? { preJournalFailure: true } : {})),
                          content: cleanMessage,
                          route: (() => {
                            const route = closeRunningRouteEntries(
                              message.route,
                              new Date().toISOString(),
                            );
                            const lastIndex = route.length - 1;
                            if (lastIndex >= 0) {
                              route[lastIndex] = {
                                ...route[lastIndex],
                                status: "failed",
                              };
                            }
                            return enrichRouteEntries(
                              route,
                              message.steps || [],
                              {
                                status: "failed",
                                selfCheck: message.selfCheck,
                              },
                            );
                          })(),
                          completedAt: new Date().toISOString(),
                        }
                      : message,
                  ),
                }
              : task,
          ),
        );
        if (!delivered) setNotice(tr("Harness 运行失败", "Harness run failed"));
      })
      .finally(() => {
        const endedRun = runsRef.current.get(runId);
        const autoRetryCancelled = endedRun?.autoRetryCancelled;
        runsRef.current.delete(runId);
        const replacementRunActive = hasRendererTaskRun(
          runsRef.current,
          targetTask.id,
        );
        if (!replacementRunActive) {
          setRunningTaskIds((current) => {
            const next = new Set(current);
            next.delete(targetTask.id);
            return next;
          });
        }
        setActiveRunIdsByTask((current) => {
          if (current[targetTask.id] !== runId) return current;
          const next = { ...current };
          delete next[targetTask.id];
          return next;
        });
        if (!replacementRunActive) setTaskPaused(targetTask.id, false);
        setApprovalsByTask((current) => {
          const pending = current[targetTask.id];
          if (!pending?.some(item => item.runId === runId)) return current;
          const next = { ...current };
          const queue = pending.filter(item => item.runId !== runId);
          if (queue.length) next[targetTask.id] = queue;
          else delete next[targetTask.id];
          return next;
        });
        if (replacementRunActive || endedRun?.modelHandoff) return;
        const currentTasks = taskStore.getSnapshot();
        const previousAttempts = request.automaticRetryAttempt || 0;
        const settings = autoRetrySettings.current;
        const delay = autoRetryCancelled ? null : autoRetryDelay(settings, terminalResult, previousAttempts);
        const retryEntry = {
          taskId: targetTask.id, assistantId, runId, sourceUserId: userMessage.id,
          workspacePath: targetTask.workspacePath, providerId: targetTask.providerId, modelId: targetTask.modelId,
          resolvedProviderId: selectedModel.providerId, resolvedModelId: selectedModel.id,
          attempt: previousAttempts + 1, limit: settings.attempts,
        };
        if (delay !== null && window.desktop?.harness?.activeRuns &&
            canResumeAutomatically(currentTasks.find(task => task.id === targetTask.id), retryEntry)) {
          automaticRetryQueue.current.enqueue(retryEntry, delay, entry => launchAutomaticRetry.current?.(entry));
          return;
        }
        if (terminalResult?.status === 'completed') {
          // A turn can finish after accepting steering but before applying it.
          setTasks(current => queueUnconsumedGuidance(current, targetTask.id, runId));
        }
        if (!autoRetryCancelled && !dispatchQueued(targetTask.id)) setRunStatus(null);
        void taskCheckpoint.current?.flush?.();
      });

    return true;
  };


  const stopActiveRun = async () => {
    if (activeTaskId) automaticRetryQueue.current.cancel(activeTaskId);
    if (!activeRunId || !window.desktop?.harness?.interrupt) return false;
    const record = runsRef.current.get(activeRunId);
    if (record) record.autoRetryCancelled = true;
    setRunStatus({
      title: tr("正在停止任务", "Stopping task"),
      detail: tr("等待当前操作安全退出", "Waiting for the current operation to exit safely"),
    });
    if (activeTaskId) setTaskApproval(activeTaskId, null);
    try {
      const accepted = await window.desktop.harness.interrupt(activeRunId);
      if (!accepted) throw new Error("Run is no longer active.");
      return true;
    } catch {
      setNotice(tr("无法停止任务，请稍后重试", "Unable to stop the task. Try again shortly."));
      return false;
    }
  };

  const pauseActiveRun = async () => {
    if (!activeRunId || !window.desktop?.harness?.pause) return false;
    setRunStatus({
      title: tr("正在暂停任务", "Pausing task"),
      detail: tr(
        "等待当前模型请求或工具操作抵达安全边界",
        "Waiting for the current model request or tool action to reach a safe boundary",
      ),
    });
    try {
      const accepted = await window.desktop.harness.pause(activeRunId);
      if (!accepted) throw new Error("Run is no longer active.");
      return true;
    } catch {
      setNotice(tr("无法暂停任务，请稍后重试", "Unable to pause the task. Try again shortly."));
      return false;
    }
  };

  const resumeActiveRun = async () => {
    if (!activeRunId || !window.desktop?.harness?.resume) return false;
    const run = runsRef.current.get(activeRunId);
    if (run?.modelHandoff) return false;
    const task = taskStore.getSnapshot().find(item => item.id === run?.taskId);
    if (task && taskModelChanged(run, task)) {
      const model = getModel(providers, task.providerId, task.modelId);
      if (model.disabled || model.providerId !== task.providerId || model.id !== task.modelId) {
        setNotice(tr("所选模型不可用，任务仍保持暂停。", "The selected model is unavailable. The task stays paused."));
        return false;
      }
      const message = task.messages.find(item => item.id === run.assistantId);
      if (!message) return false;
      const handoff = { runId: activeRunId, providerId: model.providerId, modelId: model.id };
      run.modelHandoff = true;
      try { return await retryMessage(message, null, handoff); }
      finally { run.modelHandoff = false; }
    }
    try {
      const accepted = await window.desktop.harness.resume(activeRunId);
      if (!accepted) throw new Error("Run is no longer active.");
      return true;
    } catch {
      setNotice(tr("无法继续任务，请稍后重试", "Unable to resume the task. Try again shortly."));
      return false;
    }
  };

  const respondToApproval = async (approved, scope = "once") => {
    if (!approval || !window.desktop?.harness?.respondToApproval) return;
    const currentApproval = approval;
    setApprovalResponding(true);
    try {
      const accepted = await window.desktop.harness.respondToApproval({
        runId: currentApproval.runId,
        approvalId: currentApproval.id,
        approved,
        scope,
      });
      if (!accepted) {
        setNotice(tr("审批请求已经失效", "The approval request has expired"));
        return;
      }
      setTaskApproval(currentApproval.taskId, null, currentApproval.id);
      setRunStatus({
        title: approved ? tr("操作已批准", "Action approved") : tr("操作已拒绝", "Action denied"),
        detail: approved
          ? tr("Harness 正在执行工具并收集结果", "Harness is running the tool and collecting results")
          : tr("Agent 会根据拒绝结果调整方案", "The agent will adjust its plan after the denial"),
      });
    } catch {
      setNotice(tr("无法提交审批结果", "Unable to submit the approval response"));
    } finally {
      setApprovalResponding(false);
    }
  };

  const retryMessage = async (assistantMessage, automaticEntry = null, modelHandoff = null) => {
    const task = taskStore.getSnapshot().find((candidate) =>
      candidate.messages.some(
        (message) => message.id === assistantMessage.id,
      ),
    );
    const stoppedNoticeResume = !automaticEntry && !modelHandoff && isStoppedRunNotice(assistantMessage);
    const canResumeStoppedNotice = () => currentStoppedRun(taskStore.getSnapshot().find(item => item.id === task?.id)?.messages)?.id === assistantMessage.id;
    const explainStoppedResumeUnavailable = () => setNotice(tr(
      '这条停止记录已不是当前轮次，无法从旧检查点恢复。执行记录仍保留。',
      'This stopped run is no longer the current turn and cannot resume from its old checkpoint. Its execution record is retained.',
    ));
    if (stoppedNoticeResume && !canResumeStoppedNotice()) {
      explainStoppedResumeUnavailable();
      return false;
    }
    const canStartAutomatically = () => {
      const currentTask = taskStore.getSnapshot().find(item => item.id === automaticEntry.taskId);
      if (!automaticRetryQueue.current.isPending(automaticEntry) ||
          !autoRetrySettings.current.enabled || automaticEntry.attempt > autoRetrySettings.current.attempts ||
          hasRendererTaskRun(runsRef.current, automaticEntry.taskId) ||
          !canResumeAutomatically(currentTask, automaticEntry)) return false;
      const model = getModel(providers, currentTask.providerId, currentTask.modelId);
      return !model.disabled && model.providerId === automaticEntry.resolvedProviderId && model.id === automaticEntry.resolvedModelId;
    };
    const canSwitchModels = () => {
      const current = taskStore.getSnapshot().find(item => item.id === task?.id);
      return !runsRef.current.get(modelHandoff.runId)?.autoRetryCancelled &&
        current?.providerId === modelHandoff.providerId && current?.modelId === modelHandoff.modelId &&
        current.workspacePath === task.workspacePath && current.messages.some(item => item.id === assistantMessage.id &&
          !item.supersededByRetryId && !item.anchorRestoredAt && !item.replyDelivered && item.status !== 'completed');
    };
    if (automaticEntry && !canStartAutomatically()) return false;
    if (task && !automaticEntry) automaticRetryQueue.current.cancel(task.id);
    const sourceMessage = task?.messages.find(
      (message) => message.id === assistantMessage.sourceUserId,
    );
    const retryContent =
      assistantMessage.prompt || sourceMessage?.content || "";
    if (!task || (!retryContent.trim() && !sourceMessage?.attachments?.length)) {
      setNotice(
        tr(
          "找不到这一轮的原始请求，无法重试",
          "The original request for this turn is unavailable",
        ),
      );
      return false;
    }
    const hasRecordedRun = [...runsRef.current.values()].some(
      (run) => run.taskId === task.id,
    );
    let retryRequest;
    try { retryRequest = taskContinuationRequest(task, assistantMessage); }
    catch (error) { setNotice(error.message); return false; }
    retryRequest.retrySourceUserId = sourceMessage?.id || assistantMessage.sourceUserId;
    if (automaticEntry) retryRequest.automaticRetryAttempt = automaticEntry.attempt;
    const retryAttachments =
      sourceMessage?.attachments ||
      assistantMessage.inputAttachments ||
      [];
    if (!automaticEntry) setNotice(
      hasRecordedRun
        ? tr(
            "正在核对后台状态并准备继续…",
            "Checking the backend before continuing…",
          )
        : tr("正在恢复执行记录，从已完成处继续…", "Restoring execution records to continue saved work…"),
    );

    const retryResult = await executeTaskRetry({
      taskId: task.id,
      rendererRuns: runsRef.current,
      // Invoke contextBridge functions through their owning object. Passing a
      // detached bridge proxy into a helper can fail without useful renderer
      // diagnostics on some Electron versions.
      listActiveRuns: window.desktop?.harness?.activeRuns
        ? () => window.desktop.harness.activeRuns()
        : undefined,
      interruptRun: window.desktop?.harness?.interrupt
        ? (runId) => window.desktop.harness.interrupt(runId, modelHandoff && { providerId: modelHandoff.providerId, modelId: modelHandoff.modelId })
        : undefined,
      interruptActive: Boolean(modelHandoff),
      expectedRunId: modelHandoff?.runId,
      canProceed: modelHandoff ? canSwitchModels : automaticEntry ? canStartAutomatically : stoppedNoticeResume ? canResumeStoppedNotice : undefined,
      onReady: () => {
        // Electron has confirmed that this task is idle. Clear renderer-only
        // flags before creating the replacement run.
        setRunningTaskIds((current) => {
          const next = new Set(current);
          next.delete(task.id);
          return next;
        });
        setActiveRunIdsByTask((current) => {
          const next = { ...current };
          delete next[task.id];
          return next;
        });
        setTaskPaused(task.id, false);
        setTaskApproval(task.id, null);
      },
      startRetry: () => {
        const retryImages = retryAttachments.filter(isImageAttachment);
        if (
          retryImages.length &&
          !getModel(
            providers,
            task?.providerId,
            task?.modelId,
          ).supportsImages
        ) {
          if (automaticEntry) return false;
          setNotice(tr("当前模型不支持识图，已移除图片并按文字内容重试", "This model cannot read images. Images were removed before retrying the text."));
          return sendMessage(
            retryContent,
            retryAttachments.filter(
              (attachment) => !isImageAttachment(attachment),
            ),
            retryRequest,
          );
        }
        return sendMessage(retryContent, retryAttachments, retryRequest);
      },
    });

    if (retryResult.started) {
      setNotice(automaticEntry
        ? tr("自动续跑（{attempt}/{limit}）：从上次检查点继续", "Auto-retry ({attempt}/{limit}): resuming from the last checkpoint", automaticEntry)
        : modelHandoff ? tr("已切换到所选模型，从检查点继续", "Switched to the selected model; continuing from the checkpoint")
          : tr("已接续本轮任务，将核对现有文件并完成剩余工作", "Continuing this turn: checking existing files and finishing the remaining work"));
      return true;
    }
    if (automaticEntry) return false; // The existing failure and manual retry remain available.
    if (modelHandoff && ['model-switch-not-paused', 'cancelled'].includes(retryResult.reason)) {
      setNotice(tr("暂未切换模型。请确认任务已暂停、当前请求已接收完成，并先处理等待中的问题或审批。", "Model not switched. Check that the task is paused, the in-flight request has finished, and any pending questions or approvals are resolved."));
      return false;
    }
    if (stoppedNoticeResume && retryResult.reason === 'cancelled') {
      explainStoppedResumeUnavailable();
      return false;
    }
    if (retryResult.reason === "main-status-unavailable") {
      setNotice(tr("暂时无法确认后台任务状态，未中断任何任务。请稍后重试。", "Could not confirm the backend run status. No runs were interrupted; please try again shortly."));
      return false;
    }
    if (retryResult.reason === "task-still-active") {
      setNotice(tr("当前任务仍在运行，未启动历史重试。请先停止或等待完成。", "The current task is still running. Stop it or wait before retrying an earlier turn."));
      return false;
    }
    if (retryResult.reason === "retry-error") {
      const detail = cleanIpcError(
        retryResult.error,
        tr("未知错误", "Unknown error"),
      );
      console.error("AporiaX retry failed", retryResult.error);
      setNotice(
        tr(
          `无法重试本轮：${detail}`,
          `Unable to retry this turn: ${detail}`,
        ),
      );
      return false;
    }
    if (
      retryResult.reason === "start-rejected" ||
      retryResult.reason === "start-unavailable"
    ) {
      setNotice(
        tr(
          "重试未能启动，请检查模型 Provider 后再试",
          "The retry could not start. Check the model provider and try again.",
        ),
      );
      return false;
    }
    setNotice(
      tr(
        "旧任务仍在退出，请稍后再次点击重试本轮",
        "The previous run is still exiting. Try retrying this turn again shortly.",
      ),
    );
    return false;
  };

  useLayoutEffect(() => {
    sendRef.current = sendMessage;
    launchAutomaticRetry.current = (entry) => {
      const message = taskStore.getSnapshot().find(task => task.id === entry.taskId)
        ?.messages.find(message => message.id === entry.assistantId);
      return message ? retryMessage(message, entry) : false;
    };
  });

  const revertMessageChanges = async (messageId, paths) => {
    if (!window.desktop?.workspace?.revert) {
      setNotice(tr("桌面文件恢复能力不可用", "Desktop file recovery is unavailable"));
      return [];
    }
    const task = tasksRef.current.find((candidate) =>
      candidate.messages.some((message) => message.id === messageId),
    );
    const message = task?.messages.find(
      (candidate) => candidate.id === messageId,
    );
    if (!task?.workspacePath || !message?.changes?.length) {
      setNotice(tr("没有可恢复的文件检查点", "No restorable file checkpoint was found"));
      return [];
    }
    automaticRetryQueue.current.cancel(task.id);
    const pathSet = new Set(paths);
    const selectedChanges = message.changes.filter(
      (change) => pathSet.has(change.path) && !change.reverted,
    );
    if (!selectedChanges.length) return [];

    try {
      const results = await window.desktop.workspace.revert({
        workspacePath: task.workspacePath,
        changes: selectedChanges,
      });
      const revertedPaths = new Set(
        results
          .filter((result) => result.success)
          .map((result) => result.path),
      );
      setTasks((current) =>
        current.map((candidate) =>
          candidate.id === task.id
            ? {
                ...candidate,
                messages: candidate.messages.map((item) =>
                  item.id === messageId
                    ? {
                        ...item,
                        changes: item.changes.map((change) =>
                          revertedPaths.has(change.path)
                            ? { ...change, reverted: true }
                            : change,
                        ),
                      }
                    : item,
                ),
              }
            : candidate,
        ),
      );
      const conflicts = results.length - revertedPaths.size;
      if (conflicts > 0) {
        setNotice(tr(
          "已撤销 {count} 个文件，{conflicts} 个文件因后续改动未覆盖",
          "Reverted {count} file(s); {conflicts} file(s) were left intact because of later changes",
          { count: revertedPaths.size, conflicts },
        ));
      } else {
        setNotice(tr("已恢复 {count} 个文件检查点", "Restored {count} file checkpoint(s)", { count: revertedPaths.size }));
      }
      return results;
    } catch (error) {
      const cleanMessage = String(error?.message || tr("撤销失败", "Revert failed"))
        .replace(/^Error invoking remote method '[^']+':\s*/i, "")
        .replace(/^Error:\s*/i, "");
      setNotice(cleanMessage);
      return [];
    }
  };

  const restoreTaskToAnchor = async (
    taskId,
    anchorMessageId,
    restoreMode = "history",
  ) => {
    automaticRetryQueue.current.cancel(taskId);
    if (!window.desktop?.workspace?.restoreAnchor) {
      setNotice(
        tr(
          "桌面端跨轮恢复能力不可用",
          "Cross-turn restore is unavailable in this desktop build",
        ),
      );
      return { success: false, reason: "bridge-unavailable" };
    }
    if (runningTaskIds.has(taskId)) {
      setNotice(
        tr(
          "请先停止当前任务，再恢复 Anchor",
          "Stop the running task before restoring an Anchor",
        ),
      );
      return { success: false, reason: "task-running" };
    }

    const task = tasksRef.current.find(
      (candidate) => candidate.id === taskId,
    );
    const anchorMessages = (task?.messages || []).filter(
      (message) =>
        message.role === "assistant" &&
        Array.isArray(message.changes) &&
        message.changes.length > 0,
    );
    const selectedIndex = anchorMessages.findIndex(
      (message) => message.id === anchorMessageId,
    );
    if (!task?.workspacePath || selectedIndex < 0) {
      setNotice(
        tr(
          "没有找到可恢复的跨轮快照",
          "No restorable cross-turn snapshot was found",
        ),
      );
      return { success: false, reason: "anchor-not-found" };
    }

    const targets = (restoreMode === "turn"
      ? anchorMessages.slice(selectedIndex, selectedIndex + 1)
      : anchorMessages.slice(selectedIndex)
    )
      .filter((message) =>
        message.changes.some((change) => !change.reverted),
      );
    const checkpoints = [...targets].reverse().map((message) => ({
      id: message.id,
      changes: message.changes.filter((change) => !change.reverted),
    }));
    if (!checkpoints.length) {
      return { success: false, reason: "anchor-already-restored" };
    }

    try {
      const result = await window.desktop.workspace.restoreAnchor({
        workspacePath: task.workspacePath,
        checkpoints,
      });
      if (!result?.success) {
        const firstConflict = result?.conflicts?.[0];
        setNotice(
          firstConflict?.path
            ? tr(
                "恢复已安全停止：{path} 在快照后又被修改",
                "Restore stopped safely: {path} changed after the snapshot",
                { path: firstConflict.path },
              )
            : tr(
                "Anchor 恢复未执行，工作区保持不变",
                "Anchor restore was not applied; the workspace is unchanged",
              ),
        );
        return result || { success: false };
      }

      const restoredIds = new Set(result.restoredCheckpoints || []);
      for (const item of targets) {
        const id = item.recoverable?.runId || item.runId;
        if (restoredIds.has(item.id) && id) void window.desktop.harness?.acknowledgeRecovery?.(id)?.catch(() => {});
      }
      const restoredAt =
        result.restoredAt || new Date().toISOString();
      const restoreNotice = {
        ...buildAnchorRestoreNotice({
          id: crypto.randomUUID(),
          restoredAt,
          mode: restoreMode,
          restoredFiles: result.restoredFiles || 0,
          restoredCheckpoints: result.restoredCheckpoints || [],
          language,
        }),
      };
      setTasks((current) =>
        current.map((candidate) =>
          candidate.id === taskId
            ? {
                ...candidate,
                anchorRestores: [
                  ...(candidate.anchorRestores || []).slice(-19),
                  {
                    id: crypto.randomUUID(),
                    anchorMessageId,
                    mode: restoreMode,
                    restoredAt,
                    restoredFiles: result.restoredFiles || 0,
                  },
                ],
                messages: [
                  ...candidate.messages.map((message) =>
                    restoredIds.has(message.id)
                      ? {
                          ...message,
                          anchorRestoredAt: restoredAt,
                          changes: message.changes.map((change) =>
                            change.reverted
                              ? change
                              : { ...change, reverted: true },
                          ),
                        }
                      : message,
                  ),
                  restoreNotice,
                ],
              }
            : candidate,
        ),
      );
      setNotice(
        tr(
          "已恢复 {turns} 轮 Anchor，共还原 {files} 个文件",
          "Restored {turns} Anchor turn(s) across {files} file(s)",
          {
            turns: restoredIds.size,
            files: result.restoredFiles || 0,
          },
        ),
      );
      return result;
    } catch (error) {
      const cleanMessage = String(
        error?.message || tr("Anchor 恢复失败", "Anchor restore failed"),
      )
        .replace(/^Error invoking remote method '[^']+':\s*/i, "")
        .replace(/^Error:\s*/i, "");
      setNotice(cleanMessage);
      return { success: false, reason: "ipc-error" };
    }
  };

  const confirmMessageChanges = (messageId) => {
    const confirmedAt = new Date().toISOString();
    setTasks((current) =>
      current.map((task) => !task.messages.some(m => m.id === messageId) ? task : ({
        ...task,
        messages: task.messages.map((message) =>
          message.id === messageId
            ? { ...message, reviewConfirmedAt: confirmedAt }
            : message,
        ),
      })),
    );
    setNotice(tr("已确认保留上一轮修改", "Confirmed that the previous turn's changes should be kept"));
  };

  const saveReviewedMessageChange = (
    messageId,
    { path, content, savedAt },
  ) => {
    setTasks((current) =>
      current.map((task) => !task.messages.some(m => m.id === messageId) ? task : ({
        ...task,
        messages: task.messages.map((message) => {
          if (message.id !== messageId) return message;
          return {
            ...message,
            reviewConfirmedAt: null,
            changes: (message.changes || []).map((change) => {
              if (change.path !== path) return change;
              return {
                ...change,
                ...countChangedLines(change.beforeContent, content),
                afterContent: content,
                afterMissing: false,
                deleted: false,
                reverted: false,
                userEditedAt: savedAt || new Date().toISOString(),
              };
            }),
          };
        }),
      })),
    );
  };

  const prepareCommandSandbox = async () => {
    if (!window.desktop?.sandbox?.prepare || sandboxPreparing) return;
    setSandboxPreparing(true);
    setNotice(tr("正在准备可选的 Docker 强隔离镜像，首次构建可能需要几分钟", "Preparing the optional Docker strong-isolation image. The first build may take a few minutes."));
    try {
      const status = await window.desktop.sandbox.prepare();
      setSandboxStatus(status);
      setNotice(tr("Docker 强隔离已启用；本地沙箱仍可随时作为默认后备", "Docker strong isolation is enabled; the local sandbox remains available as the default fallback"));
    } catch (error) {
      setNotice(cleanIpcError(error, tr("沙箱准备失败", "Sandbox preparation failed")));
      await refreshSandboxStatus();
    } finally {
      setSandboxPreparing(false);
    }
  };

  const selectWorkspaceForActiveTask = async () => {
    if (!window.desktop?.selectDirectory) {
      setNotice(tr("桌面桥未加载，请关闭旧窗口后重新启动 Electron", "The desktop bridge is not loaded. Close the old window and restart Electron."));
      return;
    }
    try {
      const selectedPath = await window.desktop.selectDirectory();
      if (!selectedPath) return;
      updateActiveTask({
        workspacePath: selectedPath,
        workspaceName: getFolderName(selectedPath),
        permission: "workspace-write",
      });
      setNotice(tr("工作目录已绑定", "Workspace bound"));
    } catch {
      setNotice(tr("无法打开目录选择器，请重启 Electron", "Unable to open the folder picker. Restart Electron."));
    }
  };

  const dismissWelcome = () => {
    writeSessionUi({ welcomeDismissed: true });
    setWelcomeOpen(false);
  };

  return (
    <div className="app-shell" data-theme={theme}>
      <AppTitlebar onOpenSettings={() => openApplicationSettings("general")} onOpenControl={() => {
        setExternalControlRunId("");
        setExternalControlOpen(true);
      }} />
      {!welcomeOpen && <div className="app-content">
        {sidebarRendered && (
          <StableSidebar
            collapsed={sidebarCollapsed}
            tasks={projectTasks}
            onOpenAccountSettings={() => openApplicationSettings("account")}
            activeTaskId={activeTaskId}
            onSelectTask={setActiveTaskId}
            onNewTask={requestNewTask}
            onRenameTask={renameTaskById}
            onDeleteTask={deleteTask}
            onToggleKnowledge={projectKnowledgeEnabled ? (taskId) => {
              setTasks((current) => current.map((task) => task.id === taskId ? { ...task, knowledgeEnabled: !task.knowledgeEnabled } : task));
              setNotice(tr("已修改本任务项目知识开关，下次运行生效；不会自动注入知识。", "Task knowledge setting updated for the next run. No knowledge is automatically injected."));
            } : undefined}
            onNotice={setNotice}
            runningTaskIds={runningTaskIds}
            searchOpen={searchOpen}
            onToggleSearch={() => setSearchOpen((open) => !open)}
          />
        )}

        <section className="main-surface">
          {!activeTask && (
            <div className="surface-toolbar">
              <IconButton
                label={sidebarCollapsed ? tr("展开任务侧栏", "Expand task sidebar") : tr("收起任务侧栏", "Collapse task sidebar")}
                onClick={() => setSidebarCollapsed((current) => !current)}
              >
                {sidebarCollapsed ? (
                  <PanelLeftOpen size={17} />
                ) : (
                  <PanelLeftClose size={17} />
                )}
              </IconButton>
              <span>{tr("工作区", "Workspace")}</span>
            </div>
          )}

          {activeTask ? (
            <TaskWorkspace
              task={activeTask}
              creativePlugins={creativePlugins}
              roleCreationRequest={roleCreationRequest}
              onRoleCreationConsumed={() => setRoleCreationRequest(null)}
              providers={providers}
              sidebarCollapsed={sidebarCollapsed}
              onToggleSidebar={() =>
                setSidebarCollapsed((current) => !current)
              }
              settingsOpen={settingsOpen}
              coverBrowser={applicationSettingsOpen || newTaskOpen || externalControlOpen}
              onToggleSettings={() => { if (TASK_SETTINGS_SIDEBAR_ENABLED) setSettingsOpen((open) => !open); }}
              onSend={sendMessage}
              onStop={stopActiveRun}
              onPause={pauseActiveRun}
              onResume={resumeActiveRun}
              onRetry={retryMessage}
              onDismissStoppedNotice={(taskId, messageId) => setTasks(current => updateTaskMessageById(current, taskId, messageId, dismissStoppedRunNotice))}
              pendingAutomaticRetry={pendingAutomaticRetries[activeTask.id]}
              onCancelAutomaticRetry={() => automaticRetryQueue.current.cancel(activeTask.id)}
              onRevert={revertMessageChanges}
              onRestoreAnchor={(messageId) =>
                restoreTaskToAnchor(activeTask.id, messageId)
              }
              onRestoreTurnAnchor={(messageId) =>
                restoreTaskToAnchor(activeTask.id, messageId, "turn")
              }
              onConfirmChanges={confirmMessageChanges}
              onSaveChanges={saveReviewedMessageChange}
              approval={
                approval?.taskId === activeTask.id ? approval : null
              }
              approvalResponding={approvalResponding}
              onRespondApproval={respondToApproval}
              onUpdateTask={updateActiveTask}
              isRunning={runningTaskIds.has(activeTask.id)}
              isPaused={runningTaskIds.has(activeTask.id) && runPaused}
              onManageProviders={() => openApplicationSettings("models", true)}
              sandboxStatus={sandboxStatus}
              sandboxPreparing={sandboxPreparing}
              onPrepareSandbox={() => void prepareCommandSandbox()}
              onSelectWorkspace={selectWorkspaceForActiveTask}
              onNotice={setNotice}
              onDeleteTask={deleteTask}
              theme={theme}
              onToggleTheme={appearance.toggle}
              restoredSession={sessionUi}
              clarificationFocus={clarificationFocus}
              onPersistSession={writeSessionUi}
              storageReady={storageReady}
            />
          ) : (
            <EmptyState onNewTask={requestNewTask} />
          )}
        </section>
      </div>}

      {!welcomeOpen && newTaskOpen && (
        <NewTaskModal
          providers={providers}
          showProjectKnowledge={projectKnowledgeEnabled}
          projects={projects}
          initialProjectId={newTaskProjectId}
          onClose={() => setNewTaskOpen(false)}
          onCreate={createTask}
          onNotice={setNotice}
        />
      )}
      {applicationSettingsOpen && (
        <ApplicationSettingsModal
          task={activeTask}
          creativePlugins={creativePlugins}
          onCreativePluginChange={changeCreativePlugin}
          automaticRetry={automaticRetry}
          onAutomaticRetryChange={changeAutomaticRetry}
          onUpdateTask={updateActiveTask}
          onCreateRoleWithAgent={() => {
            if (!activeTask) return;
            setRoleCreationRequest({ id: crypto.randomUUID(), taskId: activeTask.id, kind: 'role-create' });
            setApplicationSettingsOpen(false);
          }}
          onCreateThemeWithAgent={activeTask ? () => {
            setRoleCreationRequest({ id: crypto.randomUUID(), taskId: activeTask.id, kind: 'theme-create' });
            setApplicationSettingsOpen(false);
          } : null}
          appearance={appearance}
          key={`${applicationSettingsSection}:${startAddingProvider}`}
          initialSection={applicationSettingsSection}
          startAddingProvider={startAddingProvider}
          theme={theme}
          onThemeChange={appearance.selectPreset}
          providers={providers}
          sandboxStatus={sandboxStatus}
          sandboxPreparing={sandboxPreparing}
          onPrepareSandbox={() => void prepareCommandSandbox()}
          workspacePath={activeTask?.workspacePath || ""}
          onProvidersChanged={reloadProviders}
          onProviderSaved={({ providers: nextProviders }) => {
            if (
              resumeNewTaskAfterProvider &&
              getAvailableModels(nextProviders).length
            ) {
              setResumeNewTaskAfterProvider(false);
              setApplicationSettingsOpen(false);
              setNewTaskOpen(true);
              setNotice(
                tr(
                  "模型已连接，现在选择工作目录",
                  "The model is connected. Now choose a workspace.",
                ),
              );
            }
          }}
          onNotice={setNotice}
          onClose={() => {
            setApplicationSettingsOpen(false);
            setResumeNewTaskAfterProvider(false);
          }}
        />
      )}
      {welcomeOpen && <WelcomeOverlay onContinue={dismissWelcome} />}
      {externalControlOpen && <ExternalControlPanel initialRunId={externalControlRunId} onClose={() => {
        setExternalControlOpen(false);
        setExternalControlRunId("");
      }} />}
      <AppUpdateToast
        status={updateNotice}
        onClose={() => {
          dismissedUpdateKeyRef.current = updateToastKey(updateNotice);
          setUpdateNotice(null);
        }}
        onAction={() => {
          if (!updateNotice) return;
          if (updateNotice.phase === "downloaded") {
            void window.desktop?.update?.install?.().then((next) => {
              if (next?.error === "TASK_RUNNING") {
                setNotice(
                  tr(
                    "有任务正在运行。完成或暂停后再安装。",
                    "A task is still running. Finish or pause it before installing.",
                  ),
                );
              }
            });
            return;
          }
          if (updateNotice.channel === "portable") {
            void window.desktop?.update?.openRelease?.();
            return;
          }
          void window.desktop?.update?.download?.();
        }}
      />
      <TaskCompletionToast
        notification={completionNotice}
        onClose={() => setCompletionNotice(null)}
        onOpen={() => {
          if (completionNotice?.taskId) {
            setActiveTaskId(completionNotice.taskId);
            writeSessionUi({
              welcomeDismissed: true,
              taskId: completionNotice.taskId,
            });
            setWelcomeOpen(false);
          }
          setCompletionNotice(null);
        }}
      />
      <Toast message={notice} />
    </div>
  );
}

createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <I18nProvider>
      <AccountProvider><App /></AccountProvider>
    </I18nProvider>
  </React.StrictMode>,
);
