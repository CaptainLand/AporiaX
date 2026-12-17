import { compactConversationForRequest, estimateConversationTokens } from "../agent-context.js";
import { harnessFeedback } from "./task-conversation.js";
import { providerErrorCategory } from "./provider-errors.js";
import { conversationTokenMaterial } from "./multimodal-budget.js";
import { runtimeRunControl, saveRuntimeCheckpoint, saveRuntimeContext, runtimeRecoveryContext } from "./durable-run.js";
import { isTemporaryNetworkError } from "./run-control.js";
import { createLoopRequestIdentity, createRepairRequestIdentity, withLoopRequestIdentity, rememberCloudQuotaPause, rememberLoopUsageAccounted, rememberModelResponseRecovery, rotateCloudRequest, rememberSuccessfulLoopRequest } from "./cloud-request-identity.js";
import { waitForModelRecovery } from './model-response-recovery.js';
import { createHash } from 'node:crypto';

// Recover inference, never tool execution. A bounded repair must change the
// request. Do not replay an already-executed/uncertain external operation.
export async function completeLoopRequest({ conversation, contextCheckpoints, accounting,
  contextWindowTokens, getBody, complete, persist = async () => {}, onEvent = () => {},
  onFailedUsage = () => {}, shouldYield = () => false, signal, plan = null, scopeId = "main", summarizeContext = null }) {
  const control = runtimeRunControl();
  let requestIdentity = createLoopRequestIdentity(scopeId);
  let compactions = requestIdentity.identity.compactions || 0, corrections = requestIdentity.identity.repairCount || 0;
  let repairMaxTokens = requestIdentity.identity.repairMaxTokens || null;
  const repairState = { outputStalls: 0, protocolStalls: 0, lastOutput: '', protocolBytes: 0, ...(requestIdentity.identity.repairState || {}) };
  const requestBody = (messages) => {
    const body = getBody(messages);
    if (!repairMaxTokens) return body;
    if (body.max_completion_tokens !== undefined) return { ...body, max_completion_tokens: repairMaxTokens };
    if (body.max_output_tokens !== undefined) return { ...body, max_output_tokens: repairMaxTokens };
    return { ...body, max_tokens: repairMaxTokens };
  };
  const savedContinuation = runtimeRecoveryContext(`loop-continuation:${scopeId}`);
  const partialAnswers = savedContinuation?.continuationId && savedContinuation.continuationId === requestIdentity.identity.continuationId
    ? [...savedContinuation.parts]
    : conversation.filter(message => message.aporiaOutputContinuation === requestIdentity.identity.continuationId &&
      requestIdentity.identity.continuationId && message.role === 'assistant' && typeof message.content === 'string').map(message => message.content);
  const waitForQuota = async (quota) => {
    // Commit history and the pause intent before waiting. A process restart
    // restores the same gate; it does not silently start another paid call.
    await persist();
    await rememberCloudQuotaPause(requestIdentity, quota);
    const reason = quota.temporary ? quota.reason === "daily-budget" ? "provider-budget-wait" : "quota-wait" : quota.reason === "daily-budget" ? "daily-budget" : "quota";
    control.pause(reason);
    await control.flush();
    onEvent({ type: "response.quota.paused", reason, temporary: quota.temporary });
    const timer = quota.temporary ? setTimeout(() => control.resume(reason), 30_000) : null;
    try { await control.waitIfPaused(signal); }
    finally { if (timer) clearTimeout(timer); }
    await rememberCloudQuotaPause(requestIdentity, null);
    onEvent({ type: "response.reset", phase: "quota-resume" });
  };
  if (control && requestIdentity.identity.quotaPause) await waitForQuota(requestIdentity.identity.quotaPause);
  while (true) {
    signal?.throwIfAborted();
    await control?.waitIfPaused(signal);
    if (shouldYield()) return { interrupted: true, message: { content: "" }, usage: null, requestConversation: [...conversation] };
    const requestConversation = [...conversation];
    try {
      const result = await withLoopRequestIdentity(requestIdentity, () => control
        ? control.runRequest((requestSignal) => complete(requestBody(requestConversation), requestSignal), signal)
        : complete(requestBody(requestConversation), signal));
      control?.networkSucceeded();
      // Account settled usage before any post-response pause or quota wait so
      // interrupting or switching models during the pause never drops tokens.
      const settledUsage = result.attemptUsage || result.usage;
      let usageAccounted = Boolean(requestIdentity.identity.usageAccounted);
      const willWaitAfterResponse = Boolean(
        (control && result.cloudQuota?.afterResponse && !requestIdentity.identity.quotaResponseAcknowledged) ||
        control?.paused,
      );
      if (willWaitAfterResponse && settledUsage && !usageAccounted) {
        await onFailedUsage(settledUsage);
        await rememberLoopUsageAccounted(requestIdentity);
        usageAccounted = true;
      }
      // The completed response is already durable. Pause before returning any
      // tools to execution; resuming consumes that response, never regenerates it.
      if (control && result.cloudQuota?.afterResponse && !requestIdentity.identity.quotaResponseAcknowledged)
        await waitForQuota(result.cloudQuota);
      await control?.waitIfPaused(signal);
      if (shouldYield()) return { ...result, usageAccounted, interrupted: true, requestConversation, partialAnswers };
      await rememberSuccessfulLoopRequest(requestIdentity);
      return { ...result, usageAccounted, requestConversation, partialAnswers,
        // Completed text-only continuation includes the preserved prefix. Tool
        // continuations keep normal protocol messages; they are not concatenated.
        message: partialAnswers.length && !result.interrupted && !result.message?.tool_calls?.length
          ? { ...result.message, aporiaNative: undefined, aporiaContinuation: result.message, content: [...partialAnswers, result.message?.content || ""].join("\n") }
          : result.message };
    } catch (error) {
      if (!requestIdentity.result && (error?.attemptUsage || error?.usage)) await onFailedUsage(error.attemptUsage || error.usage);
      if (signal?.aborted) throw error;
      if (error.code === 'MODEL_RESPONSE_SAFE_RETRY' && error.safeToRepair === true) {
        const responseId = requestIdentity.identity.modelResponseRecovery?.responseId;
        await rotateCloudRequest(requestIdentity.identity, error.cloudRequestId, requestIdentity);
        // The receipt ended the old request, not proof of new model data.
        onEvent({ type: 'response.reset', phase: 'model-response-safe-retry', responseId });
        continue;
      }
      if (error.code === 'CLOUD_REQUEST_RECONCILIATION_REQUIRED' && requestIdentity.identity.modelResponseRecovery?.attempt > 0)
        error.modelResponseRecovery = requestIdentity.identity.modelResponseRecovery;
      if (control && error.modelResponseRecovery) {
        await persist();
        const recovered = await waitForModelRecovery({ error, control, signal, scopeId,
          onState: async state => {
            state = { ...state, receivedModelData: error.modelResponseRecovery.receivedModelData === true || Boolean(error.partialMessage?.content) || Boolean(error.partialToolCalls) };
            await rememberModelResponseRecovery(requestIdentity, state);
            await saveRuntimeCheckpoint({ scopeId: 'incomplete-response:' + scopeId, phase: 'model-response-recovery',
              incomplete: true, content: error.partialMessage?.content || '', recovery: state, toolCallsExecuted: false });
            onEvent({ type: 'response.recovery.status', ...state });
          },
        });
        await rotateCloudRequest(requestIdentity.identity, recovered.requestId, requestIdentity);
        onEvent({ type: 'response.reset', phase: 'model-response-safe-retry', responseId: error.modelResponseRecovery.responseId });
        continue;
      }
      if (error.noAutomaticRetry) throw error;
      if (control && error.cloudQuota && error.safeToRepair) {
        if (error.cloudQuota.truncated) {
          await saveRuntimeCheckpoint({ scopeId: "incomplete-response:" + scopeId, phase: "quota-limited-response", incomplete: true,
            content: error.partialMessage?.content || "", usage: error.attemptUsage || error.usage || null, toolCallsExecuted: false });
          if (!error.partialToolCalls && error.partialMessage?.content?.trim()) conversation.push({ role: "assistant", ...error.partialMessage });
          conversation.push(harnessFeedback("Cloud quota limited the previous response. No tool calls from that incomplete response were executed. After quota is restored, continue from confirmed work with complete, smaller actions. Do not replay completed tools."));
          await persist();
          // This is a confirmed settled truncation, not a transport retry. Do
          // not consume or double the ordinary output-limit repair budget.
          requestIdentity = await createRepairRequestIdentity(requestIdentity, { corrections, compactions, outputTokenLimit: repairMaxTokens });
        }
        await waitForQuota(error.cloudQuota);
        continue;
      }
      if (control && (error?.code === "TASK_SUSPENDED" || isTemporaryNetworkError(error))) {
        const waitInfo = error.code !== "TASK_SUSPENDED" ? control.waitForNetwork() : null;
        await saveRuntimeCheckpoint({ scopeId: "incomplete-response:" + scopeId, phase: "suspended-response",
          incomplete: true, content: error.partialMessage?.content || "", usage: error.attemptUsage || error.usage || null,
          usageIncomplete: !error.usage, toolCallsExecuted: false });
        await persist();
        onEvent({
          type: "response.suspended",
          incomplete: true,
          usageIncomplete: !error.usage,
          kind: waitInfo ? "network-wait" : "environment-suspended",
          ...(waitInfo ? { attempts: waitInfo.attempts, nextRetryAt: waitInfo.nextRetryAt, delayMs: waitInfo.delayMs, offline: waitInfo.offline } : {}),
        });
        await control.waitIfPaused(signal);
        // Resume the same logical request/key using confirmed history, never partial calls.
        onEvent({ type: "response.reset", phase: "environment-recovery" });
        continue;
      }
      if (shouldYield()) return { interrupted: true, message: { content: "" }, usage: null, requestConversation };
      const category = providerErrorCategory(error);
      if (["context", "request-size"].includes(category) && compactions < 2 && error.safeToRepair !== false) {
        const before = conversationTokenMaterial(conversation);
        const byteRepair = category === "request-size";
        const measureRequestBytes = error.measureRequestBytes || ((messages) => Buffer.byteLength(JSON.stringify(requestBody(messages)), "utf8"));
        const bytesBefore = byteRepair ? measureRequestBytes(conversation) : null;
        const targetInputBytes = byteRepair ? Math.max(1, Math.floor(Math.min(bytesBefore, error.requestLimitBytes || Infinity) * 0.70)) : null;
        const inputBudgetBytes = byteRepair ? Math.min(bytesBefore - 1, error.requestLimitBytes || targetInputBytes) : null;
        const inputBudgetTokens = byteRepair ? null : Math.max(1, Math.floor(estimateConversationTokens(conversation, accounting) * 0.70));
        const summarized = await summarizeContext?.();
        const checkpoint = compactConversationForRequest({ conversation, contextCheckpoints,
          accounting, contextWindowTokens, inputBudgetTokens, inputBudgetBytes, targetInputBytes, measureRequestBytes, plan, onEvent });
        const after = conversationTokenMaterial(conversation);
        if ((!checkpoint && !summarized) || (byteRepair
          ? measureRequestBytes(conversation) >= bytesBefore || measureRequestBytes(conversation) > inputBudgetBytes
          : after.serialized.length >= before.serialized.length || estimateConversationTokens(conversation, accounting) > inputBudgetTokens)) throw error;
        compactions++;
      } else if (category === 'output-limit' && error.streamComplete && error.safeToRepair !== false && (() => {
        const text = !error.partialToolCalls && error.partialMessage?.content?.trim();
        const fingerprint = text ? createHash('sha256').update(text).digest('hex') : '';
        const progressed = Boolean(text && fingerprint !== repairState.lastOutput && !partialAnswers.includes(text));
        repairState.outputStalls = progressed ? 0 : repairState.outputStalls + 1;
        if (progressed) repairState.lastOutput = fingerprint;
        // A retry has already changed the prompt and tried the maximum effective
        // budget. With no new deliverable text, repeating it again buys nothing.
        if (!progressed && repairState.outputStalls > 1 && Number.isSafeInteger(error.maxOutputTokens) &&
            error.maxOutputTokens > 0 && error.outputTokenLimit >= error.maxOutputTokens) return false;
        return repairState.outputStalls <= 2;
      })()) {
        if (!error.partialToolCalls && error.partialMessage?.content?.trim()) {
          requestIdentity.identity.continuationId ||= requestIdentity.identity.logicalRequestId;
          partialAnswers.push(error.partialMessage.content);
          conversation.push({ role: "assistant", ...error.partialMessage, aporiaOutputContinuation: requestIdentity.identity.continuationId });
          conversation.push(harnessFeedback("The previous answer reached the output limit. Continue from that partial text without repeating it. No tool call from the truncated response was executed. Do not claim an unfinished task is complete."));
        } else {
          // Never insert an incomplete tool JSON or an opaque reasoning-only
          // assistant turn. Previously confirmed tools/history remain intact.
          conversation.push(harnessFeedback("The previous model generation reached its output limit before a complete answer/tool call. NONE of those incomplete calls were executed. Use confirmed history and smaller complete actions; do not repeat completed tools. Continued new text may be resumed; repeated no-progress generations are bounded separately from protocol repairs."));
        }
        const limit = Number(error.outputTokenLimit), maximum = Number(error.maxOutputTokens);
        if (Number.isSafeInteger(limit) && limit > 0 && Number.isSafeInteger(maximum) && maximum >= limit)
          repairMaxTokens = Math.min(maximum, limit * 2);
        corrections++;
      } else if (category === 'tool-protocol' && (error.streamComplete || error.safeToRepair) && error.safeToRepair !== false && (() => {
        const bytes = Number(error.toolProtocolProgress?.completeArguments) || 0;
        if (bytes > repairState.protocolBytes) { repairState.protocolStalls = 0; repairState.protocolBytes = bytes; }
        else repairState.protocolStalls++;
        return repairState.protocolStalls <= 2;
      })()) {
        conversation.push(harnessFeedback("The previous model response contained an invalid tool-call argument object or identifier. NONE of its tool calls were executed. Replan and produce complete, valid tool calls, or explain the blocker. Do not assume a side effect occurred."));
        corrections++;
      } else {
        if (category === "output-limit" && error.streamComplete && !error.partialToolCalls && error.partialMessage?.content?.trim()) {
          conversation.push({ role: "assistant", ...error.partialMessage });
          await persist(); // Even an exhausted continuation keeps its partial text.
        }
        throw error;
      }
      await persist();
      if (requestIdentity.identity.continuationId) await saveRuntimeContext(`loop-continuation:${scopeId}`, {
        continuationId: requestIdentity.identity.continuationId, parts: partialAnswers,
      });
      requestIdentity = await createRepairRequestIdentity(requestIdentity, { corrections, compactions, outputTokenLimit: repairMaxTokens, repairState });
      onEvent({ type: "response.recovery", category, compactions, corrections, repairState: { ...repairState }, outputTokenLimit: repairMaxTokens });
      onEvent({ type: "response.reset", phase: "bounded-recovery" });
      // Steering gets another boundary before any subsequent network call.
      if (shouldYield()) return { interrupted: true, message: { content: "" }, usage: null, requestConversation };
    }
  }
}
