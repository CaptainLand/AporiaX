const unavailable = (code, message) => Object.assign(new Error(message), {
  code, retryable: false, noAutomaticRetry: true, safeToRepair: false,
});

// Main-process only. The run keeps its original route; a saved Key can change,
// but configuration edits must not send this run or its history to a new URL.
export function createProviderKeyReader(provider, { loadProviders, decryptKey }) {
  let encrypted, key;
  return async () => {
    let records;
    try { records = await loadProviders(); }
    catch { throw unavailable('PROVIDER_CREDENTIAL_UNAVAILABLE', '暂时无法读取 Provider 设置，未发送模型请求。'); }
    const record = records.find(candidate => candidate.id === provider.id);
    if (!record) throw unavailable('PROVIDER_CONFIG_REMOVED', '当前任务的 Provider 已删除。请选择要使用的模型，再继续。');
    const environmentKey = Boolean(record.environmentKey);
    if (record.kind !== provider.kind || record.baseUrl !== provider.baseUrl ||
        (record.protocol ?? 'chat-completions') !== provider.protocol ||
        environmentKey !== Boolean(provider.environmentKey) ||
        (!environmentKey && record.createdAt !== provider.createdAt)) {
      throw unavailable('PROVIDER_CONFIG_CHANGED', '当前任务的 Provider 接入方式已变化。请确认模型设置后再继续；未使用新地址发送原任务。');
    }
    const decrypt = () => {
      try { return decryptKey(record); }
      catch { throw unavailable('PROVIDER_CREDENTIAL_UNAVAILABLE', '无法读取此 Provider 的凭证，未发送模型请求。'); }
    };
    if (environmentKey) return decrypt();
    if (key === undefined || encrypted !== record.encryptedKey) {
      key = decrypt();
      encrypted = record.encryptedKey;
    }
    return key;
  };
}

const requestKeys = new WeakMap();

// Pin a logical inference (including environment retries) in memory only. Do
// not add the secret to the persisted loop identity, events or request body.
export async function snapshotProviderKey(provider, request, signal) {
  const { readApiKey } = provider;
  if (provider.kind !== 'openai-compatible' || typeof readApiKey !== 'function') return provider;
  signal?.throwIfAborted();
  let keys;
  if (request) {
    keys = requestKeys.get(request);
    if (!keys) requestKeys.set(request, keys = new Map());
  }
  let pending = keys?.get(readApiKey);
  if (!pending) {
    pending = readApiKey();
    keys?.set(readApiKey, pending);
  }
  let apiKey;
  try { apiKey = await pending; }
  catch (error) {
    if (keys?.get(readApiKey) === pending) keys.delete(readApiKey);
    throw error;
  }
  signal?.throwIfAborted();
  const snapshot = { ...provider, apiKey };
  delete snapshot.readApiKey;
  return snapshot;
}
