import assert from "node:assert/strict";
import { createDesktopPetDialogueIndex } from "../src/state/desktop-pet-dialogue-index.js";
import { petChatTheme } from "../electron/desktop-pet/theme.js";
import { contrast } from "../shared/appearance.js";

const idx = createDesktopPetDialogueIndex();
const long = "字".repeat(7999) + "😀" + "结尾".repeat(4000);
const rows = [
  { role: "user", content: "邀请活动改成分批发放" },
  { role: "assistant", content: "最终决定使用灰度开关，而不是维护两套表。", reasoning: "INTERNAL_REASONING", status: "completed" },
  { role: "tool", content: "INTERNAL_TOOL" },
  { role: "user", content: "SENTINEL_DRAFT", queued: true },
  { role: "user", content: "INTERNAL_DELEGATION", aporiaSource: "delegation" },
  { role: "assistant", content: "password=fixture-private\n正文保留" },
  { role: "assistant", content: long },
];
const task = { id: "first", title: "活动调整", messages: rows };
const projects = [
  { id: "workspace:d:/private-example", path: "D:/private-example", name: "同名项目", tasks: [task] },
  { id: "workspace:e:/other", name: "同名项目", tasks: [{ id: "other", title: "另一项", messages: [{ role: "user", content: "完全不同的计划" }] }] },
];
const all = await idx.lookup(projects, { action: "overview" }, "first");
assert.equal(all.active_task.task_id, "first");
assert.equal(all.active_task.message_count, 4);
assert.doesNotMatch(JSON.stringify(all), /private-example|最终决定使用灰度开关/);
assert.equal((await idx.lookup(projects, { action: "overview", project: "同名项目" })).status, "ambiguous_project");
assert.equal((await idx.lookup(projects, { action: "overview", project: all.active_project.project_ref })).items[0].goal, rows[0].content);
const found = await idx.lookup(projects, { action: "search", query: "灰度 开关" });
assert.deepEqual(found.items.map(item => [item.task_id, item.offset]), [["first", 1]]);
assert.deepEqual((await idx.lookup(projects, { action: "search", project: "other", query: "灰度" })).items, []);
for (const term of ["INTERNAL_REASONING", "INTERNAL_TOOL", "INTERNAL_DELEGATION", "SENTINEL_DRAFT", "fixture-private"]) {
  assert.deepEqual((await idx.lookup(projects, { action: "search", query: term })).items, []);
}
const read = await idx.lookup(projects, { action: "read", task_id: "first", offset: found.items[0].offset });
assert.equal(read.items[0].text, rows[1].content);
assert.equal(read.items[1].text, "[redacted]\n正文保留");
assert.equal((await idx.lookup(projects, { action: "read", task_id: "../../other-file" })).status, "task_not_found");
let cursor = { offset: 3 }, full = "";
while (cursor) {
  const next = await idx.lookup(projects, { action: "read", task_id: "first", ...cursor });
  for (const message of next.items) full += message.text;
  cursor = next.next;
}
assert.equal(full, long, "Entire original text should be readable in successive pages");
const updated = [{ ...projects[0], tasks: [{ ...task, messages: [...rows, { role: "user", content: "更新后的上线时间" }] }] }];
assert.deepEqual((await idx.lookup(updated, { action: "search", query: "更新后的上线时间" })).items.map(item => item.offset), [4]);
assert.equal((await idx.lookup(updated, { action: "read", task_id: "other" })).status, "task_not_found");
const many = [{ name: "分页", tasks: [{ id: "many", messages: Array.from({ length: 20 }, () => ({ role: "user", content: "共同关键字" })) }] }];
const first = await idx.lookup(many, { action: "search", query: "关键字" });
const second = await idx.lookup(many, { action: "search", query: "关键字", offset: first.next_offset });
assert.equal(first.items.length + second.items.length, 20);
assert.equal(second.next_offset, null);

const custom = petChatTheme({ base: "light", colors: { accent: "#376243", background: "#f1f5ec", panel: "#e2ebd9", text: "#18261b" } });
assert.deepEqual([custom.scheme, custom.bg, custom.action, custom.text], ["light", "#f1f5ec", "#376243", "#18261b"]);
assert.equal(petChatTheme("dark").bg, "#0f1114");
assert.ok(contrast(custom.action, custom["action-text"]) >= 4.5);
console.log("Desktop pet dialogue: read-only project/task index, search and pagination, Unicode, live refresh, safe text projection, and theme palette passed.");
