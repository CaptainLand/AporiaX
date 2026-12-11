import assert from "node:assert/strict";
import { preview } from "vite";
import { chromium } from "playwright-core";

const server = await preview({ preview: { host: "127.0.0.1", port: 0, open: false } });
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.TEST_BROWSER || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", headless: true });
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => {
    localStorage.setItem("aporiax.language.v1", "zh-CN");
    localStorage.setItem("aporiax.session-ui.v1", JSON.stringify({ welcomeDismissed: true }));
    const state = window.permissionsFixture = { fileAccess: { enabled: false }, requests: [], saved: [], runs: [] };
    window.desktop = {
      control: {
        subscribe: fn => { state.fileEvent = fn; return () => { if (state.fileEvent === fn) state.fileEvent = null; }; },
        request: async ({ action }) => { state.requests.push(action); return state.fileAccess; },
      },
      selectDirectory: async () => ({ path: "D:/Fixture/Workspace", name: "Workspace" }),
      tasks: { load: async () => [], save: async tasks => { state.saved = tasks; } },
      account: { get: async () => ({ status: "anonymous" }) },
      providers: { list: async () => [{ id: "fixture", name: "Fixture", models: [{ id: "fixture-model", name: "Fixture Model" }] }] },
      theme: { set: async () => {} },
      harness: {
        onEvent: () => () => {}, recoverableRuns: async () => [], activeRuns: async () => [],
        run: async payload => {
          state.runs.push(payload);
          return { status: "completed", content: "测试回复", changes: [], steps: [] };
        },
      },
    };
  });
  await page.goto(server.resolvedUrls.local[0]);
  await page.locator(".ax-welcome__enter, .new-task-button").first().waitFor();
  if (await page.locator(".ax-welcome__enter").isVisible()) await page.locator(".ax-welcome__enter").click();
  await page.locator(".new-task-button").click();
  const modal = page.locator(".new-task-modal");
  const files = modal.getByRole("group", { name: "文件权限", exact: true });
  const approval = modal.getByRole("group", { name: "操作审批", exact: true });
  const readOnly = files.getByRole("button", { name: "只读", exact: true });
  const readWrite = files.getByRole("button", { name: "工作区读写", exact: true });
  const always = approval.getByRole("button", { name: "一律通过", exact: true });
  const automatic = approval.getByRole("button", { name: "自动执行", exact: true });
  await modal.getByText("全局已关闭").waitFor();
  assert.equal(await readOnly.getAttribute("aria-pressed"), "true");
  assert.equal(await readWrite.isDisabled(), true);
  assert.equal(await automatic.getAttribute("aria-pressed"), "true");
  assert.deepEqual(await approval.getByRole("button").allTextContents(), ["一律通过", "自动执行", "智能确认", "逐次确认"]);
  await modal.locator(".workspace-picker").click();
  assert.equal(await readWrite.isDisabled(), false);
  assert.equal(await readWrite.getAttribute("aria-pressed"), "true");
  await readOnly.click();
  await page.evaluate(() => {
    const fixture = window.permissionsFixture;
    fixture.fileAccess = { enabled: true };
    fixture.fileEvent({ type: "file-access.updated" });
  });
  await modal.getByText("全局已开启").waitFor();
  await modal.getByText(/可读取本机有权访问的外部文件，但不能/).waitFor();

  await always.click();
  const warning = page.getByRole("alertdialog", { name: "开启「一律通过」？" });
  await warning.waitFor();
  await page.keyboard.press("Escape");
  await warning.waitFor({ state: "hidden" });
  assert.equal(await modal.isVisible(), true, "Escape should only dismiss the warning");
  assert.equal(await automatic.getAttribute("aria-pressed"), "true");
  assert.equal(await always.evaluate(el => document.activeElement === el), true);

  await always.click();
  await warning.getByRole("button", { name: "了解风险，开启" }).click();
  await warning.waitFor({ state: "hidden" });
  assert.equal(await always.getAttribute("aria-pressed"), "true");
  assert.equal(await readOnly.getAttribute("aria-pressed"), "true");
  await modal.getByText(/不继承全局权限/).waitFor();

  for (const width of [1200, 420, 320]) {
    await page.setViewportSize({ width, height: 800 });
    assert.ok(await approval.getByRole("button").evaluateAll(buttons => buttons.every(button => button.scrollWidth <= button.clientWidth + 1)));
  }
  await page.setViewportSize({ width: 1200, height: 900 });
  await modal.locator("#task-title").fill("权限回归");
  await modal.getByRole("button", { name: "创建任务" }).click();
  await modal.waitFor({ state: "hidden" });
  await page.waitForFunction(() => window.permissionsFixture.saved.some(task => task.title === "权限回归"));
  const saved = await page.evaluate(() => window.permissionsFixture.saved.find(task => task.title === "权限回归"));
  assert.deepEqual([saved.approvalMode, saved.permission, saved.workspacePath], ["approve-all", "read-only", "D:/Fixture/Workspace"]);
  await page.getByRole("textbox", { name: "任务输入", exact: true }).fill("请概述工作区。");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await page.waitForFunction(() => window.permissionsFixture.runs.length === 1);
  const run = await page.evaluate(() => window.permissionsFixture.runs[0]);
  assert.deepEqual([run.approvalMode, run.permission], ["approve-all", "read-only"]);

  await page.evaluate(() => { window.permissionsFixture.fileAccess = { unavailable: true, enabled: false }; });
  await page.locator(".new-task-button").click();
  await modal.getByText("未能读取").waitFor();
  assert.equal(await automatic.getAttribute("aria-pressed"), "true", "The explicit approval is per task, not a global default");
  const requests = await page.evaluate(() => window.permissionsFixture.requests);
  assert.ok(requests.length >= 3 && requests.every(action => action === "getFileAccess"), "Creating a task must not change global settings");
  assert.deepEqual(errors, []);
  console.log("New task permissions: scope and live global setting, confirmation/focus, four modes, compact layout and persisted runtime policy passed.");
} finally {
  await browser?.close();
  await new Promise(resolve => server.httpServer.close(resolve));
}
