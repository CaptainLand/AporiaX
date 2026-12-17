import { WebContentsView } from "electron";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BROWSER_CAPABILITIES, registerBrowserScreenshot } from '../runtime/browser-evidence.js';
import { isBrowserConsoleShortcut } from '../../shared/browser-shortcuts.js';
import { samePreviewDocument } from '../runtime/preview-verification.js';
import { markToolPreflightFailure } from '../runtime/durable-run.js';
import {
  isAllowedBrowserNavigation,
  isNavigationAbort,
  navigationTarget,
  normalizeBrowserUrl,
} from "../browser-url.js";

// Executed in an isolated world. No node, preload, arbitrary scripts or IPC from callers.
function inspectPage(input = {}, operation = "snapshot") {
  const visible = (el) => el.getClientRects().length && getComputedStyle(el).visibility !== "hidden";
  const roleOf = (el) => el.getAttribute("role") || ({ BUTTON: "button", A: "link", TEXTAREA: "textbox",
    SELECT: "combobox", IMG: "img" }[el.tagName]) || (el.tagName === "INPUT" ? (el.type === "checkbox" ? "checkbox" : "textbox") : "");
  const labelOf = (el) => el.getAttribute("aria-label") || (el.getAttribute("aria-labelledby") || "").split(" ").map((id) => document.getElementById(id)?.textContent || "").join(" ").trim() ||
    [...(el.labels || [])].map((l) => l.textContent).join(" ").trim() || el.getAttribute("alt") || el.textContent?.trim() || "";
  if (operation === "snapshot") {
    const elements = [...document.querySelectorAll("button,a,input,textarea,select,[role]")].filter(visible).slice(0, 250);
    return { title: document.title, url: location.href, visibleText: (document.body?.innerText || "").slice(0, 14000),
      ariaSnapshot: elements.map((el) => `- ${roleOf(el)} "${labelOf(el).slice(0, 160)}"`).join("\n"),
      viewport: { width: innerWidth, height: innerHeight }, privateValuesOmitted: true };
  }
  let matches;
  if (input.selector) matches = [...document.querySelectorAll(input.selector)];
  else {
    matches = [...document.querySelectorAll("body *")].filter((el) => {
      if (input.placeholder) return (el.getAttribute("placeholder") || "").includes(input.placeholder);
      if (input.label) return labelOf(el).includes(input.label) && /INPUT|TEXTAREA|SELECT/.test(el.tagName);
      if (input.role) return roleOf(el) === input.role && (!input.name || labelOf(el).includes(input.name));
      if (input.text) return (el.textContent || "").includes(input.text) && ![...el.children].some((c) => (c.textContent || "").includes(input.text));
      return false;
    });
  }
  const el = matches.find(el => visible(el) || (operation === 'upload' && input.mode !== 'drop' && el.matches('input[type=file]')));
  if (operation === 'inspect-preview-control') {
    if (input.property === 'visible') return { found: matches.length > 0, value: Boolean(el) };
    if (!el) return { found: false };
    if (input.property === 'text') return { found: true, value: (el.innerText || '').trim().slice(0, 160) };
    if (input.property === 'value') return { found: true,
      value: el.matches('input[type=range],input[type=number],select,progress,meter') ? String(el.value).slice(0, 160) : null };
    if (input.property === 'checked') return { found: true, value: typeof el.checked === 'boolean' ? el.checked : null };
    if (input.property === 'disabled') return { found: true, value: el.matches(':disabled,[aria-disabled="true"]') };
    if (['aria-pressed', 'aria-valuetext', 'aria-selected'].includes(input.property)) return { found: true, value: el.getAttribute(input.property)?.slice(0, 160) ?? null };
    return { found: true, value: null };
  }
  if (!el) return { found: false };
  el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  const rect = el.getBoundingClientRect();
  const x = Math.max(0, Math.min(innerWidth - 1, rect.x + rect.width / 2));
  const y = Math.max(0, Math.min(innerHeight - 1, rect.y + rect.height / 2));
  const hit = document.elementFromPoint(x, y);
  if (operation !== 'upload' && (!hit || !(el === hit || el.contains(hit)))) return { found: false, obscured: true };
  if (el.disabled) return { found: false, disabled: true };
  if (operation === "focus") el.focus({ preventScroll: true });
  if (operation === "click") el.click();
  if (operation === "fill") {
    if (el.readOnly || (!/INPUT|TEXTAREA/.test(el.tagName) && !el.isContentEditable)) throw new Error("Target is not editable.");
    el.focus({ preventScroll: true });
    if (el.isContentEditable) el.textContent = input.value;
    else {
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, input.value);
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  if (operation === 'select') {
    if (el.tagName !== 'SELECT') throw Error('Target is not a native select control.');
    const options = [...el.options], wanted = input.values;
    if (!el.multiple && wanted.length !== 1) throw Error('This select accepts one value.');
    const selected = wanted.map(value => options.find(option => !option.disabled && (input.by === 'label' ? option.label : option.value) === value));
    if (selected.some(option => !option)) throw Error('Requested select option is unavailable.');
    for (const option of options) option.selected = selected.includes(option);
    el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
    return { found: true, selected: [...el.selectedOptions].map(option => option.value) };
  }
  if (operation === 'upload') {
    const dataTransfer = new DataTransfer();
    for (const file of input.files) dataTransfer.items.add(new File([Uint8Array.from(atob(file.data), char => char.charCodeAt(0))], file.name, { type: file.mimeType }));
    if (input.mode === 'drop') {
      if (!visible(el) || !hit || !(el === hit || el.contains(hit))) throw Error('Drop target is not visible and unobscured.');
      for (const type of ['dragenter', 'dragover', 'drop']) el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
    } else {
      if (!el.matches('input[type=file]')) throw Error('Target is not a file input.');
      if (!el.multiple && input.files.length > 1) throw Error('This input accepts one file.');
      el.files = dataTransfer.files;
      el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }
  return { found: true, x, y };
}

export class WorkbenchBrowserSession {
  constructor({ taskId, workspacePath, owner = "user", profilePartition = '', publish = () => {} }) {
    this.id = `browser_${randomUUID()}`;
    this.kind = "browser";
    this.taskId = taskId; this.workspacePath = workspacePath; this.owner = owner;
    this.rememberLogin = Boolean(profilePartition);
    this.publish = publish; this.entries = []; this.problems = [];
    this.consoleToggleSeq = 0;
    this.status = "ready"; this.pending = Promise.resolve(); this.action = ""; this.closed = false; this.agentUsed = owner === "agent";
    this.navigationRevision = 0;
    this.controlRevision = 0;
    this.view = new WebContentsView({ webPreferences: {
      partition: profilePartition || `workbench-${randomUUID()}`, nodeIntegration: false, contextIsolation: true,
      sandbox: true, webSecurity: true, backgroundThrottling: true,
    } });
    this.wc = this.view.webContents;
    this.wc.session.setPermissionRequestHandler((_wc, _p, callback) => callback(false));
    this.wc.session.setPermissionCheckHandler(() => false);
    const downloadGuard = (event, _item, contents) => { if (contents !== this.wc) return; event.preventDefault(); this.note("download", "自动下载已阻止；请通过明确的文件下载流程。"); };
    const browserSession = this.wc.session;
    browserSession.on('will-download', downloadGuard);
    this.wc.once('destroyed', () => browserSession.removeListener('will-download', downloadGuard));
    this.wc.setWindowOpenHandler(({ url }) => {
      try {
        const next = normalizeBrowserUrl(url);
        if (this.automaticPreviewUrl && !this.containsAutomaticPreviewUrl(next)) return { action: 'deny' };
        this.navigationRevision++;
        queueMicrotask(() => {
          void this.loadPage(next).catch((error) => this.note("error", error.message));
        });
      } catch {
        this.note("popup", `弹出页已阻止：${String(url || "").slice(0, 500)}`);
      }
      return { action: "deny" };
    });
    const guard = (event, url) => {
      const target = navigationTarget(event, url);
      if (!isAllowedBrowserNavigation(target) || (this.automaticPreviewUrl && !this.containsAutomaticPreviewUrl(target))) event.preventDefault();
    };
    this.wc.on("will-navigate", guard);
    this.wc.on("will-redirect", guard);
    this.wc.on('did-start-navigation', (details, _url, isInPlace, isMainFrame) => {
      if ((details.isMainFrame ?? isMainFrame) && !(details.isSameDocument ?? isInPlace)) this.navigationRevision++;
    });
    this.wc.on("console-message", (event) => {
      this.note(event.level || "info", event.message || "");
    });
    this.wc.on("did-fail-load", (_e, code, description) => { if (code !== -3) this.note("error", description); });
    this.wc.on("did-navigate", () => { this.changed(); void this.applyViewport(); });
    this.wc.on("did-navigate-in-page", () => this.changed());
    this.wc.on("page-title-updated", () => this.changed());
    this.wc.on("render-process-gone", (_event, details) => { this.status = "crashed"; this.note("error", details.reason); });
    this.wc.debugger.on("message", (_e, method, params) => {
      if (method === "Network.responseReceived" && params.response.status >= 400) {
        this.problems.push({ url: params.response.url, status: params.response.status }); this.problems = this.problems.slice(-60);
      }
    });
    // Chromium needs a committed frame before debugger/Emulation commands.
    // Attaching on a newly constructed WebContentsView can crash GPU/renderer.
    // Agent tools can run before the sidebar is laid out; never inspect at 1×1.
    this.metrics = { width: 1024, height: 768 };
    this.ready = this.wc.loadURL("about:blank").then(async () => {
      if (!this.ensureDebugger()) return;
      await this.wc.debugger.sendCommand("Network.enable").catch((e) => this.note("error", e.message));
      return this.applyViewport();
    });
    // A newly created tab may be closed before its initial frame commits.
    // Observe that rejection; actions awaiting ready still receive real errors.
    this.ready.catch(error => { if (!this.closed && !this.closing) this.note('error', error.message); });
    // A user cannot type/click the agent-owned native view by accident.
    this.wc.on("before-input-event", (event, input) => {
      if (this.owner !== "user" && !this.dispatchingInput) { event.preventDefault(); return; }
      if (!this.dispatchingInput && isBrowserConsoleShortcut(input)) {
        event.preventDefault();
        this.consoleToggleSeq++;
        this.changed();
      }
    });
    this.wc.on("before-mouse-event", (event) => { if (this.owner !== "user" && !this.dispatchingInput) event.preventDefault(); });
    this.view.setBounds({ x: 0, y: 0, width: 1, height: 1 });
  }
  get active() { return !this.closed; }
  ensureDebugger() {
    if (this.closed || this.wc.isDestroyed()) return false;
    try {
      if (!this.wc.debugger.isAttached()) this.wc.debugger.attach("1.3");
      return this.wc.debugger.isAttached();
    } catch (error) {
      this.note("error", error.message);
      return false;
    }
  }
  applyViewport() {
    if (!this.metrics.width || !this.metrics.height || this.closed || !this.ensureDebugger()) return Promise.resolve();
    return this.wc.debugger.sendCommand("Emulation.setDeviceMetricsOverride", {
      width: this.metrics.width,
      height: this.metrics.height,
      deviceScaleFactor: 1,
      mobile: false,
    }).catch((error) => this.note("error", error.message));
  }
  setViewport(width, height) {
    this.metrics = {
      width: Math.max(1, Math.round(width)),
      height: Math.max(1, Math.round(height)),
    };
    return this.applyViewport();
  }
  state() { return { id: this.id, kind: "browser", taskId: this.taskId, workspacePath: this.workspacePath,
    title: this.closed ? "已结束的浏览器" : this.wc.getTitle() || "Browser", url: this.closed ? "" : this.wc.getURL(),
    owner: this.owner, agentUsed: Boolean(this.agentUsed), status: this.closed ? "closed" : this.status, action: this.action,
    rememberLogin: this.rememberLogin, localPreview: Boolean(this.htmlPreviewPath),
    present: Boolean(this.present), presentationId: this.presentationId, consoleToggleSeq: this.consoleToggleSeq }; }
  changed() { this.publish(this.state()); }
  claimForAgent() {
    this.agentUsed = true;
    if (this.owner === "handoff") return this;
    if (this.owner !== "agent") {
      this.owner = "agent";
      this.action = "";
      this.changed();
    }
    return this;
  }
  note(type, text) { this.entries.push({ type, text: String(text).slice(0, 2000) }); this.entries = this.entries.slice(-100); this.changed(); }
  containsAutomaticPreviewUrl(value) {
    if (!this.automaticPreviewUrl || (this.serverOwner && !this.serverOwner.active())) return false;
    try {
      const base = new URL(this.automaticPreviewUrl), target = new URL(value);
      return target.origin === base.origin && target.pathname.startsWith(base.pathname.slice(0, base.pathname.lastIndexOf('/') + 1));
    } catch { return false; }
  }
  assertAutomaticPreview(expectedDocument) {
    if (this.closed || this.wc.isDestroyed() || this.owner !== 'agent' || !this.containsAutomaticPreviewUrl(this.wc.getURL()) ||
        (expectedDocument && !samePreviewDocument(expectedDocument, this.wc.getURL())))
      throw new Error('BROWSER_PREVIEW_SCOPE_CHANGED: The run-owned preview is no longer active.');
  }
  evaluate(input, operation, automatic = false, expectedDocument = null) {
    if (this.closed) throw new Error("Browser session has ended.");
    if (automatic) this.assertAutomaticPreview(expectedDocument);
    const invoke = `(${inspectPage.toString()})(${JSON.stringify(input)},${JSON.stringify(operation)})`;
    if (!automatic) return this.wc.executeJavaScriptInIsolatedWorld(1001, [{ code: invoke }]);
    const expected = new URL(expectedDocument || this.automaticPreviewUrl);
    const prefix = expected.pathname.slice(0, expected.pathname.lastIndexOf('/') + 1);
    const pathCheck = expectedDocument ? `location.pathname === ${JSON.stringify(expected.pathname)} && location.search === ${JSON.stringify(expected.search)}`
      : `location.pathname.startsWith(${JSON.stringify(prefix)})`;
    const code = `location.origin === ${JSON.stringify(expected.origin)} && ${pathCheck} ? ${invoke} : null`;
    return this.wc.executeJavaScriptInIsolatedWorld(1001, [{ code }]).then(result => {
      if (result == null) throw new Error('BROWSER_PREVIEW_SCOPE_CHANGED: The run-owned preview is no longer active.');
      return result;
    });
  }
  async locate(input, operation = "locate", automatic = false, expectedDocument) {
    if (!["selector", "role", "label", "placeholder", "text"].some((k) => input[k])) throw markToolPreflightFailure(new Error("A browser locator is required."));
    const deadline = Date.now() + 7000;
    do {
      if (this.closed) throw new Error("Browser session has ended.");
      const result = await this.evaluate(input, operation, automatic, expectedDocument);
      if (result.found) return result;
      await new Promise((r) => setTimeout(r, 100));
    } while (Date.now() < deadline);
    throw markToolPreflightFailure(new Error("No visible, enabled and unobscured element matched the locator."));
  }
  async snapshot() {
    await this.ready;
    if (this.owner === "user" || this.owner === "handoff") throw new Error("BROWSER_USER_CONTROL: User is operating privately. Wait for control to be returned, then take a fresh snapshot.");
    return { active: true, browser: "AporiaX Workbench", browserSessionId: this.id,
      capabilities: { ...BROWSER_CAPABILITIES, persistentProfile: this.rememberLogin },
      lifecycle: { loginState: this.rememberLogin ? 'remembered-for-this-task' : 'temporary', survivesTask: true, localPreview: Boolean(this.htmlPreviewPath), previewStopsWhenTabCloses: Boolean(this.htmlPreviewPath) },
      ...(await this.evaluate({}, "snapshot")), consoleErrors: this.entries.slice(-20), networkProblems: this.problems.slice(-20) };
  }
  async mentionSnapshot() {
    // A one-shot user-selected reference does not transfer browser control.
    await this.ready;
    const page = await this.evaluate({}, "snapshot");
    return { source: "explicit-browser-mention", browserSessionId: this.id, ...page };
  }
  async actionRun(name, fn) {
    if (this.owner !== "agent") throw new Error("BROWSER_USER_CONTROL: User has this browser. Do other work until control returns; do not retry this action repeatedly.");
    const run = this.pending.then(async () => {
      await this.ready;
      if (this.owner !== "agent") throw new Error("BROWSER_USER_CONTROL: Browser handoff is pending.");
      this.action = name; this.changed();
      try { return await fn(); } finally { this.action = ""; this.changed(); }
    });
    this.pending = run.catch(() => undefined);
    return run;
  }
  async loadPage(url) {
    try {
      await this.wc.loadURL(url);
    } catch (error) {
      if (!isNavigationAbort(error)) throw error;
    }
    return this.wc.getURL();
  }
  async open(input) { return this.actionRun("正在导航", async () => { await this.loadPage(normalizeBrowserUrl(input.url)); return this.snapshot(); }); }
  async observePreviewControl(input, expectedDocument) { return this.actionRun('正在检查控件', () =>
    this.evaluate(input, 'inspect-preview-control', true, expectedDocument)); }
  async click(input, { automatic = false, expectedDocument } = {}) { return this.actionRun("正在点击", async () => {
    // Semantic DOM activation also works while the native view is hidden.
    // Unlike Playwright this is not a trusted OS click; file pickers/popups stay blocked.
    await this.locate(input, "click", automatic, expectedDocument);
    return expectedDocument ? { clicked: true } : this.snapshot();
  }); }
  async fill(input, { automatic = false } = {}) { return this.actionRun("正在输入", async () => {
    if (typeof input.value !== "string" || input.value.length > 20000) throw markToolPreflightFailure(new Error("Invalid fill value."));
    await this.locate(input, "fill", automatic); return this.snapshot();
  }); }
  async press(input, { automatic = false, expectedDocument } = {}) { return this.actionRun("正在按键", async () => {
    if (automatic) {
      this.assertAutomaticPreview(expectedDocument);
      await this.wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    }
    try {
    const parts = String(input.key || "").split("+"); const name = parts.pop();
    const key = expectedDocument && name === 'Space' ? ' ' : name;
    const modifiers = (parts.includes("Alt") ? 1 : 0) | (parts.includes("Control") ? 2 : 0) | (parts.includes("Meta") ? 4 : 0) | (parts.includes("Shift") ? 8 : 0);
    const keyCode = ({ Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Space: 32 })[key] || (key?.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
    if (!keyCode) throw markToolPreflightFailure(new Error("Unsupported browser key."));
    if (["selector", "role", "label", "placeholder", "text"].some((k) => input[k])) await this.locate(input, "focus", automatic, expectedDocument);
    this.dispatchingInput = true;
    try {
    if (automatic) this.assertAutomaticPreview(expectedDocument);
    await this.wc.debugger.sendCommand("Input.dispatchKeyEvent", { type: "keyDown", key, windowsVirtualKeyCode: keyCode, modifiers,
      ...(key === "Enter" ? { text: "\r" } : key.length === 1 && !modifiers ? { text: key } : {}) });
    if (expectedDocument) this.assertAutomaticPreview(expectedDocument);
    await this.wc.debugger.sendCommand("Input.dispatchKeyEvent", { type: "keyUp", key, windowsVirtualKeyCode: keyCode, modifiers });
    } finally { this.dispatchingInput = false; }
    return expectedDocument ? { pressed: true } : this.snapshot();
    } finally {
      if (automatic) await this.wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
    }
  }); }
  async screenshot(input = {}) { return this.actionRun("正在截图", async () => {
    this.present = true; this.changed();
    const dir = join(tmpdir(), "aporiax-browser"); await mkdir(dir, { recursive: true });
    const path = join(dir, `${this.id}-${Date.now()}.png`);
    let timer;
    const capture = async () => {
      // capturePage wakes painting even when the sidebar is hidden. CDP alone
      // can otherwise wait indefinitely for a frame that is never scheduled.
      let image;
      const deadline = Date.now() + 3000;
      while (!image) {
        try { image = await this.wc.capturePage({ x: 0, y: 0, ...this.metrics }, { stayHidden: true, stayAwake: true }); }
        catch (error) {
          if (Date.now() >= deadline || !/display surface/i.test(error.message)) throw error;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }
      if (!input.full_page) return image.toPNG();
      const layout = await this.wc.debugger.sendCommand('Page.getLayoutMetrics');
      const size = layout.cssContentSize || layout.contentSize;
      const width = Math.ceil(size.width), height = Math.ceil(size.height);
      if (width * height > 16_000_000) throw Error('页面过长，请截取当前可见区域。');
      const { data } = await this.wc.debugger.sendCommand('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 } });
      return Buffer.from(data, 'base64');
    };
    let bytes;
    try { bytes = await Promise.race([capture(), new Promise((_, reject) => { timer = setTimeout(() => reject(Error('BROWSER_SCREENSHOT_TIMEOUT: 页面尚未绘制，请显示预览后重试。')), 10000); })]); }
    finally { clearTimeout(timer); }
    await writeFile(path, bytes);
    return { path, temporary: true, browserSessionId: this.id, url: this.wc.getURL(),
      visualEvidence: registerBrowserScreenshot(bytes, { path, url: this.wc.getURL(), browserSessionId: this.id }) };
  }); }
  async select(input, { automatic = false, expectedDocument } = {}) { return this.actionRun('正在选择选项', async () => {
    const result = await this.locate(input, 'select', automatic, expectedDocument);
    return expectedDocument ? { selected: result.selected } : { selected: result.selected, ...(await this.snapshot()) };
  }); }
  async upload(input) { return this.actionRun('正在上传文件', async () => {
    await this.locate(input, 'upload');
    return { uploaded: input.files.map(file => ({ name: file.name, bytes: file.bytes, sha256: file.sha256 })), mode: input.mode || 'input', ...(await this.snapshot()) };
  }); }
  console() { return this.owner === "agent" ? { entries: this.entries } : { entries: [], paused: true }; }
  network() { return this.owner === "agent" ? { entries: this.problems } : { entries: [], paused: true }; }
  async takeover() {
    this.controlRevision++;
    this.owner = "handoff"; this.changed();
    await this.pending; this.owner = "user"; this.changed(); return this.state();
  }
  async release() { this.entries = []; this.problems = []; this.owner = "agent"; this.changed(); return this.snapshot(); }
  async userNavigate(url) {
    if (this.owner !== "user") throw new Error("请先接管浏览器。");
    await this.ready;
    await this.loadPage(normalizeBrowserUrl(url));
    this.changed();
    return this.state();
  }
  async close() {
    if (this.closed) return { closed: true };
    if (this.closing) return this.closing;
    this.closing = (async () => {
      if (!this.wc.isDestroyed()) {
        this.wc.setAudioMuted(true);
        this.view.setVisible(false);
        await new Promise((done, reject) => {
          const finish = () => { clearTimeout(timer); done(); };
          const timer = setTimeout(() => {
            this.wc.removeListener("destroyed", finish);
            reject(new Error("浏览器关闭超时，请重试。"));
          }, 5000);
          this.wc.once("destroyed", finish);
          try { this.wc.close({ waitForBeforeUnload: false }); }
          catch (error) { clearTimeout(timer); this.wc.removeListener("destroyed", finish); reject(error); }
        });
      }
      this.closed = true; this.status = "closed";
      this.changed(); return { closed: true };
    })().catch((error) => { this.closing = null; throw error; });
    return this.closing;
  }
}
