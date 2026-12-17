import { createHash } from 'node:crypto';

const MAX_SCOPES = 12;
const MAX_ITEMS = 512;
const MAX_BYTES = 2 * 1024 * 1024;
const hash = json => createHash('sha256').update(json).digest('hex');
const itemKind = item => {
  if (['function_call', 'function_call_output', 'reasoning'].includes(item?.type)) return item.type;
  if (!['developer', 'system', 'user', 'assistant'].includes(item?.role)) return 'other';
  return item.content?.some?.(part => part.type === 'input_image') ? 'image' : item.role;
};

function fingerprint(wire) {
  const { input = [], tools = [], model, tool_choice, reasoning, ...settings } = wire.body;
  const items = [];
  let bytes = 0;
  for (const item of input) {
    if (items.length === MAX_ITEMS) break;
    const json = JSON.stringify(item);
    bytes += Buffer.byteLength(json);
    if (bytes > MAX_BYTES) break;
    items.push({ hash: hash(json), kind: itemKind(item) });
  }
  return { binding: wire.binding, total: input.length, tools: hash(JSON.stringify(tools)),
    config: hash(JSON.stringify({ model, tool_choice, reasoning, settings })), items };
}

// An adapter owns its own baselines. Retain only bounded in-memory digests of
// completed requests. Reports contain neither digests nor provider identifiers.
export function createResponsesPrefixTracker() {
  const baselines = new Map();
  let sequence = 0;
  return {
    compare(wire, scope = 'main') {
      const generation = ++sequence;
      const next = fingerprint(wire);
      const saved = baselines.get(scope);
      const previous = saved?.binding === next.binding ? saved : null;
      let shared = 0;
      while (previous && shared < previous.items.length && shared < next.items.length &&
          previous.items[shared].hash === next.items[shared].hash) shared++;
      const sampled = next.total > next.items.length || Boolean(previous && previous.total > previous.items.length);
      const toolsChanged = Boolean(previous && previous.tools !== next.tools);
      const settingsChanged = Boolean(previous && previous.config !== next.config);
      const earlierInputChanged = Boolean(previous && shared < previous.items.length && shared < next.items.length);
      const relation = !previous ? 'baseline'
        : toolsChanged ? 'tools_changed'
        : settingsChanged ? 'settings_changed'
        : earlierInputChanged ? 'input_changed'
        : sampled ? 'sample_limited'
        : next.total < previous.total ? 'input_shortened'
        : next.total > previous.total ? 'append_only' : 'identical';
      const report = { version: 1, relation, sharedInputItems: previous ? shared : null, inputItems: next.total,
        previousInputItems: previous?.total ?? null, toolsChanged, settingsChanged, sampled,
        ...(earlierInputChanged ? { firstChangedItem: shared + 1,
          previousKind: previous.items[shared].kind, nextKind: next.items[shared].kind } : {}) };
      return { report, commit() {
        if ((baselines.get(scope)?.generation || 0) > generation) return;
        baselines.delete(scope);
        baselines.set(scope, { ...next, generation });
        if (baselines.size > MAX_SCOPES) baselines.delete(baselines.keys().next().value);
      } };
    },
  };
}
