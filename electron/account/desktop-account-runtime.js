import { cloudModelAvailability, cloudVisionAvailability } from "../../shared/cloud-availability.js";
import { loadCloudEndpoints, sessionMatchesEndpoints } from "./cloud-endpoints.js";
import { compareVersions } from "../app-update-core.js";
import { app, safeStorage, shell } from "electron";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { hostname } from "node:os";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { cleanupLegacyMobileData } from "./legacy-mobile-cleanup.js";
import { createCloudModelQueue } from "./cloud-model-queue.js";
import { historyQuery, projectRequestHistory } from "./request-history.js";
import { communityMarketRequest } from "../community/market.js";
import { isPreDispatchCloudAuthRejection, noteCloudAuthRecovery } from "../../shared/cloud-auth-response.js";
import {
  APORIAX_DESKTOP_CLIENT_ID,
  buildDesktopAuthorizationUrl,
  createDesktopPkce,
  parseDesktopLoopbackCallback,
  projectAccountSnapshot,
} from "./desktop-account-core.js";
const REQUEST_TIMEOUT_MS = 15_000;
const LOGIN_TIMEOUT_MS = 150_000;
const ACCESS_REFRESH_LEEWAY_MS = 30_000;
const INSTALLATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function emptySnapshot(extra = {}) {
  return {
    status: "anonymous",
    profile: null,
    quota: null,
    models: [],
    usage: null,
    invites: null,
    device: null,
    session: null,
    error: "",
    ...extra,
  };
}

function responseError(payload, status, fallback) {
  const message = payload?.error?.message || payload?.error || payload?.message || fallback;
  const error = new Error(String(message || `HTTP_${status}`));
  error.status = status;
  error.payload = payload;
  return error;
}

function accountSessionError(code = 'DESKTOP_ACCOUNT_SIGNED_OUT') {
  return Object.assign(new Error(code), { code, status: code === 'DESKTOP_ACCOUNT_CHANGED' ? 403 : 401,
    retryable: false, safeToRepair: false });
}

async function parseJson(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function createDesktopAccountRuntime(options = {}) {
  const endpoints = loadCloudEndpoints(options);
  const { accountApiUrl: apiBaseUrl, accountWebUrl: webBaseUrl, modelGatewayUrl: modelGatewayBaseUrl } = endpoints;
  const userDataPath = app.getPath("userData");
  const sessionPath = join(userDataPath, "aporiax-account-session.json");
  const installationPath = join(userDataPath, "aporiax-installation.json");
  // Only obsolete companion caches are removed; task history is never touched.
  const legacyCleanup = cleanupLegacyMobileData(userDataPath);
  let accessToken = "";
  let accessExpiresAt = 0;
  let accessReceivedAt = null;
  let currentSnapshot = emptySnapshot();
  let bootstrapPromise = null;
  let refreshPromise = null;
  let loginPromise = null;
  let accountPagePromise = null;
  let activeServer = null;
  let installationIdPromise = null;
  let historyEpoch = 0;
  const modelQueue = createCloudModelQueue();

  async function request(path, { method = "GET", body, token = "", timeout = REQUEST_TIMEOUT_MS, authorize } = {}) {
    await options.ensureConnection?.();
    const headers = new Headers({ Accept: "application/json" });
    headers.set("X-Aporia-Desktop-Version", app.getVersion());
    if (body !== undefined) headers.set("Content-Type", "application/json");
    const send = bearer => {
      if (bearer) headers.set("Authorization", `Bearer ${bearer}`);
      return fetch(`${apiBaseUrl}${path}`, {
        method,
        headers,
        cache: "no-store",
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
    };
    const response = await (authorize ? authorize(send) : send(token));
    const payload = await parseJson(response);
    if (!response.ok) throw responseError(payload, response.status, "APORIAX_CLOUD_REQUEST_FAILED");
    return payload;
  }

  async function getOrCreateInstallationId() {
    if (installationIdPromise) return installationIdPromise;
    installationIdPromise = (async () => {
      try {
        const record = JSON.parse(await readFile(installationPath, "utf8"));
        if (INSTALLATION_ID_PATTERN.test(String(record?.installationId || ""))) {
          return String(record.installationId).toLowerCase();
        }
      } catch (error) {
        if (error?.code !== "ENOENT") {
          // Invalid/corrupt local identity is replaced with a fresh random id.
        }
      }

      const installationId = randomUUID();
      await mkdir(dirname(installationPath), { recursive: true });
      await writeFile(
        installationPath,
        JSON.stringify({ version: 1, installationId }),
        { encoding: "utf8", mode: 0o600 },
      );
      return installationId;
    })().catch((error) => {
      installationIdPromise = null;
      throw error;
    });
    return installationIdPromise;
  }

  function decryptStoredRefresh(record) {
    if (!record?.encryptedRefreshToken) return "";
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error("SECURE_STORAGE_UNAVAILABLE");
    }
    return safeStorage.decryptString(Buffer.from(record.encryptedRefreshToken, "base64"));
  }

  async function readStoredRefreshToken() {
    try {
      const record = JSON.parse(await readFile(sessionPath, "utf8"));
      if (!sessionMatchesEndpoints(record, endpoints)) return "";
      return decryptStoredRefresh(record);
    } catch (error) {
      if (error?.code === "ENOENT") return "";
      if (error?.message === "SECURE_STORAGE_UNAVAILABLE") throw error;
      return "";
    }
  }

  async function storeRefreshToken(refreshToken) {
    if (!refreshToken) throw new Error("DESKTOP_REFRESH_TOKEN_MISSING");
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error("SECURE_STORAGE_UNAVAILABLE");
    }
    const encryptedRefreshToken = safeStorage
      .encryptString(refreshToken)
      .toString("base64");
    await mkdir(dirname(sessionPath), { recursive: true });
    await writeFile(
      sessionPath,
      JSON.stringify({ version: 2, endpointScope: endpoints.sessionScope, encryptedRefreshToken }),
      "utf8",
    );
  }

  async function clearStoredSession() {
    historyEpoch += 1;
    accessToken = "";
    accessExpiresAt = 0;
    accessReceivedAt = null;
    currentSnapshot = emptySnapshot();
    try {
      await rm(sessionPath, { force: true });
    } catch {
      // Installation identity deliberately survives sign-out.
    }
  }

  async function rotateRefreshToken(explicitRefreshToken = "") {
    if (refreshPromise) return refreshPromise;
    const epoch = historyEpoch;
    refreshPromise = (async () => {
      const refreshToken = explicitRefreshToken || await readStoredRefreshToken();
      if (!refreshToken) return null;
      try {
        const result = await request("/auth/refresh", {
          method: "POST",
          body: { refreshToken, clientType: "desktop" },
        });
        if (!result?.accessToken || !result?.refreshToken) {
          throw new Error("DESKTOP_REFRESH_RESPONSE_INVALID");
        }
        assertAccountEpoch(epoch);
        await storeRefreshToken(result.refreshToken);
        assertAccountEpoch(epoch);
        setAccessToken(result);
        return result;
      } catch (error) {
        if (epoch === historyEpoch && error?.status === 401 && error?.message === "SESSION_INVALID") {
          await clearStoredSession();
          return null;
        }
        throw error;
      }
    })().finally(() => {
      refreshPromise = null;
    });
    return refreshPromise;
  }

  function setAccessToken(result) {
    accessToken = result.accessToken;
    accessExpiresAt = Date.parse(result.accessExpiresAt) || 0;
    accessReceivedAt = Date.now();
  }

  function assertAccountEpoch(epoch) {
    if (epoch !== historyEpoch) throw accountSessionError('DESKTOP_ACCOUNT_CHANGED');
  }

  async function requestAccessToken(epoch) {
    if (refreshPromise) await refreshPromise;
    if (!accessToken || (accessExpiresAt && accessExpiresAt <= Date.now() + ACCESS_REFRESH_LEEWAY_MS)) {
      assertAccountEpoch(epoch);
      await rotateRefreshToken();
    }
    if (!accessToken) throw accountSessionError();
    assertAccountEpoch(epoch);
    return accessToken;
  }

  async function withCurrentAccessToken(epoch, send) {
    for (;;) {
      assertAccountEpoch(epoch);
      const token = await requestAccessToken(epoch);
      assertAccountEpoch(epoch);
      // A concurrent refresh may have started or finished while the await
      // above yielded. Do not dispatch with a credential about to be replaced.
      if (refreshPromise || token !== accessToken) continue;
      return send(token, accessReceivedAt);
    }
  }

  async function refreshRejectedAccessToken(rejectedToken, epoch) {
    if (refreshPromise) await refreshPromise;
    if (!accessToken) throw accountSessionError();
    assertAccountEpoch(epoch);
    // A delayed 401 can belong to the previous token. Rotating again would
    // invalidate the fresh access token already in use by other calls.
    if (accessToken === rejectedToken) await rotateRefreshToken();
    if (!accessToken || accessToken === rejectedToken) throw accountSessionError();
    assertAccountEpoch(epoch);
  }

  async function authenticatedRequest(path, options = {}, retry = true) {
    const epoch = historyEpoch;
    let sentToken;
    const send = () => request(path, { ...options, authorize: dispatch => withCurrentAccessToken(epoch, token => {
      sentToken = token;
      return dispatch(token);
    }) });
    try {
      return await send();
    } catch (error) {
      if (retry && sentToken && error?.status === 401) {
        await refreshRejectedAccessToken(sentToken, epoch);
        return send();
      }
      throw error;
    }
  }

  async function authenticatedFetch(baseUrl, path, init = {}, retry = true, epoch = historyEpoch, onCloudAuthState) {
    init.signal?.throwIfAborted();
    await options.ensureConnection?.();
    if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) {
      throw new Error("APORIAX_AUTHENTICATED_PATH_INVALID");
    }
    const headers = new Headers(init.headers || {});
    headers.set("X-Aporia-Desktop-Version", app.getVersion());
    let sentToken, credentialAgeMs;
    const response = await withCurrentAccessToken(epoch, (token, receivedAt) => {
      init.signal?.throwIfAborted();
      sentToken = token;
      credentialAgeMs = receivedAt === null ? null : Math.max(0, Date.now() - receivedAt);
      headers.set("Authorization", `Bearer ${token}`);
      return fetch(`${baseUrl}${path}`, { ...init, headers, cache: "no-store" });
    });
    if (response.status === 401 && retry) {
      const method = String(init.method || 'GET').toUpperCase();
      const readOnly = method === 'GET' || method === 'HEAD';
      let preDispatch = false;
      if (!readOnly) {
        if (path !== '/v1/chat/completions' || !headers.has('Idempotency-Key')) return response;
        const requestId = response.headers.get('x-aporia-request-id');
        if (!requestId) {
          const payload = await response.clone().json().catch(() => null);
          preDispatch = isPreDispatchCloudAuthRejection(response.status, payload);
        }
      }
      init.signal?.throwIfAborted();
      if (!readOnly) onCloudAuthState?.({ stage: 'refreshing', httpStatus: 401, credentialAgeMs,
        rejection: preDispatch ? 'before-dispatch' : 'unconfirmed' });
      try {
        await refreshRejectedAccessToken(sentToken, epoch);
        init.signal?.throwIfAborted();
      } catch (error) {
        init.signal?.throwIfAborted();
        if (readOnly || error?.code === 'DESKTOP_ACCOUNT_CHANGED' || error?.message === 'DESKTOP_ACCOUNT_CHANGED') {
          await response.body?.cancel().catch(() => {});
          throw error;
        }
        onCloudAuthState?.({ stage: 'failed' });
        return noteCloudAuthRecovery(response, { refresh: 'failed', replayed: false });
      }
      // Updating the account session never authorizes repeating inference.
      // The caller still owns the original request identity and its receipts.
      const assertSession = () => assertAccountEpoch(epoch);
      if (!readOnly && !preDispatch) return noteCloudAuthRecovery(response, { refresh: 'ready', replayed: false, assertSession });
      try {
        await response.body?.cancel();
      } catch {
        // The response may already be fully consumed by the runtime.
      }
      if (!readOnly) onCloudAuthState?.({ stage: 'retrying' });
      const retryResponse = await authenticatedFetch(baseUrl, path, init, false, epoch);
      if (!readOnly) onCloudAuthState?.({ stage: retryResponse.ok ? 'recovered' : 'pending' });
      return readOnly ? retryResponse : noteCloudAuthRecovery(retryResponse, { refresh: 'ready', replayed: true, assertSession });
    }
    return response;
  }

  async function fetchModelGateway(path, init = {}) {
    const { cloudAuthSessionGuard, cloudAuthRecoveryAttempt, ...requestInit } = init;
    cloudAuthSessionGuard?.();
    init = requestInit;
    if (!endpoints.configured) throw new Error("APORIAX_CLOUD_ENDPOINTS_NOT_CONFIGURED");
    // This authenticated transport is for inference and billing reconciliation,
    // not a generic Cloud upload/remote-control tunnel.
    const recoveryRead = (init.method ?? 'GET').toUpperCase() === 'GET' && init.body == null &&
      /^\/v1\/requests\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?:\/output)?$/i.test(path);
    if (!["/v1/chat/completions", "/v1/capabilities", "/v1/capabilities/vision"].includes(path) && !recoveryRead) {
      throw new Error("APORIAX_MODEL_GATEWAY_PATH_NOT_ALLOWED");
    }
    if (path === "/v1/chat/completions") {
      await bootstrap();
      if (Date.now() - (currentSnapshot.availabilityCheckedAt || 0) > 30_000) await refreshAvailability();
      cloudAuthSessionGuard?.();
      const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
      const imageInput = body.messages?.some(message => Array.isArray(message.content) && message.content.some(part => part.type === "image_url"));
      const state = imageInput && body.model === "aporia-cloud-default"
        ? cloudVisionAvailability(currentSnapshot) : cloudModelAvailability(currentSnapshot, body.model);
      if (!state.available) throw Object.assign(new Error(state.reason), { code: state.reason, retryable: false });
      const headers = new Headers(init.headers);
      if (!headers.has("Idempotency-Key")) headers.set("Idempotency-Key", randomUUID());
      init = { ...init, headers };
      const { onCloudQueue, onCloudAuthState, ...wireInit } = init;
      const owner = currentSnapshot.profile?.id;
      const epoch = historyEpoch;
      return modelQueue.run(() => {
        cloudAuthSessionGuard?.();
        if (owner !== currentSnapshot.profile?.id) throw accountSessionError('DESKTOP_ACCOUNT_CHANGED');
        return authenticatedFetch(modelGatewayBaseUrl, path, wireInit, !cloudAuthRecoveryAttempt, epoch, onCloudAuthState);
      }, { signal: init.signal, onQueue: onCloudQueue,
        getLimits: () => currentSnapshot.gatewayCapabilities?.modelGateway?.concurrency });
    }
    return authenticatedFetch(modelGatewayBaseUrl, path, init, !cloudAuthRecoveryAttempt);
  }
  let availabilityPromise;
  async function readAvailability() {
    const [models, quota, capabilities, gateway] = await Promise.all([
      authenticatedRequest("/models").catch(() => null),
      authenticatedRequest("/quota/weekly").catch(() => null),
      authenticatedRequest("/capabilities").catch(() => null),
      authenticatedFetch(modelGatewayBaseUrl, "/v1/capabilities", { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
        .then(async response => ({ status: response.status, body: response.ok ? await parseJson(response) : null }))
        .catch(() => ({ status: 0, body: null })),
    ]);
    return { models, quota, capabilities,
      gatewayCapabilities: gateway.body?.protocolVersion === 1 && Array.isArray(gateway.body.models) ? gateway.body : null,
      gatewayStatus: gateway.status === 404 ? "legacy" : gateway.body?.protocolVersion === 1 && Array.isArray(gateway.body.models) ? "verified" : "unavailable",
      availabilityCheckedAt: Date.now() };
  }
  async function refreshAvailability() {
    return availabilityPromise ||= readAvailability().then(info => { currentSnapshot = { ...currentSnapshot, ...info }; return currentSnapshot; })
      .finally(() => { availabilityPromise = null; });
  }

  async function hydrateAccount() {
    const epoch = historyEpoch;
    const [me, availability, usage, devices, invites] = await Promise.all([
      authenticatedRequest("/me"), readAvailability(),
      authenticatedRequest("/usage/summary?days=7").catch(() => null),
      authenticatedRequest("/devices"),
      authenticatedRequest("/invites", { timeout: 3000 }).catch(() => null),
    ]);
    if (epoch !== historyEpoch) throw new Error("DESKTOP_ACCOUNT_CHANGED");
    currentSnapshot = { ...projectAccountSnapshot({ me, ...availability, usage, devices, invites }),
      ...availability, endpointSource: endpoints.source, error: "" };
    return currentSnapshot;
  }

  async function bootstrap() {
    await legacyCleanup;
    if (bootstrapPromise) return bootstrapPromise;
    bootstrapPromise = (async () => {
      try {
        const refreshToken = await readStoredRefreshToken();
        if (!refreshToken) {
          currentSnapshot = emptySnapshot();
          return currentSnapshot;
        }
        const refreshed = await rotateRefreshToken(refreshToken);
        if (!refreshed) return currentSnapshot;
        return await hydrateAccount();
      } catch (error) {
        currentSnapshot = emptySnapshot({
          status: "error",
          error: error?.message || "APORIAX_ACCOUNT_BOOTSTRAP_FAILED",
          hasStoredSession: Boolean(await readStoredRefreshToken().catch(() => "")),
        });
        return currentSnapshot;
      }
    })();
    return bootstrapPromise;
  }

  function closeActiveServer() {
    if (!activeServer) return;
    try {
      activeServer.close();
    } catch {
      // Listener may already be closed by the callback path.
    }
    activeServer = null;
  }

  async function waitForBrowserCallback({ state, codeChallenge }) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;

      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        closeActiveServer();
        if (error) reject(error);
        else resolve(value);
      };

      const server = createServer((requestMessage, response) => {
        try {
          const address = server.address();
          const port = typeof address === "object" && address ? address.port : 0;
          const callbackUrl = new URL(requestMessage.url || "/", `http://127.0.0.1:${port}`);
          if (callbackUrl.pathname !== "/callback") {
            response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
            response.end("Not found");
            return;
          }
          const redirectUri = `http://127.0.0.1:${port}/callback`;
          const result = parseDesktopLoopbackCallback(callbackUrl.toString(), {
            redirectUri,
            state,
          });
          response.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          });
          response.end(`<!doctype html><meta charset="utf-8"><title>AporiaX</title><style>body{font-family:system-ui;background:#0d1117;color:#e6edf3;display:grid;place-items:center;height:100vh;margin:0}main{text-align:center;max-width:520px;padding:32px}h1{font-size:24px}p{color:#9da7b3}</style><main><h1>${result.canceled ? "Sign-in canceled" : "Authorization returned to AporiaX Desktop"}</h1><p>${result.canceled ? "You can return to AporiaX Desktop." : "AporiaX is completing sign-in. Return to the app to see the final result."}</p></main>`);
          finish(null, { ...result, redirectUri });
        } catch (error) {
          response.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
          response.end("Invalid AporiaX Desktop callback.");
          finish(error);
        }
      });

      activeServer = server;
      server.once("error", (error) => finish(error));
      server.listen(0, "127.0.0.1", async () => {
        try {
          const address = server.address();
          const port = typeof address === "object" && address ? address.port : 0;
          if (!port) throw new Error("DESKTOP_LOOPBACK_LISTENER_FAILED");
          const redirectUri = `http://127.0.0.1:${port}/callback`;
          const authorizationUrl = buildDesktopAuthorizationUrl({
            webBaseUrl,
            redirectUri,
            codeChallenge,
            state,
            deviceName: hostname() || "AporiaX Desktop",
            platform: process.platform,
            appVersion: app.getVersion(),
          });
          await shell.openExternal(authorizationUrl);
        } catch (error) {
          finish(error);
        }
      });

      timer = setTimeout(() => finish(new Error("DESKTOP_LOGIN_TIMEOUT")), LOGIN_TIMEOUT_MS);
    });
  }

  async function startBrowserLogin() {
    if (!endpoints.configured) throw new Error("APORIAX_CLOUD_ENDPOINTS_NOT_CONFIGURED");
    if (loginPromise) return loginPromise;
    historyEpoch += 1;
    loginPromise = (async () => {
      await options.ensureConnection?.();
      const beta = await request("/beta/status").catch(error => {
        if (error?.status === 404) return null;
        throw error;
      });
      const minimum = beta?.desktopUpdate?.minimumVersion;
      if (minimum && compareVersions(app.getVersion(), minimum) < 0) throw new Error("DESKTOP_UPDATE_REQUIRED");
      const installationId = await getOrCreateInstallationId();
      const { codeVerifier, codeChallenge, state } = createDesktopPkce();
      const callback = await waitForBrowserCallback({ state, codeChallenge });
      if (callback.canceled) return { ...currentSnapshot, canceled: true };
      const tokenResult = await request("/auth/desktop/token", {
        method: "POST",
        body: {
          clientId: APORIAX_DESKTOP_CLIENT_ID,
          code: callback.code,
          codeVerifier,
          redirectUri: callback.redirectUri,
          installationId,
        },
      });
      if (!tokenResult?.accessToken || !tokenResult?.refreshToken) {
        throw new Error("DESKTOP_TOKEN_RESPONSE_INVALID");
      }
      await storeRefreshToken(tokenResult.refreshToken);
      setAccessToken(tokenResult);
      const hydrated = await hydrateAccount();
      bootstrapPromise = Promise.resolve(hydrated);
      return hydrated;
    })().catch((error) => {
      currentSnapshot = {
        ...currentSnapshot,
        error: error?.message || "DESKTOP_LOGIN_FAILED",
      };
      throw error;
    }).finally(() => {
      loginPromise = null;
      closeActiveServer();
    });
    return loginPromise;
  }

  function openAccountCenter() {
    if (!endpoints.configured) return Promise.reject(new Error("APORIAX_CLOUD_ENDPOINTS_NOT_CONFIGURED"));
    if (accountPagePromise) return accountPagePromise;
    accountPagePromise = (async () => {
      await options.ensureConnection?.();
      // Fixed trusted route; never accept renderer URLs or put credentials in links.
      const url = new URL("account", `${webBaseUrl}/`);
      await shell.openExternal(url.toString());
      return { opened: true };
    })().finally(() => { accountPagePromise = null; });
    return accountPagePromise;
  }

  function communitySessionGuard(owner) {
    const epoch = historyEpoch;
    const assertOwner = () => {
      if (epoch !== historyEpoch || currentSnapshot.status !== 'authenticated' || currentSnapshot.profile?.id !== owner) {
        throw Error('COMMUNITY_ACCOUNT_CHANGED');
      }
    };
    assertOwner();
    return assertOwner;
  }

  async function getRequestHistory(input) {
    const path = historyQuery(input);
    const epoch = historyEpoch;
    const assertOwner = () => {
      if (epoch !== historyEpoch || currentSnapshot.status !== 'authenticated'
        || currentSnapshot.profile?.id !== input.accountId) throw new Error('ACCOUNT_HISTORY_SESSION_CHANGED');
    };
    assertOwner();
    try {
      const payload = await authenticatedRequest(path);
      assertOwner();
      return projectRequestHistory(payload);
    } catch (error) {
      // Do not leak upstream response bodies or messages through Electron IPC.
      assertOwner();
      throw new Error(error?.status === 404 ? 'ACCOUNT_HISTORY_UNAVAILABLE' : 'ACCOUNT_HISTORY_LOAD_FAILED');
    }
  }

  async function refresh() {
    // Refreshing the panel is a read, not a reason to invalidate a healthy
    // bearer that other model/availability requests may still be using.
    if (!bootstrapPromise) return bootstrap();
    await bootstrapPromise;
    if (!accessToken && !await rotateRefreshToken()) return currentSnapshot;
    const hydrated = await hydrateAccount();
    bootstrapPromise = Promise.resolve(hydrated);
    return hydrated;
  }

  async function signOut() {
    historyEpoch += 1;
    try {
      if (accessToken) {
        await request("/auth/logout", { method: "POST", token: accessToken });
      }
    } catch {
      // Local credential removal is authoritative for user-requested sign-out.
    }
    bootstrapPromise = null;
    await clearStoredSession();
    return currentSnapshot;
  }

  return {
    apiBaseUrl,
    webBaseUrl,
    modelGatewayBaseUrl,
    getSnapshot: bootstrap,
    startBrowserLogin,
    openAccountCenter,
    getRequestHistory,
    async setAvatarTemplate(input){
      if(!input||Object.keys(input).some(key=>!['accountId','template','initializeOnly'].includes(key))||!['main','explore','review','verify','builder','curator'].includes(input.template)||typeof input.accountId!=='string'||(input.initializeOnly!==undefined&&typeof input.initializeOnly!=='boolean'))throw Error('ACCOUNT_AVATAR_INVALID');
      const epoch=historyEpoch,owner=input.accountId;
      const assertOwner=()=>{if(epoch!==historyEpoch||currentSnapshot.status!=='authenticated'||currentSnapshot.profile?.id!==owner)throw Error('DESKTOP_ACCOUNT_CHANGED');};
      assertOwner();
      const body={avatarTemplate:input.template,...(input.initializeOnly?{initializeAvatarOnly:true}:{})};
      let result;
      try{result=await request('/me',{method:'PATCH',body,token:accessToken});}
      catch(error){assertOwner();if(error?.status!==401)throw Error('ACCOUNT_AVATAR_SAVE_FAILED');try{await rotateRefreshToken();assertOwner();result=await request('/me',{method:'PATCH',body,token:accessToken});}catch{assertOwner();throw Error('ACCOUNT_AVATAR_SAVE_FAILED');}}
      assertOwner();
      if(result?.id!==owner||!['main','explore','review','verify','builder','curator'].includes(result.avatarTemplate)||!Number.isFinite(Date.parse(result.avatarTemplateUpdatedAt)))throw Error('ACCOUNT_AVATAR_SAVE_FAILED');
      currentSnapshot={...currentSnapshot,profile:{...currentSnapshot.profile,avatarTemplate:result.avatarTemplate,avatarTemplateUpdatedAt:result.avatarTemplateUpdatedAt}};
      bootstrapPromise=Promise.resolve(currentSnapshot);return currentSnapshot;
    },
    communitySessionGuard,
    async openCommunity(accountId) {
      const guard=communitySessionGuard(accountId);
      await options.ensureConnection?.();
      guard();
      await shell.openExternal(new URL("community/", `${webBaseUrl}/`).toString());
    },
    async communityRepositoryRequest(action,input,accountId){
      const assertOwner=communitySessionGuard(accountId);
      const market=communityMarketRequest(action,input);
      const path=market?.path??(action==='list'?`/community/repository?page=${Number(input?.page)||0}`:action==='sync'?'/community/repository/sync':action==='content'&&/^[a-f0-9-]{36}$/i.test(input?.id)?`/community/repository/${input.id}/content`:null);
      if(!path)throw Error('COMMUNITY_INVALID_ACTION');
      const options=market?.options??(action==='sync'?{method:'POST',body:input,timeout:30000}:{});
      let result;
      try{result=await request(path,{...options,token:accessToken});}
      catch(error){assertOwner();if(error?.status!==401)throw error;await rotateRefreshToken();assertOwner();result=await request(path,{...options,token:accessToken});}
      assertOwner();return result;
    },
    fetchModelGateway,
    refresh,
    signOut,
    close: () => { closeActiveServer(); return options.closeConnection?.(); },
  };
}
