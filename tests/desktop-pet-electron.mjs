import assert from "node:assert/strict";
import { app, BrowserWindow, dialog, Menu, screen } from "electron";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installDesktopPet } from "../electron/desktop-pet/index.js";
import { configureTrustedIpc } from "../electron/security/trusted-ipc.js";
import { createHarnessEventBus } from "../electron/harness/event-bus.js";
import { beginRunJournal, finishRunJournal } from "../electron/run-store.js";
import { createTaskHistoryStore } from "../electron/task-history-store.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const waitFor = async (predicate, message, timeout = 5000) => {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 35));
  }
  throw new Error(message);
};
async function smoke() {
  if (process.platform !== "win32") return;
  const profile = await mkdtemp(join(tmpdir(), "aporiax-desktop-pet-"));
  app.setPath("userData", profile);
  const hostPath = join(profile, "host.html");
  await writeFile(hostPath, "<!doctype html><title>Desktop pet test host</title>");
  const project = join(profile, "fixture-project");
  await mkdir(project);
  await writeFile(join(project, "README.md"), "# 蓝海\n项目包含库存和补货看板。");
  await createTaskHistoryStore(profile).saveTasks([{ id: "ledger-task", title: "账本中的任务", workspacePath: project, messages: [] }]);
  await beginRunJournal(profile, { runId: "stored-desktop-run", taskId: "ledger-task", prompt: "检查报表换算", workspacePath: project });
  await finishRunJournal(profile, "stored-desktop-run", { status: "completed", replyDelivered: true, content: "账本记录：已复核报表中的单位换算。" });
  await beginRunJournal(profile, { runId: "stored-external-run", taskId: "external-not-in-desktop-index", prompt: "不应从外部任务读取" });
  await finishRunJournal(profile, "stored-external-run", { status: "completed", replyDelivered: true, content: "非桌面任务的内容" });
  await app.whenReady();
  const main = new BrowserWindow({ show: false, webPreferences: {
    preload: join(root, "electron", "preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false,
  } });
  configureTrustedIpc({ getWindow: () => main, expectedUrl: pathToFileURL(hostPath).href });
  let runs = [], approvals = [];
  const onActive = new Set(), onFinished = new Set(), opened = [];
  const runtime = {
    listActiveRuns: () => runs,
    getPendingApprovals: () => approvals,
    subscribeActiveRuns: fn => { onActive.add(fn); fn(runs); return () => onActive.delete(fn); },
    subscribeRunFinished: fn => { onFinished.add(fn); return () => onFinished.delete(fn); },
  };
  const events = createHarnessEventBus();
  const requests = [];
  const statusQuestions = new Map([
    ["现在做到哪一步了", "active"], ["刚刚完成了什么任务？", "completed"],
    ["我刚刚做了什么", "recent"], ["接着呢？", "active"], ["有没有在等我？", "waiting"],
  ]);
  installDesktopPet({
    runtime, events, getMainWindow: () => main,
    getRunMetadata: runId => ({ taskTitle: "库存改造", workspacePath: project, goal: "给补货看板加库存趋势", assistantId: runId + "-answer" }),
    openTask: (...target) => opened.push(target),
    resolveProvider: async id => ({ id, models: [{ id: "fixture-model", name: "Fixture 模型" }] }),
    createProvider: () => ({ supportsTools: true, async complete({ body, onStreamEvent }) {
      requests.push(body);
      const tool = body.messages.at(-1);
      if (tool.role === "tool") {
        if (tool.tool_call_id === "dialogue") {
          assert.match(tool.content, /当时决定先做报表再做看板/);
          return { message: { content: "根据项目对话，当时先做报表再做看板。" } };
        }
        if (tool.tool_call_id.startsWith("context-")) {
          const context = JSON.parse(tool.content);
          const rows = [...context.active, ...context.recent];
          return { message: { content: rows.length ? rows.map(item => [
            [item.title, item.project].filter(Boolean).join(" / "), item.progress,
            item.goal && "目标：" + item.goal, item.step && "当前步骤：" + item.step, item.result,
          ].filter(Boolean).join("\n")).join("\n") : "现在没有正在运行的任务。" } };
        }
        assert.match(tool.content, /库存和补货看板/);
        return { message: { content: "蓝海项目有库存和**补货看板**。来源是 README.md。<b>仅文字</b>" } };
      }
      if (tool.content === "之前是怎么商量的") return { message: { content: "", tool_calls: [
        { id: "dialogue", type: "function", function: { name: "read_aporia_project_dialogue", arguments: '{"action":"read","task_id":"ledger-task"}' } },
      ] } };
      const scope = statusQuestions.get(tool.content);
      if (scope) {
        assert.ok(body.tools.some(entry => entry.function.name === "read_aporia_task_context"));
        return { message: { content: "", tool_calls: [
          { id: "context-" + scope, type: "function", function: { name: "read_aporia_task_context", arguments: JSON.stringify({ scope }) } },
        ] } };
      }
      if (tool.content.includes("蓝海")) return { message: { content: "", tool_calls: [
        { id: "lookup", type: "function", function: { name: "search_aporia_projects", arguments: JSON.stringify({ project: "蓝海", query: "README.md" }) } },
      ] } };
      if (tool.content === "第三条") {
        assert.deepEqual(body.messages.filter(message => message.role === "user").map(message => message.content), ["你好", "蓝海项目的 README.md 写了什么？", "第三条"]);
        await new Promise(resolve => setTimeout(resolve, 400));
        return { message: { content: "第三条已收到" } };
      }
      onStreamEvent({ type: "response.delta", delta: "你好！" });
      if (tool.content === "你好") await new Promise(resolve => setTimeout(resolve, 250));
      return { message: { content: "你好！这是独立的临时对话。" } };
    } }),
  });
  await main.loadFile(hostPath);
  const invoke = script => main.webContents.executeJavaScript(script);
  assert.deepEqual(await invoke("window.desktop.desktopPet.status()"), { supported: true, enabled: false });
  assert.equal(BrowserWindow.getAllWindows().length, 1);
  assert.equal(onActive.size, 0);
  assert.deepEqual(await invoke("window.desktop.desktopPet.setEnabled(true)"), { supported: true, enabled: true });
  assert.equal(JSON.parse(await readFile(join(profile, "desktop-pet.json"), "utf8")).enabled, true);
  const pet = BrowserWindow.getAllWindows().find(win => win !== main);
  assert.ok(pet?.isAlwaysOnTop());
  assert.equal(onActive.size, 1);
  const read = script => pet.webContents.executeJavaScript(script);
  await waitFor(() => pet.isVisible(), "The transparent companion window was not shown");
  await waitFor(() => read("document.getElementById('sprite').naturalWidth === 320"), "The bundled asset did not load");
  assert.equal(await read("typeof require"), "undefined");
  const state = value => read(`document.getElementById('companion').dataset.state === "${value}"`);
  const click = () => read("document.getElementById('companion').click()");
  await click();
  await waitFor(() => read("!document.getElementById('reaction').hidden"), "Click didn't show an interaction");
  assert.equal(await read("document.getElementById('reaction').textContent"), "我在");
  assert.equal(await read("getComputedStyle(document.getElementById('reaction')).top"), "0px");
  await click();
  assert.equal(await read("document.getElementById('reaction').textContent"), "来了");
  assert.equal(opened.length, 0);
  const mouseAt = (win, type, x, y, clickCount = 1) => win.webContents.sendInputEvent({ type, x, y, button: "left", clickCount });
  const mouse = (...args) => mouseAt(pet, ...args);
  pet.focus();
  await read(`window.fixturePointerLog = [];
    for (const type of ["pointerdown", "pointermove", "lostpointercapture"]) {
      document.addEventListener(type, e => window.fixturePointerLog.push([type, e.clientX, e.clientY, e.screenX, e.screenY, e.isPrimary]));
    } true`);
  const initial = pet.getBounds();
  mouse("mouseDown", 70, 67);
  mouse("mouseMove", 46, 47);
  try { await waitFor(() => pet.getBounds().x < initial.x, "Dragging the mascot didn't move the native window"); }
  catch (e) { console.error(await read("window.fixturePointerLog"), pet.getBounds(), initial); throw e; }
  mouse("mouseUp", 70, 67);
  await waitFor(async () => {
    const { position } = JSON.parse(await readFile(join(profile, "desktop-pet.json"), "utf8"));
    return position?.x === pet.getBounds().x;
  }, "Drag end didn't save the new location");
  assert.ok(await read("document.getElementById('reaction').hidden"), "Dragging was wrongly interpreted as a click");
  const area = screen.getDisplayMatching(pet.getBounds()).workArea;
  const right = area.x + area.width;
  pet.setBounds({ ...pet.getBounds(), x: right - 150, y: area.y + 72 });
  mouse("mouseDown", 55, 57);
  mouse("mouseMove", 96, 57);
  await waitFor(() => pet.getBounds().x === right - 120, "Dragging didn't reach the right edge");
  mouse("mouseUp", 66, 57);
  const dockSide = side => read(`!document.getElementById("dock-handle").hidden && document.getElementById("dock-handle").dataset.side === "${side}"`);
  await waitFor(() => dockSide("right"), "The pet didn't turn into a line on the right side");
  assert.equal(pet.getBounds().width, 14);
  await waitFor(async () => JSON.parse(await readFile(join(profile, "desktop-pet.json"), "utf8")).dockSide === "right",
    "Docked state wasn't stored");
  await read("document.getElementById('dock-handle').click()");
  await waitFor(() => pet.getBounds().width === 120, "Clicking the line didn't reveal the pet");
  assert.equal(pet.getBounds().x, right - 144);

  pet.setBounds({ ...pet.getBounds(), x: area.x + 30, y: area.y + 72 });
  mouse("mouseDown", 65, 57);
  mouse("mouseMove", 24, 57);
  await waitFor(() => pet.getBounds().x === area.x, "Dragging didn't reach the left edge");
  mouse("mouseUp", 54, 57);
  await waitFor(() => dockSide("left"), "The pet didn't tuck into the left side");
  mouse("mouseDown", 4, 28);
  mouse("mouseMove", 44, 28);
  await waitFor(() => pet.getBounds().width === 120, "Pulling the line inward didn't reveal the pet during the drag");
  mouse("mouseMove", 40, 28);
  await waitFor(() => pet.getBounds().x >= area.x + 60, "The pet didn't keep following the same held drag");
  mouse("mouseUp", 4, 28);
  assert.equal(opened.length, 0, "Docking or revealing should not open a task");

  const popup = Menu.prototype.popup;
  let contextMenu;
  Menu.prototype.popup = function (options) { contextMenu = { menu: this, options }; };
  const menuLabel = "聊天…";
  const chatWindow = () => BrowserWindow.getAllWindows().find(win => win.getTitle() === "AporiaX Chat");
  const readChat = script => chatWindow().webContents.executeJavaScript(script);
  const chatReady = mode => chatWindow()?.isVisible() && readChat(
    `!document.getElementById("composer").hidden && document.getElementById("composer").dataset.view === "${mode}"`,
  );
  const doubleClick = () => {
    pet.focus();
    mouse("mouseDown", 60, 58);
    mouse("mouseUp", 60, 58);
    mouse("mouseDown", 60, 58, 2);
    mouse("mouseUp", 60, 58, 2);
  };
  const typeChat = message => readChat(`(() => {
    const input = document.getElementById("compose-input");
    input.value = ${JSON.stringify(message)}; input.dispatchEvent(new Event("input"));
  })()`);
  const send = async message => {
    await typeChat(message);
    await readChat("document.getElementById('compose-send').click()");
  };
  const dragBy = async (win, x, y, dx, dy) => {
    win.focus();
    const origin = win.getBounds();
    mouseAt(win, "mouseDown", x, y);
    mouseAt(win, "mouseMove", x + dx, y + dy);
    await waitFor(() => win.getBounds().x === origin.x + dx && win.getBounds().y === origin.y + dy, "Window didn't follow its own drag");
    mouseAt(win, "mouseUp", x, y);
    await waitFor(async () => !(await win.webContents.executeJavaScript("Boolean(document.querySelector('[data-dragging]'))")), "Pointer capture stuck after release");
  };
  const sendIconVisible = icon => readChat(`getComputedStyle(document.querySelector("#compose-send .${icon}-icon")).display !== "none"`);
  const disjoint = (a, b) => a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
  const startComposer = async (mode = "compact") => {
    contextMenu = null;
    await read("document.getElementById('companion').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2 }))");
    await waitFor(() => contextMenu, "Right-click didn't open the native menu");
    const item = contextMenu.menu.items.find(candidate => candidate.label === menuLabel);
    assert.ok(item, "Quick message was missing from the context menu");
    item.click({}, pet, {});
    contextMenu.options.callback();
    await waitFor(() => chatReady(mode), "Chat composer didn't open from the menu");
  };
  const nativeDialog = dialog.showMessageBox;
  let resetResponse = 0, resetPrompts = 0;
  dialog.showMessageBox = async () => { resetPrompts++; return { response: resetResponse }; };
  try {
    await invoke(`window.fixtureRequests = [];
      window.desktop.desktopPet.onContextRequest(({ requestId, projects, taskQuery, dialogueQuery }) => {
        if (dialogueQuery) {
          window.fixtureDialogueQuery = dialogueQuery;
          void window.desktop.desktopPet.contextResult(requestId, { dialogue: { status: "ok",
            task: { task_id: "ledger-task", project: "蓝海", title: "需求讨论" },
            items: [{ offset: 2, text: "当时决定先做报表再做看板。" }] } });
          return;
        }
        if (taskQuery) {
          if (window.fixtureNoHistory) {
            void window.desktop.desktopPet.contextResult(requestId, { recentTasks: [] });
            return;
          }
          void window.desktop.desktopPet.contextResult(requestId, { recentTasks: [
            { title: "补货报表", project: "蓝海", goal: "核对库存", status: "completed", result: "已核对三个仓库。" },
            { title: "未交付的任务", status: "partial" },
          ] });
          return;
        }
        window.fixtureRequests.push(projects);
        void window.desktop.desktopPet.contextResult(requestId, projects
          ? { projects: [{ name: "蓝海", path: ${JSON.stringify(project)} }] }
          : { model: { providerId: "fixture", modelId: "fixture-model" } });
      }); true`);
    let compact = pet.getBounds();
    await doubleClick();
    await waitFor(() => chatReady("compact"), "Double-click didn't open the compact composer");
    assert.equal(await readChat("document.getElementById('compose-input').placeholder"), "问问工作进度或者日常吧");
    assert.equal(await readChat("getComputedStyle(document.querySelector('.compose-window-actions')).display"), "none");
    assert.equal(await readChat("getComputedStyle(document.querySelector('.chat-scroll')).display"), "none");
    assert.equal(chatWindow().getBounds().height, 54);
    assert.equal(await read("document.getElementById('companion').hidden"), false);
    assert.ok(pet.isVisible());
    assert.deepEqual(pet.getBounds(), compact);
    assert.ok(disjoint(compact, chatWindow().getBounds()));
    assert.equal(requests.length, 0, "Opening the composer must not call a model");
    if (process.env.APORIAX_PET_QUICK_SCREENSHOT) {
      await writeFile(process.env.APORIAX_PET_QUICK_SCREENSHOT, (await chatWindow().capturePage()).toPNG());
    }
    const quick = chatWindow();
    const quickBefore = quick.getBounds();
    await dragBy(pet, 60, 55, 24, 16);
    compact = pet.getBounds();
    assert.deepEqual(quick.getBounds(), { ...quickBefore, x: quickBefore.x + 24, y: quickBefore.y + 16 });
    quick.focus();
    const [sendX, sendY] = await readChat(`(() => {
      const rect = document.getElementById("compose-send").getBoundingClientRect();
      return [Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2)];
    })()`);
    mouseAt(quick, "mouseMove", sendX, sendY);
    await waitFor(() => sendIconVisible("close"), "Hovering over the empty composer didn't show a close icon");
    assert.equal(await sendIconVisible("send"), false);
    assert.equal(await readChat("document.getElementById('compose-send').ariaLabel"), "关闭");
    await typeChat("你好");
    app.emit("aporiax:window-theme", "light");
    const palette = (selector, key) => readChat(`getComputedStyle(document.querySelector(${JSON.stringify(selector)}))[${JSON.stringify(key)}]`);
    await waitFor(async () => (await palette("#composer", "colorScheme")) === "light", "The quick input did not follow the light palette");
    assert.equal(await palette(".compose-box", "backgroundColor"), "rgb(243, 244, 246)");
    assert.equal(await readChat("document.getElementById('compose-input').value"), "你好");
    assert.equal(await sendIconVisible("close"), false, "A draft must not show the close action");
    assert.ok(await sendIconVisible("send"));
    await send("你好");
    await waitFor(() => chatReady("full"), "The first message didn't expand the chat");
    assert.ok(await readChat(`(() => {
      const composer = document.getElementById("composer");
      const scroll = document.getElementById("chat-scroll");
      return composer.firstElementChild === scroll && scroll.getBoundingClientRect().top - composer.getBoundingClientRect().top < 4 &&
        document.getElementById("compose-form").contains(document.getElementById("compose-close")) &&
        document.getElementById("compose-form").contains(document.getElementById("compose-reset"));
    })()`), "The conversation must reach the top and keep controls below");
    await waitFor(() => readChat("document.querySelector('.chat-message[data-role=assistant] .bubble')?.textContent === '你好！'"), "Streaming preview didn't update the latest bubble");
    await waitFor(() => readChat("document.getElementById('chat-thread').textContent.includes('这是独立的临时对话')"), "Casual reply was not rendered");
    app.emit("aporiax:window-theme", { base: "light", colors: { accent: "#376243", background: "#f1f5ec", panel: "#e2ebd9", text: "#18261b" } });
    await waitFor(async () => (await palette("#composer", "backgroundColor")) === "rgb(241, 245, 236)", "The open chat did not follow the custom theme");
    assert.equal(await palette(".compose-box", "backgroundColor"), "rgb(226, 235, 217)");
    app.emit("aporiax:window-theme", "dark");
    await waitFor(async () => (await palette("#composer", "colorScheme")) === "dark", "The open chat did not switch back to dark");
    assert.equal(chatWindow().getBounds().width * 2, chatWindow().getBounds().height);
    assert.ok(pet.isVisible());
    assert.deepEqual(pet.getBounds(), compact);
    assert.ok(disjoint(compact, chatWindow().getBounds()));
    const fullBefore = quick.getBounds();
    await dragBy(pet, 60, 55, 23, 0);
    compact = pet.getBounds();
    assert.deepEqual(quick.getBounds(), { ...fullBefore, x: fullBefore.x + 23 });
    assert.deepEqual(await invoke("window.fixtureRequests"), [false]);
    await send("蓝海项目的 README.md 写了什么？");
    await waitFor(() => readChat("document.querySelector('.chat-sources li')?.textContent.includes('README.md')"), "Project evidence and source were not rendered");
    await waitFor(() => readChat("document.getElementById('compose-stop').hidden"), "Project answer did not finish");
    assert.deepEqual(await invoke("window.fixtureRequests"), [false, false, true]);
    assert.equal(await readChat("document.querySelector('.bubble strong').textContent"), "补货看板");
    assert.equal(await readChat("getComputedStyle(document.querySelector('.bubble strong')).fontSize"), "14px");
    assert.equal(await readChat("document.querySelector('.bubble b')"), null);
    assert.ok(await readChat("document.getElementById('chat-thread').textContent.includes('<b>仅文字</b>')"));
    assert.equal(opened.length, 0, "Temporary chat must never open or send to a main task");
    const chat = chatWindow();
    const box = chat.getBounds();
    const actionY = await readChat(`(() => {
      const row = document.querySelector(".compose-actions").getBoundingClientRect();
      return Math.round(row.y + row.height / 2);
    })()`);
    const dx = box.x + box.width + 25 <= area.x + area.width ? 22 : -22;
    await dragBy(chat, 126, actionY, dx, 0);
    const movedChat = chat.getBounds();
    assert.deepEqual(pet.getBounds(), compact);
    await dragBy(pet, 60, 55, 20, 0);
    compact = pet.getBounds();
    assert.deepEqual(chat.getBounds(), movedChat, "Moving the mascot moved a detached expanded chat");
    assert.ok(await readChat("document.getElementById('chat-thread').textContent.includes('补货看板')"));
    if (process.env.APORIAX_PET_SCREENSHOT) {
      await readChat("document.querySelector('.chat-sources:not([hidden])').open = true");
      await writeFile(process.env.APORIAX_PET_SCREENSHOT, (await chat.capturePage()).toPNG());
    }
    await send("第三条");
    await waitFor(() => requests.length === 4, "Follow-up never reached the independent model");
    assert.equal(requests[3].messages.filter(message => message.role === "user").length, 3);
    await typeChat("尚未发送的草稿");
    await readChat("document.getElementById('compose-close').click()");
    await waitFor(() => !chatWindow(), "Closing the chat didn't destroy only the chat window");
    assert.deepEqual(pet.getBounds(), compact);
    await startComposer("full");
    await waitFor(() => readChat("document.getElementById('chat-thread').textContent.includes('第三条已收到')"),
      "Closing the window cancelled or lost the reply");
    assert.equal(await readChat("document.getElementById('compose-input').value"), "尚未发送的草稿");
    const reopened = chatWindow();
    const reopenedBefore = reopened.getBounds();
    await dragBy(pet, 60, 55, 17, 0);
    compact = pet.getBounds();
    assert.deepEqual(reopened.getBounds(), { ...reopenedBefore, x: reopenedBefore.x + 17 }, "A new chat must follow the mascot again");
    await readChat("document.getElementById('compose-reset').click()");
    await waitFor(() => resetPrompts === 1, "Reset didn't ask for confirmation");
    assert.ok(await readChat("document.getElementById('chat-thread').textContent.includes('第三条已收到')"));
    resetResponse = 1;
    await readChat("document.getElementById('compose-reset').click()");
    await waitFor(async () => await readChat("document.getElementById('chat-thread').textContent") === "", "Confirmed reset didn't clear chat");
    assert.equal(await readChat("document.getElementById('compose-input').value"), "");
    await readChat("document.getElementById('compose-close').click()");
    await waitFor(() => !chatWindow(), "Cleared chat didn't close");
    await startComposer();
    const empty = chatWindow();
    mouseAt(empty, "mouseMove", sendX, sendY);
    await waitFor(() => sendIconVisible("close"), "Close icon was not shown after reopening");
    mouseAt(empty, "mouseDown", sendX, sendY);
    mouseAt(empty, "mouseUp", sendX, sendY);
    await waitFor(() => !chatWindow(), "Clicking the hover close icon didn't dismiss the quick composer");
    assert.deepEqual(pet.getBounds(), compact);
    assert.equal(requests.length, 4, "Closing an empty chat unexpectedly sent a message");
    await startComposer();
    const detached = chatWindow();
    await dragBy(detached, 125, 8, 31, 25);
    const detachedBefore = detached.getBounds();
    await dragBy(pet, 60, 55, 18, 0);
    assert.deepEqual(detached.getBounds(), detachedBefore, "Moving the mascot moved a detached quick composer");
    await send("现在做到哪一步了");
    await waitFor(() => chatReady("full"), "A progress question didn't expand the chat");
    await waitFor(() => readChat("document.getElementById('chat-thread').textContent.includes('现在没有正在运行的任务')"),
      "The no-running-task answer was missing");
    assert.equal(detached.getBounds().x, detachedBefore.x, "Sending must not reattach a detached quick composer");
    assert.equal(requests.length, 6, "The model should ask for live context, then answer");
    await send("刚刚完成了什么任务？");
    await waitFor(() => readChat("document.getElementById('chat-thread').textContent.includes('已核对三个仓库')"), "Recent completion did not read task history");
    assert.equal(await readChat("document.getElementById('chat-thread').textContent.includes('未交付的任务')"), false);
    assert.equal(await readChat("document.getElementById('composer').getAttribute('aria-label')"), "AporiaX 对话");
    assert.equal(requests.length, 8, "The model should choose the completed scope");
    await invoke("window.fixtureNoHistory = true");
    await send("我刚刚做了什么");
    await waitFor(() => readChat("document.getElementById('chat-thread').textContent.includes('已复核报表中的单位换算')"),
      "The screenshot's exact wording should fall back to the saved native ledger when renderer history is empty");
    const fallback = await readChat("document.getElementById('chat-thread').textContent");
    assert.match(fallback, /检查报表换算/);
    assert.doesNotMatch(fallback, /非桌面任务的内容|不应从外部任务读取/);
    assert.equal(requests.length, 10, "The model should get recent work from the SQLite fallback");
    await readChat("document.getElementById('compose-close').click()");
    await waitFor(() => !chatWindow(), "New chat didn't close");

    pet.setBounds({ ...pet.getBounds(), x: right - 140 });
    await doubleClick();
    await waitFor(() => chatReady("full"), "Saved chat didn't open near the edge");
    const edgeChat = chatWindow();
    const edgeBefore = edgeChat.getBounds();
    mouse("mouseDown", 60, 55);
    mouse("mouseMove", 82, 55);
    await waitFor(() => pet.getBounds().x === right - 120, "Pet didn't reach the screen edge with chat open");
    mouse("mouseUp", 60, 55);
    await waitFor(() => dockSide("right"), "Pet didn't dock with chat open");
    assert.ok(edgeChat.isVisible() && edgeChat.getBounds().x > edgeBefore.x);
    assert.ok(disjoint(pet.getBounds(), edgeChat.getBounds()));
    await read("document.getElementById('dock-handle').click()");
    await waitFor(() => pet.getBounds().width === 120, "Chat blocked revealing the docked pet");
    assert.ok(disjoint(pet.getBounds(), edgeChat.getBounds()));
    await readChat("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await waitFor(() => !chatWindow(), "Escape didn't close the quick composer");
  } finally { Menu.prototype.popup = popup; dialog.showMessageBox = nativeDialog; }

  const active = { runId: "run-1", taskId: "task-1", clientId: String(main.webContents.id) };
  const setRuns = next => { runs = next; for (const fn of onActive) fn(runs); };
  setRuns([active]);
  await waitFor(() => state("working"), "Run start didn't update the pet");
  const hover = (id, on = true) => read(`document.getElementById(${JSON.stringify(id)}).dispatchEvent(new PointerEvent(${JSON.stringify(on ? "pointerenter" : "pointerleave")}, { pointerType: "mouse" }))`);
  const summaryWindow = () => BrowserWindow.getAllWindows().find(win => win.getTitle() === "AporiaX Progress");
  const summary = async () => {
    const win = summaryWindow();
    return win?.isVisible() ? win.webContents.executeJavaScript(
      "document.getElementById('progress-text').textContent + (document.getElementById('progress-time').hidden ? '' : document.getElementById('progress-time').textContent)",
    ) : "";
  };
  const liveWitness = (current, plan) => events.emit({ type: "witness.updated", runId: active.runId, taskId: active.taskId,
    witness: { current, plan } });
  const startedAt = new Date(Date.now() - 38_000).toISOString();
  liveWitness({ kind: "thinking", status: "running", modelProgress: { stage: "waiting" }, startedAt });
  await hover("companion");
  await waitFor(async () => /正在等待模型返回 · \d+ 秒/.test(await summary()), "Model wait and elapsed time didn't reach the hover display");
  const initialWait = await summary();
  await waitFor(async () => {
    const next = await summary();
    return /正在等待模型返回 · \d+ 秒/.test(next) && next !== initialWait;
  }, "The visible wait timer didn't advance on its own");
  liveWitness({ kind: "tool", status: "running", tool: "run_command", phase: "self-check", command: "private-command" },
    { steps: [{ status: "completed" }, { status: "completed" }, { status: "in_progress", title: "对照仓库趋势数据" }, { status: "pending" }, { status: "pending" }] });
  await waitFor(async () => (await summary()) === "正在运行验证 · 已完成 2/5 步", "The tooltip didn't update live without leaving hover");
  if (process.env.APORIAX_PET_PROGRESS_SCREENSHOT) {
    await writeFile(process.env.APORIAX_PET_PROGRESS_SCREENSHOT, (await summaryWindow().capturePage()).toPNG());
  }
  await hover("companion", false);
  await waitFor(() => !summaryWindow()?.isVisible(), "The tooltip stayed visible after leaving the mascot");
  await doubleClick();
  await waitFor(() => chatReady("full"), "Double-click didn't open chat while a task was running");
  await send("接着呢？");
  await waitFor(() => readChat("document.getElementById('chat-thread').textContent.includes('正在运行验证 · 已完成 2/5 步')"),
    "Chat didn't answer from live Witness progress");
  const progressReport = await readChat("document.getElementById('chat-thread').textContent");
  assert.match(progressReport, /库存改造 \/ fixture-project/);
  assert.match(progressReport, /目标：给补货看板加库存趋势/);
  assert.match(progressReport, /当前步骤：对照仓库趋势数据/);
  assert.doesNotMatch(progressReport, /private-command/);
  assert.equal(requests.length, 12, "A follow-up without keywords must be allowed to read live context");
  assert.equal(opened.length, 0, "Double-click should not also open the running task");
  await readChat("document.getElementById('compose-close').click()");
  await waitFor(() => !chatWindow(), "Progress chat didn't close");
  pet.setBounds({ ...pet.getBounds(), x: area.x, y: area.y + 72 });
  await read('window.pet.drag("start"); window.pet.drag("end")');
  await waitFor(() => dockSide("left"), "Couldn't dock the pet to test its live progress");
  await hover("dock-handle");
  await waitFor(async () => (await summary()) === "正在运行验证 · 已完成 2/5 步", "The docked blue line didn't show live progress");
  approvals = [{ runId: active.runId, approvalId: "approval-1" }];
  events.emit({ type: "approval.required" });
  await waitFor(() => state("attention"), "Approval didn't update the pet");
  await waitFor(async () => (await summary()) === "有 1 件事需要你处理", "Approval didn't replace the running progress");
  await read("document.getElementById('dock-handle').click()");
  await waitFor(() => pet.getBounds().width === 120 && !summaryWindow()?.isVisible(), "Revealing the pet didn't dismiss the tooltip");
  assert.equal(await read("document.getElementById('badge').textContent"), "1");
  await doubleClick();
  await waitFor(() => chatReady("full"), "Chat did not open while awaiting approval");
  await send("有没有在等我？");
  await waitFor(() => readChat("document.getElementById('chat-thread').textContent.includes('有 1 件事需要你处理')"),
    "Chat did not report the actual pending approval");
  assert.equal(opened.length, 0, "Reading task context should not act on an approval");
  assert.equal(requests.length, 14, "The model should answer from actual pending approvals");
  await readChat("document.getElementById('compose-close').click()");
  await waitFor(() => !chatWindow(), "Approval-context chat didn't close");
  await click();
  await waitFor(() => opened.length === 1, "Approval click didn't route to the task");
  assert.equal(opened[0][0], active.taskId);
  assert.equal(opened[0][1].approvalId, "approval-1");
  assert.ok(await state("attention"), "Opening an approval must not resolve it");
  approvals = [];
  events.emit({ type: "approval.resolved" });
  await waitFor(() => state("working"), "Approval reminder wasn't cleared");
  setRuns([{ ...active, paused: true, clarifications: [{ id: "question-1", status: "pending" }] }]);
  events.emit({ type: "clarification.required" });
  await waitFor(() => state("attention"), "Clarification didn't update the pet");
  await click();
  await waitFor(() => opened.length === 2, "Clarification click didn't route to the question");
  assert.equal(opened[1][1].clarificationId, "question-1");
  setRuns([{ ...active, paused: true }]);
  await waitFor(() => state("rest"), "Manual pause didn't update the pet");
  setRuns([]);
  for (const fn of onFinished) fn({ ...active, result: { status: "completed" } });
  await waitFor(() => state("complete"), "Completion didn't play its animation");
  await waitFor(() => read("document.getElementById('companion').dataset.state === 'idle' && document.getElementById('badge').textContent === '1'"),
    "Completion should stop animating and retain its unread notice");
  await click();
  await waitFor(() => opened.length === 3, "Completion click didn't route to the answer");
  assert.equal(opened[2][1].assistantId, "run-1-answer");
  await waitFor(() => read("document.getElementById('badge').hidden"), "Viewed result should be cleared");
  const failed = { ...active, runId: "run-2" };
  for (const fn of onFinished) fn({ ...failed, result: { status: "interrupted" } });
  await waitFor(() => state("stopped"), "A stopped task didn't get a reminder");
  await doubleClick();
  await waitFor(() => chatReady("full"), "Dialogue query window did not open");
  await send("之前是怎么商量的");
  await waitFor(() => readChat("document.getElementById('chat-thread').textContent.includes('根据项目对话，当时先做报表再做看板')"),
    "Desktop pet did not get the requested dialogue from the main renderer bridge");
  assert.deepEqual(await invoke("window.fixtureDialogueQuery"), { action: "read", task_id: "ledger-task" });
  assert.ok(await readChat("Array.from(document.querySelectorAll('.chat-sources li')).some(li => li.textContent.includes('需求讨论 · 对话 #3'))"));
  assert.deepEqual(await invoke("window.desktop.desktopPet.setEnabled(false)"), { supported: true, enabled: false });
  assert.equal(JSON.parse(await readFile(join(profile, "desktop-pet.json"), "utf8")).enabled, false);
  assert.equal(onActive.size, 0);
  assert.equal(onFinished.size, 0);
  assert.equal(pet.isDestroyed(), true);
  assert.equal(summaryWindow(), undefined);
  console.log("Windows desktop pet: linked and detached drag, hover close, docking, live progress and task notices passed.");
}

smoke().then(() => app.quit()).catch(error => { console.error(error); app.exit(1); });
