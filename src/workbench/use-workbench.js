import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { classifyLink, toWorkspaceRelativePath } from "../../electron/link-target.js";
import { isPreviewableWorkbenchPath } from "../../electron/workbench/preview-path.js";
import { disposeTerminalSession, reconcileTerminalSessions, requestTerminalFocus } from "./terminal-session.js";
import { filterCreativePluginTabs, isCreativePluginEnabled } from "../state/creative-plugins.js";
import {
  closeTab,
  draftKey,
  drafts,
  dropMissingSessionTabs,
  loadLayout,
  openTab,
  moveTab,
  sameScope,
  saveLayout,
  scopeKey,
  SESSION_TAB_KINDS,
  setFollow,
  DEFAULT_WIDTH,
} from "./state.js";

export const WorkbenchContext = createContext(null);
export const useWorkbenchContext = () => useContext(WorkbenchContext);

export function useWorkbench(task, creativePlugins) {
  const key = scopeKey(task);
  const keyRef = useRef(key);
  const resourcesRef = useRef({});
  const layoutGen = useRef(0);
  const [storedLayout, setLayout] = useState(() => loadLayout(key));
  const layout = useMemo(() => filterCreativePluginTabs(storedLayout, creativePlugins), [storedLayout, creativePlugins]);
  const isViewEnabled = kind => isCreativePluginEnabled(creativePlugins, kind);
  const [resources, setResources] = useState({});
  const [error, setError] = useState("");
  const [covered, setCovered] = useState(false);
  const dirty = useRef(new Set());
  const closing = useRef(new Set());

  const request = (data) => {
    if (!window.desktop?.workbench) {
      return Promise.reject(new Error("此功能需要在 AporiaX 桌面端运行。"));
    }
    return window.desktop.workbench.request({
      ...data,
      taskId: task.id,
      workspacePath: task.workspacePath || "",
    });
  };

  useEffect(() => {
    if (keyRef.current !== key) {
      keyRef.current = key;
      resourcesRef.current = {};
      setResources({});
      setError("");
      setLayout(loadLayout(key));
      void request({ action: "hide" }).catch(() => {});
      return;
    }
    try {
      saveLayout(key, layout);
    } catch {
      setError("布局无法保存：本地存储已满。");
    }
    if (layout !== storedLayout) setLayout(current => filterCreativePluginTabs(current, creativePlugins));
  }, [key, layout, storedLayout, creativePlugins]);

  useEffect(() => {
    let disposed = false;
    const merge = (resource, automatic = false) => {
      if (disposed || !sameScope(resource, task)) return;
      const previous = resourcesRef.current[resource.id];
      const isNew = !previous;
      const claimed =
        resource.kind === "browser" &&
        resource.owner === "agent" &&
        previous?.owner !== "agent";
      const presented = resource.present === true &&
        (previous?.present !== true || resource.presentationId !== previous.presentationId);
      if (resource.kind === "file") {
        if (presented) {
          const path = toWorkspaceRelativePath(task.workspacePath, resource.path);
          if (!path) return;
          setLayout((current) =>
            openTab(
              current,
              {
                id: `file:${path}`,
                kind: "file",
                title: path.split("/").at(-1) || resource.title,
                path,
                line: resource.line,
                revision: Date.now(),
              },
              { automatic: true, force: true },
            ),
          );
        }
        return;
      }
      resourcesRef.current = { ...resourcesRef.current, [resource.id]: resource };
      setResources((all) => ({ ...all, [resource.id]: resource }));
      if (resource.status === "closed" || closing.current.has(resource.id)) return;
      if (presented || claimed) {
        setLayout((current) =>
          openTab(
            current,
            { id: resource.id, kind: resource.kind, title: resource.title },
            { automatic: true, force: true },
          ),
        );
      } else if (automatic && isNew && resource.kind === "browser") {
        setLayout((current) =>
          openTab(
            current,
            { id: resource.id, kind: resource.kind, title: resource.title },
            { automatic: true },
          ),
        );
      } else if (!isNew && resource.title) {
        setLayout((current) =>
          current.tabs.some((tab) => tab.id === resource.id)
            ? {
                ...current,
                tabs: current.tabs.map((tab) =>
                  tab.id === resource.id ? { ...tab, title: resource.title } : tab,
                ),
              }
            : current,
        );
      }
    };
    const unsubscribe = window.desktop?.workbench?.subscribe((resource) =>
      merge(resource, true),
    );
    if (window.desktop?.workbench) {
      request({ action: "list" })
        .then((items) => {
          if (disposed) return;
          const list = Array.isArray(items) ? items : [];
          reconcileTerminalSessions(key, new Set(list.map((item) => item.id)));
          setLayout((current) => dropMissingSessionTabs(current, new Set(list.map((item) => item.id))));
          list.forEach((resource) => merge(resource));
        })
        .catch((failure) => setError(failure.message));
    }
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [key]);

  const open = (kind, value = {}) => {
    if (!isViewEnabled(kind)) return;
    setLayout((current) =>
      openTab(current, {
        id: value.id || kind,
        kind,
        title:
          value.title ||
          ({ route: "Route", workspace: "Workspace", understanding: "Understanding", sidechat: "临时聊天", teamchat: "团队消息", git: "Git" }[kind]) ||
          kind,
        ...value,
      }),
    );
  };

  const openFile = async (path, line = 1) => {
    const startingKey = keyRef.current;
    const normalized = toWorkspaceRelativePath(task.workspacePath, path);
    if (!normalized) return;
    try {
      const checked = await request({ action: 'file-check', path: normalized });
      if (keyRef.current !== startingKey) return;
      if (checked?.status === 'missing') { setError(checked.message || `找不到文件：${normalized}`); return; }
    } catch { /* file reader still performs authoritative validation */ }
    if (keyRef.current !== startingKey) return;
    open("file", {
      id: `file:${normalized}`,
      title: normalized.split("/").at(-1),
      path: normalized,
      line,
    });
  };

  const openImage = (src, title = "图片") => {
    if (!/^(data:image\/(?:png|jpeg|webp|gif);base64,|aporiax-blob:\/\/[a-f0-9]{64}$|https?:\/\/)/i.test(String(src || ""))) {
      if (src) openFile(src);
      return;
    }
    const existing = layout.tabs.find((tab) => tab.kind === "image" && tab.src === src);
    open("image", { id: existing?.id || "image:" + crypto.randomUUID(), src, title });
  };

  const create = async (kind, action) => {
    try {
      const resource = await request({ action: action || `new-${kind}` });
      resourcesRef.current = { ...resourcesRef.current, [resource.id]: resource };
      setResources((all) => ({ ...all, [resource.id]: resource }));
      if (kind === "terminal") requestTerminalFocus(key, resource.id);
      open(kind, resource);
      return resource;
    } catch (failure) {
      setError(failure.message);
    }
  };

  const hideBrowser = () => {
    const generation = ++layoutGen.current;
    return request({ action: "hide", generation }).catch(() => {});
  };

  const layoutBrowser = (id, rect, visible) => {
    if (!visible || !id) return hideBrowser();
    const generation = ++layoutGen.current;
    if (!resourcesRef.current[id]) return Promise.resolve({ missing: true });
    return request({
      action: "layout",
      id,
      rect,
      visible: true,
      generation,
    }).then((result) => {
      if (generation !== layoutGen.current) return result;
      if (result?.missing) {
        setLayout((current) => dropMissingSessionTabs(current, new Set(Object.keys(resourcesRef.current))));
      }
      return result;
    }).catch((failure) => setError(failure.message));
  };

  return {
    task,
    key,
    layout,
    isViewEnabled,
    resources,
    error,
    setError,
    request,
    open,
    openFile,
    openImage,
    create,
    setLayout,
    dirty,
    covered,
    setCovered,
    hideBrowser,
    layoutBrowser,
    select: (id) => setLayout((current) => ({ ...current, active: id, open: true, follow: false })),
    reorder: (id, before) => setLayout((current) => moveTab(current, id, before)),
    close: async (id) => {
      if (closing.current.has(id)) return;
      if (dirty.current.has(id) && !window.confirm("此文件有未保存修改。关闭标签并保留草稿？")) {
        return;
      }
      const tab = layout.tabs.find((item) => item.id === id);
      closing.current.add(id);
      const scopeAtClose = key;
      try {
        if (tab?.kind === "sidechat" && window.desktop?.sideChat) {
          if (!window.confirm('关闭临时聊天？对话和 Witness 将被清空；已写回的文件不会撤销。未写回的文件会保留恢复副本。')) return;
          const closed = await window.desktop.sideChat.request({ action: "close", taskId: task.id, scope: key,
            sessionId: drafts.get(draftKey(key, 'temporary:sessionId')) });
          for (const entry of [...drafts.keys()]) if (entry.startsWith(`${key}:temporary:`) || entry.startsWith(`${key}:sidechat:`)) drafts.delete(entry);
          if (closed?.retainedWorkspace) window.alert(`临时聊天已关闭。尚未写回的文件已保留：${closed.retainedWorkspace}`);
        }
        if (tab && SESSION_TAB_KINDS.has(tab.kind)) await request({ action: "stop", id, dispose: true });
        if (tab?.kind === "terminal") disposeTerminalSession(key, id);
        if (keyRef.current === scopeAtClose) {
          setError("");
          setLayout((current) => closeTab(current, id));
        }
      } catch (failure) {
        if (keyRef.current === scopeAtClose) setError("关闭失败，标签已保留：" + failure.message);
      } finally { closing.current.delete(id); }
    },
    collapse: () => setLayout((current) => ({ ...current, open: false, follow: false })),
    expand: () => setLayout((current) => ({ ...current, open: true })),
    follow: (value) => setLayout((current) => setFollow(current, value)),
    restoreSize: () =>
      setLayout((current) => ({ ...current, width: DEFAULT_WIDTH, widthMode: "default" })),
    async openHref(href, source = {}) {
      // A delayed click from another task must not resolve against this task.
      if (source.workspacePath && source.workspacePath !== task.workspacePath) return false;
      const openingScope = key;
      if (/^(data:image\/|aporiax-blob:\/\/)/i.test(href || "")) { openImage(href); return true; }
      const link = classifyLink(href);
      if (link?.kind === "web") {
        const resource = await request({ action: "new-browser" });
        resourcesRef.current = { ...resourcesRef.current, [resource.id]: resource };
        setResources((all) => ({ ...all, [resource.id]: resource }));
        open("browser", resource);
        await request({ action: "navigate", id: resource.id, url: href });
        return true;
      }
      if (link?.kind === "file") {
        const openNative = async () => {
          if (!window.desktop?.links) return false;
          const result = await window.desktop.links.activate({ href, action: "open", workspacePath: task.workspacePath });
          if (!result?.ok) throw new Error(result?.error || "无法打开文件。");
          return true;
        };
        if (!isPreviewableWorkbenchPath(link.target)) return openNative();
        const check = await request({ action: "file-check", path: link.target });
        if (keyRef.current !== openingScope) return true;
        if (check?.status === "missing") throw new Error(`文件不存在或已移动：${link.target}。请核对文件名和所属工作区。`);
        if (check?.directory) return openNative();
        if (/\.html?$/i.test(link.target)) {
          const resource = await request({ action: "preview-html", path: link.target });
          if (keyRef.current !== openingScope) return true;
          resourcesRef.current = { ...resourcesRef.current, [resource.id]: resource };
          setResources((all) => ({ ...all, [resource.id]: resource }));
          open("browser", resource);
          return true;
        }
        openFile(link.target, link.line);
        return true;
      }
      return false;
    },
    draft: (id) => drafts.get(draftKey(key, id)),
    saveDraft: (id, value) => {
      const stored = draftKey(key, id);
      if (value == null) drafts.delete(stored);
      else drafts.set(stored, value);
    },
  };
}
