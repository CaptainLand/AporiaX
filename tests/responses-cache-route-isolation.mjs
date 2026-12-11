import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runHarness } from '../electron/agent-runtime-core.js';

// Baseline hashes are for the actual outgoing bodies, not reconstructed tool lists.
const previous = {
  'deepseek-direct': [
    '975cdbc4f1367a40d4721deb0c2a6561d6c36b83c33e217933600fc3b284cd19',
    '83c21392620276b603327bf5305180be42863222c5bce6c92f578d5a4275c4cf',
    'd82f37264a41a9f633a9870fe9d7c63035deab5d62d1ced8c8df2870e6d9dc66',
    '3d63eab2b3c90629f8cd91a7e832bed5dbb87b53167d8dfa0c1109f249e55846',
    '062fdb32ad4f680b5d82c2171ea78ffce0fcc3c6cbfb4104e5c579083d3c99bd',
  ],
  'aporia-cloud': [
    'b07e6bd9a965163a7dc3c9b50ce39512637cd3ef372009aa1c240ee30570ea53',
    'ec8f7890a908bc1dcaf8e2e83b65fa9035a118874573ece82d131d0a499bfa04',
    'e5728221aa8f5c7893d3efad30f2eaffe4062aee07fe9cf14b8c4d9ba9d30ab2',
    'cc684cb1be13285ea19b50231e02e4fb82d6094e943196b9a84d22f244703230',
    'abf61d79b0af1daaeca8cce3312f03e540cca67944e66a508bc7903632375f17',
  ],
};
const root = await realpath(await mkdtemp(join(tmpdir(), 'aporia-route-prefix-fixture-')));
const originalFetch = globalThis.fetch;
const hash = value => createHash('sha256').update(value).digest('hex');
const content = 'new line for the local fixture\n'.repeat(600);
const call = (id, name, args) => ({ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const sse = (delta, finish_reason) => new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }],
  usage: { prompt_tokens: 2048, completion_tokens: 20, prompt_cache_hit_tokens: 1024 } })}\n\ndata: [DONE]\n\n`);
try {
  for (const [route, expected] of Object.entries(previous)) {
    await writeFile(join(root, 'fixture.txt'), 'fixture source\n');
    const bodies = [], events = [];
    const cloud = route === 'aporia-cloud';
    const modelId = cloud ? 'aporia-cloud-default' : 'deepseek-chat';
    const receive = init => {
      assert(init.body);
      const normalized = init.body.replaceAll(JSON.stringify(root).slice(1, -1), '<FIXTURE_WORKSPACE>')
        .replaceAll(JSON.stringify(root.replaceAll('\\', '/')).slice(1, -1), '<FIXTURE_WORKSPACE>');
      bodies.push(hash(normalized));
      const actions = [call('load-write', 'enable_task_tools', { groups: ['workspace_write'] }),
        call('write-fixture', 'write_file', { path: 'fixture.txt', content }),
        call('load-read', 'enable_task_tools', { groups: ['workspace_read'] }),
        call('read-fixture', 'read_file', { path: 'fixture.txt', start_line: 1, end_line: 1 })];
      if (bodies.length <= actions.length) return sse({ tool_calls: [actions[bodies.length - 1]] }, 'tool_calls');
      assert.equal(bodies.length, 5);
      return sse({ content: 'I saved the file and read its first line.' }, 'stop');
    };
    globalThis.fetch = async (url, init) => {
      assert.equal(url, 'https://fixture.invalid/v1/chat/completions');
      assert.equal(cloud, false, 'Cloud must retain its separate gateway route');
      return receive(init);
    };
    const provider = { id: route, kind: cloud ? 'aporia-cloud' : 'openai-compatible', vendor: cloud ? 'aporia' : 'deepseek',
      name: 'fixture only', baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture-only',
      models: [{ id: modelId, contextWindow: 64000, supportsTools: true }],
      ...(cloud ? { authenticatedFetch: async (path, init) => {
        assert.equal(path, '/v1/chat/completions');
        return receive(init);
      } } : {}) };
    const result = await runHarness({ provider, modelId, signal: AbortSignal.timeout(10000), runId: 'cache-isolation', taskId: 'cache-isolation',
      workspacePath: root, permission: 'workspace-write', approvalMode: 'manual', requestApproval: async () => ({ approved: true }),
      language: 'en', messages: [{ role: 'user', content: 'Replace fixture.txt locally and check its first line.' }],
      sandboxStatusResolver: async () => ({ available: false, localAvailable: true }), onEvent: e => events.push(e) });
    assert.equal(result.status, 'completed', JSON.stringify({ content: result.content, issues: result.runIssues, requests: bodies.length }));
    assert.deepEqual(events.filter(e => e.type === 'tool.completed').map(e => e.tool),
      ['enable_task_tools', 'write_file', 'enable_task_tools', 'read_file']);
    assert.equal(await readFile(join(root, 'fixture.txt'), 'utf8'), content);
    assert.deepEqual(bodies, expected, route + ' wire requests differ from before cache changes');
  }
  console.log('PASS DeepSeek and Cloud: wire bodies and tool order unchanged. No external requests.');
} finally {
  globalThis.fetch = originalFetch;
  assert.equal(dirname(root).toLowerCase(), (await realpath(tmpdir())).toLowerCase());
  await rm(root, { recursive: true, force: true });
}
