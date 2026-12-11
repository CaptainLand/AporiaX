import assert from "node:assert/strict";
import { preview } from "vite";
import { chromium } from "playwright-core";

const server = await preview({ preview: { host: "127.0.0.1", port: 0, open: false } });
let browser;
try {
  const url = server.resolvedUrls.local[0];
  browser = await chromium.launch({ executablePath: process.env.TEST_BROWSER || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", headless: true });
  const page = await browser.newPage({ viewport: { width: 1400, height: 860 } });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  await page.route("**/*", route => route.request().url().startsWith(url) ? route.continue() : route.abort());
  await page.addInitScript(() => {
    localStorage.setItem("aporiax.language.v1", "zh-CN");
    localStorage.setItem("aporiax.session-ui.v1", JSON.stringify({ taskId: "alpha", view: "dialogue", welcomeDismissed: true }));
    const task = (id, messages = []) => ({ id, title: id, workspacePath: "D:/Fixture/" + id, workspaceName: id, providerId: "local-fixture", modelId: "fixture-model", messages });
    const result = { id: "wanted-answer", role: "assistant", status: "completed", content: "桌宠定位到指定结果", replyDelivered: true,
      prompt: "做一个任务摘要", completedAt: "2026-12-02T10:00:00Z", toolLog: "UNRELATED_PRIVATE_LOG" };
    const listeners = new Set();
    const mock = window.petApp = { enabled: false, settings: [], emit: event => listeners.forEach(fn => fn(event)) };
    const status = () => ({ supported: true, enabled: mock.enabled });
    window.desktop = {
      tasks: { load: async () => [task("alpha"), task("beta", [result])], save: async () => {} },
      account: { get: async () => ({ status: "anonymous" }) },
      providers: { list: async () => [{ id: "local-fixture", name: "Fixture", models: [{ id: "fixture-model", name: "Fixture model" }] }] },
      theme: { set: async () => {} },
      harness: {
        onEvent: fn => { listeners.add(fn); return () => listeners.delete(fn); },
        recoverableRuns: async () => [], activeRuns: async () => [],
        run: payload => { mock.run = payload; return new Promise(() => {}); },
      },
      notifications: { onTaskRequested: fn => { mock.request = fn; return () => {}; } },
      desktopPet: {
        status: async () => status(),
        setLanguage: async language => { mock.language = language; },
        onContextRequest: fn => { mock.read = fn; return () => {}; },
        contextResult: async (id, value) => { mock.contexts ||= {}; mock.contexts[id] = value; },
        setEnabled: async value => {
          mock.enabled = value; mock.settings.push(value); mock.preference?.(status()); return status();
        },
        subscribe: fn => { mock.preference = fn; return () => { mock.preference = null; }; },
      },
    };
  });
  await page.goto(url);
  const ready = page.locator(".ax-welcome__enter, .thread-view-tabs").first();
  await ready.waitFor({ timeout: 30_000 });
  if (await page.locator(".ax-welcome__enter").isVisible()) await page.locator(".ax-welcome__enter").click();
  await page.getByRole("heading", { name: "从这里，穿过不确定性。", exact: true }).waitFor();
  assert.equal(await page.locator(".conversation-empty p").count(), 0);
  await page.getByRole("button", { name: "打开 AporiaX 设置" }).click();
  assert.equal(await page.getByRole("switch", { name: "启用 AporiaX 桌宠", exact: true }).count(), 0);
  await page.getByRole("button", { name: "创意插件", exact: true }).click();
  const toggle = page.getByRole("switch", { name: "启用 AporiaX 桌宠", exact: true });
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute("aria-checked"), "false");
  await toggle.focus();
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.petApp.settings[0] === true);
  assert.equal(await toggle.getAttribute("aria-checked"), "true");
  await page.evaluate(() => window.petApp.request({ taskId: "beta", assistantId: "wanted-answer", source: "desktop-pet" }));
  await page.locator(".dialogue-panel.active [data-thread-turn='wanted-answer']").getByText("桌宠定位到指定结果").waitFor();
  await toggle.waitFor({ state: "hidden" });
  const routeTab = page.locator(".thread-view-tabs").getByRole("button", { name: "执行记录", exact: true });
  await routeTab.click();
  await page.locator(".route-panel.active").waitFor();
  await page.locator(".thread-view-tabs").getByRole("button", { name: "对话", exact: true }).click();
  await page.evaluate(() => {
    window.petApp.read({ requestId: "model", projects: false });
    window.petApp.read({ requestId: "projects", projects: true });
  });
  const context = await page.evaluate(() => window.petApp.contexts);
  assert.deepEqual(context.model, { model: { providerId: "local-fixture", modelId: "fixture-model" } });
  assert.ok(context.projects.projects.some(project => project.name === "beta"));
  assert.equal(JSON.stringify(context).includes("桌宠定位到指定结果"), false);
  await page.evaluate(() => window.petApp.read({ requestId: "recent", projects: false, taskQuery: "completed" }));
  const recent = await page.evaluate(() => window.petApp.contexts.recent);
  assert.deepEqual(recent.recentTasks, [{ title: "beta", project: "beta", goal: "做一个任务摘要", status: "completed",
    ended: "2026-12-02T10:00:00Z", result: "桌宠定位到指定结果" }]);
  await page.evaluate(() => {
    window.petApp.read({ requestId: "overview", dialogueQuery: { action: "overview" } });
    window.petApp.read({ requestId: "dialogueSearch", dialogueQuery: { action: "search", query: "指定结果" } });
    window.petApp.read({ requestId: "dialogueRead", dialogueQuery: { action: "read", task_id: "beta" } });
  });
  await page.waitForFunction(() => window.petApp.contexts.dialogueRead && window.petApp.contexts.dialogueSearch);
  const history = await page.evaluate(() => window.petApp.contexts);
  assert.equal(history.overview.dialogue.active_task.task_id, "beta");
  assert.equal(history.dialogueSearch.dialogue.items[0].task_id, "beta");
  assert.equal(history.dialogueRead.dialogue.items[0].text, "桌宠定位到指定结果");
  assert.doesNotMatch(JSON.stringify(history.dialogueRead), /UNRELATED_PRIVATE_LOG/);
  assert.equal(await page.evaluate(() => window.petApp.run), undefined);
  await page.getByRole("textbox", { name: "任务输入" }).fill("测试桌宠待办跳转");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await page.waitForFunction(() => Boolean(window.petApp.run));
  assert.equal(await page.evaluate(() => window.petApp.run.prompt), "测试桌宠待办跳转");
  await routeTab.click();
  await page.evaluate(() => {
    const mock = window.petApp;
    const { runId, taskId, assistantId } = mock.run;
    const question = { id: "pet-question", runId, taskId, status: "pending", question: "桌宠测试提问", options: [], ordinal: 1, limit: 2 };
    mock.emit({ type: "clarification.required", runId, taskId, questions: [question] });
    mock.request({ taskId, assistantId, clarificationId: question.id, source: "desktop-pet" });
  });
  await page.locator("#clarification-pet-question").waitFor();
  await page.waitForFunction(() => document.activeElement?.closest("#clarification-pet-question"));
  await page.evaluate(() => window.petApp.request({ taskId: "beta", assistantId: "wanted-answer", source: "desktop-pet" }));
  await page.locator(".dialogue-panel.active [data-thread-turn='wanted-answer']").waitFor();
  await routeTab.click();
  await page.locator(".route-panel.active").waitFor();
  assert.equal(await page.evaluate(() => window.petApp.language), "zh-CN");
  assert.deepEqual(errors, []);
  console.log("Production renderer desktop pet setting, result deep-link, and live clarification focus passed.");
} finally {
  await browser?.close();
  await new Promise(resolve => server.httpServer.close(resolve));
}
