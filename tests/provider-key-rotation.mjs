import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOpenAICompatibleProvider } from '../electron/runtime/provider-stream.js';
import { createProviderKeyReader } from '../electron/runtime/provider-key-rotation.js';
import { completeLoopRequest } from '../electron/runtime/loop-recovery.js';
import { withDurableRun } from '../electron/runtime/durable-run.js';
import { createRunControl } from '../electron/runtime/run-control.js';

const baseUrl = 'https://key-rotation.invalid/v1';
const oldKey = 'fixture-old', newKey = 'fixture-new';
const body = { model: 'fixture', messages: [{ role: 'user', content: 'Continue the same task.' }] };
const completed = () => new Response('data: ' + JSON.stringify({
  choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }],
}) + '\n\ndata: [DONE]\n\n');

function fixture(t, respond = completed) {
  const config = { id: 'same', kind: 'openai-compatible', name: 'Fixture', baseUrl, protocol: 'chat-completions', createdAt: 'original' };
  let records = [{ ...config, encryptedKey: oldKey }], decrypts = 0;
  const sent = [];
  const readApiKey = createProviderKeyReader(config, {
    loadProviders: async () => records,
    decryptKey: record => { decrypts++; return record.encryptedKey || ''; },
  });
  const provider = createOpenAICompatibleProvider({ config: { ...config, readApiKey }, model: { id: 'fixture' } });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, baseUrl + '/chat/completions');
    assert.equal(JSON.parse(init.body).model, 'fixture');
    assert(!JSON.stringify(JSON.parse(init.body)).includes('fixture-old'));
    assert(!JSON.stringify(JSON.parse(init.body)).includes('fixture-new'));
    sent.push(new Headers(init.headers).get('authorization'));
    return respond(sent.length);
  });
  return { config, provider, sent, setRecords: next => { records = next; },
    rotate: () => { records = [{ ...config, encryptedKey: newKey }]; }, get decrypts() { return decrypts; } };
}

function loop(provider, { control = createRunControl(), onEvent = () => {}, checkpoint, signal } = {}) {
  return withDurableRun({ control, checkpoint, signal }, () => completeLoopRequest({
    signal, conversation: [...body.messages], onEvent, contextCheckpoints: [], accounting: {},
    getBody: messages => ({ ...body, messages }),
    complete: (body, signal) => provider.complete({ body, signal }),
  }));
}

test('saving a new Key leaves the in-flight response intact and switches the next request in the same task', async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = fixture(t, async count => {
    if (count === 1) { started.resolve(); await release.promise; }
    return completed();
  });
  const first = loop(f.provider);
  await started.promise;
  f.rotate();
  assert.deepEqual(f.sent, ['Bearer ' + oldKey]);
  release.resolve();
  assert.equal((await first).message.content, 'done');
  await loop(f.provider);
  await loop(f.provider);
  assert.deepEqual(f.sent, [oldKey, newKey, newKey].map(key => 'Bearer ' + key));
  assert.equal(f.decrypts, 2, 'unchanged credentials are not decrypted repeatedly');
});

test('an HTTP retry inside one logical request keeps the Key selected before the first dispatch', async t => {
  const f = fixture(t, count => count === 1
    ? Response.json({ error: { message: 'Fixture temporarily unavailable' } }, { status: 503 })
    : completed());
  await f.provider.complete({ body, onStreamEvent: event => { if (event.type === 'response.retry') f.rotate(); } });
  await f.provider.complete({ body });
  assert.deepEqual(f.sent, [oldKey, oldKey, newKey].map(key => 'Bearer ' + key));
});

test('saving a Key during a manual pause does not resume it; explicit resume uses the new Key', async t => {
  const f = fixture(t);
  const control = createRunControl();
  control.pause();
  try {
    const running = loop(f.provider, { control });
    f.rotate();
    assert.deepEqual(control.snapshot().pauseReasons, ['user']);
    assert.deepEqual(f.sent, []);
    control.resume();
    assert.equal((await running).message.content, 'done');
    assert.deepEqual(f.sent, ['Bearer ' + newKey]);
  } finally { control.abort(); }
});

test('transport recovery does not replay an uncertain request with the new Key or persist either secret', async t => {
  const f = fixture(t, count => {
    if (count === 1) throw new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ECONNRESET' }) });
    return completed();
  });
  const control = createRunControl();
  const saved = [];
  try {
    await loop(f.provider, { control, checkpoint: checkpoint => { saved.push(checkpoint); }, onEvent: event => {
      if (event.type === 'response.suspended') { f.rotate(); control.retryNetwork(); }
    } });
    await loop(f.provider, { control });
    assert.deepEqual(f.sent, [oldKey, oldKey, newKey].map(key => 'Bearer ' + key));
    assert(saved.some(checkpoint => checkpoint.phase === 'suspended-response'));
    assert(!JSON.stringify(saved).includes(oldKey) && !JSON.stringify(saved).includes(newKey));
  } finally { control.abort(); }
});

test('removed, re-created or re-routed providers do not borrow another key or dispatch the original run', async t => {
  const f = fixture(t);
  for (const [records, code] of [
    [[{ ...f.config, id: 'other', encryptedKey: newKey }], 'PROVIDER_CONFIG_REMOVED'],
    [[{ ...f.config, createdAt: 're-created', encryptedKey: newKey }], 'PROVIDER_CONFIG_CHANGED'],
    [[{ ...f.config, baseUrl: 'https://another.invalid/v1', encryptedKey: newKey }], 'PROVIDER_CONFIG_CHANGED'],
    [[{ ...f.config, protocol: 'responses', encryptedKey: newKey }], 'PROVIDER_CONFIG_CHANGED'],
  ]) {
    f.setRecords(records);
    await assert.rejects(f.provider.complete({ body }), { code, retryable: false, noAutomaticRetry: true });
  }
  assert.deepEqual(f.sent, []);
  assert.equal(f.decrypts, 0);
});

test('legacy records, keyless local models and environment-backed keys remain supported', async t => {
  const f = fixture(t);
  f.setRecords([{ ...f.config, protocol: undefined }]);
  await f.provider.complete({ body });
  assert.deepEqual(f.sent, [null]);
  const config = { ...f.config, environmentKey: true };
  const readApiKey = createProviderKeyReader(config, {
    loadProviders: async () => [{ ...config, createdAt: 'environment provider loads lazily' }],
    decryptKey: record => record.environmentKey ? newKey : '',
  });
  const provider = createOpenAICompatibleProvider({ config: { ...config, readApiKey }, model: { id: 'fixture' } });
  await provider.complete({ body });
  assert.deepEqual(f.sent, [null, 'Bearer ' + newKey]);
});

test('abort during credential lookup does not dispatch', async t => {
  const controller = new AbortController();
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const f = fixture(t);
  const provider = createOpenAICompatibleProvider({ config: { ...f.config, readApiKey: async () => {
    started.resolve(); await release.promise; return newKey;
  } }, model: { id: 'fixture' } });
  const rejected = assert.rejects(provider.complete({ body, signal: controller.signal }), { name: 'AbortError' });
  await started.promise;
  controller.abort(); release.resolve();
  await rejected;
  assert.deepEqual(f.sent, []);
});
