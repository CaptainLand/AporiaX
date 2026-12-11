import assert from "node:assert/strict";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { mkdir } from "node:fs/promises";
const server = await createServer({ server: { host: "127.0.0.1", port: 0, open: false, watch: null } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.TEST_BROWSER || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = []; page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(server.resolvedUrls.local[0] + "tests/fixtures/approval-settings.html");
  await page.getByRole("button", { name: "沙箱恢复目录", exact: true }).click();
  assert.equal(await page.evaluate(() => window.recoveryOpenCount), 1);
  const group = page.locator('[aria-label="审批模式"]');
  await group.getByRole("button", { name: "全自动", exact: true }).waitFor();
  assert.equal(await group.getByRole("button", { name: "全自动", exact: true }).getAttribute("class"), "active");
  await group.getByRole("button", { name: "手动", exact: true }).click();
  assert.equal(await page.evaluate(() => window.approvalFixture.approvalMode), "manual");
  await group.getByRole("button", { name: "智能", exact: true }).click();
  assert.equal(await page.evaluate(() => window.approvalFixture.approvalMode), "smart-auto");
  await group.getByRole("button", { name: "全自动", exact: true }).click();
  assert.equal(await page.evaluate(() => window.approvalFixture.approvalMode), "full-auto");
  await page.getByText(/常规操作自动执行；需额外授权时询问/).waitFor();
  const execution = page.locator('[aria-label="命令执行模式"]');
  assert.equal(await execution.getByRole("button", { name: "直接", exact: true }).getAttribute("class"), "active");
  await execution.getByRole("button", { name: "隔离", exact: true }).click();
  assert.equal(await page.evaluate(() => window.approvalFixture.executionMode), "isolated");
  await execution.getByRole("button", { name: "安全", exact: true }).click();
  assert.equal(await page.evaluate(() => window.approvalFixture.executionMode), "safe");
  for (const lang of ["zh-CN", "en"]) {
    for (const theme of ["light", "dark"]) {
      for (const width of [280, 304, 420]) {
        await page.goto(server.resolvedUrls.local[0] + `tests/fixtures/approval-settings.html?width=${width}&lang=${lang}&theme=${theme}`);
        const approval = page.locator('[aria-label="' + (lang === "en" ? "Approval mode" : "审批模式") + '"]');
        await approval.locator("button").first().waitFor();
        if (theme === "dark") {
          const appearance = await page.locator(".settings-panel").evaluate(panel => {
            const root = getComputedStyle(document.documentElement);
            const resolveColor = variable => {
              const probe = document.createElement("span"); probe.style.color = root.getPropertyValue(variable);
              panel.appendChild(probe); const color = getComputedStyle(probe).color; probe.remove(); return color;
            };
            return { background: getComputedStyle(panel).backgroundColor, expected: resolveColor("--bg-app"),
              groups: [...panel.querySelectorAll(".settings-group")].map(group => getComputedStyle(group).backgroundColor),
              controls: [...panel.querySelectorAll(".segmented-control")].map(control => ({ background: getComputedStyle(control).backgroundColor,
                activeBackground: getComputedStyle(control.querySelector("button.active")).backgroundColor,
                activeColor: getComputedStyle(control.querySelector("button.active")).color })),
              subtle: resolveColor("--bg-subtle"), selected: resolveColor("--gray-3"), accent: resolveColor("--accent-11"),
            };
          });
          assert.equal(appearance.background, appearance.expected, "Dark task settings match the main panel rather than a gray sheet");
          assert(appearance.groups.every(color => color === appearance.expected), "Task setting groups keep a flat surface");
          assert(appearance.controls.every(control => control.background === appearance.subtle && control.activeBackground === appearance.selected && control.activeColor === appearance.accent), "Subtle segmented surfaces with a clear selected state");
        }
        const layout = await approval.evaluate((el) => ({
          direction: getComputedStyle(el).flexDirection,
          width: el.getBoundingClientRect().width,
          buttons: [...el.children].map((b) => ({ top: b.getBoundingClientRect().top, width: b.getBoundingClientRect().width, client: b.clientWidth, scroll: b.scrollWidth })),
        }));
        assert.equal(layout.direction, "row");
        assert(layout.width > 200, JSON.stringify(layout));
        assert.equal(layout.buttons.length, 4);
        assert(layout.buttons.every((b) => b.width > 40 && b.scroll <= b.client + 1 && Math.abs(b.top - layout.buttons[0].top) < 1), JSON.stringify(layout));
        await page.locator(".approval-mode-details summary").click();
        assert(await page.locator(".approval-mode-details p").isVisible());
      }
    }
  }
  for (const surface of ['permissions', 'sidebar']) {
    await page.goto(server.resolvedUrls.local[0] + `tests/fixtures/approval-settings.html?${surface}&width=304&theme=dark`);
    const approval = page.getByRole('button', { name: '一律通过', exact: true });
    const warning = page.getByRole('alertdialog', { name: '开启「一律通过」？' });
    await approval.click();
    await warning.waitFor();
    assert.equal(await page.evaluate(() => window.approvalFixture.approvalMode), 'sandbox-auto');
    assert.equal(await page.evaluate(() => document.activeElement.textContent), '取消');
    await page.keyboard.press('Escape');
    await warning.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => document.activeElement.textContent), '一律通过');
    await approval.click();
    await warning.getByRole('button', { name: '了解风险，开启' }).click();
    await warning.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.approvalFixture.approvalMode), 'approve-all');
    assert.equal(await page.evaluate(() => window.approvalFixture.approvalPolicyVersion), 2);
    assert.equal(await page.evaluate(() => window.approvalFixture.executionMode), 'direct');
    await page.getByText(/一次授权当前任务/).waitFor();
    await page.getByRole('button', { name: surface === 'permissions' ? '智能确认' : '智能', exact: true }).click();
    assert.equal(await page.evaluate(() => window.approvalFixture.approvalMode), 'smart-auto');
    assert.equal(await page.evaluate(() => window.approvalFixture.approvalPolicyVersion), null);
    await approval.click();
    await warning.getByRole('button', { name: '取消', exact: true }).click();
    assert.equal(await page.evaluate(() => window.approvalFixture.approvalMode), 'smart-auto');
  }
  await page.goto(server.resolvedUrls.local[0] + 'tests/fixtures/approval-settings.html');
  for (const mode of ["safe", "isolated", ""]) {
    await page.goto(server.resolvedUrls.local[0] + `tests/fixtures/approval-settings.html?execution=${mode}`);
    await page.locator('[aria-label="命令执行模式"] button.active').waitFor();
    assert.equal(await page.locator('[aria-label="命令执行模式"] button.active').innerText(), mode === "safe" ? "安全" : mode === "isolated" ? "隔离" : "直接");
  }
  await mkdir(".tmp/settings-regression", { recursive: true });
  await page.locator(".sandbox-auto-approval").scrollIntoViewIfNeeded();
  await page.locator(".sandbox-auto-approval").screenshot({ path: ".tmp/settings-regression/approval-fixed.png" });
  assert.deepEqual(errors, []);
  console.log("React settings: default Direct/full-auto, explicit modes preserved, 280/304/420px x Chinese/English x light/dark, horizontal buttons without clipping, risk disclosure and switches, no page errors: PASS");
} finally { await browser?.close(); await server.close(); }
