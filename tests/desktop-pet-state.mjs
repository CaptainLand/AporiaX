import assert from "node:assert/strict";
import { PET_DOCK_PULL, petAtSide, petDockFrame, petDockSide, petDragDelta,
  petMessage, petOutcome, petSnapshot, petTarget, placePet, placePetChat } from "../electron/desktop-pet/state.js";

const owner = "8";
const a = { runId: "run-a", taskId: "task-a", clientId: owner };
const b = { runId: "run-b", taskId: "task-b", clientId: owner, paused: true,
  clarifications: [{ id: "q1", status: "pending" }, { id: "q2", status: "answered" }] };
const ext = { runId: "external", taskId: "external-task", clientId: "external:cli" };
const lookup = id => ({ taskTitle: "Title for " + id, assistantId: "assistant-" + id });
const view = patch => petSnapshot({ owner, lookup, runs: [], approvals: [], outcomes: [], ...patch });
const answer = petTarget(a, lookup, "complete");
assert.equal(view().state, "idle");
assert.equal(view({ runs: [a, ext] }).state, "working");
assert.equal(view({ runs: [ext], approvals: [{ runId: ext.runId, approvalId: "x" }] }).state, "idle");
assert.equal(view({ runs: [{ ...b, clarifications: [] }] }).state, "rest");
const waiting = view({
  runs: [a, b, ext],
  approvals: [{ runId: a.runId, approvalId: "p1" }, { runId: ext.runId, approvalId: "p2" }],
  outcomes: [answer], celebration: a.runId,
});
assert.equal(waiting.state, "attention");
assert.equal(waiting.pending, 2);
assert.deepEqual(waiting.targets.map(item => [item.kind, item.taskId, item.approvalId || item.clarificationId || item.assistantId]), [
  ["approval", a.taskId, "p1"], ["clarification", b.taskId, "q1"], ["complete", a.taskId, "assistant-run-a"],
]);
assert.equal(view({ outcomes: [answer], celebration: a.runId }).state, "complete");
assert.equal(view({ outcomes: [answer] }).unread, 1);
assert.equal(view({ outcomes: [answer] }).state, "idle");
assert.equal(view({ outcomes: [answer], runs: [{ ...a, runId: "replacement" }] }).unread, 0);
assert.equal(view({ outcomes: [petTarget(b, lookup, "stopped")] }).state, "stopped");
assert.equal(petOutcome({ status: "blocked", content: "A reply", replyDelivered: true }), "partial");
assert.equal(petOutcome({ status: "failed", content: "Error only" }), "stopped");
assert.equal(petOutcome({ status: "completed" }), "complete");
assert.equal(petMessage("  hello\nworld  "), "hello\nworld");
assert.equal(petMessage("x".repeat(4001)).length, 4001);
assert.deepEqual(placePet({ x: -1920, y: 0, width: 1920, height: 1040 }, { width: 120, height: 118 }),
  { x: -136, y: 906, width: 120, height: 118 });
assert.deepEqual(placePet({ x: 0, y: 10, width: 400, height: 300 }, { x: -4, y: 520, width: 120, height: 118 }),
  { x: 0, y: 192, width: 120, height: 118 });
const leftScreen = { x: -1280, y: -80, width: 1280, height: 980 };
const compact = { x: -120, y: 320, width: 120, height: 118 };
const quick = placePetChat(leftScreen, compact);
assert.equal(quick.height, 54);
assert.ok(quick.x + quick.width < compact.x);
const independent = { x: -990, y: 60 };
assert.deepEqual(placePetChat(leftScreen, compact, { expanded: true, detachedAt: independent }),
  { ...independent, width: 320, height: 640 });
assert.deepEqual(placePetChat(leftScreen, compact, { detachedAt: { x: -1500, y: 60 } }),
  { x: -1280, y: 60, width: 320, height: 54 });
const fallback = placePetChat(leftScreen, compact, { expanded: true });
assert.ok(fallback.x + fallback.width < compact.x);
const portrait = { x: 100, y: -800, width: 340, height: 800 };
const bottom = { x: 220, y: -118, width: 120, height: 118 };
const above = placePetChat(portrait, bottom, { expanded: true });
assert.ok(above.y + above.height <= bottom.y);
assert.ok(above.y >= portrait.y);
assert.equal(petDockSide(leftScreen, compact), "right");
assert.equal(petDockSide(leftScreen, { ...compact, x: -1268 }), "left");
assert.equal(petDockSide(leftScreen, { ...compact, x: -1267 }), null);
assert.equal(petDockSide(leftScreen, { ...compact, x: -240 }), null);
assert.deepEqual(petDockFrame(leftScreen, compact, "right"), { x: -14, y: 351, width: 14, height: 56 });
assert.deepEqual(petDockFrame(leftScreen, compact, "left"), { x: -1280, y: 351, width: 14, height: 56 });
assert.equal(petAtSide(leftScreen, compact, "right", 24).x, -144);
assert.equal(petAtSide(leftScreen, compact, "left", 24).x, -1256);
assert.equal(petDragDelta("left", PET_DOCK_PULL), PET_DOCK_PULL);
assert.equal(petDragDelta("right", -PET_DOCK_PULL), PET_DOCK_PULL);
console.log("Desktop pet state, ownership, priority, retry, placement and edge docking passed.");
