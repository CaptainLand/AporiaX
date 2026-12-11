import { compileProviderWire, normalizeNativeResponse } from "./native-provider-codec.js";
import { createResponsesPrefixTracker } from "./responses-prefix-diagnostic.js";
import { mergeTokenUsage, normalizeTokenUsage } from "./token-usage.js";
import { beginRoleRequest, finishRoleRequest } from "./role-budget.js";
import { providerChatEndpoint } from "../provider-config.js";
import { providerMessages } from "./task-conversation.js";
import { providerErrorCategory, providerRetryDelay, retryAfterMilliseconds } from "./provider-errors.js";
import { compileModelRequest } from "./request-compiler.js";
import { randomUUID } from "node:crypto";
import { runtimeRequestTrace, runtimeRunControl } from "./durable-run.js";
import { isTemporaryNetworkError } from "./run-control.js";
import { currentLoopRequestIdentity, prepareCloudRequest, reconcileError, rememberCloudReceipt, rememberCloudResult, rememberCloudAuthRejection, rotateCloudRequest, rememberModelResponseRecovery, saveCloudCandidate, restoreCloudCandidate } from "./cloud-request-identity.js";
import { createModelResponseRecovery, probeModelRequest } from './model-response-recovery.js';
import { saveRuntimeCheckpoint } from './durable-run.js';
import { modelOutputBudget } from "./output-budget.js";
import { prepareCloudWindDown, observeCloudQuota } from "./cloud-wind-down.js";
import { assertLocalControlActive, consumeLocalControlModelCall } from "../control/policy.js";
import { beginModelResponseDiagnostic } from "./model-response-diagnostics.js";
import { createModelStreamProgress } from './model-stream-progress.js';
import { estimateConversationTokens } from '../agent-context-core.js';
import { cloudAuthRecoveryFor, isPreDispatchCloudAuthRejection } from '../../shared/cloud-auth-response.js';
import { snapshotProviderKey } from './provider-key-rotation.js';

const PROVIDER_MAX_ATTEMPTS = 3;
const PROVIDER_TIMEOUT_MAX_ATTEMPTS = 2;
const PRECONNECT_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"]);

function transportCauseCode(error) {
  const code = error?.cause?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : null;
}

function isProviderTimeoutError(error) {
  return (
    Number(error?.status) === 504 ||
    /(?:^|_)TIMEOUT(?:$|_)/i.test(String(error?.code || ""))
  );
}

function createAbortError(message = "The run was interrupted.") {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw createAbortError();
}

function appendToolCallDelta(toolCalls, incomingCall) {
  const index = Number.isInteger(incomingCall.index)
    ? incomingCall.index
    : toolCalls.length;
  const current = toolCalls[index] || {
    id: "",
    type: "function",
    function: { name: "", arguments: "" },
  };
  if (incomingCall.id) current.id = incomingCall.id;
  if (incomingCall.type) current.type = incomingCall.type;
  if (incomingCall.function?.name) {
    current.function.name += incomingCall.function.name;
  }
  if (incomingCall.function?.arguments) {
    current.function.arguments += incomingCall.function.arguments;
  }
  toolCalls[index] = current;
}

function cloudErrorMessage(code) {
  if (code === "APORIA_PROVIDER_DURATION_LIMIT") return "Cloud 已达到服务配置的单次请求总时限，并非模型停止输出。";
  if (code === "PROVIDER_BUDGET_TEMPORARILY_HELD") return "Cloud 全站费用保护正在等待在途请求结算，当前任务进度会保留；这不是个人额度预占。";
  if (code === "QUOTA_TEMPORARILY_HELD") return "Cloud 额度正在被其他请求使用，等待结算后继续；当前进度会保留。";
  if (code === "PROVIDER_FINISH_LENGTH") return "模型达到单次输出上限，本轮尚未完成。已保留确认过的工作；请缩小下一步或明确继续，不要反复重跑整轮。";
  if (code === "APORIA_CONTEXT_LENGTH_EXCEEDED") return "模型上下文过长，需要整理上下文后继续。";
  if (code === "QUOTA_RESERVATION_INSUFFICIENT") return "可用额度不足以预留本次模型请求的最大费用（不代表额度已经扣完）。请等待其他请求释放额度，或切换自己的 API。";
  if (code === "WEEKLY_QUOTA_EXHAUSTED") {
    return "Aporia Cloud 本周额度已用完。请切换到 Your Providers 或 Local 模型继续使用。";
  }
  if (code === "DESKTOP_ACCOUNT_SIGNED_OUT" || code === "APORIA_DEVICE_SESSION_REQUIRED") {
    return "请先登录 Aporia Account，再使用 Aporia Cloud 模型。";
  }
  if (code === 'UNAUTHORIZED') return 'Aporia Cloud 登录验证未通过，请重新登录后再继续本轮。';
  if (code === "APORIA_RATE_LIMITED") {
    return "Aporia Cloud 当前并发请求较多，请稍后重试。";
  }
  if (code === "APORIA_MODEL_BUSY") {
    return "Aporia Cloud 模型当前繁忙，请稍后重试。";
  }
  if (code === "APORIA_PROVIDER_DAILY_BUDGET_EXHAUSTED") {
    return "Aporia Cloud 今日模型服务暂时不可用，你仍可切换到自己的 Provider 或本地模型。";
  }
  if (code === "APORIA_PROVIDER_TIMEOUT") {
    return "Aporia Cloud 模型响应超时，请稍后重试。";
  }
  if (code?.startsWith("APORIA_PROVIDER_")) {
    return "Aporia Cloud 上游模型服务暂时不可用，你仍可切换到自己的 Provider 或本地模型。";
  }
  return String(code || "APORIA_CLOUD_MODEL_FAILED");
}

function createProviderError(provider, code, status = 0) {
  const normalizedCode = String(code || "PROVIDER_REQUEST_FAILED");
  const error = new Error(
    provider.kind === "aporia-cloud"
      ? cloudErrorMessage(normalizedCode)
      : normalizedCode,
  );
  error.code = normalizedCode;
  error.status = status;
  error.retryable =
    status === 408 ||
    status === 409 ||
    status === 425 ||
    status === 429 ||
    status >= 500;
  if (
    provider.kind === "aporia-cloud" &&
    [
      "REQUEST_ALREADY_EXISTS", "IDEMPOTENCY_KEY_CONFLICT", "RETRY_PARENT_NOT_FOUND", "APORIA_PROVIDER_DURATION_LIMIT",
      "PRICING_REVIEW_REQUIRED", "APORIA_USAGE_RECONCILIATION_REQUIRED", "INSUFFICIENT_CREDITS",
      "WEEKLY_QUOTA_EXHAUSTED",
      "DESKTOP_ACCOUNT_SIGNED_OUT",
      "APORIA_DEVICE_SESSION_REQUIRED",
      "APORIA_PROVIDER_DAILY_BUDGET_EXHAUSTED",
    ].includes(normalizedCode)
  ) {
    error.retryable = false;
  }
  return error;
}

function responseError(provider, payload, status, headers, streaming = false) {
  const detail = payload?.error?.message || payload?.error || payload?.message ||
    `${provider.name} API returned HTTP ${status}.`;
  const error = createProviderError(provider, typeof detail === "string" ? detail : JSON.stringify(detail), status);
  error.providerCode = payload?.error?.code || payload?.code || null;
  error.modelHttpRejection = !streaming;
  if (provider.kind === 'chatgpt-personal') {
    error.retryable = false;
    if (/subscription_sharing_usage_(?:limit_exceeded|unavailable)/.test(String(error.providerCode)))
      error.message = '个人 ChatGPT 套餐额度已达限制或暂不可用，请在 ChatGPT 设置中查看用量；未切换到 Cloud 或付费 API。';
    else if ([401, 403].includes(status)) error.message = '个人 ChatGPT 授权不可用，请在模型设置中重新连接；未切换其他计费方式。';
  }
  error.retryAfterMs = retryAfterMilliseconds(headers);
  if (Number.isSafeInteger(payload?.retryAfterMs) && payload.retryAfterMs >= 0)
    error.retryAfterMs = Math.max(error.retryAfterMs || 0, payload.retryAfterMs);
  error.category = providerErrorCategory(error);
  if (["context", "request-size", "quota", "authorization"].includes(error.category)) error.retryable = false;
  if (provider.kind === "aporia-cloud") {
    const request = payload?.request;
    error.cloudRequestId = headers?.get("x-aporia-request-id") || payload?.requestId || request?.requestId || null;
    error.cloudUsageState = request?.usageState || (payload?.accountingPending ? "pending" : null);
    error.cloudAccountingIndicated = Boolean(payload?.accountingPending || request || payload?.billing || payload?.usage);
    error.cloudPreDispatchAuthRejected = !streaming && isPreDispatchCloudAuthRejection(status, payload, error.cloudRequestId);
    // HTTP errors can originate in a proxy after inference was accepted. A new
    // key is safe only with a matching, durably released no-dispatch receipt.
    error.retryWithNewCloudRequest = Boolean(!payload?.accountingPending && error.cloudRequestId &&
      request?.requestId === error.cloudRequestId && request.usageState === "not-dispatched" &&
      request.billing === "released" && request.chargedMicros === 0);
    error.safeToRepair = error.retryWithNewCloudRequest;
    if (error.retryWithNewCloudRequest && ["PROVIDER_BUDGET_TEMPORARILY_HELD", "QUOTA_TEMPORARILY_HELD", "WEEKLY_QUOTA_EXHAUSTED", "INSUFFICIENT_CREDITS", "APORIA_PROVIDER_DAILY_BUDGET_EXHAUSTED"].includes(error.code)) {
      error.cloudQuota = { temporary: ["QUOTA_TEMPORARILY_HELD", "PROVIDER_BUDGET_TEMPORARILY_HELD"].includes(error.code), reason: ["APORIA_PROVIDER_DAILY_BUDGET_EXHAUSTED", "PROVIDER_BUDGET_TEMPORARILY_HELD"].includes(error.code) ? "daily-budget" : "quota" };
      error.retryable = false; // Durable task pause owns this, not the HTTP retry loop.
    }
    if (error.retryWithNewCloudRequest && error.code === "REQUEST_ALREADY_EXISTS") error.retryable = true;
    if (payload?.accountingPending || ((request || streaming) && !error.retryWithNewCloudRequest))
      error.retryable = false;
  }
  return error;
}

// Wire bytes are not model tokens: inline image encoding, schemas and native
// continuation blocks all count here. Do not assume a BYOK proxy's size limit.
function requestSizeInfo(provider, body) {
  const measure = (messages) => Buffer.byteLength(JSON.stringify(compileProviderWire(provider,
    { ...body, messages: providerMessages(messages) }).body), "utf8");
  return { requestBytes: measure(body.messages), measureRequestBytes: measure };
}

function assertKnownRequestSize(provider, body) {
  // This is the existing Cloud Fastify limit, not a new quota or guessed
  // DeepSeek context limit. Other providers learn from explicit 413 rejections.
  if (provider.kind !== "aporia-cloud") return;
  if (body.model === 'aporia-cloud-default') {
    const images = (body.messages || []).flatMap(message => Array.isArray(message.content) ? message.content.filter(part => part?.type === 'image_url') : []);
    const bytes = images.reduce((sum, part) => {
      const url = part.image_url?.url;
      if (typeof url !== 'string') return sum;
      const encoded = url.split(',', 2)[1] || '';
      return sum + Math.floor(encoded.length * 3 / 4) - (encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0);
    }, 0);
    if (images.length > 8 || bytes > 5_500_000) {
      throw Object.assign(new Error('当前 Cloud 模型单次请求最多 8 张图片、合计 5.5 MB（包括对话历史中的图片）。请分次发送、减少上下文图片或切换模型。'),
        { code: 'CLOUD_IMAGE_LIMIT_EXCEEDED', status: 400, retryable: false, safeToRepair: false });
    }
  }
  const info = requestSizeInfo(provider, body);
  const limit = 8 * 1024 * 1024;
  if (info.requestBytes <= limit) return;
  const identity = currentLoopRequestIdentity()?.identity;
  throw Object.assign(new Error("PROVIDER_REQUEST_TOO_LARGE: 图片、历史与工具定义合计超过 Cloud 请求体上限，正在尝试整理历史；若仍过大，请拆分或缩小附件。"), {
    code: "PROVIDER_REQUEST_TOO_LARGE", status: 413, retryable: false, ...info,
    requestLimitBytes: limit,
    // A resumed sent request is not proven unbilled merely because the new
    // local preflight didn't dispatch. Keep its original identity untouched.
    safeToRepair: !identity || (identity.status === "new" && !identity.serverRequestId),
  });
}

function settledQuotaExhausted(receipt) {
  return receipt?.billing === "settled" && ["provider", "reconciled"].includes(receipt.usageState) &&
    receipt.quota?.policy === "actual-usage-v1" && receipt.quota.exhausted === true &&
    Number.isSafeInteger(receipt.quota.remainingMicros) && receipt.quota.remainingMicros <= 0;
}

async function fetchProviderResponse(provider, init, wire, diagnostic) {
  if (provider.kind === 'chatgpt-personal') {
    if (typeof provider.personalFetch !== 'function') throw Object.assign(new Error('请先连接个人 ChatGPT 账号。'), { code: 'PERSONAL_CHATGPT_SIGN_IN_REQUIRED', retryable: false });
    return normalizeNativeResponse(await provider.personalFetch('/responses', init), wire, { observe: diagnostic?.observe });
  }
  if (provider.kind === "aporia-cloud") {
    if (typeof provider.authenticatedFetch !== "function") {
      throw createProviderError(provider, "DESKTOP_ACCOUNT_SIGNED_OUT", 401);
    }
    return provider.authenticatedFetch("/v1/chat/completions", init);
  }
  return normalizeNativeResponse(await fetch(wire.url, init), wire, { observe: diagnostic?.observe });
}

export async function callModelProvider({
  provider,
  body,
  signal,
  onEvent,
  requestTrace = {},
  maxAttempts = PROVIDER_MAX_ATTEMPTS,
  responsesPrefixTracker = null,
}) {
  assertLocalControlActive();
  if (provider.kind === 'openai-compatible' && provider.readApiKey) {
    provider = await snapshotProviderKey(provider, currentLoopRequestIdentity(), signal);
  }
  body = compileModelRequest(body);
  const identity = provider.kind === "aporia-cloud" ? currentLoopRequestIdentity() : null;
  body = await prepareCloudWindDown(provider, body, identity, onEvent, signal);
  if (!identity?.result) assertKnownRequestSize(provider, body);
  const prepared = identity ? await prepareCloudRequest(identity, provider, body, requestTrace, signal) : null;
  if (prepared?.result) {
    await observeCloudQuota(prepared.result.cloudQuotaSnapshot, onEvent);
    return prepared.result;
  }
  const cloudTrace = prepared?.trace || { ...runtimeRequestTrace(), ...requestTrace, logicalRequestId: randomUUID(), clientRequestId: randomUUID() };
  if (prepared?.replay) {
    const result = await readRecoveredStream(prepared.replay);
    const recovered = {...result,attemptUsage:result.usage};
    await rememberCloudResult(identity,recovered,prepared.recoveredForFingerprint);
    onEvent?.({type:'response.text.reconciled',content:result.message.content});
    await observeCloudQuota(recovered.cloudQuotaSnapshot,onEvent);
    return recovered;
  }
  async function readRecoveredStream(replay) {
    try {
      return await callModelProviderOnce({provider,body,signal,cloudTrace,replay,
        onEvent:e=>{ if(!['response.delta','response.text.reconciled'].includes(e.type)) onEvent?.(e); }});
    } catch (error) {
      if (signal?.aborted) throw error;
      // A failed replay is not a failed inference. Never run model retry or
      // accounting again because reading the already settled output failed.
      throw reconcileError(identity, '暂时没能取回旧请求的回复，请稍后继续');
    }
  }
  async function recoverCloudAuthentication(error) {
    const auth = error.cloudAuthRecovery;
    if (!identity || !auth || auth.refresh !== 'ready' || auth.replayed || signal?.aborted) throw error;
    const guardedProvider = { ...provider, authenticatedFetch: (path, init) => {
      auth.assertSession?.();
      return provider.authenticatedFetch(path, { ...init, cloudAuthRecoveryAttempt: true, cloudAuthSessionGuard: auth.assertSession });
    } };
    onEvent?.({ type: 'response.cloud.auth', stage: 'reconciling' });
    const resolveOriginal = async ({ allowDispatch = true } = {}) => {
      const original = await prepareCloudRequest(identity, guardedProvider, body, requestTrace, signal, { allowDispatch });
      auth.assertSession?.();
      if (original.result) return original.result;
      if (!original.replay) return null;
      const result = await readRecoveredStream(original.replay);
      onEvent?.({ type: 'response.text.reconciled', content: result.message.content });
      return result;
    };
    try {
      if (!identity.identity.serverRequestId && error.cloudAccountingIndicated)
        throw reconcileError(identity, '网关已报告受理或计费信息，但没有可核对的服务端请求标识');
      let result = await resolveOriginal();
      if (!result) {
        // Without a receipt the only permitted resend is the identical body/key,
        // and only after the authenticated gateway advertises atomic deduplication.
        // A different key requires a matching terminal non-dispatch receipt instead.
        onEvent?.({ type: 'response.cloud.auth', stage: 'retrying' });
        try {
          result = await callModelProviderOnce({ provider: guardedProvider, body, signal, onEvent,
            cloudTrace: identity.identity, cloudAuthRecoveryAttempt: true });
        } catch (retryError) {
          if (signal?.aborted || retryError?.name === 'AbortError') throw retryError;
          if (retryError.code === 'REQUEST_ALREADY_EXISTS' && identity.identity.serverRequestId) {
            result = await resolveOriginal({ allowDispatch: false });
          } else {
            retryError.retryable = false;
            retryError.retryWithNewCloudRequest = false;
            if (retryError.status === 401) {
              retryError.cloudAuthRecovery = { refresh: 'ready', replayed: true };
              retryError.message = 'Aporia Cloud 刷新凭证后仍拒绝了请求，已保留进度，未再次生成。';
            }
            throw retryError;
          }
        }
      }
      auth.assertSession?.();
      onEvent?.({ type: 'response.cloud.auth', stage: 'recovered' });
      return result;
    } catch (error) {
      if (!signal?.aborted) onEvent?.({ type: 'response.cloud.auth', stage: 'pending' });
      throw error;
    }
  }
  let attemptUsage = null;
  // Personal plan requests have no cross-app idempotency receipt. Never replay
  // an ambiguous/partially streamed request or silently switch billing routes.
  const personal = provider.kind === "chatgpt-personal";
  const limit = Math.max(1, Math.min(PROVIDER_MAX_ATTEMPTS, Number.isInteger(maxAttempts) ? maxAttempts : PROVIDER_MAX_ATTEMPTS));
  const attemptLimit = personal ? Math.min(2, limit) : limit;
  for (let attempt = 1; attempt <= attemptLimit; attempt += 1) {
    const budgetTicket = await beginRoleRequest(body);
    const started = performance.now();
    let prefixComparison = null;
    onEvent?.({ type: "response.attempt.started", attempt });
    try {
      let result;
      try { result = await callModelProviderOnce({
        provider,
        body,
        signal,
        onEvent,
        cloudTrace,
        ...(personal && responsesPrefixTracker ? { observePrefixWire: wire => {
          const requestScope = String(currentLoopRequestIdentity()?.scopeId || requestTrace?.agentId || 'main');
          const prefixScope = requestScope.startsWith('rolling-summary:') ? 'rolling-summary' : requestScope;
          prefixComparison = responsesPrefixTracker.compare(wire, prefixScope);
        } } : {}),
      }); } catch(error) {
        if (provider.kind === 'aporia-cloud' && error.status === 401 && error.cloudAuthRecovery?.refresh === 'ready' && !error.cloudAuthRecovery.replayed) {
          result = await recoverCloudAuthentication(error);
        } else {
          const id=identity?.identity.serverRequestId;
          if (!id || signal?.aborted || process.env.APORIA_CLOUD_OUTPUT_WINDOW !== 'memory-120s' ||
              !(error.code==='PROVIDER_STREAM_INCOMPLETE' || error.code==='REQUEST_ALREADY_EXISTS' || error instanceof TypeError)) throw error;
          // GET only. Never re-enter dispatch or rotate an uncertain identity.
          const replay = await provider.authenticatedFetch('/v1/requests/'+encodeURIComponent(id)+'/output',{
            method:'GET',signal:AbortSignal.any([signal || new AbortController().signal,AbortSignal.timeout(5000)])});
          if (!replay.ok || replay.headers.get('x-aporia-request-id')!==id) {await replay.body?.cancel(); throw error;}
          result=await readRecoveredStream(replay);
          onEvent?.({type:'response.text.reconciled',content:result.message.content});
        }
      }
      await finishRoleRequest(budgetTicket, result.usage);
      prefixComparison?.commit();
      onEvent?.({ type: "response.attempt.completed", attempt, durationMs: performance.now() - started,
        status: "completed", usage: result.usage, finishReason: result.finishReason,
        ...(prefixComparison ? { cachePrefix: prefixComparison.report } : {}) });
      attemptUsage = mergeTokenUsage(attemptUsage, result.usage);
      const completed = { ...result, attemptUsage };
      await rememberCloudResult(identity, completed);
      if (provider.kind === "aporia-cloud") await observeCloudQuota(completed.cloudQuotaSnapshot, onEvent);
      return completed;
    } catch (error) {
      if (prepared?.newDispatch && attempt === 1 && error.cloudPreDispatchAuthRejected)
        await rememberCloudAuthRejection(identity);
      await finishRoleRequest(budgetTicket, error.usage);
      if (provider.kind === "aporia-cloud") await observeCloudQuota(error.cloudQuotaSnapshot, onEvent);
      attemptUsage = mergeTokenUsage(attemptUsage, error.usage);
      error.attemptUsage = attemptUsage;
      error.category = providerErrorCategory(error);
      const transportCode = error.category === "transport" ? transportCauseCode(error) : null;
      const reconnect = personal && error.requestNeverConnected === true && PRECONNECT_CODES.has(transportCode) &&
        !error.noAutomaticRetry && !error.partialMessage && !error.usage && !(Number(error.status) > 0);
      if (personal) {
        // The retry below belongs to this inference request only. Outer task
        // recovery and final-reply fallback must not replay personal inference.
        Object.assign(error, { retryable: false, noAutomaticRetry: true, safeToRepair: false });
        if (transportCode && !error.code) error.code = transportCode;
      }
      onEvent?.({ type: "response.attempt.completed", attempt, durationMs: performance.now() - started,
        status: "failed", category: error.category, usage: error.usage || null,
        ...(prefixComparison ? { cachePrefix: prefixComparison.report } : {}),
        ...(transportCode ? { transportCode, requestNeverConnected: error.requestNeverConnected === true } : {}),
        ...(provider.kind === 'aporia-cloud' && error.category === 'authorization' ? {
          authStage: error.cloudPreDispatchAuthRejected ? 'before-dispatch'
            : /^DESKTOP_ACCOUNT_(SIGNED_OUT|CHANGED)$/.test(error.code) ? 'desktop-session' : 'unconfirmed',
          ...(error.cloudAuthRecovery?.refresh ? { authRefresh: error.cloudAuthRecovery.refresh } : {}),
          ...(error.cloudAuthRecovery?.replayed ? { authReplayAttempted: true } : {}),
          ...(Number.isInteger(error.status) ? { httpStatus: error.status } : {}),
        } : {}) });
      const maxAttempts = Math.min(attemptLimit, isProviderTimeoutError(error)
        ? PROVIDER_TIMEOUT_MAX_ATTEMPTS
        : PROVIDER_MAX_ATTEMPTS);
      if (
        signal?.aborted ||
        attempt >= maxAttempts ||
        (personal ? !reconnect : (runtimeRunControl() && isTemporaryNetworkError(error)) ||
          !error?.retryable ||
          ["quota", "authorization", "context", "request-size", "output-limit", "tool-protocol"].includes(error.category))
      ) {
        throw error;
      }
      const delayMs = providerRetryDelay(attempt, error.retryAfterMs);
      if (delayMs > 120_000) {
        error.retryDeferred = true;
        error.message += " Retry-After exceeds the automatic wait budget; retry later rather than ignoring the server delay.";
        throw error;
      }
      if (provider.kind === "aporia-cloud" && error.retryWithNewCloudRequest) {
        await rotateCloudRequest(cloudTrace, error.cloudRequestId, identity);
      }
      onEvent?.({
        type: "response.retry",
        attempt: attempt + 1,
        maxAttempts,
        delayMs,
        reason: reconnect ? `连接尚未建立（${transportCode}），正在重连。` : error.message,
        provider: provider.name,
      });
      try { await waitForAbortableDelay(delayMs, signal); }
      catch (error) { error.attemptUsage = attemptUsage; throw error; }
    }
  }
  throw new Error(
    `${provider.name} request failed after automatic retries.`,
  );
}

export function createOpenAICompatibleProvider({
  config,
  model,
  onEvent,
}) {
  const responsesPrefixTracker = config.kind === 'chatgpt-personal' ? createResponsesPrefixTracker() : null;
  return Object.freeze({
    id: config.id,
    kind: config.kind,
    name: config.name,
    vendor: config.vendor,
    modelId: model.id,
    protocol: config.protocol,
    supportsImages: modelSupportsVision(model),
    supportsTools: model.supportsTools !== false,
    supportsThinking: Boolean(model.supportsThinking),
    thinkingMode: model.thinkingMode || "none",
    supportedEfforts: model.supportedEfforts,
    defaultEffort: model.defaultEffort,
    reasoningCapabilitySource: model.reasoningCapabilitySource,
    supportsModel: (modelId) => model.id === modelId,
    complete: ({ body, signal, onStreamEvent, requestTrace = {}, maxAttempts }) =>
      callModelProvider({
        provider: { ...config, nativeModel: model },
        body,
        signal,
        requestTrace,
        maxAttempts,
        responsesPrefixTracker,
        onEvent:
          typeof onStreamEvent === "function"
            ? onStreamEvent
            : onEvent,
      }),
  });
}

function waitForAbortableDelay(delayMs, signal) {
  throwIfAborted(signal);
  return new Promise((resolveDelay, rejectDelay) => {
    const timeout = setTimeout(() => {
      signal?.removeEventListener("abort", handleAbort);
      resolveDelay();
    }, delayMs);
    const handleAbort = () => {
      clearTimeout(timeout);
      rejectDelay(createAbortError());
    };
    signal?.addEventListener("abort", handleAbort, { once: true });
  });
}

export async function callModelProviderOnce({
  provider,
  body,
  signal,
  onEvent,
  cloudTrace,
  recoveryOptions = {},
  replay,
  cloudAuthRecoveryAttempt = false,
  observePrefixWire,
}) {
  throwIfAborted(signal);
  // All callers, including subagents and side chat, share this last boundary.
  if (Array.isArray(body.messages)) body = { ...body, messages: providerMessages(body.messages) };
  const wire = compileProviderWire(provider, body);
  // Count actual dispatch attempts (including retries), never a replayed
  // durable result. Parallel children inherit the same AsyncLocalStorage state.
  if (!replay) consumeLocalControlModelCall({ provider, body });
  const diagnostic = beginModelResponseDiagnostic({ protocol: wire.protocol, modelId: body.model,
    trace: { ...runtimeRequestTrace(), ...cloudTrace } });
  const nativeProtocol = ["responses", "anthropic-messages"].includes(wire.protocol);
  let diagnosticOutcome = "failed";
  const controller = new AbortController();
  const handleAbort = () => controller.abort();
  signal?.addEventListener("abort", handleAbort, { once: true });
  let receivedStreamBytes = false;
  let receivedHeaders = false;
  let observedUsage = null;
  let receivedContent = "";
  let requestId = cloudTrace?.serverRequestId;
  let modelCharacters = 0, observedOutputTokens = 0, observedModelData = false, safeRetry = null, recoveryFailure = null;
  const requestIdentity = currentLoopRequestIdentity();
  observedModelData = requestIdentity?.identity.modelResponseRecovery?.receivedModelData === true;
  const control = runtimeRunControl();
  const recovery = createModelResponseRecovery({ ...recoveryOptions,
    signal: controller.signal, now: recoveryOptions.now || (control ? () => control.activeNow() : Date.now),
    initialAttempts: requestIdentity?.identity.modelResponseRecovery?.attempt || 0,
    responseId: requestIdentity?.identity.modelResponseRecovery?.responseId || randomUUID(),
    isPaused: () => Boolean(control?.paused),
    onAttempt: ({ signal }) => probeModelRequest(provider, requestId, signal),
    onState: async state => {
      state = { ...state, receivedModelData: observedModelData };
      await rememberModelResponseRecovery(requestIdentity, state);
      await saveRuntimeCheckpoint({ scopeId: 'incomplete-response:' + (requestIdentity?.scopeId || 'main'),
        phase: 'model-response-recovery', incomplete: true, content: receivedContent,
        recovery: state, toolCallsExecuted: false, usage: observedUsage });
      onEvent?.({ type: 'response.recovery.status', ...state });
    },
    onSafeRetry: result => {
      if (observedModelData) return false; // Contradictory receipt is not authority to replay output.
      safeRetry = result; controller.abort(); return true;
    },
    onError: error => { recoveryFailure = error; controller.abort(); },
  });
  const recordProgress = metadata => {
    if (Number(metadata?.generatedChars) > modelCharacters) {
      modelCharacters = Number(metadata.generatedChars); observedModelData = true; recovery.noteProgress();
    }
  };
  const progress = createModelStreamProgress({ inputTokens: estimateConversationTokens([...(body.messages || []), ...(body.tools?.length ? [{ role: 'system', content: JSON.stringify(body.tools) }] : [])]) });
  onEvent?.({ type: 'response.progress', ...progress.waiting() });

  try {
    // Observe the exact provider wire shape, not the intermediate messages.
    // This is local-only and cannot block inference or add any request fields.
    if (!replay && observePrefixWire) {
      try { observePrefixWire(wire); } catch { /* diagnostic only */ }
    }
    const response = replay || await fetchProviderResponse(provider, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(provider.kind === "aporia-cloud" && process.env.APORIA_CLOUD_OUTPUT_WINDOW === 'memory-120s' ? {'x-aporia-output-window':'memory-120s'} : {}),
        ...wire.headers,
        ...(provider.kind === "aporia-cloud" ? cloudTraceHeaders(cloudTrace || { ...runtimeRequestTrace(), logicalRequestId: randomUUID(), clientRequestId: randomUUID() }) : {}),
      },
      body: JSON.stringify(wire.body),
      signal: controller.signal,
      ...(provider.kind === "aporia-cloud" ? { cloudAuthRecoveryAttempt,
        onCloudAuthState: state => onEvent?.({ type: 'response.cloud.auth', ...state }), onCloudQueue: (queue) => {
        recovery.setQueued(queue.state === 'queued');
        onEvent?.({ type: `response.cloud.${queue.state}`, ...queue });
      } } : {}),
    }, wire, diagnostic);
    receivedHeaders = true;

    if (provider.kind === "aporia-cloud") {
      requestId = response.headers.get('x-aporia-request-id');
      try { await rememberCloudReceipt(currentLoopRequestIdentity(), requestId); }
      catch (error) { await response.body?.cancel(); throw error; }
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      const error = responseError(provider, payload, response.status, response.headers);
      if (provider.kind === 'aporia-cloud' && error.status === 401) {
        error.cloudAuthRecovery = cloudAuthRecoveryFor(response);
        if (error.cloudAuthRecovery?.refresh === 'ready') error.message = error.cloudAuthRecovery.replayed
          ? 'Aporia Cloud 刷新凭证后仍拒绝了请求，未继续重发。' : 'Aporia Cloud 已刷新登录凭证，但还需要核对原模型请求。';
      }
      if ((error.retryWithNewCloudRequest || error.cloudAuthRecovery?.refresh === 'ready' || error.code === 'REQUEST_ALREADY_EXISTS') && requestIdentity && !requestId && error.cloudRequestId) {
        await rememberCloudReceipt(requestIdentity, error.cloudRequestId);
      }
      throw error;
    }
    if (!response.body) {
      throw new Error(
        `${provider.name} API returned an empty response stream.`,
      );
    }

    let content = "";
    let reasoningContent = "";
    let nativeState = null;
    let usage = null;
    let buffer = "";
    const toolCalls = [];
    const decoder = new TextDecoder();
    let finishReason = null;
    let sawDone = false;
    let cloudBilling = null;
    let lastActivityAt = 0;
    const processLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) {
        if (!nativeProtocol && trimmed.startsWith(":")) diagnostic?.observe(null);
        return;
      }
      const data = trimmed.slice(5).trim();
      if (!data) return;
      if (data === "[DONE]") { sawDone = true; if (!nativeProtocol) diagnostic?.observe(data); return; }
      const payload = JSON.parse(data);
      if (nativeProtocol && payload.aporia_model_data === true) { observedModelData = true; recovery.noteProgress(); }
      if (nativeProtocol && payload.aporia_stream_progress) {
        const metadata = progress.receiveNative(payload.aporia_stream_progress);
        recordProgress(metadata);
        if (metadata) onEvent?.({ type: 'response.progress', ...metadata });
        return;
      }
      if (!nativeProtocol) diagnostic?.observe(payload);
      if (provider.kind === "aporia-cloud" && ["queued", "admitted"].includes(payload.aporiaQueue?.state)) {
        const queue = payload.aporiaQueue;
        recovery.setQueued(queue.state === 'queued');
        onEvent?.({ type: `response.cloud.${queue.state}`, state: queue.state, source: "gateway",
          reason: ["quota", "provider-budget"].includes(queue.reason) ? queue.reason : "concurrency",
          limit: Math.min(...[queue.perUser, queue.perDevice, queue.global].filter(v => Number.isSafeInteger(v) && v > 0)),
          waitedMs: Number.isSafeInteger(queue.waitedMs) ? queue.waitedMs : null });
        return;
      }
      const streamError = typeof payload?.error === "string" ? payload.error : payload?.error?.message;
      if (streamError) {
        const status = provider.kind === "aporia-cloud" && Number.isInteger(payload.status) && payload.status >= 400 && payload.status <= 599
          ? payload.status : 0;
        throw responseError(provider, payload, status, response.headers, true);
      }
      if (wire.protocol === 'responses' && typeof payload.aporia_text_snapshot === 'string') {
        if (payload.aporia_text_snapshot.length > receivedContent.length) { observedModelData = true; recovery.noteProgress(); }
        content = payload.aporia_text_snapshot; receivedContent = content;
        onEvent?.({ type: 'response.text.reconciled', content });
        return;
      }
      if (payload.aporia_native_state && ["responses", "anthropic-messages"].includes(wire.protocol)) nativeState = payload.aporia_native_state;
      if (provider.kind === "aporia-cloud" && typeof payload.requestId === "string" && typeof payload.usageState === "string") {
        if (payload.requestId === response.headers.get("x-aporia-request-id")) cloudBilling = payload;
        onEvent?.({ type: "response.cloud.billing", requestId: payload.requestId, usageState: payload.usageState,
          chargedMicros: Number.isSafeInteger(payload.chargedMicros) ? payload.chargedMicros : null });
        return; // Billing uses a different usage schema; never overwrite model usage.
      }
      if (payload.usage) {
        const normalized = normalizeTokenUsage(payload.usage);
        if (normalized?.completion_tokens > observedOutputTokens) {
          observedOutputTokens = normalized.completion_tokens; observedModelData = true; recovery.noteProgress();
        }
        usage = payload.usage; observedUsage = payload.usage;
        const metadata = progress.reportUsage(payload.usage);
        if (metadata) onEvent?.({ type: 'response.progress', ...metadata });
      }
      const choice = payload?.choices?.[0];
      if (choice?.finish_reason != null) finishReason = choice.finish_reason;
      const delta = choice?.delta;
      if (!delta) return;
      // Observe every parsed delta, not the throttled UI token estimate.
      if ([delta.content, delta.reasoning_content, ...(delta.tool_calls || []).map(call => call.function?.arguments)]
        .some(value => typeof value === 'string' && value.trim().length > 0)) { observedModelData = true; recovery.noteProgress(); }
      if (!nativeProtocol) {
        const streamProgress = progress.chat(delta);
        if (streamProgress) onEvent?.({ type: 'response.progress', ...streamProgress });
      }
      if (typeof delta.content === "string" && delta.content) {
        content += delta.content;
        receivedContent = content;
        onEvent?.({ type: "response.delta", delta: delta.content });
      }
      if (typeof delta.reasoning_content === "string") reasoningContent += delta.reasoning_content;
      for (const toolCall of delta.tool_calls || []) appendToolCallDelta(toolCalls, toolCall);
    };

    let candidateSaved = false;
    const checkpointCandidate = async () => {
      if (!candidateSaved && requestIdentity && provider.kind === "aporia-cloud" && finishReason) {
        await saveCloudCandidate(requestIdentity, requestId, { content,
          ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
          ...(toolCalls.length ? { tool_calls: toolCalls.filter(Boolean) } : {}) }, finishReason, usage);
        candidateSaved = Boolean(requestIdentity.draft);
      }
    };
    for await (const chunk of response.body) {
      throwIfAborted(signal);
      if (chunk?.byteLength) receivedStreamBytes = true;
      const activityAt = Date.now();
      if (chunk?.byteLength && activityAt - lastActivityAt >= 1000) {
        lastActivityAt = activityAt;
        onEvent?.({ type: "response.activity" });
      }
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";

      for (const line of lines) {
        processLine(line);
      }
      if (!sawDone && finishReason) await checkpointCandidate();
    }
    buffer += decoder.decode();
    if (buffer.trim()) processLine(buffer);
    if (!sawDone && finishReason) await checkpointCandidate();
    const failIncomplete = (code) => {
      const error = createProviderError(provider, code, 0);
      error.retryable = false;
      error.usage = usage;
      if (sawDone && cloudBilling?.billing === "settled" && ["provider", "reconciled"].includes(cloudBilling.usageState))
        error.cloudQuotaSnapshot = cloudBilling.quota;
      error.streamComplete = sawDone || Boolean(finishReason);
      const budget = modelOutputBudget(provider, body);
      error.outputTokenLimit = budget.limit;
      error.maxOutputTokens = budget.maximum;
      // Repairing a Cloud response requires the complete, settled stream.
        error.safeToRepair = provider.kind !== "aporia-cloud" || sawDone;
        if (sawDone && settledQuotaExhausted(cloudBilling)) {
          error.cloudQuota = { temporary: false, reason: "quota", truncated: true };
        } else if (code === "PROVIDER_FINISH_LENGTH" && sawDone && cloudBilling?.billing === "settled" &&
            ["provider", "reconciled"].includes(cloudBilling.usageState) &&
            ["quota", "daily-budget"].includes(cloudBilling.admission?.limitReason)) {
          error.cloudQuota = { temporary: false, reason: cloudBilling.admission.limitReason, truncated: true };
        }
      error.partialToolCalls = toolCalls.some(Boolean);
      // Persist only structural progress, never execute/retain malformed arguments
      // as tool calls or treat differing call IDs as progress.
      error.toolProtocolProgress = { completeArguments: toolCalls.filter(Boolean).filter(call => {
        try { const value = JSON.parse(call.function?.arguments || '{}'); return value && typeof value === 'object' && !Array.isArray(value); }
        catch { return false; }
      }).length };
      error.partialMessage = { content, ...(reasoningContent ? { reasoning_content: reasoningContent } : {}), ...(nativeState ? { aporiaNative: nativeState } : {}) };
      onEvent?.({ type: "response.incomplete", code, finishReason, usage });
      throw error;
    };
    if ((!sawDone && provider.kind === "aporia-cloud") || (!sawDone && !finishReason)) failIncomplete("PROVIDER_STREAM_INCOMPLETE");
    if (finishReason && !["stop", "tool_calls"].includes(finishReason)) failIncomplete(`PROVIDER_FINISH_${String(finishReason).toUpperCase()}`);
    const callIds = new Set();
    for (const call of toolCalls.filter(Boolean)) {
      try {
        if (!call.id || !call.function?.name || callIds.has(call.id)) throw new Error();
        callIds.add(call.id);
        const args = JSON.parse(call.function.arguments);
        if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error();
      } catch { failIncomplete("PROVIDER_TOOL_CALL_INCOMPLETE"); }
    }
    if (finishReason === "tool_calls" && !toolCalls.filter(Boolean).length) failIncomplete("PROVIDER_TOOL_CALL_INCOMPLETE");
    if (!toolCalls.filter(Boolean).length && !content.trim()) failIncomplete("MODEL_EMPTY_RESPONSE");

    const finalProgress = progress.reportUsage(usage, { final: true }) || progress.flush();
    if (recovery.snapshot().attempt > 0) recovery.noteProgress();
    await recovery.flush();
    if (finalProgress) onEvent?.({ type: 'response.progress', ...finalProgress });
    diagnosticOutcome = "completed";
    if (provider.kind === 'chatgpt-personal') provider.markPersonalModelVerified?.(body.model);
    return {
      finishReason: finishReason || (toolCalls.length ? "tool_calls" : "stop"),
      streamComplete: true,
      ...(sawDone && cloudBilling?.billing === "settled" && ["provider", "reconciled"].includes(cloudBilling.usageState)
        ? { cloudQuotaSnapshot: cloudBilling.quota } : {}),
      ...(sawDone && settledQuotaExhausted(cloudBilling) ? { cloudQuota: { temporary: false, reason: "quota", afterResponse: true } } : {}),
      message: {
        content,
        ...(nativeState ? { aporiaNative: nativeState } : {}),
        ...(reasoningContent
          ? { reasoning_content: reasoningContent }
          : {}),
        ...(toolCalls.length
          ? { tool_calls: toolCalls.filter(Boolean) }
          : {}),
      },
      usage,
    };
  } catch (error) {
    // EOF or socket reset after the last content frame: reconcile locally
    // before the outer loop can offer a retry. This GET never submits inference.
    if (!replay && !signal?.aborted && !controller.signal.aborted && requestIdentity?.draft && requestId &&
        (error.code === "PROVIDER_STREAM_INCOMPLETE" || error instanceof TypeError || error.code === "ECONNRESET")) {
      const deadline = AbortSignal.timeout(5000);
      const readSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      for (const wait of [0, 150, 450]) {
        try {
          if (wait) await waitForAbortableDelay(wait, readSignal);
          const res = await provider.authenticatedFetch('/v1/requests/' + encodeURIComponent(requestId), {method:'GET',signal:readSignal});
          if (!res.ok) { await res.body?.cancel(); break; }
          const payload = await res.json();
          const recovered = await restoreCloudCandidate(requestIdentity, payload.request || payload);
          if (recovered) { diagnosticOutcome = "completed"; return recovered; }
          if ((payload.request || payload).completedAt) break;
        } catch { break; }
      }
      error.retryable = false; error.noAutomaticRetry = true;
    }
    if (recoveryFailure) throw recoveryFailure;
    if (safeRetry) throw Object.assign(new Error('Original request was confirmed not dispatched; safe recovery requested.'), {
      code: 'MODEL_RESPONSE_SAFE_RETRY', retryable: false, safeToRepair: true, cloudRequestId: safeRetry.requestId,
    });
    if (receivedContent && !error.partialMessage) error.partialMessage = { content: receivedContent };
    if (observedUsage && !error.usage) error.usage = observedUsage;
    if (signal?.aborted) throw Object.assign(createAbortError(), { usage: observedUsage, partialMessage: { content: receivedContent } });
    if (providerErrorCategory(error) === "request-size") {
      Object.assign(error, requestSizeInfo(provider, body));
      error.message = `${provider.name} 请求体过大（HTTP ${error.status || 413}）：图片编码或历史内容超过了服务端限制。${error.safeToRepair === false
        ? "Cloud 尚未确认原请求未计费，已保留身份，不会自动重复生成。"
        : "将有限压缩历史后重试；若当前附件本身过大，请缩小或拆分。"}`;
    }
    if (provider.kind === "aporia-cloud" && error?.message === "DESKTOP_ACCOUNT_SIGNED_OUT") {
      throw createProviderError(provider, "DESKTOP_ACCOUNT_SIGNED_OUT", 401);
    }
    const recoveryState = recovery.snapshot();
    if (recoveryState.attempt > 0 && !['quota', 'authorization', 'context', 'request-size', 'output-limit', 'tool-protocol'].includes(providerErrorCategory(error))) {
      error.modelResponseRecovery = { ...recoveryState, connection: 'closed', receivedModelData: observedModelData };
      error.recoverModelConnection = signal => probeModelRequest(provider, requestId, signal);
      error.retryable = false;
      error.noAutomaticRetry = true;
    }
    if (error?.name === "AbortError") {
      const abortError = new Error(
        `${provider.name} request was interrupted.`,
      );
      abortError.retryable = !receivedStreamBytes;
      throw abortError;
    }
    if (error instanceof TypeError) {
      error.retryable = !receivedStreamBytes;
      error.requestNeverConnected = !receivedHeaders && !replay && !receivedStreamBytes && !observedModelData &&
        PRECONNECT_CODES.has(transportCauseCode(error));
    }
    throw error;
  } finally {
    recovery.dispose();
    signal?.removeEventListener("abort", handleAbort);
    // Do not let a slow local disk hold up task completion or tool execution.
    void diagnostic?.finish({ outcome: diagnosticOutcome, interrupted: signal?.aborted });
  }
}

export function cloudTraceHeaders(trace) {
  const entries = { "idempotency-key": trace.clientRequestId, "x-aporia-logical-request-id": trace.logicalRequestId,
    "x-aporia-task-id": trace.taskId, "x-aporia-run-id": trace.runId, "x-aporia-agent-id": trace.agentId || "main", "x-aporia-retry-of": trace.retryOf };
  return Object.fromEntries(Object.entries(entries).filter(([, value]) => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/.test(value)));
}
import { modelSupportsVision } from '../model-vision.js';
