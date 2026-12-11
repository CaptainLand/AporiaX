import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDesktopPetChat } from "../electron/desktop-pet/chat.js";
import { createDesktopPetChatStore } from "../electron/desktop-pet/chat-store.js";

const profile = await mkdtemp(join(tmpdir(), "aporiax-pet-chat-store-"));
const store = () => createDesktopPetChatStore(() => profile);
let snapshot;
let seenHistory;
let streamingStarted;
const launch = () => createDesktopPetChat({
  storage: store(),
  readContext: async () => ({ model: { providerId: "fixture", modelId: "mock" } }),
  resolveProvider: async id => ({ id, apiKey: "fake-key-not-in-chat", models: [{ id: "mock", name: "Fixture" }] }),
  createProvider: () => ({ async complete({ body, onStreamEvent, signal }) {
    seenHistory = body.messages;
    if (body.messages.at(-1).content === "请慢慢回答") {
      onStreamEvent({ type: "response.delta", delta: "已经收到的半段回复" });
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        streamingStarted();
      });
    }
    return { message: { content: "**已保存的答复**" } };
  } }),
  publish: next => { snapshot = next; },
});
const waitForReply = async () => {
  for (let n = 0; n < 100 && snapshot?.busy; n++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(snapshot?.busy, false);
};

let chat = launch();
assert.deepEqual((await chat.open()).messages, []);
assert.equal(chat.send("第一条消息", "zh-CN"), true);
await waitForReply();
chat.setDraft("重启后继续编辑");
await chat.shutdown();

chat = launch();
const reopened = await chat.open();
assert.equal(reopened.draft, "重启后继续编辑");
assert.deepEqual(reopened.messages.map(message => message.content), ["第一条消息", "**已保存的答复**"]);
assert.equal(chat.send("接着聊", "zh-CN"), true);
await waitForReply();
assert.deepEqual(seenHistory.slice(1).map(message => message.content), ["第一条消息", "**已保存的答复**", "接着聊"]);
const started = new Promise(resolve => { streamingStarted = resolve; });
assert.equal(chat.send("请慢慢回答", "zh-CN"), true);
await started;
await chat.shutdown();

chat = launch();
const restored = await chat.open();
assert.equal(restored.busy, false);
assert.equal(restored.draft, "");
assert.equal(restored.messages.at(-1).status, "interrupted");
assert.equal(restored.messages.at(-1).content, "已经收到的半段回复");
assert.doesNotMatch(await readFile(join(profile, "security", "desktop-pet-chat.json"), "utf8"), /fake-key-not-in-chat/);
chat.reset();
await chat.shutdown();
const cleared = await launch().open();
assert.deepEqual(cleared.messages, []);
assert.equal(cleared.draft, "");
console.log("Desktop pet chat storage: restart, draft, model history, interrupted reply, and clear passed.");
