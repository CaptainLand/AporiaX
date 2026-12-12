import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createTaskHistoryStore } from '../electron/task-history-store.js';
import { normalizeImageAttachment, sanitizeConversation } from '../electron/runtime/conversation.js';
import { readConversationHistory, syncConversationHistoryImages } from '../electron/runtime/conversation-history.js';
import { providerMessages } from '../electron/runtime/task-conversation.js';
import { runHarness } from '../electron/agent-runtime-core.js';
import { provider as baseProvider, call, tools, sse } from './goal-loop-fixtures.mjs';

const PNG_A = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRX0AAAAASUVORK5CYII=';
const PNG_B = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAQAAAD4162SAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('04: Per-attachment hydration isolates missing historical blobs and supports profile-3 lazy refs', async (t) => {
  const root = await mkdtemp(join(resolve(tmpdir()), 'aporiax-04-store-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const store = createTaskHistoryStore(root);

  const task = {
    id: 'task-04',
    title: 'Images',
    messages: [
      {
        id: 'u1',
        role: 'user',
        content: 'Two historical images',
        attachments: [
          { id: 'img-a', kind: 'image', name: 'missing-a.png', type: 'image/png', dataUrl: PNG_A },
          { id: 'img-b', kind: 'image', name: 'valid-b.png', type: 'image/png', dataUrl: PNG_B },
        ],
      },
      { id: 'a1', role: 'assistant', status: 'completed', content: 'Saw both.' },
      { id: 'u2', role: 'user', content: 'Follow up text only' },
    ],
  };
  const saved = await store.saveTasks([task]);
  assert.equal(saved.ok, true);

  const [loaded] = await store.loadTasks();
  const hashA = loaded.messages[0].attachments[0].hash;
  const hashB = loaded.messages[0].attachments[1].hash;
  assert.ok(hashA && hashB);
  // Delete blob A on disk to simulate corrupt/missing historical image!
  await unlink(store.blobPath(hashA));

  // Non-lazy hydration: isolates blob A failure, hydrates blob B cleanly!
  const eager = await store.hydrateMessages(loaded.messages, { lazyHistoricalImages: false });
  assert.ok(eager[0].attachments[0].hydrateError, 'missing blob A gets per-item hydrateError');
  assert.equal(eager[0].attachments[0].dataUrl, undefined);
  assert.equal(eager[0].attachments[1].dataUrl, PNG_B, 'valid blob B still hydrates despite missing blob A');

  // Lazy hydration (profile 3): does NOT read historical blob B bytes at all!
  const lazy = await store.hydrateMessages(loaded.messages, { lazyHistoricalImages: true });
  assert.equal(lazy[0].attachments[0].lazyBlobRef, true);
  assert.equal(lazy[0].attachments[0].dataUrl, undefined);
  assert.equal(lazy[0].attachments[1].lazyBlobRef, true);
  assert.equal(lazy[0].attachments[1].dataUrl, undefined);
});

test('04: Historical bad image A does not block new text or shift image_index of valid image B; current/pending bad images still error', () => {
  const messages = [
    {
      id: 'u1',
      role: 'user',
      content: 'Old turn with A (missing) and B (valid)',
      attachments: [
        { kind: 'image', name: 'broken-a.png', hydrateError: 'ENOENT' },
        { kind: 'image', name: 'good-b.png', dataUrl: PNG_B },
      ],
    },
    { id: 'a1', role: 'assistant', status: 'completed', content: 'Noted.' },
    { id: 'u2', role: 'user', content: 'New text turn' },
  ];

  // Legacy/non-deferred mode (profile 0/1/2): does not throw, keeps placeholder + valid B
  const eagerSanitized = sanitizeConversation(messages, { supportsImages: true, deferHistoricalImages: false });
  assert.equal(eagerSanitized.length, 3);
  assert.equal(eagerSanitized[2].content, 'New text turn');
  assert.equal(eagerSanitized[0].aporiaHistoryImages.length, 2);
  assert.equal(eagerSanitized[0].aporiaHistoryImages[0].status, 'unavailable');
  assert.equal(eagerSanitized[0].aporiaHistoryImages[1].status, 'ready');
  assert.equal(eagerSanitized[0].content.filter((p) => p.type === 'image_url').length, 1);

  // read_conversation_history keeps B at original index 1 (never shifted to 0!)
  assert.throws(
    () => readConversationHistory(eagerSanitized, { message_index: 0, image_index: 0 }, { attachments: true, supportsImages: true }),
    /unavailable/i,
  );
  const receiptB = readConversationHistory(eagerSanitized, { message_index: 0, image_index: 1 }, { attachments: true, supportsImages: true });
  assert.deepEqual(receiptB.historyImage, { messageIndex: 0, imageIndex: 1 });
  assert.equal(receiptB.imageCount, 2);

  // Non-vision model: no crash on historical bad image, rejects image_index cleanly
  const noVision = sanitizeConversation(messages, { supportsImages: false });
  assert.equal(noVision.length, 3);
  assert.throws(
    () => readConversationHistory(noVision, { message_index: 0, image_index: 1 }, { attachments: true, supportsImages: false }),
    /does not support vision/i,
  );

  // Current user message with bad image MUST still throw explicit error
  assert.throws(
    () => sanitizeConversation([
      { id: 'u-bad', role: 'user', content: 'Inspect new bad image', attachments: [{ kind: 'image', name: 'bad.png', hydrateError: 'ENOENT' }] },
    ], { supportsImages: true }),
    /无法完整读取/,
  );

  // Pending steering message with bad image MUST still throw explicit error (even with strictAllImages)
  assert.throws(
    () => sanitizeConversation([
      { id: 's1', role: 'user', content: 'Steer bad', steeringStatus: 'pending', attachments: [{ kind: 'image', dataUrl: 'not-a-data-url' }] },
      { id: 's2', role: 'user', content: 'Steer ok' },
    ], { supportsImages: true, strictAllImages: true }),
    /无法完整读取/,
  );

  // Wire messages MUST NEVER contain internal hash or aporiaHistoryImages!
  const wire = providerMessages(eagerSanitized);
  assert.equal('aporiaHistoryImages' in wire[0], false);
  assert.doesNotMatch(JSON.stringify(wire), /aporiaHistoryImages/);
});

test('04: Profile 3 reads zero historical image bytes when not requested, and lazy-loads exact image B on demand without leaking hashes', async (t) => {
  const root = await mkdtemp(join(resolve(tmpdir()), 'aporiax-04-p3-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const store = createTaskHistoryStore(root);

  const saved = await store.saveTasks([{
    id: 'task-p3',
    title: 'Profile 3',
    messages: [
      {
        id: 'u1',
        role: 'user',
        content: 'Check two old screenshots.',
        attachments: [
          { id: 'a', kind: 'image', name: 'old-a.png', type: 'image/png', dataUrl: PNG_A },
          { id: 'b', kind: 'image', name: 'old-b.png', type: 'image/png', dataUrl: PNG_B },
        ],
      },
      { id: 'a1', role: 'assistant', status: 'completed', content: 'Done inspecting.' },
      { id: 'u2', role: 'user', content: 'Answer a plain question first.' },
    ],
  }]);
  assert.equal(saved.ok, true);
  const [loaded] = await store.loadTasks();
  const hashA = loaded.messages[0].attachments[0].hash;
  const hashB = loaded.messages[0].attachments[1].hash;
  await unlink(store.blobPath(hashA)); // A is missing on disk

  const lazyMessages = await store.hydrateMessages(loaded.messages, { lazyHistoricalImages: true });
  const visionProvider = {
    ...baseProvider,
    id: 'vision-p3',
    supportsTools: true,
    supportsImages: true,
    models: [{ id: 'vision-m', supportsTools: true, supportsImages: true }],
  };

  // Run 1: Model answers plain question WITHOUT requesting historical images -> 0 blob reads!
  let resolverCalls = 0;
  const capturedBodies1 = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    capturedBodies1.push(JSON.parse(init.body));
    return sse({ content: 'Answered without needing historical images.' });
  });
  const res1 = await runHarness({
    runId: 'run-p3-noimg',
    taskId: 'task-p3',
    workspacePath: root,
    provider: visionProvider,
    modelId: 'vision-m',
    permission: 'read-only',
    language: 'en',
    messages: lazyMessages,
    resolveHistoryImage: async (att) => {
      resolverCalls++;
      const h = await store.hydrateAttachment(att);
      return h?.hydrateError ? null : normalizeImageAttachment(h);
    },
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(res1.status, 'completed');
  assert.equal(resolverCalls, 0, 'profile 3 must NOT read historical image bytes when not requested');
  assert.doesNotMatch(JSON.stringify(capturedBodies1), new RegExp(hashA));
  assert.doesNotMatch(JSON.stringify(capturedBodies1), new RegExp(hashB));

  // Run 2: Model explicitly requests image_index 1 (valid image B) via read_conversation_history!
  let step = 0;
  const capturedBodies2 = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    capturedBodies2.push(body);
    step++;
    if (step === 1) {
      return tools(call('hist-1', 'read_conversation_history', { message_index: 0, image_index: 1 }));
    }
    return sse({ content: 'Got historical image B at index 1.' });
  });
  const res2 = await runHarness({
    runId: 'run-p3-getimg',
    taskId: 'task-p3',
    workspacePath: root,
    provider: visionProvider,
    modelId: 'vision-m',
    permission: 'read-only',
    language: 'en',
    messages: lazyMessages,
    resolveHistoryImage: async (att) => {
      resolverCalls++;
      const h = await store.hydrateAttachment(att);
      return h?.hydrateError ? null : normalizeImageAttachment(h);
    },
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(res2.status, 'completed');
  assert.equal(resolverCalls, 1, 'profile 3 lazy-loads ONLY the requested historical image');
  assert.doesNotMatch(JSON.stringify(capturedBodies2), new RegExp(hashA));
  assert.doesNotMatch(JSON.stringify(capturedBodies2), new RegExp(hashB));
  const secondTurnBody = JSON.stringify(capturedBodies2[1]);
  assert.ok(secondTurnBody.includes(PNG_B), 'selected historical image B must be delivered to model at original index 1');
});

test('04: syncConversationHistoryImages gracefully handles missing lazy blob without crashing', async () => {
  const history = [
    {
      role: 'user',
      content: 'Old msg',
      aporiaHistoryImages: [
        { status: 'lazy', hash: 'missing-hash', name: 'gone.png' },
        { status: 'lazy', hash: 'good-hash', name: 'good.png' },
      ],
    },
  ];
  const conversation = [
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_conversation_history', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ historyImage: { messageIndex: 0, imageIndex: 0 } }) },
  ];
  await syncConversationHistoryImages(conversation, history, true, {
    resolveHistoryImage: async () => null,
  });
  assert.equal(history[0].aporiaHistoryImages[0].status, 'unavailable');
  assert.equal(history[0].aporiaHistoryImages[1].status, 'lazy');
  const injected = conversation.at(-1);
  assert.equal(injected.aporiaHistoryVisual, true);
  assert.match(injected.content[0].text, /unavailable/i);
});
