import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runHarness } from '../electron/agent-runtime-core.js';
import { estimateConversationTokens } from '../electron/agent-context-core.js';
import { parsePreviewTest, runPreviewTest, supportsLocalPreviewVerification } from '../electron/runtime/preview-verification.js';
import { installWorkbenchProvider } from '../electron/workbench/runtime-provider.js';

const top = await realpath(await mkdtemp(join(tmpdir(), 'aporia-local-preview-')));
const originalFetch = globalThis.fetch;
const deepseekConfig = { id: 'deepseek', kind: 'openai-compatible', vendor: 'deepseek', baseUrl: 'https://api.deepseek.com' };
const routes = [['personal', null], ['deepseek', deepseekConfig],
  ['deepseek-native', { ...deepseekConfig, baseUrl: 'https://api.deepseek.com/v1', protocol: 'deepseek-chat' }]];
const url = 'http://127.0.0.1:10183/task-preview/test.html';
const html = '<!doctype html><title>Pelican Preview</title><p>Pelican rides near the shore.</p>';
const prompt = 'Make a local HTML preview and verify the pause, seek, speed and play controls.';
const expectedSteps = [
  { action: 'click', selector: '#pause' }, { action: 'assert', selector: '#status', property: 'text', equals: 'Paused' },
  { action: 'press', key: 'ArrowRight', selector: '#progress' }, { action: 'assert', selector: '#progress', property: 'value', equals: 1 },
  { action: 'select', selector: '#speed', values: ['2'] }, { action: 'assert', selector: '#speed', property: 'value', equals: 2 },
  { action: 'click', selector: '#reset' }, { action: 'assert', selector: '#progress', property: 'value', equals: 0 },
  { action: 'click', selector: '#play' }, { action: 'assert', selector: '#status', property: 'text', equals: 'Playing' },
];
const nativeNames = { click: 'browser_click', press: 'browser_press', select: 'browser_select', assert: 'browser_snapshot' };
const call = (id, name, args) => ({ type: 'function_call', id: `fc_${id}`, call_id: id, namespace: 'aporiax', name, arguments: JSON.stringify(args), status: 'completed' });
const reply = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Local file saved and its playback controls checked.' }] };
const names = body => (body.tools?.[0]?.tools || body.tools || []).map(tool => tool.function?.name || tool.name);
const latest = (body, id) => JSON.parse(body.input
  ? body.input.findLast(item => item.type === 'function_call_output' && item.call_id === id).output
  : body.messages.findLast(item => item.role === 'tool' && item.tool_call_id === id).content);
function output(item, personal) {
  if (personal) return new Response(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [item] } })}\n\n`);
  const tool = item.type === 'function_call';
  const delta = tool ? { tool_calls: [{ index: 0, id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } }] }
    : { content: item.content[0].text };
  return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: tool ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
}
const measures = new Map();

installWorkbenchProvider({ acquire(context) {
  assert.equal(context.localPreviewVerification, true);
  let opened = false;
  const state = { '#status': 'Playing', '#progress': '0', '#speed': '1' };
  const trace = [];
  const snapshot = () => ({ active: true, url, visibleText: JSON.stringify(state) });
  const assertActive = () => { if (!opened) throw Error('No task preview.'); };
  const controls = {
    click({ selector }) {
      assertActive(); trace.push(selector);
      if (selector === '#reset') state['#progress'] = '0';
      else state['#status'] = selector === '#pause' ? 'Paused' : 'Playing';
      return { clicked: true };
    },
    press({ selector, key }) { assertActive(); trace.push(selector); assert.equal(key, 'ArrowRight'); state[selector] = '1'; return { pressed: true }; },
    select({ selector, values }) { assertActive(); trace.push(selector); state[selector] = values[0]; return { selected: values }; },
    bindAutomaticPreviewAction(tool) { assertActive(); return this[tool.replace('browser_', '')] || null; },
  };
  const browserRuntime = { ...controls, snapshot, open() { assertActive(); measures.get(context.runId).opens++; return snapshot(); }, bindPreviewTest() {
    assertActive(); return { assertActive, runtime: controls, observe: ({ selector }) => ({ found: Object.hasOwn(state, selector), value: state[selector] }) };
  } };
  return { browserRuntime, present: { html() { opened = true; return { url }; } }, async release() {
    measures.get(context.runId).trace = trace;
    measures.get(context.runId).state = { ...state };
  } };
} });

try {
  for (const [route, config, mode] of routes.flatMap(([route, config]) =>
    (route === 'deepseek' ? ['singles', 'batch', 'manual', 'invalid'] : ['singles', 'batch']).map(mode => [route, config, mode]))) {
    const personal = !config;
    const modelId = personal ? 'gpt-6.2-sol' : 'deepseek-v4-flash';
    const runId = `${route}-${mode}`, workspace = join(top, runId);
    await mkdir(workspace);
    const events = [], bodies = [];
    let transportError;
    measures.set(runId, { bodies, events, opens: 0 });
    const sequence = [
      () => call('discovery', 'enable_task_tools', { groups: ['workspace_write', 'browser', 'delivery'] }),
      body => {
        assert.equal(names(body).includes('browser_test_sequence'), mode !== 'manual');
        assert(names(body).includes('browser_click'), 'single-step work remains available');
        return call('write', 'write_file', { path: 'test.html', content: html });
      },
      () => call('present', 'present_to_user', { path: 'test.html' }),
      ...(mode === 'invalid' ? [
        () => call('invalid', 'browser_test_sequence', { steps: [expectedSteps[0],
          { action: 'press', key: 'ArrowRight', hold_ms: 500 }] }),
        body => {
          const failed = latest(body, 'invalid');
          assert.equal(failed.code, 'PREVIEW_TEST_INPUT_INVALID');
          assert.equal(failed.invalidStep, 2); assert.match(failed.field, /hold_ms/);
          assert.equal(failed.executedSteps, 0);
          return call('verify-all', 'browser_test_sequence', { steps: expectedSteps });
        },
      ] : mode !== 'batch' ? [
        () => call('second-open', 'browser_open', { url }),
        ...expectedSteps.map(({ action, ...args }, index) => body => {
          if (index > 0 && expectedSteps[index - 1].action === 'assert') {
            const previous = expectedSteps[index - 1];
            assert.equal(JSON.parse(latest(body, `single-${index - 1}`).visibleText)[previous.selector], String(previous.equals));
          }
          return call(`single-${index}`, nativeNames[action], action === 'assert' ? {} : args);
        }),
      ] : [() => call('verify-all', 'browser_test_sequence', { steps: expectedSteps })]),
      body => {
        if (mode === 'batch' || mode === 'invalid') {
          const receipt = latest(body, 'verify-all');
          assert.equal(receipt.passed, true, JSON.stringify(receipt));
          assert.equal(receipt.steps.length, expectedSteps.length);
          assert(!JSON.stringify(receipt).includes('visibleText'));
        } else assert.equal(JSON.parse(latest(body, 'single-9').visibleText)['#status'], 'Playing');
        return call('source', 'search_text', { path: 'test.html', query: 'Pelican' });
      },
      () => reply,
    ];
    const receive = async (path, init) => {
      try {
        assert.equal(path, personal ? '/responses' : `${config.baseUrl}/chat/completions`);
        const body = JSON.parse(init.body);
        bodies.push(body);
        const action = sequence[bodies.length - 1];
        assert(action, 'unexpected extra request');
        return output(action(body), personal);
      } catch (error) { transportError = error; throw error; }
    };
    const provider = { name: 'Local fixture', models: [{ id: modelId, supportsTools: true, contextWindow: 128_000 }],
      ...(personal ? { id: 'chatgpt-personal', kind: 'chatgpt-personal', protocol: 'responses', vendor: 'openai',
        personalAccountBinding: 'mock-binding', baseUrl: 'https://api.openai.com/v1', personalFetch: receive }
        : { ...config, apiKey: 'fixture-only' }),
    };
    globalThis.fetch = personal ? () => { throw Error('Unexpected network request'); } : receive;
    const approvalMode = mode === 'manual' ? 'manual' : route === 'deepseek-native' ? 'approve-all' : 'full-auto';
    const result = await runHarness({ provider, modelId, runId, taskId: runId, workspacePath: workspace,
      signal: AbortSignal.timeout(12000), permission: 'workspace-write', approvalMode,
      sandboxStatusResolver: async () => ({ available: false, localAvailable: true }),
      requestApproval: async () => ({ approved: mode === 'manual' }), language: 'en',
      messages: [{ role: 'user', content: prompt }], onEvent: event => events.push(event),
    });
    if (transportError) throw transportError;
    assert.equal(result.status, 'completed', result.content);
    assert.equal(await readFile(join(workspace, 'test.html'), 'utf8'), html);
    if (mode === 'batch') assert.equal(events.filter(e => e.type === 'tool.completed' && e.callId.startsWith('verify-all-preview-') && e.success).length, 10);
    if (mode === 'invalid') assert(!events.some(e => e.type === 'tool.started' && e.callId.startsWith('invalid-preview-')));
  }
  const measured = ({ bodies }) => bodies.slice(2).reduce((sum, body) =>
    sum + estimateConversationTokens([{ role: 'user', content: JSON.stringify({ input: body.input || body.messages, tools: body.tools }) }]), 0);
  for (const [route] of routes) {
    const old = measures.get(`${route}-singles`), next = measures.get(`${route}-batch`);
    assert.equal(old.opens, 1); assert.equal(next.opens, 0);
    assert.deepEqual(next.state, old.state);
    assert.deepEqual(next.trace, old.trace);
    assert.equal(old.bodies.length - 2, 14);
    assert.equal(next.bodies.length - 2, 4);
    console.log(`PASS ${route} preview A/B: post-write requests 14 -> 4, estimated input ${measured(old)} -> ${measured(next)}, same controls/state. Mock model only.`);
  }
  assert.deepEqual(measures.get('deepseek-manual').state, measures.get('deepseek-singles').state);
  assert.deepEqual(measures.get('deepseek-invalid').trace, measures.get('deepseek-batch').trace);

  for (const excluded of [
    { kind: 'aporia-cloud' }, { kind: 'aporia-cloud', protocol: 'deepseek-chat' }, { vendor: 'openrouter' },
    { protocol: 'responses' }, { baseUrl: 'https://api.deepseek.com.relay.invalid/v1' }, { baseUrl: 'http://api.deepseek.com' },
    { baseUrl: 'https://relay.invalid/v1' }, { baseUrl: 'not a URL' },
  ]) assert.equal(supportsLocalPreviewVerification({ ...deepseekConfig, ...excluded }), false);

  assert.throws(() => parsePreviewTest({ steps: [{ action: 'click', selector: '#pause' },
    { action: 'assert', selector: '#status', property: 'text', stable_ms: 20 }] }, () => true),
  error => error.code === 'PREVIEW_TEST_INPUT_INVALID' && error.previewStep === 2 && error.previewField === 'stable_ms' && /50 to 1500/.test(error.message));
  assert.throws(() => parsePreviewTest({ steps: [{ action: 'press', key: 'Escape', hold_ms: 100 }] }, () => true), /hold_ms.*press/);

  for (const input of [null, { steps: [{ action: 'eval', selector: '#pause', code: 'document.body' }] },
    { steps: [{ action: 'press', key: 'Control+L' }] }, { steps: [{ action: 'click', selector: '#pause', url: 'https://example.invalid/' }] }]) {
    assert.throws(() => parsePreviewTest(input, () => true));
  }
  assert.throws(() => parsePreviewTest({ steps: [{ action: 'click', selector: '#pause' }] }, () => false));
  let calls = 0;
  const yielded = await runPreviewTest({ steps: parsePreviewTest({ steps: expectedSteps }, () => true),
    dispatch: async () => { calls++; return {}; }, assertActive() {}, shouldYield: () => calls > 0 });
  assert.equal(yielded.interrupted, true); assert.equal(yielded.passedThrough, 1); assert.equal(calls, 1); assert.equal(yielded.notRun, 9);
} finally {
  globalThis.fetch = originalFetch;
  installWorkbenchProvider(null);
  assert.equal(dirname(top).toLowerCase(), (await realpath(tmpdir())).toLowerCase());
  await rm(top, { recursive: true, force: true });
}
