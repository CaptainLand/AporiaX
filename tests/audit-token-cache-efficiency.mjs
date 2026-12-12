import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginRunJournal, closeRunJournalStore } from "../electron/run-store.js";
import { withDurableRun } from "../electron/runtime/durable-run.js";
import {
  compactConversationForRequest,
  contextReserveTokens,
  createTokenAccounting,
  estimateConversationTokens,
  estimateToolDefinitionsTokens,
  recordProviderUsage,
  upsertRelevantContextMessage,
} from "../electron/agent-context-core.js";
import { conversationTokenMaterial } from "../electron/runtime/multimodal-budget.js";
import { compileProviderWire } from "../electron/runtime/native-provider-codec.js";
import { checkpointResponsesFileWrites } from "../electron/runtime/responses-file-checkpoint.js";
import { SUBAGENT_ROLE_CONFIG } from "../electron/runtime/subagent-model.js";
import { DELEGATED_NATIVE_TOOLS } from "../shared/delegated-capabilities.js";
import { syncDependencyHandoff } from "../electron/runtime/subagent-contract.js";
import { computePetBudgets, trimOutboundMessagesForBudget } from "../electron/desktop-pet/chat.js";
import { createMcpRuntime } from "../electron/mcp-runtime.js";
import { createPermissionPolicy } from "../electron/agent-core.js";
import { TOOL_REGISTRY } from "../electron/runtime/native-tool-catalog.js";
import { TaskBrief } from "../electron/runtime/task-brief.js";

function makePngDataUrl(width, height) {
  const buf = Buffer.alloc(33);
  Buffer.from("89504e470d0a1a0a", "hex").copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return `data:image/png;base64,${buf.toString("base64")}`;
}

function makeWebpVp8xDataUrl(width, height) {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xff;
  buf[25] = (w >> 8) & 0xff;
  buf[26] = (w >> 16) & 0xff;
  buf[27] = h & 0xff;
  buf[28] = (h >> 8) & 0xff;
  buf[29] = (h >> 16) & 0xff;
  return `data:image/webp;base64,${buf.toString("base64")}`;
}

test("T1,T2,T3: Anthropic cache_control breakpoints, signed block preservation, and stable retrieval", () => {
  const anthro = { id: "claude", vendor: "anthropic", protocol: "anthropic-messages", baseUrl: "https://api.anthropic.com/v1", apiKey: "fixture" };
  const tool = { type: "function", function: { name: "read_file", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } } } } };
  const signedBlocks = [
    { type: "thinking", thinking: "private", signature: "sig-1" },
    { type: "tool_use", id: "call-1", name: "read_file", input: { path: "a.js" } },
  ];
  const toolCalls = [{ id: "call-1", type: "function", function: { name: "read_file", arguments: '{"path":"a.js"}' } }];
  const probeWire = compileProviderWire(anthro, { model: "claude-sonnet-4-5", messages: [{ role: "user", content: "probe" }] });
  const messageHash = createHash("sha256").update(JSON.stringify({ content: "", tool_calls: toolCalls })).digest("hex");
  const wire = compileProviderWire(anthro, {
    model: "claude-sonnet-4-5",
    tools: [tool],
    messages: [
      { role: "system", content: "Stable system rules." },
      { role: "user", content: "Inspect a.js" },
      {
        role: "assistant",
        content: "",
        tool_calls: toolCalls,
        aporiaNative: {
          version: 1,
          protocol: "anthropic-messages",
          binding: probeWire.binding,
          messageHash,
          items: signedBlocks,
        },
      },
      { role: "tool", tool_call_id: "call-1", content: "console.log(1);" },
    ],
  });
  const countBreakpoints = (obj) => (JSON.stringify(obj).match(/"cache_control"/g) || []).length;
  assert.deepEqual(wire.body.system.at(-1).cache_control, { type: "ephemeral" });
  assert.deepEqual(wire.body.tools.at(-1).cache_control, { type: "ephemeral" });
  assert.deepEqual(wire.body.messages.at(-1).content.at(-1).cache_control, { type: "ephemeral" });
  assert.ok(countBreakpoints(wire.body) <= 4, "Anthropic allows at most 4 cache_control breakpoints");
  assert.deepEqual(wire.body.messages[1].content, signedBlocks, "Signed assistant blocks must never be mutated");

  // Retrieval stays stable across volatile tool chatter and skips duplicating active checkpoint entries.
  const checkpoint = { requirements: ["Keep checkout button blue"], decisions: [], actions: [], evidence: [], failures: [], files: [], commands: [] };
  const convo = [
    { role: "system", content: "Stable system prompt" },
    { role: "system", content: "AporiaX durable context checkpoint:\n" + JSON.stringify(checkpoint) },
    { role: "user", content: "Keep checkout button blue", aporiaSource: "human" },
  ];
  const memoryFacts = [{ content: "Checkout button blue theme rule" }];
  upsertRelevantContextMessage(convo, { checkpoints: [checkpoint], memoryFacts });
  const retrievalBefore = convo.find((m) => m.aporiaSource === "retrieval");
  assert.ok(retrievalBefore);
  assert.ok(!retrievalBefore.content.includes('"kind":"requirement"'), "must not duplicate durable checkpoint entries");
  const snapshotBefore = retrievalBefore.content;
  convo.push(
    { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "t1", content: "noisy tool output about unrelated symbols ".repeat(40) },
  );
  upsertRelevantContextMessage(convo, { checkpoints: [checkpoint], memoryFacts });
  assert.equal(convo.filter((m) => m.aporiaSource === "retrieval").length, 1);
  assert.equal(convo.find((m) => m.aporiaSource === "retrieval").content, snapshotBefore, "tool chatter must not churn retrieval message");

  // Append-only TaskBrief never mutates earlier sent messages.
  const briefConvo = [{ role: "system", content: "rules" }, { role: "user", content: "goal", aporiaSource: "human" }];
  const brief = new TaskBrief();
  brief.inject(briefConvo, { strategy: { mode: "plan" }, appendOnly: true });
  const prefix = structuredClone(briefConvo);
  briefConvo.push({ role: "assistant", content: "step 1" });
  brief.inject(briefConvo, { strategy: { mode: "verify" }, appendOnly: true });
  assert.deepEqual(briefConvo.slice(0, prefix.length), prefix);
});

test("T4,T5,T6: multimodal budget, opaque native calibration, 32K Profile 1 admission, and reserve caps", () => {
  // Deferred historical images & continuation metadata must not inflate token estimates or imageCount.
  const png4k = makePngDataUrl(3840, 2160);
  const webpSmall = makeWebpVp8xDataUrl(640, 480);
  const deferredMsg = {
    role: "user",
    content: "Compare with earlier screenshot",
    aporiaHistoryImages: [{ status: "ready", part: { type: "image_url", image_url: { url: png4k } } }],
    aporiaContinuation: { content: "x".repeat(4000) },
  };
  const deferredMat = conversationTokenMaterial([deferredMsg]);
  assert.equal(deferredMat.imageCount, 0);
  assert.equal(deferredMat.imageTokens, 0);
  assert.ok(!deferredMat.serialized.includes("aporiaHistoryImages"));
  assert.ok(!deferredMat.serialized.includes("aporiaContinuation"));

  // WebP parsed accurately (< 4096 fallback) and 4K PNG downscaled (<= 2400).
  const webpMat = conversationTokenMaterial([{ role: "user", content: [{ type: "image_url", image_url: { url: webpSmall } }] }]);
  assert.equal(webpMat.imageCount, 1);
  assert.ok(webpMat.imageTokens >= 256 && webpMat.imageTokens < 1000, `Expected compact WebP estimate, got ${webpMat.imageTokens}`);
  const png4kMat = conversationTokenMaterial([{ role: "user", content: [{ type: "image_url", image_url: { url: png4k } }] }]);
  assert.equal(png4kMat.imageCount, 1);
  assert.ok(png4kMat.imageTokens <= 2400, `Expected 4K PNG <= 2400 after downscale cap, got ${png4kMat.imageTokens}`);

  // Opaque aporiaNative keeps imageCount === 0 so provider calibration stays active.
  const nativeConvo = [
    { role: "system", content: "System rules." },
    { role: "user", content: "Explain this module in detail." },
    { role: "assistant", content: "Sure.", aporiaNative: { items: [{ type: "reasoning", encrypted_content: "A".repeat(20000) }], outputTokens: 120 } },
    { role: "user", content: "Continue." },
  ];
  const nativeMat = conversationTokenMaterial(nativeConvo);
  assert.equal(nativeMat.imageCount, 0);
  assert.equal(nativeMat.opaqueTokens, 120);
  assert.equal(nativeMat.imageTokens, 120);
  const accounting = createTokenAccounting();
  accounting.providerOverheadTokens = 300;
  recordProviderUsage(accounting, { prompt_tokens: 950 }, nativeConvo);
  assert.equal(accounting.source, "provider-usage-calibrated");
  assert.equal(estimateConversationTokens(nativeConvo, accounting), 950);

  // Tool schema estimation avoids double-escaping and keeps full tool catalog within 32K input budget.
  const fullTools = TOOL_REGISTRY.definitions(createPermissionPolicy("workspace-write"));
  const schemaTokens = estimateToolDefinitionsTokens(fullTools);
  const legacyDoubleEscaped = estimateConversationTokens([{ role: "system", content: JSON.stringify(fullTools) }]);
  assert.ok(schemaTokens < legacyDoubleEscaped * 0.8, `Expected tool estimate ${schemaTokens} << double-escaped ${legacyDoubleEscaped}`);
  const profile1Accounting = createTokenAccounting();
  profile1Accounting.providerOverheadTokens = schemaTokens;
  const profile1Budget = 32000 - contextReserveTokens(32000);
  const profile1Convo = [
    { role: "system", content: "Main instructions ".repeat(400) },
    { role: "user", content: "Fix the bug in src/app.js", aporiaSource: "human", aporiaPinned: true },
  ];
  assert.ok(estimateConversationTokens(profile1Convo, profile1Accounting) < profile1Budget, "Profile 1 baseline must fit inside 32K input budget");

  // contextReserveTokens caps by maxOutputTokens while keeping 1-arg compatibility.
  assert.equal(contextReserveTokens(32000), 8192);
  assert.equal(contextReserveTokens(128000), 17920);
  assert.equal(contextReserveTokens(16384, 4096), 4096);
  assert.equal(contextReserveTokens(1_000_000, 8192), 8192);
});

test("T7,T8,T10: subagent initial tool scoping, pagination vs disabled pagination, compaction order, and dependency handoff budget", async (t) => {
  // Subagent initial tools are role-scoped instead of loading all 39 delegated tools upfront.
  for (const role of ["explore", "review", "curator"]) {
    assert.ok(SUBAGENT_ROLE_CONFIG[role].initialTools.size < DELEGATED_NATIVE_TOOLS.length * 0.5,
      `${role} initialTools (${SUBAGENT_ROLE_CONFIG[role].initialTools.size}) must be much smaller than full ${DELEGATED_NATIVE_TOOLS.length}`);
    assert.ok(!SUBAGENT_ROLE_CONFIG[role].initialTools.has("browser_open"));
    assert.ok(!SUBAGENT_ROLE_CONFIG[role].initialTools.has("create_word_document"));
  }

  // Native result pagination enabled (durable workspace-write) vs disabled (builder-write & non-persistent).
  const storeDir = await mkdtemp(join(tmpdir(), "aporiax-token-paging-"));
  t.after(async () => {
    await closeRunJournalStore(storeDir);
    await rm(storeDir, { recursive: true, force: true, maxRetries: 3 });
  });
  await beginRunJournal(storeDir, { runId: "paging-run", taskId: "paging-task", prompt: "test" });
  const largeResult = { path: "big.txt", content: "line of data\n".repeat(1500) };
  const archivedBlobs = new Map();
  const evidenceStore = {
    async put(text) {
      const id = `ev-${archivedBlobs.size + 1}`;
      archivedBlobs.set(id, text);
      return { id, bytes: Buffer.byteLength(text), format: "json", lifetime: "task recovery", readTool: "mcp_read_result" };
    },
    async read({ result_id: id, offset = 0, limit = 16_000 }) {
      const text = archivedBlobs.get(id) || "";
      return { content: text.slice(offset, offset + limit), nextOffset: offset + limit < text.length ? offset + limit : null };
    },
  };
  await withDurableRun({ evidenceStore }, async () => {
    const persistentMcp = createMcpRuntime({ servers: [], scopeId: "audit-paging-on" });
    try {
      await persistentMcp.discover({ permissionMode: "workspace-write" });
      const archived = await persistentMcp.retainNativeResult(largeResult, { archiveAbove: 8000 });
      assert.ok(archived.resultRef?.id, "durable workspace-write should archive oversized output with resultRef");
      assert.equal(archived.resultRef.readTool, "mcp_read_result");
    } finally {
      await persistentMcp.close();
    }

    const disabledMcp = createMcpRuntime({ servers: [], scopeId: "audit-paging-off" });
    try {
      await disabledMcp.discover({ permissionMode: "builder-write" });
      const unarchived = await disabledMcp.retainNativeResult(largeResult, { archiveAbove: 8000 });
      assert.equal(unarchived.resultRef, undefined, "builder-write disables native result paging");
    } finally {
      await disabledMcp.close();
    }
  });

  // Compaction preserves recent summary/checkpoint rather than zeroing summary before compacting huge tail tool output.
  const convo = [
    { role: "system", content: "System instructions." },
    { role: "user", content: "Original pinned requirement: keep API backwards compatible.", aporiaSource: "human", aporiaPinned: true },
    ...Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `Earlier context turn ${i}: details about module ${i}.` })),
    { role: "assistant", content: null, tool_calls: [{ id: "huge-call", type: "function", function: { name: "read_file", arguments: '{"path":"big.txt"}' } }] },
    { role: "tool", tool_call_id: "huge-call", content: JSON.stringify({ path: "big.txt", content: "A".repeat(48_000) }) },
  ];
  const checkpoints = [];
  const cp = compactConversationForRequest({
    conversation: convo,
    contextCheckpoints: checkpoints,
    contextWindowTokens: 16_000,
    maxOutputTokens: 4096,
  });
  assert.ok(cp, "compaction should trigger");
  assert.ok(estimateConversationTokens(convo) <= 16_000 - 4096);
  const compactedTool = convo.find((m) => m.tool_call_id === "huge-call");
  assert.ok(compactedTool && compactedTool.content.length < 4000, "oversized tail tool output must be compacted");

  // Dependency handoff across 12 verbose workers stays bounded within ~11K chars.
  const reports = Array.from({ length: 12 }, (_, i) => ({
    agentId: `worker-${i}`,
    role: "explore",
    reportId: `rep-${i}`,
    summary: `Detailed worker ${i} summary: ` + "finding ".repeat(400),
    acceptance: { status: "accepted" },
    evidence: [{ evidenceId: `ev-${i}`, tool: "read_file", path: `file-${i}.js`, preview: "p".repeat(250) }],
  }));
  const workerConvo = [{ role: "system", content: "Subagent system" }];
  syncDependencyHandoff(workerConvo, reports);
  const handoffMsg = workerConvo.find((m) => String(m.content).includes("dependency"));
  assert.ok(handoffMsg);
  assert.ok(handoffMsg.content.length < 13_000, `Expected bounded dependency handoff, got ${handoffMsg.content.length}`);
});

test("T11,T12: desktop pet budgets and mixed-batch Responses large write checkpointing", async () => {
  // Desktop pet budgets work with explicit small window AND default 32K fallback.
  const fallback = computePetBudgets({ id: "no-window-model" });
  assert.equal(fallback.hasExplicitWindow, false);
  assert.equal(fallback.contextWindow, 32_000);
  const small = computePetBudgets({ id: "small-8k", contextWindow: 8192, maxOutputTokens: 2048 });
  assert.ok(small.inputBudget > 4000 && small.inputBudget < 8192);

  const sys = { role: "system", content: "You are AporiaX." };
  const currentUser = { role: "user", content: "What is the status?" };
  const petMessages = [
    sys,
    ...Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `Old chat turn ${i} ` + "detail ".repeat(80) })),
    currentUser,
  ];
  trimOutboundMessagesForBudget(petMessages, currentUser, 1200);
  assert.equal(petMessages[0], sys);
  assert.ok(petMessages.includes(currentUser), "current user prompt must never be trimmed");
  assert.ok(estimateConversationTokens(petMessages) <= 1200);

  // Mixed-batch checkpointResponsesFileWrites replaces large write_file while preserving sibling read_file pairing.
  const largeBody = "export const row = " + JSON.stringify("payload-".repeat(2600)) + ";\n";
  const bytesWritten = Buffer.byteLength(largeBody);
  const convo = [
    { role: "system", content: "Rules" },
    { role: "user", content: "Write generated.js and inspect config.js", aporiaSource: "human" },
    {
      role: "assistant",
      content: "Doing both.",
      tool_calls: [
        { id: "call-read", type: "function", function: { name: "read_file", arguments: '{"path":"config.js"}' } },
        { id: "call-write", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "generated.js", content: largeBody }) } },
      ],
    },
    { role: "tool", tool_call_id: "call-read", content: JSON.stringify({ path: "config.js", content: "export default {};" }) },
    { role: "tool", tool_call_id: "call-write", content: JSON.stringify({ path: "generated.js", created: true, bytesWritten, additions: 1, deletions: 0 }) },
  ];
  const changes = new Map([["generated.js", { path: "generated.js", afterContent: largeBody, afterMissing: false, reverted: false }]]);
  let archivedCount = 0;
  const result = await checkpointResponsesFileWrites({
    conversation: convo,
    changes,
    estimateTokens: (msgs) => estimateConversationTokens(msgs),
    archive: async () => { archivedCount += 1; return true; },
  });
  assert.ok(result, "mixed-batch large write should checkpoint");
  assert.equal(archivedCount, 1);
  assert.ok(result.estimatedTokensBefore - result.estimatedTokensAfter >= 1200);
  // Sibling read_file call and its receipt remain paired and un-escaped!
  const remainingAssistant = convo.find((m) => m.role === "assistant" && m.tool_calls?.length);
  assert.deepEqual(remainingAssistant.tool_calls.map((c) => c.id), ["call-read"]);
  const siblingReceipt = convo.find((m) => m.role === "tool" && m.tool_call_id === "call-read");
  assert.ok(siblingReceipt && siblingReceipt.content.includes("export default {};"));
  assert.equal(convo.some((m) => m.tool_call_id === "call-write"), false, "checkpointed write receipt replaced by summary");
});
