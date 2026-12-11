import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { _electron } from 'playwright-core';

const root = await mkdtemp(join(resolve(tmpdir()), 'aporiax-key-rotation-'));
const profile = join(root, 'profile'), workspace = join(root, 'workspace');
await Promise.all([mkdir(profile), mkdir(workspace)]);
const env = { ...process.env, APPDATA: profile, LOCALAPPDATA: profile };
for (const key of Object.keys(env)) {
  if (/^(?:APORIAX_|PORTABLE_|DEEPSEEK_API_KEY$|ELECTRON_RUN_AS_NODE$|NODE_OPTIONS$)/i.test(key)) delete env[key];
}
const oldKey = 'fixture-original-api-key', newKey = 'fixture-replacement-api-key';
const requested = [], started = Promise.withResolvers(), release = Promise.withResolvers();
const within = (promise, message) => Promise.race([promise, new Promise((_, reject) => {
  AbortSignal.timeout(12_000).addEventListener('abort', () => reject(new Error(message)), { once: true });
})]);

const server = createServer(async (request, response) => {
  try {
    let text = '';
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    const number = requested.push({ path: request.url, key: request.headers.authorization, body });
    if (number === 1) { started.resolve(); await release.promise; }
    const delta = number === 1 ? { tool_calls: [{ index: 0, id: 'fixture-tool', type: 'function', function: {
      name: 'enable_task_tools', arguments: '{"groups":["workspace_read"]}',
    } }] } : { content: 'Finished with the saved Provider settings.' };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: number === 1 ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
  } catch { response.writeHead(500).end(); }
});

let app;
try {
  await new Promise((listening, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', listening); });
  app = await _electron.launch({ executablePath: resolve('node_modules/electron/dist', process.platform === 'win32' ? 'electron.exe' : 'electron'),
    args: [resolve('.'), '--user-data-dir=' + profile, '--disable-gpu'], env, timeout: 12_000 });
  assert.equal(resolve(await app.evaluate(({ app }) => app.getPath('userData'))), profile);
  const page = await app.firstWindow();
  await page.waitForFunction(() => Boolean(window.desktop?.providers?.save && window.desktop?.harness?.run), null, { timeout: 5_000 });
  const config = { name: 'Fixture API', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, models: ['fixture-model'] };
  const old = await page.evaluate(config => window.desktop.providers.save(config), { ...config, apiKey: oldKey });
  const id = randomUUID();
  const prompt = 'Inspect the workspace using its read tools.';
  const run = page.evaluate(request => window.desktop.harness.run(request), {
    runId: id, taskId: id, assistantId: id + '-reply', sourceUserId: id + '-input',
    workspacePath: workspace, providerId: old.id, modelId: 'fixture-model', prompt, language: 'en',
    permission: 'read-only', messages: [{ id: id + '-input', role: 'user', content: prompt }],
  });
  run.catch(() => {});
  await within(started.promise, 'The first request was not dispatched.');
  const updated = await page.evaluate(config => window.desktop.providers.save(config), { ...config, id: old.id, apiKey: newKey });
  assert.equal(updated.id, old.id);
  assert.equal(updated.createdAt, old.createdAt);
  assert(!('apiKey' in updated) && !('readApiKey' in updated));
  assert(!((await readFile(join(profile, 'aporiax-providers.json'), 'utf8')).includes(newKey)));
  assert.deepEqual(requested.map(record => record.key), ['Bearer ' + oldKey]);
  release.resolve();
  const result = await within(run, 'The ongoing task did not finish after the Key was saved.');
  assert.equal(result.status, 'completed', result.content);
  assert.deepEqual(requested.map(record => [record.path, record.body.model, record.key]), [
    ['/v1/chat/completions', 'fixture-model', 'Bearer ' + oldKey],
    ['/v1/chat/completions', 'fixture-model', 'Bearer ' + newKey],
  ]);
  assert(requested[1].body.messages.some(message => message.role === 'tool' && message.tool_call_id === 'fixture-tool'));
  console.log('PASS desktop IPC: same running task switched keys after saving, kept its tool result, and did not expose the key.');
} finally {
  release.resolve();
  await app?.close();
  if (server.listening) { server.closeAllConnections(); await new Promise(done => server.close(done)); }
  if (dirname(root) === resolve(tmpdir()) && basename(root).startsWith('aporiax-key-rotation-')) {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
