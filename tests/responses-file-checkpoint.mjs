import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runHarness } from '../electron/agent-runtime-core.js';
import { estimateConversationTokens } from '../electron/agent-context-core.js';
import { withDurableRun } from '../electron/runtime/durable-run.js';
import { checkpointResponsesFileWrites } from '../electron/runtime/responses-file-checkpoint.js';
import { beginRunJournal, closeRunJournalStore, getRunRecoveryContext, saveRunCheckpoint, saveRunContext, saveRunOperation } from '../electron/run-store.js';

const taskId = 'checkpoint-fixture';
const modelId = 'gpt-6.2-sol';
const marker = 'payload-only-never-needed-for-verification';
const html = '<!doctype html>\n<title>Pelican fixture</title>\n' + Array.from({ length: 670 }, (_, i) =>
  `<p data-sequence="${i}">${marker} ${i}</p>\n`).join('');
const svg = '<svg xmlns="http://www.w3.org/2000/svg">\n' + Array.from({ length: 410 }, (_, i) =>
  `<text x="3" y="${i}">${marker} ${i}</text>\n`).join('') + '</svg>\n';
const request = '在当前工作区制作鹈鹕 HTML 和 SVG。保留用户原始要求，只读回文件开头检查，不要上传或发布。';
const root = await realpath(await mkdtemp(join(tmpdir(), 'aporia-responses-file-')));
const data = join(root, 'data');
const call = (id, name, args) => ({ type: 'function_call', id: `fc_${id}`, call_id: id, namespace: 'aporiax', name,
  arguments: JSON.stringify(args), status: 'completed' });
const reply = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const onlyN = (part, n) => part.split('\n').slice(0, n).join('\n');
const sentText = body => JSON.stringify(body.input);
const estimate = messages => estimateConversationTokens(messages);
const wireEstimate = body => estimateConversationTokens([{ role: 'user', content: JSON.stringify({ input: body.input, tools: body.tools }) }]);
const payloadBytes = body => Buffer.byteLength(JSON.stringify(body));
const isFileCheckpoint = event => event.type === 'context.compacted' && event.reason === 'completed-large-file-write';

async function fixture(runId, { workspace, persist = false, rejectArchive = false, actions, recoveryContext, prompt = request, mockUsage }) {
  const bodies = [], events = [];
  const verificationErrors = [];
  let rejectedArchives = 0;
  const provider = { id: 'chatgpt-personal', kind: 'chatgpt-personal', protocol: 'responses', vendor: 'openai', name: 'local fixture',
    baseUrl: 'https://api.openai.com/v1', personalAccountBinding: 'fixture-binding',
    models: [{ id: modelId, supportsTools: true, contextWindow: 128000 }],
    async personalFetch(path, init) {
      assert.equal(path, '/responses');
      const body = JSON.parse(init.body);
      bodies.push(body);
      assert.equal(body.store, false);
      const action = actions[bodies.length - 1];
      assert(action, 'unexpected extra inference');
      let output;
      try { output = action(body); }
      catch (error) {
        if (error.code !== 'FIXTURE_DISCONNECT') verificationErrors.push(error);
        throw error;
      }
      const event = { type: 'response.completed', response: { status: 'completed', output, usage: mockUsage?.(body, bodies.length) } };
      return new Response(`data: ${JSON.stringify(event)}\n\n`);
    },
  };
  if (persist) await beginRunJournal(data, { runId, taskId, workspacePath: workspace, providerId: provider.id, modelId, prompt });
  const execute = () => runHarness({
    runId, taskId, workspacePath: workspace, provider, modelId, messages: [{ role: 'user', content: prompt }], permission: 'workspace-write',
    language: 'zh-CN', requestApproval: async () => ({ approved: true }), signal: AbortSignal.timeout(16000), recoveryContext,
    sandboxStatusResolver: async () => ({ available: false, localAvailable: true }),
    onEvent: event => events.push(event),
  });
  const result = persist ? await withDurableRun({
    requestTrace: { taskId, runId }, workspacePath: workspace, compactSnapshots: true, unresolved: [],
    context: (scope, state) => {
      if (rejectArchive && scope.startsWith('responses-file-history:')) {
        rejectedArchives++;
        throw new Error('fixture archive unavailable');
      }
      return saveRunContext(data, runId, scope, state);
    },
    checkpoint: state => saveRunCheckpoint(data, runId, state),
    operation: state => saveRunOperation(data, runId, state),
  }, execute) : await execute();
  if (verificationErrors.length) throw verificationErrors[0];
  return { result, bodies, events, rejectedArchives };
}

const discover = () => [call('discover', 'enable_task_tools', { groups: ['workspace_read', 'workspace_write'] })];
const actions = [
  discover,
  () => [{ type: 'reasoning', id: 'rs_before_write', encrypted_content: 'fixture-opaque-reasoning', summary: [] },
    call('write-html', 'write_file', { path: 'pelican.html', content: html })],
  () => [call('write-svg', 'write_file', { path: 'pelican.svg', content: svg })],
  () => [call('verify-html', 'read_file', { path: 'pelican.html', start_line: 1, end_line: 2 })],
  () => [call('verify-svg', 'read_file', { path: 'pelican.svg', start_line: 1, end_line: 1 })],
  () => [reply('已写入 HTML 和 SVG，并读回开头。没有发布。')],
];
try {
  const beforeDir = join(root, 'before'), afterDir = join(root, 'after'), interruptedDir = join(root, 'interrupted');
  await Promise.all([beforeDir, afterDir, interruptedDir].map(path => mkdir(path)));
  const shortActions = [() => [reply('你好！')]];
  const shortBefore = await fixture('short-before', { workspace: beforeDir, actions: shortActions, prompt: '你好' });
  const shortAfter = await fixture('short-after', { workspace: afterDir, actions: shortActions, prompt: '你好', persist: true });
  assert.equal(shortBefore.result.status, 'completed');
  assert.equal(shortAfter.result.status, 'completed');
  assert.deepEqual(shortAfter.bodies, shortBefore.bodies, 'a personal short chat uses the same request budget');
  assert(!shortAfter.events.some(isFileCheckpoint));
  console.log(`A/B short chat: ${payloadBytes(shortAfter.bodies[0])} wire bytes, one request in each case.`);

  const before = await fixture('before', { workspace: beforeDir, actions });
  const after = await fixture('after', { workspace: afterDir, persist: true, actions });
  for (const run of [before, after]) {
    assert.equal(run.result.status, 'completed', JSON.stringify({ content: run.result.content, error: run.result.runIssues,
      requests: run.bodies.length, events: run.events.filter(e => /tool\.completed|turn\.(failed|cancelled)|context\.compacted|response\.attempt\.completed/.test(e.type))
        .slice(-12).map(e => [e.type, e.tool, e.status, e.success, e.category, e.detail]) }));
    assert.equal(run.bodies.length, actions.length);
    assert.equal(run.events.filter(e => e.type === 'tool.completed' && e.tool === 'write_file' && e.success).length, 2);
    assert.equal(run.events.filter(e => e.type === 'tool.completed' && e.tool === 'read_file' && e.success).length, 2);
    assert(run.bodies.every(body => sentText(body).includes(request)), 'original user requirement remains on wire');
  }
  assert.deepEqual(after.bodies[0], before.bodies[0], 'no cost increase for the first request');
  assert(!sentText(after.bodies[2]).includes(marker), 'do not resend the full cold write without cache evidence');
  assert(sentText(before.bodies[3]).includes(marker));
  assert(!sentText(after.bodies[3]).includes(marker));
  assert(!sentText(after.bodies[3]).includes('fixture-opaque-reasoning'));
  assert(sentText(after.bodies[3]).includes('Completed write receipt'));
  const historyItems = after.bodies[3].input.filter(item => item.content?.some?.(part =>
    part.text?.startsWith('AporiaX local tool history')));
  assert.equal(historyItems.length, 2);
  for (const type of ['function_call','function_call_output']) {
    const discoverItem = body => body.input.find(item => item.type === type && item.call_id === 'discover');
    assert(discoverItem(before.bodies[3]));
    assert.deepEqual(discoverItem(after.bodies[3]), discoverItem(before.bodies[3]));
  }
  assert(historyItems.every(item => item.role === 'assistant'), 'recorded tool data is not reissued as a user message');
  assert.deepEqual(after.bodies[4].input.slice(0, after.bodies[3].input.length), after.bodies[3].input,
    'subsequent verification appends to the new phase, preserving its prefix');
  assert(after.bodies[4].input.some(item => item.type === 'function_call_output' && item.call_id === 'verify-html' &&
    item.output.includes(onlyN(html, 2).replace('\n', '\\n'))), 'new tool pairs still carry authentic read-back results');
  assert.equal(after.events.filter(isFileCheckpoint).length, 2);
  assert.equal(await readFile(join(afterDir, 'pelican.html'), 'utf8'), html);
  assert.equal(await readFile(join(afterDir, 'pelican.svg'), 'utf8'), svg);
  const active = await getRunRecoveryContext(data, 'after');
  const archive = await getRunRecoveryContext(data, 'after', { includeFileHistory: true });
  assert(!Object.keys(active.contexts).some(key => key.startsWith('responses-file-history:')));
  const originals = Object.values(archive.contexts).filter(record => record.kind === 'responses-file-history').flatMap(record => record.originals.map(item => item.message));
  assert(originals.some(m => m.aporiaNative?.items.some(item => item.encrypted_content === 'fixture-opaque-reasoning')));
  assert(originals.some(m => m.tool_calls?.some(c => JSON.parse(c.function.arguments).content === html)));
  assert(originals.some(m => m.tool_calls?.some(c => JSON.parse(c.function.arguments).content === svg)));
  assert(originals.some(m => m.role === 'tool' && m.tool_call_id === 'write-svg'));
  for (const [kind, measure] of [['wire bytes', payloadBytes], ['heuristic input tokens', wireEstimate]]) {
    const sum = run => run.bodies.reduce((total, body) => total + measure(body), 0);
    const a = sum(before), b = sum(after);
    assert(b < a * 0.8);
    console.log(`A/B ${kind}: ${a} -> ${b}, ${((1 - b / a) * 100).toFixed(1)}% lower; ${actions.length} requests each.`);
  }

  const interrupted = await fixture('interrupted', { workspace: interruptedDir, persist: true, actions: [
    discover, actions[1], () => { throw Object.assign(new Error('fixture disconnected'), { code: 'FIXTURE_DISCONNECT' }); },
  ] });
  assert.equal(interrupted.events.filter(isFileCheckpoint).length, 1);
  assert(await readFile(join(interruptedDir, 'pelican.html'), 'utf8') === html);
  const saved = await getRunRecoveryContext(data, 'interrupted');
  const continued = await fixture('resumed', { workspace: interruptedDir, persist: true, recoveryContext: saved, prompt: '继续检查现有文件，不要重新写入。', actions: [
    body => {
      const text = sentText(body);
      assert(text.includes(request));
      assert(text.includes('继续检查现有文件，不要重新写入。'));
      assert(text.includes('Completed write receipt'));
      assert(!text.includes(marker));
      return [call('resume-read', 'read_file', { path: 'pelican.html', start_line: 1, end_line: 2 })];
    },
    () => [reply('已从现有 HTML 读回开头，没有重写。')],
  ] });
  assert.equal(continued.result.status, 'completed', continued.result.content);
  assert.equal(continued.events.filter(isFileCheckpoint).length, 0, 'already archived writes do not rebase again on restore');
  assert.equal(continued.events.filter(e => e.type === 'tool.started' && e.tool === 'write_file').length, 0);
  assert.equal(await readFile(join(interruptedDir, 'pelican.html'), 'utf8'), html);

  const warmDir = join(root, 'warm-write');
  await mkdir(warmDir);
  const warmBody = '<!-- ' + 'fixture-payload '.repeat(840) + ' -->';
  const writeOutputTokens = estimate([{ role: 'assistant', content: warmBody }]);
  const warmOptions = {
    persist: true,
    prompt: request + '\n' + 'Stable fixture reference information stays unchanged throughout this mock run. '.repeat(1600),
    mockUsage(body, n) {
      const input = wireEstimate(body);
      return { input_tokens: input, output_tokens: n === 2 || n === 3 ? writeOutputTokens : 30,
        input_tokens_details: { cached_tokens: n === 1 ? 0 : input - 200 } };
    },
  };
  const editPhase = () => [call('write-phase', 'enable_task_tools', { groups: ['workspace_write'] })];
  const warmFirstWrite = body => {
    const names = body.tools[0].tools.map(tool => tool.name);
    assert(names.includes('write_file') && names.includes('read_file'), 'one explicit write phase includes permitted read-back');
    return [call('warm-one', 'write_file', { path: 'one.html', content: warmBody })];
  };
  const warm = await fixture('warm-write', { ...warmOptions, workspace: warmDir, actions: [
    editPhase, warmFirstWrite,
    body => {
      assert(sentText(body).includes(warmBody), 'a smaller write in a warm prefix may wait');
      return [call('warm-two', 'write_file', { path: 'two.html', content: warmBody })];
    },
    () => [reply('已保存两份文件，未额外验证。')],
  ] });
  assert.equal(warm.result.status, 'completed');
  assert.equal(warm.events.filter(isFileCheckpoint).length, 1, JSON.stringify(warm.events.filter(e =>
    ['tool.completed', 'context.compacted', 'context.usage'].includes(e.type))));
  assert(!sentText(warm.bodies[3]).includes(warmBody) && sentText(warm.bodies[3]).includes('Completed write receipt'));
  assert.equal(warm.events.find(isFileCheckpoint).fileCount, 2);
  assert.deepEqual(warm.bodies[1].tools, warm.bodies[2].tools);
  assert.deepEqual(warm.bodies[2].input.slice(0, warm.bodies[1].input.length), warm.bodies[1].input);
  assert.equal(warm.events.filter(e => e.type === 'response.attempt.completed')[2].cachePrefix?.relation, 'append_only');
  assert.equal(await readFile(join(warmDir, 'two.html'), 'utf8'), warmBody);

  const warmInterruptedDir = join(root, 'warm-interrupted');
  await mkdir(warmInterruptedDir);
  const warmInterrupted = await fixture('warm-interrupted', { ...warmOptions, workspace: warmInterruptedDir, actions: [
    editPhase, warmFirstWrite, body => {
      assert(sentText(body).includes(warmBody));
      throw Object.assign(new Error('fixture disconnected'), { code: 'FIXTURE_DISCONNECT' });
    },
  ] });
  assert(!warmInterrupted.events.some(isFileCheckpoint));
  const warmResumed = await fixture('warm-resumed', { workspace: warmInterruptedDir, persist: true,
    recoveryContext: await getRunRecoveryContext(data, 'warm-interrupted'), prompt: '继续检查 one.html，不要重新写入。', actions: [
      body => {
        assert(!sentText(body).includes(warmBody) && sentText(body).includes('Completed write receipt'));
        return [call('warm-read', 'read_file', { path: 'one.html', offset: 0, limit: 64 })];
      },
      () => [reply('已读回已有文件，没有重写。')],
    ],
  });
  assert.equal(warmResumed.result.status, 'completed');
  assert.equal(warmResumed.events.filter(isFileCheckpoint).length, 1);
  assert(warmResumed.events.some(e => e.type === 'tool.completed' && e.tool === 'read_file' && e.success));
  assert(!warmResumed.events.some(e => e.type === 'tool.started' && e.tool === 'write_file'));

  const unavailableArchiveDir = join(root, 'unavailable-archive');
  await mkdir(unavailableArchiveDir);
  const offlineArchive = await fixture('archive-unavailable', { workspace: unavailableArchiveDir, persist: true, rejectArchive: true, actions: [
    discover, actions[1], body => {
      assert(sentText(body).includes(marker), 'retains the working history when the optional archive fails');
      return [reply('已完成写入。')];
    },
  ] });
  assert.equal(offlineArchive.result.status, 'completed');
  assert.equal(offlineArchive.rejectedArchives, 1);
  assert(!offlineArchive.events.some(isFileCheckpoint));
  assert(Object.keys((await getRunRecoveryContext(data, 'archive-unavailable')).contexts).length > 0,
    'normal main checkpoints still persist');

  const tool = call('write', 'write_file', { path: 'pelican.html', content: html });
  const assistant = { role: 'assistant', content: null, tool_calls: [
    { id: tool.call_id, function: { name: tool.name, arguments: tool.arguments } },
  ] };
  const success = { role: 'tool', tool_call_id: tool.call_id, content: JSON.stringify({ path: 'pelican.html', created: true, bytesWritten: Buffer.byteLength(html) }) };
  for (const sample of [
    { pair: [assistant] },
    { pair: [assistant, { ...success, content: JSON.stringify({ outcome: 'unknown' }) }] },
    { pair: [assistant, { ...success, content: ' \n ' + JSON.stringify({ ...JSON.parse(success.content), outcome: 'unknown' }) }] },
    { pair: [assistant, success], changes: new Map([['pelican.html', { afterContent: 'replaced by user' }]]) },
    { pair: [assistant, success], hasUnsettledOperations: true },
  ]) {
    const conversation = [{ role: 'user', content: request }, ...sample.pair], start = structuredClone(conversation);
    const result = await checkpointResponsesFileWrites({ conversation, changes: new Map([['pelican.html', { afterContent: html }]]),
      estimateTokens: estimate, archive: () => { throw new Error('must not archive'); }, ...sample });
    assert.equal(result, null);
    assert.deepEqual(conversation, start);
  }
  const makeWriteHistory = () => [{ role: 'user', content: request }, assistant, success];
  const budgetFixture = { changes: new Map([['pelican.html', { afterContent: html }]]), estimateTokens: estimate };
  const warmHistory = () => [{ role: 'user', content: request }, { ...assistant, tool_calls: [
    { id: tool.call_id, function: { name: tool.name, arguments: JSON.stringify({ path: 'pelican.html', content: warmBody }) } },
  ] }, { ...success, content: JSON.stringify({ ...JSON.parse(success.content), bytesWritten: Buffer.byteLength(warmBody) }) }];
  const warmBudgetFixture = { ...budgetFixture, changes: new Map([['pelican.html', { afterContent: warmBody }]]) };
  assert.equal(await checkpointResponsesFileWrites({ ...warmBudgetFixture, conversation: warmHistory(),
    archive: () => { throw new Error('should wait with space left'); }, holdRecentWriteBelowTokens: 200000, previousCachedInputTokens: 200000 }), null);
  assert.equal((await checkpointResponsesFileWrites({ ...warmBudgetFixture, conversation: warmHistory(),
    archive: () => true, holdRecentWriteBelowTokens: 1000, previousCachedInputTokens: 200000 })).fileCount, 1, 'pressure bypasses deferral');
  assert.equal((await checkpointResponsesFileWrites({ ...budgetFixture, conversation: makeWriteHistory(),
    archive: () => true, holdRecentWriteBelowTokens: 200000, previousCachedInputTokens: 200000 })).fileCount, 1, 'an expensive rewrite bypasses deferral');
  console.log('PASS file checkpoints: originals in SQLite, closed pairs, new phase, real file verification, restart continuation, uncertain writes preserved.');
} finally {
  await closeRunJournalStore(data);
  assert.equal(dirname(root).toLowerCase(), (await realpath(tmpdir())).toLowerCase());
  await rm(root, { recursive: true, force: true });
}
