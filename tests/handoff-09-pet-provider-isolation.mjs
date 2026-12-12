import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createDesktopPetChat, providerRouteIdentity } from '../electron/desktop-pet/chat.js';
import { createDesktopPetChatStore } from '../electron/desktop-pet/chat-store.js';
import { clearWorkspaceFileCache } from '../electron/runtime/workspace-file-search.js';
import { resolveDesktopPetModel } from '../src/models/model-catalog.js';

async function waitUntil(check, label = 'condition') {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

test('09: Desktop pet isolates outbound history & previousRoot across providers with same model ID, preserves history on key rotation, and blocks silent fallback', async (t) => {
  const root = await mkdtemp(join(resolve(tmpdir()), 'aporiax-09-pet-iso-'));
  const profile = join(root, 'profile');
  const projectAlpha = join(root, 'AlphaSecret');
  const projectBeta = join(root, 'BetaOther');
  await mkdir(projectAlpha, { recursive: true });
  await mkdir(projectBeta, { recursive: true });
  await writeFile(join(projectAlpha, 'README.md'), '# AlphaSecret\nALPHA_CONFIDENTIAL_TOKEN_9981\n');
  await writeFile(join(projectBeta, 'README.md'), '# BetaOther\nBETA_PUBLIC_DOC\n');
  t.after(async () => {
    clearWorkspaceFileCache();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const providersState = {
    'provider-a': {
      id: 'provider-a', kind: 'openai-compatible', name: 'Provider A', baseUrl: 'https://provider-a.invalid/v1',
      apiKey: 'secret-key-a-v1', disabled: false,
      models: [{ id: 'shared-model', name: 'Shared Model', supportsTools: true }],
    },
    'provider-b': {
      id: 'provider-b', kind: 'openai-compatible', name: 'Provider B', baseUrl: 'https://provider-b.invalid/v1',
      apiKey: 'secret-key-b-v1', disabled: false,
      models: [{ id: 'shared-model', name: 'Shared Model', supportsTools: true }],
    },
  };

  let activeSelection = { providerId: 'provider-a', modelId: 'shared-model' };
  const requestsByProvider = { 'provider-a': [], 'provider-b': [] };
  let snapshot = null;

  const launch = () => createDesktopPetChat({
    storage: createDesktopPetChatStore(() => profile),
    readContext: async ({ projects }) => {
      if (projects) {
        return {
          projects: [
            { path: projectAlpha, name: 'AlphaSecret', aliases: ['秘密Alpha'] },
            { path: projectBeta, name: 'BetaOther', aliases: ['Beta'] },
          ],
        };
      }
      const list = Object.values(providersState).filter((p) => !p.disabled).map((p) => ({
        ...p,
        enabled: true,
        models: p.models.map((m) => ({ ...m, enabled: true })),
      }));
      return resolveDesktopPetModel(list, activeSelection);
    },
    resolveProvider: async (id) => providersState[id],
    createProvider: ({ config }) => ({
      supportsTools: true,
      async complete({ body }) {
        requestsByProvider[config.id].push(structuredClone(body));
        const last = body.messages.at(-1);
        if (last.role === 'user' && last.content.includes('AlphaSecret')) {
          return {
            message: {
              content: '',
              tool_calls: [{ id: 'tc-a1', type: 'function', function: { name: 'search_aporia_projects', arguments: JSON.stringify({ project: 'AlphaSecret', query: 'README.md' }) } }],
            },
          };
        }
        if (last.role === 'user' && last.content.includes('再查一下刚才那个项目的配置')) {
          return {
            message: {
              content: '',
              tool_calls: [{ id: 'tc-b1', type: 'function', function: { name: 'search_aporia_projects', arguments: JSON.stringify({ query: 'README.md' }) } }],
            },
          };
        }
        if (last.role === 'tool') {
          if (last.content.includes('ambiguous_project')) return { message: { content: '请明确说明要查询哪个项目。' } };
          return { message: { content: `Tool saw: ${last.content}` } };
        }
        return { message: { content: `Reply from ${config.id}` } };
      },
    }),
    publish: (next) => { snapshot = structuredClone(next); },
  });

  // 1) Chat on Provider A about AlphaSecret (sets previousRoot to AlphaSecret)
  let chat = launch();
  snapshot = await chat.open();
  assert.equal(chat.send('帮我看下 AlphaSecret 的 README.md', 'zh-CN'), true);
  await waitUntil(() => !snapshot.busy, 'provider A reply');
  assert.equal(snapshot.messages.at(-1).status, 'done');
  assert.match(snapshot.messages.at(-1).content, /ALPHA_CONFIDENTIAL_TOKEN_9981/);

  // 2) Switch to Provider B (same model ID 'shared-model')
  activeSelection = { providerId: 'provider-b', modelId: 'shared-model' };
  assert.equal(chat.send('你好，再查一下刚才那个项目的配置', 'zh-CN'), true);
  await waitUntil(() => !snapshot.busy, 'provider B reply');
  assert.equal(snapshot.messages.at(-1).status, 'done');

  // Assert Provider B NEVER received A's text OR AlphaSecret's previousRoot/content!
  const bInitialWire = JSON.stringify(requestsByProvider['provider-b'][0]);
  assert.doesNotMatch(bInitialWire, /AlphaSecret/);
  assert.doesNotMatch(bInitialWire, /帮我看下/);
  const bWire1 = JSON.stringify(requestsByProvider['provider-b']);
  assert.doesNotMatch(bWire1, /帮我看下/);
  assert.doesNotMatch(bWire1, /ALPHA_CONFIDENTIAL_TOKEN_9981/);
  assert.match(bWire1, /ambiguous_project/, 'previousRoot from Provider A must be cleared on Provider B');
  // Local UI still retains Provider A messages!
  assert.ok(snapshot.messages.some((m) => m.content.includes('AlphaSecret')));

  // 3) Restart on Provider B -> still zero leak from Provider A
  await chat.shutdown();
  chat = launch();
  snapshot = await chat.open();
  const bCountBeforeRestart = requestsByProvider['provider-b'].length;
  assert.equal(chat.send('重启后继续聊', 'zh-CN'), true);
  await waitUntil(() => !snapshot.busy, 'provider B after restart');
  const bWireAfterRestart = JSON.stringify(requestsByProvider['provider-b'].slice(bCountBeforeRestart));
  assert.doesNotMatch(bWireAfterRestart, /AlphaSecret/);
  assert.doesNotMatch(bWireAfterRestart, /ALPHA_CONFIDENTIAL_TOKEN_9981/);
  assert.match(bWireAfterRestart, /你好，再查一下刚才那个项目的配置/, 'Provider B keeps its own history across restart');

  // 4) Switch back to Provider A AND rotate its API key -> A keeps its own history, no plaintext key stored
  activeSelection = { providerId: 'provider-a', modelId: 'shared-model' };
  providersState['provider-a'].apiKey = 'rotated-secret-key-a-v2';
  assert.equal(
    providerRouteIdentity({ ...providersState['provider-a'], apiKey: 'old' }),
    providerRouteIdentity({ ...providersState['provider-a'], apiKey: 'new' }),
  );
  const aCountBefore = requestsByProvider['provider-a'].length;
  assert.equal(chat.send('换 Key 后继续聊 Alpha', 'zh-CN'), true);
  await waitUntil(() => !snapshot.busy, 'provider A after key rotation');
  const aWireAfterKeyRotation = JSON.stringify(requestsByProvider['provider-a'].slice(aCountBefore));
  assert.match(aWireAfterKeyRotation, /AlphaSecret/, 'rotating API key on same provider must preserve its history');
  assert.doesNotMatch(aWireAfterKeyRotation, /重启后继续聊/, 'Provider A must not see Provider B messages');
  await chat.shutdown();

  const persisted = await readFile(join(profile, 'security', 'desktop-pet-chat.json'), 'utf8');
  assert.doesNotMatch(persisted, /secret-key-a-v1/);
  assert.doesNotMatch(persisted, /rotated-secret-key-a-v2/);
  assert.doesNotMatch(persisted, /secret-key-b-v1/);

  // 5) Disable Provider A while active task still selects Provider A -> NO silent fallback to Provider B!
  providersState['provider-a'].disabled = true;
  const bCallsBeforeDisable = requestsByProvider['provider-b'].length;
  chat = launch();
  snapshot = await chat.open();
  assert.equal(chat.send('A 已禁用，不应偷偷发给 B', 'zh-CN'), true);
  await waitUntil(() => !snapshot.busy, 'disabled provider A refusal');
  assert.equal(snapshot.messages.at(-1).status, 'error');
  assert.match(snapshot.messages.at(-1).notice, /重新选择模型/);
  assert.equal(requestsByProvider['provider-b'].length, bCallsBeforeDisable, 'must never silently fall back to Provider B');
  await chat.shutdown();
});

test('09: Legacy unattributed messages stay locally visible without being sent cross-provider', async (t) => {
  const root = await mkdtemp(join(resolve(tmpdir()), 'aporiax-09-legacy-'));
  const profile = join(root, 'profile');
  t.after(async () => {
    clearWorkspaceFileCache();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const store = createDesktopPetChatStore(() => profile);
  await store.save({
    draft: '',
    model: 'OldModel',
    previousRoot: '/legacy/secret/project',
    messages: [
      { role: 'user', content: 'LEGACY_UNATTRIBUTED_SECRET' },
      { role: 'assistant', content: 'LEGACY_REPLY', status: 'done', sources: [] },
    ],
  });

  const sentBodies = [];
  let snapshot = null;
  const chat = createDesktopPetChat({
    storage: store,
    readContext: async () => ({ model: { providerId: 'provider-b', modelId: 'm1' } }),
    resolveProvider: async () => ({ id: 'provider-b', kind: 'openai-compatible', baseUrl: 'https://b.invalid/v1', models: [{ id: 'm1', name: 'B' }] }),
    createProvider: () => ({
      supportsTools: true,
      async complete({ body }) {
        sentBodies.push(structuredClone(body));
        return { message: { content: 'Fresh reply' } };
      },
    }),
    publish: (next) => { snapshot = structuredClone(next); },
  });

  snapshot = await chat.open();
  assert.ok(snapshot.messages.some((m) => m.content === 'LEGACY_UNATTRIBUTED_SECRET'), 'legacy message stays locally visible');
  assert.equal(chat.send('Hello new provider', 'en'), true);
  await waitUntil(() => !snapshot.busy, 'legacy isolation reply');
  assert.doesNotMatch(JSON.stringify(sentBodies), /LEGACY_UNATTRIBUTED_SECRET/);
  assert.doesNotMatch(JSON.stringify(sentBodies), /LEGACY_REPLY/);
  await chat.shutdown();
});
