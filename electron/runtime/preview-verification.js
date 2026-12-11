import { setTimeout as delay } from 'node:timers/promises';

export const PREVIEW_TEST_TOOL = 'browser_test_sequence';
const actions = Object.freeze({ click: 'browser_click', press: 'browser_press', select: 'browser_select', assert: 'browser_snapshot' });
const locatorKeys = ['selector', 'role', 'name', 'label', 'text', 'placeholder'];
const properties = ['visible', 'text', 'value', 'checked', 'aria-pressed', 'aria-valuetext', 'aria-selected', 'disabled'];
const keys = ['Enter', 'Escape', 'Space', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Tab'];
const fields = { press: ['key'], select: ['values', 'by'], assert: ['property', 'equals', 'contains', 'stable_ms'], click: [] };
const MAX_STEPS = 12;
const primitive = value => typeof value === 'string' && value.length <= 160 || typeof value === 'boolean' ||
  typeof value === 'number' && Number.isFinite(value);
const record = value => value && typeof value === 'object' && !Array.isArray(value);

export function supportsLocalPreviewVerification(provider) {
  if (provider.kind === 'chatgpt-personal') return true;
  if (provider.kind !== 'openai-compatible' || provider.vendor !== 'deepseek' ||
      !['chat-completions', 'deepseek-chat'].includes(provider.protocol ?? 'chat-completions')) return false;
  try {
    const endpoint = new URL(provider.baseUrl);
    return endpoint.origin === 'https://api.deepseek.com' && !endpoint.username && !endpoint.password;
  } catch { return false; }
}

export function samePreviewDocument(expected, actual) {
  try {
    const base = new URL(expected), now = new URL(actual);
    return base.protocol === 'http:' && !base.username && !base.password && !now.username && !now.password &&
      base.origin === now.origin && base.pathname === now.pathname && base.search === now.search;
  } catch { return false; }
}

export function previewTestDefinition(isAllowed) {
  if (!isAllowed('browser_snapshot')) return null;
  return { type: 'function', function: { name: PREVIEW_TEST_TOOL,
    description: 'Verify the current task-owned local HTML shown by present_to_user. No browser_open needed. click needs a locator; press needs key; select needs a locator and values; assert needs a locator, property, and equals, contains or stable_ms. Stop at first failure; inspect before retrying and send only remaining checks.',
    parameters: { type: 'object', required: ['steps'], additionalProperties: false, properties: {
      steps: { type: 'array', minItems: 1, maxItems: MAX_STEPS, items: { type: 'object', required: ['action'], additionalProperties: false,
        properties: {
          action: { type: 'string', enum: Object.keys(actions).filter(action => isAllowed(actions[action])) },
          ...Object.fromEntries(locatorKeys.map(name => [name, { type: 'string', maxLength: 500 }])),
          key: { type: 'string', enum: keys }, values: { type: 'array', items: { type: 'string', maxLength: 160 }, minItems: 1, maxItems: 8 },
          by: { type: 'string', enum: ['value', 'label'] }, property: { type: 'string', enum: properties },
          equals: { anyOf: [{ type: 'string', maxLength: 160 }, { type: 'number' }, { type: 'boolean' }] },
          contains: { type: 'string', minLength: 1, maxLength: 160 },
          stable_ms: { type: 'integer', minimum: 50, maximum: 1500, description: 'For assert: compare two samples of the same control after waiting locally.' },
        },
      } },
    } },
  } };
}

export function parsePreviewTest(input, isAllowed) {
  const invalid = (step, field, guidance) => {
    throw Object.assign(Error(`Invalid preview ${step === null ? 'test' : `step ${step}`} (${field}): ${guidance}`),
      { code: 'PREVIEW_TEST_INPUT_INVALID', previewStep: step, previewField: field });
  };
  if (!record(input) || Object.keys(input).some(key => key !== 'steps') || !Array.isArray(input.steps) || !input.steps.length || input.steps.length > MAX_STEPS)
    invalid(null, 'steps', 'Provide only an ordered list of 1–12 preview steps. No browser actions ran.');
  return input.steps.map((step, index) => {
    const bad = (field, guidance) => invalid(index + 1, field, guidance);
    if (!record(step) || !Object.hasOwn(actions, step.action)) bad('action', 'Use click, press, select or assert.');
    const { action, ...args } = step;
    if (!isAllowed(actions[action])) throw Error(`Preview step ${index + 1} is unavailable under the current tool permissions.`);
    const unexpected = Object.keys(args).find(key => !locatorKeys.includes(key) && !fields[action].includes(key));
    if (unexpected !== undefined) bad(JSON.stringify(unexpected.slice(0, 40)),
      `Not valid for ${action}. Only locator fields${fields[action].length ? ` plus ${fields[action].join(', ')}` : ''} are allowed.`);
    for (const key of locatorKeys) if (key in args && (typeof args[key] !== 'string' || !args[key].trim() || args[key].length > 500))
      bad(key, 'Use non-empty text, up to 500 characters.');
    if (action !== 'press' && !['selector', 'role', 'label', 'text', 'placeholder'].some(key => args[key]))
      bad('locator', 'Provide selector, role, label, text or placeholder; name only refines a locator.');
    if (action === 'press' && !keys.includes(args.key)) bad('key', `Use one of ${keys.join(', ')}. Do not pass key chords or hold duration.`);
    if (action === 'select') {
      if (!Array.isArray(args.values) || !args.values.length || args.values.length > 8 || args.values.some(value => typeof value !== 'string' || value.length > 160))
        bad('values', 'Use 1–8 strings, each at most 160 characters.');
      if (args.by !== undefined && !['label', 'value'].includes(args.by)) bad('by', 'Use label or value.');
    }
    if (action === 'assert') {
      if (!properties.includes(args.property)) bad('property', `Use one of ${properties.join(', ')}.`);
      if (args.equals !== undefined && !primitive(args.equals)) bad('equals', 'Use a string (up to 160 characters), finite number or boolean.');
      if (args.contains !== undefined && (typeof args.contains !== 'string' || !args.contains.length || args.contains.length > 160))
        bad('contains', 'Use non-empty text, up to 160 characters.');
      if (args.stable_ms !== undefined && (!Number.isInteger(args.stable_ms) || args.stable_ms < 50 || args.stable_ms > 1500))
        bad('stable_ms', 'Use an integer from 50 to 1500 milliseconds.');
      if (args.equals === undefined && args.contains === undefined && args.stable_ms === undefined)
        bad('assertion', 'Provide equals, contains or stable_ms in addition to property.');
    }
    return { action, tool: actions[action], args };
  });
}

export async function runPreviewTest({ steps, dispatch, observe, assertActive, onStep = () => {}, signal, shouldYield }) {
  const results = [];
  for (const [index, step] of steps.entries()) {
    const stepNumber = index + 1;
    signal?.throwIfAborted();
    if (shouldYield?.()) return { passed: false, interrupted: true, passedThrough: index, nextStep: stepNumber, steps: results, notRun: steps.length - index };
    onStep({ index, step, status: 'started' });
    let receipt;
    let dispatched = false;
    try {
      await assertActive();
      const evidence = step.action !== 'assert' ? null : async () => {
        const before = await observe(step.args);
        if (!before?.found) return { passed: false, reason: 'No visible matching control.' };
        if (!primitive(before.value)) return { passed: false, reason: 'The chosen property is not available on this control.' };
        const check = value => (step.args.equals === undefined || String(value) === String(step.args.equals)) &&
          (step.args.contains === undefined || String(value).includes(step.args.contains));
        if (!check(before.value)) return { passed: false, reason: 'Observed value did not match.', observed: before.value,
          ...(step.args.equals !== undefined ? { expected: step.args.equals } : {}),
          ...(step.args.contains !== undefined ? { expectedContains: step.args.contains } : {}) };
        if (!step.args.stable_ms) return { passed: true, observed: before.value };
        await delay(step.args.stable_ms, undefined, { signal });
        if (shouldYield?.()) return { passed: false, reason: 'Task updated before the second measurement.' };
        await assertActive();
        const after = await observe(step.args);
        const passed = Boolean(after?.found && Object.is(before.value, after.value));
        return { passed, ...(!passed ? { reason: 'Control changed or disappeared during the stability check.' } : {}), observed: before.value,
          secondSample: after?.found ? after.value : null, intervalMs: step.args.stable_ms };
      };
      dispatched = true;
      const value = await dispatch(step, index, evidence);
      if (value?.error || value?.skipped || value?.isError || value?.timedOut) throw Error(value.error || 'Browser step did not complete.');
      await assertActive();
      receipt = { step: stepNumber, action: step.action, ...(evidence ? value : { passed: true,
        ...(Array.isArray(value?.selected) ? { selected: value.selected.slice(0, 8).map(item => String(item).slice(0, 160)) } : {}) }) };
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) {
        onStep({ index, step, status: 'completed', receipt: { passed: false, reason: 'Task interrupted.' } });
        throw error;
      }
      receipt = { step: stepNumber, action: step.action, passed: false, reason: String(error?.message || error).slice(0, 240) };
    }
    results.push(receipt);
    onStep({ index, step, status: 'completed', receipt });
    if (!receipt.passed) return { passed: false, passedThrough: index, failedStep: stepNumber, steps: results, notRun: steps.length - stepNumber,
      ...(dispatched && step.action !== 'assert' ? { effectUncertain: true } : {}),
      next: 'Inspect the current page before retrying; do not replay passed steps or repeat an uncertain action blindly.' };
  }
  return { passed: true, passedThrough: steps.length, steps: results, notRun: 0 };
}
