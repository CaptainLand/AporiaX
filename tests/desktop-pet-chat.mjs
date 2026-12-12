import assert from "node:assert/strict";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { createDesktopPetChat } from "../electron/desktop-pet/chat.js";
import { normalizeProjectCatalog, searchPetProject, selectPetProject } from "../electron/desktop-pet/project-search.js";

const temp = await mkdtemp(join(tmpdir(), "aporiax-pet-search-"));
const root = join(temp, "Harbor");
const outside = join(temp, "Outside");
await Promise.all([mkdir(root), mkdir(outside)]);
await Promise.all([
  writeFile(join(root, "README.md"), "# 蓝海\n补货看板用于管理库存。"),
  writeFile(join(root, "project.json"), '{"apiKey":"fixture_sensitive_value","feature":"棚位"}\n'),
  writeFile(join(root, ".env"), "PET_PRIVATE_SCOPE_SENTINEL=fixture-value"),
  writeFile(join(outside, "outside.md"), "# PET_PRIVATE_SCOPE_SENTINEL"),
]);
await symlink(outside, join(root, "external"), process.platform === "win32" ? "junction" : "dir");
const listing = [{ path: root, name: "蓝海", aliases: ["补货系统"] }, { path: outside, name: "其他项目" }];
const catalog = normalizeProjectCatalog([...listing, { path: parse(root).root, name: "Drive root" }]);
assert.equal(catalog.length, 2);
assert.equal(selectPetProject(catalog, { userText: "蓝海项目的说明？" }).root, root);
assert.equal(selectPetProject(catalog, { project: "补货系统", userText: "配置在哪？" }).root, root);
assert.equal(selectPetProject(catalog, { userText: "项目配置在哪？" }), null);
const lookup = query => searchPetProject({ project: catalog[0], query, signal: AbortSignal.timeout(8000) });
assert.match(JSON.stringify(await lookup("补货看板")), /README\.md/);
assert.deepEqual((await lookup("PET_PRIVATE_SCOPE_SENTINEL")).sources, [], "dotfiles and links outside the workspace must not appear");
assert.doesNotMatch(JSON.stringify(await lookup("project.json")), /fixture_sensitive_value/);
assert.equal((await lookup("project.json")).sources[0].preview, "[redacted]");

const originalFetch = globalThis.fetch;
const wire = [], contextRequests = [], taskRequests = [], dialogueRequests = [];
const response = (delta, finish_reason = "stop") => new Response(
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\ndata: [DONE]\n\n`,
  { headers: { "Content-Type": "text/event-stream" } },
);
const textLookup = (name, args) => response({ content: `[[APORIAX_LOOKUP]]${JSON.stringify({ name, arguments: args })}[[/APORIAX_LOOKUP]]` });
let snapshot, toolSupport = true, contextWindow;
const chat = createDesktopPetChat({
  readContext: async ({ projects }) => {
    contextRequests.push(projects);
    return projects ? { projects: listing } : { model: { providerId: "fixture", modelId: "tiny" } };
  },
  resolveProvider: async id => ({
    id, kind: "openai-compatible", name: "Fixture", baseUrl: "https://fixture.invalid/v1",
    apiKey: "fixture-key", models: [{ id: "tiny", name: "Fixture", supportsTools: toolSupport, contextWindow }],
  }),
  readTaskContext: async ({ scope }) => {
    taskRequests.push(scope);
    return { active: [{ title: "库存改造", project: "蓝海", goal: "增加趋势视图", step: "核对报表", progress: "正在读文件" }],
      recent: [{ title: "历史任务", result: "已更新报表。" }] };
  },
  readDialogue: async ({ query }) => {
    dialogueRequests.push(query.action);
    if (query.action === "overview") return { status: "ok", items: [{ task_id: "task-bl", title: "蓝海任务" }] };
    if (query.action === "search") return { status: "ok", items: [{ task_id: "task-bl", title: "蓝海任务", project: "蓝海", offset: 7, snippet: "选用灰度开关" }] };
    return { status: "ok", task: { task_id: "task-bl", title: "蓝海任务", project: "蓝海" },
      items: [{ offset: query.offset, text: "原文：选用灰度开关，不维护两套表。" }] };
  },
  publish: value => { snapshot = structuredClone(value); },
});
const wait = async predicate => {
  for (let count = 0; count < 200 && !predicate(); count++) await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(predicate(), "response timed out");
};
try {
  globalThis.fetch = async (url, options) => {
    assert.equal(new URL(url).hostname, "fixture.invalid", "no real API should be used");
    const body = JSON.parse(options.body);
    wire.push(body);
    const last = body.messages.at(-1);
    const tool = (name, id, args) => response({ tool_calls: [{ index: 0, id, type: "function",
      function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
    if (last.role === "tool") {
      if (last.tool_call_id === "taskctx") {
        assert.match(last.content, /增加趋势视图/);
        return response({ content: "收到。" });
      }
      if (last.tool_call_id === "dialogue-overview") {
        assert.equal(JSON.parse(last.content).items[0].task_id, "task-bl");
        return tool("read_aporia_project_dialogue", "dialogue-search", { action: "search", task_id: "task-bl", query: "灰度" });
      }
      if (last.tool_call_id === "dialogue-search") {
        return tool("read_aporia_project_dialogue", "dialogue-read", { action: "read", task_id: "task-bl", offset: JSON.parse(last.content).items[0].offset });
      }
      if (last.tool_call_id === "dialogue-read") {
        assert.match(last.content, /原文：选用灰度开关/);
        return response({ content: "当时决定用灰度开关。" });
      }
      assert.match(last.content, /补货看板/);
      return response({ content: "已从项目 README 查到补货看板。" });
    }
    if (last.content.startsWith("AporiaX lookup result")) {
      assert.ok(!body.tools?.length);
      if (last.content.includes("已更新报表")) return response({ content: "刚才更新了报表。" });
      if (last.content.includes("原文：选用灰度开关")) return response({ content: "我查了原文，选择灰度开关。" });
      assert.match(last.content, /补货看板/);
      return response({ content: "兼容模式已读取项目说明。" });
    }
    if (last.content === "接着呢？") {
      assert.ok(body.tools.some(tool => tool.function.name === "read_aporia_task_context"));
      return response({ tool_calls: [{ index: 0, id: "taskctx", type: "function",
        function: { name: "read_aporia_task_context", arguments: '{"scope":"active"}' } }] }, "tool_calls");
    }
    if (last.content === "你看呢？") return textLookup("read_aporia_task_context", { scope: "recent" });
    if (last.content === "看看蓝海聊过哪些决定") {
      assert.equal(body.tools[0].function.name, "read_aporia_project_dialogue");
      assert.match(body.messages[0].content, /Project conversation is the first source/);
      // Even a provider using the legacy project-overview call gets the index, not README.
      return tool("search_aporia_projects", "dialogue-overview", { project: "蓝海" });
    }
    if (last.content === "读原文") return textLookup("read_aporia_project_dialogue", { action: "read", task_id: "task-bl", offset: 7 });
    if (last.content.includes("README.md") && body.tools?.length) {
      return response({ tool_calls: [{ index: 0, id: "lookup", type: "function",
        function: { name: "search_aporia_projects", arguments: '{"project":"蓝海","query":"README.md"}' } }] }, "tool_calls");
    }
    if (last.content.includes("README.md")) {
      assert.ok(!body.tools?.length);
      return textLookup("search_aporia_projects", { project: "蓝海", query: "README.md" });
    }
    return response({ content: "你好！" });
  };
  snapshot = await chat.open();
  assert.equal(chat.send("你好", "zh-CN"), true);
  await wait(() => !snapshot.busy);
  assert.equal(snapshot.messages.at(-1).status, "done");
  assert.deepEqual(contextRequests, [false]);
  assert.equal(wire.length, 1);
  chat.send("蓝海项目的 README.md 写了什么？", "zh-CN");
  await wait(() => !snapshot.busy);
  assert.equal(snapshot.messages.at(-1).status, "done");
  assert.deepEqual(contextRequests, [false, false, true]);
  assert.equal(wire.length, 3);
  assert.equal(snapshot.messages.at(-1).sources[0].path, "README.md");
  chat.reset();
  assert.deepEqual(snapshot.messages, []);
  toolSupport = false;
  chat.send("蓝海项目的 README.md 写了什么？", "zh-CN");
  await wait(() => !snapshot.busy);
  assert.equal(snapshot.messages.at(-1).status, "done");
  assert.equal(wire.length, 5);
  assert.equal(snapshot.messages.at(-1).sources[0].path, "README.md");
  assert.equal(wire[3].messages.some(message => message.content === "你好"), false);
  assert.equal(chat.send("你看呢？", "zh-CN"), true);
  await wait(() => !snapshot.busy);
  assert.equal(snapshot.messages.at(-1).content, "刚才更新了报表。");
  assert.deepEqual(taskRequests.splice(0), ["recent"], "A model without native tools must be able to request context without keyword gating");
  toolSupport = true;
  chat.reset();
  const longMessage = "第一轮的完整输入。".repeat(540);
  for (const text of [longMessage, ...Array.from({ length: 13 }, (_, i) => `普通聊天 ${i}`)]) {
    assert.equal(chat.send(text, "zh-CN"), true);
    await wait(() => !snapshot.busy);
    assert.equal(snapshot.messages.at(-1).status, "done");
  }
  assert.equal(snapshot.messages.length, 28);
  assert.equal(wire.at(-1).messages[1].content, longMessage, "The first long reply must still be sent after more than 12 messages");
  assert.deepEqual(taskRequests, [], "Casual conversation looked up task data");
  assert.match(wire.at(-1).messages[0].content, /^You are AporiaX, a friendly desktop companion/);
  assert.equal(chat.send("聊聊今天的晚饭", "zh-CN"), true);
  await wait(() => !snapshot.busy);
  assert.deepEqual(taskRequests, [], "No context should be read unless the model asks for it");
  assert.equal(chat.send("接着呢？", "zh-CN"), true);
  await wait(() => !snapshot.busy);
  assert.deepEqual(taskRequests, ["active"]);
  const count = wire.length;
  contextWindow = 4096;
  assert.equal(chat.send("再聊聊之前的话题", "zh-CN"), true);
  await wait(() => !snapshot.busy);
  assert.equal(snapshot.messages.at(-1).status, "done", "Long history trims outbound request only instead of failing");
  assert.equal(snapshot.messages[0].content, longMessage, "Local full transcript must be preserved verbatim");
  assert.equal(wire.length, count + 1);
  assert.equal(wire.at(-1).messages.some(m => m.content === longMessage), false, "Oversized old message trimmed outbound");
  const countBeforeOversized = wire.length;
  assert.equal(chat.send(longMessage, "zh-CN"), true);
  await wait(() => !snapshot.busy);
  assert.match(snapshot.messages.at(-1).notice, /超出当前模型的上下文容量/);
  assert.equal(wire.length, countBeforeOversized, "Single prompt exceeding model window still errors locally");
  assert.deepEqual(dialogueRequests, []);
  contextWindow = undefined;
  const beforeDialogue = contextRequests.length;
  chat.reset();
  chat.send("看看蓝海聊过哪些决定", "zh-CN");
  await wait(() => !snapshot.busy);
  assert.deepEqual(dialogueRequests, ["overview", "search", "read"]);
  assert.deepEqual(contextRequests.slice(beforeDialogue), [false], "Project dialogue must not look up workspace files");
  assert.equal(snapshot.messages.at(-1).content, "当时决定用灰度开关。");
  assert.deepEqual(snapshot.messages.at(-1).sources.map(source => [source.kind, source.path, source.line]), [["conversation", "蓝海任务", 8]]);
  toolSupport = false;
  chat.send("读原文", "zh-CN");
  await wait(() => !snapshot.busy);
  assert.equal(snapshot.messages.at(-1).content, "我查了原文，选择灰度开关。");
  console.log("Desktop pet chat: full transcript, on-demand task and project context, credential exclusions, and model-window handling passed.");
} finally {
  globalThis.fetch = originalFetch;
  await chat.shutdown();
}
