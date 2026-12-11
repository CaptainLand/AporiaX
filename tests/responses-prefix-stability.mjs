import assert from 'node:assert/strict';
import { compactConversationForRequest } from '../electron/agent-context-core.js';
import { createLoopRequestIdentity, withLoopRequestIdentity } from '../electron/runtime/cloud-request-identity.js';
import { compileProviderWire } from '../electron/runtime/native-provider-codec.js';
import { createOpenAICompatibleProvider } from '../electron/runtime/provider-stream.js';
import { createResponsesPrefixTracker } from '../electron/runtime/responses-prefix-diagnostic.js';
import { TaskBrief } from '../electron/runtime/task-brief.js';
import { taskRequest } from '../electron/runtime/task-conversation.js';
import { taskToolMenu } from '../electron/runtime/task-tool-menu.js';
import { syncAdaptiveGuidance } from '../electron/runtime/adaptive-task-prompt.js';

const model = { id: 'gpt-6.2-sol' };
const config = { id: 'chatgpt-personal', kind: 'chatgpt-personal', protocol: 'responses',
  vendor: 'openai', name: 'fixture', baseUrl: 'https://api.openai.com/v1', personalAccountBinding: 'private-test-binding' };
const acceptance = { spec: 'immutable test acceptance '.repeat(50) };
const makeConversation = () => [{ role: 'system', content: 'Stable instructions.' },
  taskRequest({ role: 'user', content: 'Keep the original requirement. Do not publish.' })];
const tool = (name, parameters = { type: 'object' }) => ({ type: 'function', function: { name, parameters } });
const read = tool('read_file', { type: 'object', properties: { path: { type: 'string', description: 'Local path' } } });
const reorderedRead = tool('read_file', { properties: { path: { description: 'Local path', type: 'string' } }, type: 'object' });
const write = tool('write_file');
const body = (messages, tools = [read]) => ({ model: model.id, messages, tools, tool_choice: 'auto' });
const parseBrief = message => JSON.parse(message.content.slice(message.content.indexOf('\n') + 1));

const conversation = makeConversation();
const brief = new TaskBrief();
brief.inject(conversation, { acceptance, strategy: { mode: 'design' }, appendOnly: true });
const first = structuredClone(conversation);
conversation.push({ role: 'assistant', content: null, tool_calls: [
  { id: 'call_private_fixture', type: 'function', function: { name: 'read_file', arguments: '{"path":"fixture-secret.txt"}' } },
] }, { role: 'tool', tool_call_id: 'call_private_fixture', content: 'private tool output' });
brief.inject(conversation, { acceptance, strategy: { mode: 'verify' }, appendOnly: true });
assert.deepEqual(conversation.slice(0, first.length), first, 'already-sent brief and original requirement are unchanged');
assert.deepEqual(parseBrief(conversation.at(-1)), { strategy: { mode: 'verify' } }, 'only the changed field is appended');
const count = conversation.length;
brief.inject(conversation, { acceptance, strategy: { mode: 'verify' }, appendOnly: true });
assert.equal(conversation.length, count, 'no change means no extra request content');
const persisted = structuredClone(conversation);
new TaskBrief(brief.snapshot(), { resumed: true }).inject(persisted,
  { acceptance, strategy: { mode: 'resume' }, appendOnly: true });
assert.deepEqual(persisted.slice(0, -1), conversation);
assert.deepEqual(parseBrief(persisted.at(-1)).strategy, { mode: 'resume' }, 'restore includes a self-contained current brief');

const existing = makeConversation();
const ordinary = new TaskBrief();
ordinary.inject(existing, { acceptance, strategy: { mode: 'design' } });
ordinary.inject(existing, { acceptance, strategy: { mode: 'verify' } });
assert.equal(existing.filter(message => message.aporiaTaskBrief).length, 1, 'non-personal routes keep the existing replacement behavior');

const requestBodies = [], events = [];
const adapterConfig = { ...config, async personalFetch(path, init) {
  assert.equal(path, '/responses');
  requestBodies.push(JSON.parse(init.body));
  return new Response('data: ' + JSON.stringify({ type: 'response.completed', response: {
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
    usage: { input_tokens: 20, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } },
  } }) + '\n\n');
} };
const adapter = createOpenAICompatibleProvider({ config: adapterConfig, model });
const infer = (request, scope = 'main', provider = adapter) => withLoopRequestIdentity(createLoopRequestIdentity(scope), () =>
  provider.complete({ body: request, onStreamEvent: event => { if (event.type === 'response.attempt.completed') events.push(event); } }));
await infer(body(first));
await infer(body(conversation, [reorderedRead]));
assert.equal(events[0].cachePrefix.relation, 'baseline');
assert.equal(events[1].cachePrefix.relation, 'append_only');
assert.equal(events[1].cachePrefix.sharedInputItems, requestBodies[0].input.length);
assert.deepEqual(requestBodies[1].input.slice(0, requestBodies[0].input.length), requestBodies[0].input);
assert.equal(JSON.stringify(requestBodies[0].tools), JSON.stringify(requestBodies[1].tools), 'schema key reordering does not change outgoing bytes');
assert.equal(events[1].usage.input_tokens_details.cached_tokens, 0, 'unchanged prefix is not a claimed cache hit');
assert(requestBodies.every(wire => wire.store === false && !Object.hasOwn(wire, 'prompt_cache_options')));
assert.doesNotMatch(JSON.stringify(events), /fixture-secret|private-test-binding|private tool output/);
await infer(body(conversation, [write, read]));
await infer(body(conversation, [read, write]));
assert.equal(events[2].cachePrefix.relation, 'tools_changed');
assert.equal(events[3].cachePrefix.relation, 'identical');
await infer(body(first), 'rolling-summary:main:internal-fingerprint');
await infer(body(conversation, [read, write]));
assert.equal(events[4].cachePrefix.relation, 'baseline', 'summary requests have their own comparison scope');
assert.equal(events[5].cachePrefix.relation, 'identical', 'a summary request does not replace the main cache baseline');
await infer(body(first), 'main', createOpenAICompatibleProvider({ config: adapterConfig, model }));
assert.equal(events[6].cachePrefix.relation, 'baseline', 'new adapters cannot compare unrelated tasks');
const changed = [{ ...conversation[0], content: 'Changed developer rules.' }, ...conversation.slice(1)];
await infer(body(changed, [read, write]));
assert.equal(events[7].cachePrefix.firstChangedItem, 1);
assert.equal(events[7].cachePrefix.previousKind, 'developer');

const stableMenu = taskToolMenu(true, null, { adaptive: true, stableGroupOrder: true });
assert.deepEqual(stableMenu.project([read, write]), stableMenu.project([write, read]), 'the available capability list is stable without preloading tools');
const editMenu = taskToolMenu(true, null, { adaptive: true, stableGroupOrder: true, pairWorkspaceTools: true });
const listNames = defs => defs.map(d => d.function.name);
assert.deepEqual(listNames(editMenu.project([read, write])), ['enable_task_tools']);
assert.deepEqual(editMenu.enable({ groups: ['workspace_write'] }, [read, write]).enabled, ['workspace_write', 'workspace_read']);
const writingDefinitions = editMenu.project([read, write]);
assert.deepEqual(editMenu.enable({ groups: ['workspace_read'] }, [read, write]), { enabled: [], alreadyAvailable: ['workspace_read'] });
assert.deepEqual(editMenu.project([read, write]), writingDefinitions);
assert.deepEqual(taskToolMenu(false, editMenu.snapshot(), { adaptive: true, stableGroupOrder: true, pairWorkspaceTools: true })
  .project([read, write]), writingDefinitions, 'resumed write phase keeps its granted menu');
const readMenu = taskToolMenu(true, null, { adaptive: true, pairWorkspaceTools: true });
assert.throws(() => readMenu.enable({ groups: ['workspace_write'] }, [read]), /not available/);
readMenu.enable({ groups: ['workspace_read'] }, [read]);
assert(!listNames(readMenu.project([read])).includes('write_file'));
assert.deepEqual(stableMenu.enable({ groups: ['workspace_write'] }, [read, write]).enabled, ['workspace_write']);
assert(!listNames(stableMenu.project([read, write])).includes('read_file'), 'non-personal menus still load only the selected group');

const guidanceState = { roles: [] };
const skillGuidance = makeConversation();
syncAdaptiveGuidance(skillGuidance, [read], guidanceState, { appendOnly: true });
const priorGuidance = structuredClone(skillGuidance);
syncAdaptiveGuidance(skillGuidance, [read, write], guidanceState, { appendOnly: true });
assert.deepEqual(skillGuidance.slice(0, priorGuidance.length), priorGuidance);
assert.match(skillGuidance.at(-1).content, /supersedes earlier capability guidance/);
const newGuidance = structuredClone(skillGuidance);
syncAdaptiveGuidance(skillGuidance, [read, write], guidanceState, { appendOnly: true });
assert.deepEqual(skillGuidance, newGuidance, 'unchanged guidance adds nothing');
syncAdaptiveGuidance(skillGuidance, [], guidanceState, { appendOnly: true });
assert.match(skillGuidance.at(-1).content, /No additional capability guidance/);
const dynamicGuidance = makeConversation();
syncAdaptiveGuidance(dynamicGuidance, [read], guidanceState);
syncAdaptiveGuidance(dynamicGuidance, [read, write], guidanceState);
assert.equal(dynamicGuidance.length, 3, 'non-personal guidance still replaces its old projection');
const plain = compileProviderWire(config, body(makeConversation(), []));
assert(!plain.body.tools, 'short requests do not load extra tools');
const tracker = createResponsesPrefixTracker();
const huge = { ...plain, body: { ...plain.body, input: Array.from({ length: 520 }, () => ({ role: 'user', content: [] })) } };
tracker.compare(huge).commit();
assert.equal(tracker.compare(huge).report.relation, 'sample_limited', 'a partial sample cannot claim the full prefix matches');
assert.equal(tracker.compare({ ...huge, binding: 'another-account' }).report.relation, 'baseline');

const crowded = makeConversation();
for (let z = 0; z < 70; z++) brief.inject(crowded, { acceptance, strategy: { phase: z }, appendOnly: true });
const checkpoints = [];
const checkpoint = compactConversationForRequest({ conversation: crowded, contextCheckpoints: checkpoints,
  contextWindowTokens: 32000, inputBudgetTokens: 2700 });
assert(checkpoint?.coalescedTaskBriefs > 0);
assert.equal(crowded.filter(message => message.aporiaTaskBrief).length, 1, 'ordinary budget compaction can release stale projections');
assert.equal(crowded[1].content, 'Keep the original requirement. Do not publish.');
assert.deepEqual(parseBrief(crowded.at(-1)).strategy, { phase: 69 });
const afterCompaction = crowded.length;
brief.inject(crowded, { acceptance, strategy: { phase: 69 }, appendOnly: true });
assert.equal(crowded.length, afterCompaction, 'a compacted brief is recognized as the current baseline');
console.log('PASS personal Responses prefix: final wire, native tool pairing, delta/restore/compaction, schema stability, scope isolation, no real calls.');
