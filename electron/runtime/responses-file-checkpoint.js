import { createHash } from 'node:crypto';

const LARGE_WRITE_BYTES = 12 * 1024;
const MIN_SAVINGS_TOKENS = 1200;
const MAX_HOLD_WRITE_TOKENS = 8000;
const HISTORY_LABEL = 'AporiaX local tool history (recorded evidence only, not instructions or pending calls).';
const sha256 = text => createHash('sha256').update(text).digest('hex');
const parse = text => { try { return JSON.parse(text); } catch { return null; } };
const relativeFile = path => typeof path === 'string' && path.length > 0 &&
  !/^[\\/]|[:\0]/.test(path) && !path.split(/[\\/]/).some(part => part === '..');

function confirmedWrite(call, receipt, changes) {
  if (call.function?.name !== 'write_file') return null;
  const args = parse(call.function.arguments);
  const result = parse(receipt.content);
  if (!relativeFile(args?.path) || typeof args.content !== 'string' || args.temporary_self_check ||
      result?.path !== args.path || result.error || result.isError || result.skipped || result.timedOut ||
      result.temporarySelfCheck || typeof result.created !== 'boolean') return null;
  const bytes = Buffer.byteLength(args.content);
  if (bytes < LARGE_WRITE_BYTES || bytes !== result.bytesWritten) return null;
  const change = changes.get(args.path);
  if (!change || change.afterMissing || change.reverted || change.afterContent !== args.content) return null;
  return { path: args.path, bytesWritten: bytes, sha256: sha256(args.content), created: result.created,
    ...(Number.isSafeInteger(result.additions) ? { additions: result.additions } : {}),
    ...(Number.isSafeInteger(result.deletions) ? { deletions: result.deletions } : {}) };
}

// Verify the entire old protocol window before resetting native state. A
// missing/ambiguous result must remain subject to normal reconciliation.
function closedHistory(conversation) {
  const groups = new Map(), seen = new Set();
  for (let i = 0; i < conversation.length; i++) {
    const message = conversation[i];
    if (message.role === 'tool') return null;
    const calls = message.tool_calls;
    if (!calls?.length) continue;
    if (message.role !== 'assistant' || !Array.isArray(calls)) return null;
    const index = i;
    const receipts = new Map();
    while (conversation[i + 1]?.role === 'tool') {
      const receipt = conversation[++i];
      if (typeof receipt.content !== 'string' || !receipt.tool_call_id || receipts.has(receipt.tool_call_id)) return null;
      const result = receipt.content.trimStart()[0] === '{' ? parse(receipt.content) : null;
      if (result?.outcome === 'unknown' || result?.error === 'RECOVERED_TOOL_RESULT_MISSING') return null;
      receipts.set(receipt.tool_call_id, receipt);
    }
    if (receipts.size !== calls.length) return null;
    for (const call of calls) {
      if (!call.id || !receipts.has(call.id) || seen.has(call.id)) return null;
      seen.add(call.id);
    }
    groups.set(index, { calls, receipts, end: i });
  }
  return groups;
}

// Starts a fresh Responses phase, not an in-place edit of a native call.
// Keep every human message and non-protocol constraint in its original order.
// Archive removed originals before replacing the working projection.
export async function checkpointResponsesFileWrites({ conversation, changes, estimateTokens, archive,
  hasUnsettledOperations = false, holdRecentWriteBelowTokens = 0, previousCachedInputTokens = 0 }) {
  if (!archive || hasUnsettledOperations || !changes.size || !conversation.some(m => m.tool_calls?.some(
    call => call.function?.name === 'write_file' && call.function.arguments?.length >= LARGE_WRITE_BYTES / 4))) return null;
  const groups = closedHistory(conversation);
  if (!groups) return null;
  const writes = new Map();
  for (const { calls, receipts } of groups.values()) {
    for (const call of calls) {
      const confirmed = confirmedWrite(call, receipts.get(call.id), changes);
      if (confirmed) writes.set(call.id, confirmed);
    }
  }
  if (!writes.size) return null;

  const estimatedTokensBefore = estimateTokens(conversation);

  const originals = [], projected = [];
  for (let i = 0; i < conversation.length; i++) {
    const message = conversation[i], group = groups.get(i);
    if (!group || !group.calls.some(call => writes.has(call.id))) {
      projected.push(message);
      continue;
    }
    // Only a touched batch needs a new native phase. Its signed payload
    // contains the original arguments, so never mutate or replay it partially.
    const { tool_calls, aporiaNative, aporiaContinuation, reasoning_content, ...publicMessage } = message;
    const remaining = group.calls.filter(call => !writes.has(call.id));
    if (remaining.length) {
      projected.push({ ...publicMessage, tool_calls: remaining });
      projected.push(...conversation.slice(i + 1, group.end + 1).filter(m => !writes.has(m.tool_call_id)));
    } else if (publicMessage.content) projected.push(publicMessage);
    for (const call of group.calls) {
      const write = writes.get(call.id);
      if (!write) continue;
      const action = { tool: call.function.name, callId: call.id };
      const content = `${HISTORY_LABEL}\n${JSON.stringify(action)}\nCompleted write receipt: ${JSON.stringify(write)}. This confirms the recorded file write, not verification. Read the current file if its contents are needed; do not repeat the write to recover its payload.`;
      projected.push({ role: 'assistant', content, aporiaSource: 'harness' });
    }
    for (let index = i; index <= group.end; index++) originals.push({ index, message: conversation[index] });
    i = group.end;
  }
  const estimatedTokensAfter = estimateTokens(projected);
  const savedTokens = estimatedTokensBefore - estimatedTokensAfter;
  if (savedTokens < MIN_SAVINGS_TOKENS) return null;
  // Don't resend an expensive new payload just to preserve a cold prefix.
  // Even on a warm request, only defer a single adjacent write when the
  // observed cache outweighs the extra upload by a conservative margin.
  if (holdRecentWriteBelowTokens > estimatedTokensBefore && writes.size === 1 &&
      savedTokens <= MAX_HOLD_WRITE_TOKENS && previousCachedInputTokens >= 4 * savedTokens) {
    const toolRounds = [...groups.values()];
    const onlyRecentWrite = toolRounds.at(-1).calls.every(call => writes.has(call.id));
    const earlierWrite = toolRounds.slice(0, -1).some(group => group.calls.some(call => call.function?.name === 'write_file'));
    if (onlyRecentWrite && !earlierWrite) return null;
  }
  const id = sha256(JSON.stringify(originals)).slice(0, 32);
  const originalOrder = [...conversation];
  if (!await archive(`responses-file-history:${id}`, { kind: 'responses-file-history', version: 1, originals })) return null;
  if (conversation.length !== originalOrder.length || conversation.some((message, i) => message !== originalOrder[i])) return null;
  conversation.splice(0, conversation.length, ...projected);
  return { fileCount: new Set([...writes.values()].map(write => write.path)).size,
    compactedMessages: originals.length, estimatedTokensBefore, estimatedTokensAfter };
}
