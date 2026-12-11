import assert from 'node:assert/strict';
import { preview } from 'vite';
import { chromium } from 'playwright-core';
import { CREATIVE_PLUGINS_KEY } from '../src/state/creative-plugins.js';

const server = await preview({ preview: { host: '127.0.0.1', port: 0, open: false } });
let browser;
try {
  const url = server.resolvedUrls.local[0];
  browser = await chromium.launch({ executablePath: process.env.TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => route.request().url().startsWith(url) ? route.continue() : route.abort());
  await page.addInitScript(() => {
    if (!sessionStorage.creativeFixtureSeeded) {
      localStorage.setItem('aporiax.language.v1', 'zh-CN');
      localStorage.setItem('aporiax.theme.v2', 'dark');
      localStorage.setItem('aporiax.session-ui.v1', JSON.stringify({ welcomeDismissed: true, taskId: 'fixture', view: 'dialogue' }));
      sessionStorage.creativeFixtureSeeded = '1';
    }
    const task = { id: 'fixture', title: 'Fixture task', workspaceName: 'Fixture', workspacePath: 'D:/Fixture',
      providerId: 'fixture-provider', modelId: 'fixture-model', knowledgeEnabled: true, knowledgeProjectId: 'fixture-knowledge',
      messages: [{ id: 'original', role: 'assistant', status: 'completed', replyDelivered: true, content: 'Existing task reply' }] };
    const mock = window.creativeFixture = { runs: [], actions: [] };
    window.desktop = {
      account: { get: async () => ({ status: 'anonymous' }) },
      providers: { list: async () => [{ id: 'fixture-provider', name: 'Fixture provider', models: [{ id: 'fixture-model', name: 'Fixture model' }] }] },
      tasks: { load: async () => [task], save: async () => {} },
      workspace: { listTree: async () => ({ entries: [] }) },
      understanding: { projects: async () => [] },
      harness: {
        onEvent: () => () => {}, recoverableRuns: async () => [], activeRuns: async () => [],
        run: data => { mock.runs.push(data); return new Promise(resolve => { mock.finish = resolve; }); },
        interrupt: async () => { mock.actions.push('interrupt'); return true; },
      },
      workbench: { subscribe: () => () => {}, request: async ({ action }) => action === 'list' ? [] : true },
    };
  });
  const nav = page.locator('.thread-view-tabs');
  const enterWorkspace = async () => {
    await page.locator('.ax-welcome__enter, .thread-view-tabs').first().waitFor();
    if (await page.locator('.ax-welcome__enter').isVisible()) await page.locator('.ax-welcome__enter').click();
    await nav.waitFor();
  };
  await page.goto(url);
  await enterWorkspace();
  const taskTab = name => nav.getByRole('button', { name, exact: true });
  const pluginNames = ['执行记录', '工作区', '项目知识', 'Agent 工位'];
  const tabs = () => nav.getByRole('button').allTextContents();
  assert.deepEqual(await tabs(), ['对话', ...pluginNames]);

  const settingsNav = page.getByRole('navigation', { name: '设置分类' });
  const openSettings = async () => {
    await page.getByRole('button', { name: '打开 AporiaX 设置' }).click();
    await settingsNav.getByRole('button', { name: '创意插件', exact: true }).click();
  };
  const closeSettings = () => page.getByRole('button', { name: '关闭设置', exact: true }).click();
  const panel = page.locator('.creative-plugins-settings');
  const toggle = name => panel.getByRole('switch', { name, exact: true });
  const dock = page.getByRole('region', { name: '工作侧栏', exact: true });
  const openDockTab = async name => {
    await taskTab(name).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '在侧栏打开' }).click();
  };
  await openDockTab('工作区');
  await openDockTab('执行记录');
  await taskTab('执行记录').click();
  assert.equal(await dock.getByRole('tab', { name: '执行记录' }).getAttribute('aria-selected'), 'true');
  await openSettings();
  const sections = await settingsNav.getByRole('button').allTextContents();
  assert.equal(sections[sections.indexOf('创意插件') + 1], '社区插件市场');
  assert.deepEqual(await panel.getByRole('switch').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label'))), pluginNames);
  assert.equal(await panel.getByRole('button').count(), 0, 'no custom entry in the built-in page');
  assert.equal(await toggle('执行记录').getAttribute('aria-checked'), 'true');
  await toggle('执行记录').focus();
  await page.keyboard.press('Space');
  assert.equal(await toggle('执行记录').getAttribute('aria-checked'), 'false');
  assert.deepEqual(await tabs(), ['对话', '工作区', '项目知识', 'Agent 工位']);
  await closeSettings();
  assert.match(await taskTab('对话').getAttribute('class'), /active/);
  assert.equal(await dock.getByRole('tab', { name: '执行记录' }).count(), 0);
  assert.equal(await dock.getByRole('tab', { name: '工作区' }).getAttribute('aria-selected'), 'true');
  await dock.getByTitle('打开内容').click();
  assert.equal(await dock.getByRole('menuitem', { name: '变更', exact: true }).count(), 0);
  await page.keyboard.press('Escape');

  const send = async text => {
    await page.getByRole('textbox', { name: '任务输入' }).fill(text);
    await page.getByRole('button', { name: '发送', exact: true }).click();
  };
  const finish = () => page.evaluate(() => window.creativeFixture.finish({ status: 'completed', content: 'Fixture finished', replyDelivered: true, replySource: 'model' }));
  await send('First fixture run');
  await page.waitForFunction(() => window.creativeFixture.runs.length === 1);
  await openSettings();
  for (const name of pluginNames.slice(1)) await toggle(name).click();
  assert.deepEqual(await tabs(), ['对话']);
  assert.equal(await dock.count(), 0);
  assert.equal(await page.getByRole('button', { name: '浏览工作区文件' }).count(), 0);
  await closeSettings();
  assert.deepEqual(await page.evaluate(() => window.creativeFixture.actions), []);
  assert.equal(await page.evaluate(() => window.creativeFixture.runs[0].knowledgeEnabled), true);
  await page.getByRole('button', { name: '停止当前任务' }).waitFor();
  await page.getByRole('textbox', { name: '任务输入' }).fill('Queued fixture run');
  await page.getByRole('button', { name: '发送追问', exact: true }).click();
  await finish();
  await page.waitForFunction(() => window.creativeFixture.runs.length === 2);
  assert.equal(await page.evaluate(() => window.creativeFixture.runs[1].knowledgeEnabled), false);
  await finish();
  await page.getByRole('button', { name: '发送', exact: true }).waitFor();

  await page.evaluate(() => {
    const previous = JSON.parse(localStorage.getItem('aporiax.session-ui.v1'));
    localStorage.setItem('aporiax.session-ui.v1', JSON.stringify({ ...previous, view: 'office' }));
    localStorage.setItem('aporiax.workbench.v1::D%3A%2FFixture:fixture', JSON.stringify({ open: true, active: 'route', tabs: [{ id: 'route', kind: 'route' }] }));
  });
  await page.reload();
  await enterWorkspace();
  assert.deepEqual(await tabs(), ['对话']);
  assert.match(await taskTab('对话').getAttribute('class'), /active/);
  assert.equal(await dock.count(), 0);
  assert(await page.getByText('Existing task reply', { exact: true }).isVisible());
  assert.deepEqual(Object.values(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), CREATIVE_PLUGINS_KEY)), [false, false, false, false]);

  await page.setViewportSize({ width: 620, height: 520 });
  await page.getByRole('button', { name: '切换为日间模式' }).click();
  await openSettings();
  assert(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'no horizontal overflow in narrow light settings');
  for (const name of pluginNames) await toggle(name).click();
  await closeSettings();
  await taskTab('Agent 工位').click();
  await page.getByRole('button', { name: '开启 Agent 工位' }).waitFor();
  assert.equal(await page.locator('.agent-office').count(), 0, 'enabled entrance does not override 3D consent');
  await taskTab('对话').click();
  await send('Knowledge restored');
  await page.waitForFunction(() => window.creativeFixture.runs.length === 1);
  assert.equal(await page.evaluate(() => window.creativeFixture.runs[0].knowledgeEnabled), true);
  await finish();
  assert.deepEqual(errors, []);
  console.log('PASS creative plugins: four built-ins, keyboard toggles, dock cleanup and fallback, restart persistence, ongoing runs retained, knowledge gated and restored, and 3D opt-in.');
} finally {
  await browser?.close();
  await new Promise(resolve => server.httpServer.close(resolve));
}
