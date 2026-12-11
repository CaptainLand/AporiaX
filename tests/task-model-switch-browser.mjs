import assert from 'node:assert/strict';
import { preview } from 'vite';
import { chromium } from 'playwright-core';

const server = await preview({ preview: { host: '127.0.0.1', port: 0, open: false } });
let browser;
try {
  const base = server.resolvedUrls.local[0];
  browser = await chromium.launch({ executablePath: process.env.TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
  const page = await browser.newPage();
  await page.route('**/*', route => route.request().url().startsWith(base) ? route.continue() : route.abort());
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem('aporiax.language.v1', 'zh-CN');
    localStorage.setItem('aporiax.session-ui.v1', JSON.stringify({ welcomeDismissed: true, taskId: 'fixture' }));
    const task = { id: 'fixture', title: '切换模型测试', workspaceName: '测试', workspacePath: 'D:/Fixture', providerId: 'old', modelId: 'same', messages: [] };
    const fixture = window.fixture = { requests: [], interruptions: [], resumes: [], active: null };
    const listeners = new Set();
    fixture.quotaPause = () => listeners.forEach(listener => listener({ type: 'control.paused', runId: fixture.active.runId, pauseReasons: ['quota'] }));
    window.desktop = {
      account: { get: async () => ({ status: 'anonymous' }) },
      providers: { list: async () => ['old', 'own'].map(id => ({ id, name: `Provider ${id}`, baseUrl: `https://${id}.invalid/v1`, hasApiKey: true,
        models: [{ id: 'same', name: id === 'old' ? 'Old Fixture' : 'My API Fixture' }] })) },
      tasks: { load: async () => [task], save: async () => {} },
      harness: {
        onEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
        recoverableRuns: async () => [], activeRuns: async () => fixture.active ? [fixture.active] : [],
        resume: async id => { fixture.resumes.push(id); return true; },
        interrupt: async (id, selection) => {
          fixture.interruptions.push({ id, selection });
          if (fixture.active?.runId !== id) return false;
          fixture.active = null;
          fixture.finish({ status: 'interrupted', changes: [] });
          return true;
        },
        run: async request => {
          fixture.requests.push(request);
          if (request.providerId === 'own') return { status: 'completed', replyDelivered: true, content: '新模型继续完成' };
          fixture.active = { runId: request.runId, taskId: request.taskId, paused: true };
          return new Promise(resolve => { fixture.finish = resolve; });
        },
      },
      workspace: { listTree: async () => ({ entries: [] }) },
      workbench: { subscribe: () => () => {}, request: async ({ action }) => action === 'list' ? [] : true },
    };
  });
  await page.goto(base);
  await page.locator('.ax-welcome__enter, .thread-view-tabs').first().waitFor();
  if (await page.locator('.ax-welcome__enter').isVisible()) await page.locator('.ax-welcome__enter').click();
  const send = async value => {
    await page.getByRole('textbox', { name: '任务输入', exact: true }).fill(value);
    await page.getByRole('button', { name: '发送', exact: true }).click();
  };
  await send('原任务继续测试');
  await page.waitForFunction(() => window.fixture.active);
  await page.getByRole('button', { name: '暂停当前任务' }).waitFor({ timeout: 6000 });
  await page.evaluate(() => window.fixture.quotaPause());
  const resume = page.getByRole('button', { name: '继续当前任务' });
  await resume.waitFor({ timeout: 6000 });
  await resume.click();
  await page.waitForFunction(() => window.fixture.resumes.length === 1);
  await page.locator('.model-trigger').click();
  await page.getByRole('button', { name: /My API Fixture/ }).click();
  await resume.click();
  await page.getByRole('article').getByText('新模型继续完成', { exact: true }).waitFor();
  const { requests: [old, next], interruptions, resumes } = await page.evaluate(() => window.fixture);
  assert.deepEqual(resumes, [old.runId]);
  assert.deepEqual(interruptions, [{ id: old.runId, selection: { providerId: 'own', modelId: 'same' } }]);
  assert.equal(next.providerId, 'own');
  assert.equal(next.modelId, old.modelId);
  assert.equal(next.retryMode, 'continue');
  assert.equal(next.recoveryRunId, old.runId);
  assert.equal(next.sourceUserId, old.sourceUserId);
  assert.equal(await page.getByText('原任务继续测试', { exact: true }).count(), 1);
  await send('切换后的下一轮');
  await page.waitForFunction(() => window.fixture.requests.length === 3);
  assert.equal(await page.evaluate(() => window.fixture.requests[2].providerId), 'own');
  assert.deepEqual(errors, []);
  console.log('PASS browser: unchanged model resumes in place; selecting another Provider with the same model ID continues the original paused turn and subsequent turns on that Provider.');
} finally {
  await browser?.close();
  await new Promise(resolve => server.httpServer.close(resolve));
}
