import { DELEGATED_NATIVE_TOOLS } from './delegated-capabilities.js';
export const ROLE_TEMPLATES = Object.freeze({
  subagent: { name: 'Subagent', description: '由 AporiaX 按任务分配目标，自主探索、实现和验证。', maxRounds: null, thinking: 'inherit' },
  explore: { name: '探奇', description: '读取项目，定位实现与证据。', maxRounds: null, thinking: 'inherit' },
  review: { name: '察微', description: '侧重检查正确性、安全与回归风险；修改需明确交办写入范围。', maxRounds: null, thinking: 'inherit' },
  verify: { name: '验准', description: '运行必要检查，报告命令、证据与未验证项。', maxRounds: null, thinking: 'inherit' },
  curator: { name: '知序', description: '从已验证成果整理可复用的项目知识。', maxRounds: null, thinking: 'inherit' },
  builder: { name: '搭匠', description: '在明确的写入范围和隔离工作区中实现改动。', maxRounds: null, thinking: 'inherit' },
});
export const NATIVE_ROLE_TOOLS = Object.freeze(Object.fromEntries(Object.keys(ROLE_TEMPLATES).map(role => [role, DELEGATED_NATIVE_TOOLS])));
const text = (value, max, label) => {
  if (typeof value !== 'string' || value.length > max) throw new Error(`${label}格式不正确或过长。`);
  return value.trim();
};
const integer = (value, min, max, label) => {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${label}必须为 ${min}–${max} 的整数。`);
  return value;
};
const strings = (value, label) => {
  if (!Array.isArray(value) || value.length > 64) throw new Error(`${label}列表无效。`);
  return [...new Set(value.map(item => text(item, 200, label)).filter(Boolean))];
};
export function defaultRole(id = 'subagent') {
  const template = ROLE_TEMPLATES[id];
  if (!template) throw new Error('未知角色模板。');
  return { id, name: template.name, description: template.description, instructions: '', template: id, enabled: true,
    model: 'inherit', thinking: id === 'subagent' ? 'inherit' : 'default', tools: null, skills: [], mcpTools: [], knowledge: 'off',
    maxRounds: null, maxRequests: null, maxTokens: null, maxSeconds: null, concurrency: id === 'builder' ? 6 : 2 };
}
export const DEFAULT_SUBAGENT_CONCURRENCY = 4;
export function defaultBuiltinRole(id) {
  return { ...defaultRole(id), enabled: id === 'subagent' };
}
export function defaultRoleSettings() {
  return { version: 1, schedulingVersion: 2, revision: 0, builderLimit: 2, maxActive: DEFAULT_SUBAGENT_CONCURRENCY, maxRequests: null,
    profiles: Object.keys(ROLE_TEMPLATES).map(defaultBuiltinRole) };
}
export function normalizeRole(input) {
  if (!input || typeof input !== 'object') throw new Error('角色配置无效。');
  const id = text(input.id, 64, '角色 ID');
  if (!/^[a-z][a-z0-9_-]{1,63}$/.test(id) || ['__proto__', 'constructor', 'prototype', 'main'].includes(id)) throw new Error('角色 ID 无效。');
  if (!Object.hasOwn(ROLE_TEMPLATES, input.template)) throw new Error('未知角色模板。');
  if (Object.hasOwn(ROLE_TEMPLATES, id) && id !== input.template) throw new Error('内置角色不能更改执行类别，请复制为新角色。');
  if (typeof input.enabled !== 'boolean') throw new Error('角色启用状态无效。');
  if (!['default', 'inherit', 'off', 'low', 'medium', 'high', 'xhigh', 'max'].includes(input.thinking)) throw new Error('思考档位无效。');
  if (!['off', 'read', 'write'].includes(input.knowledge)) throw new Error('知识权限无效。');
  const name = text(input.name, 80, '角色名称');
  if (!name) throw new Error('角色名称不能为空。');
  const tools = input.tools == null ? null : strings(input.tools, '内置工具');
  if (tools?.some(tool => !DELEGATED_NATIVE_TOOLS.includes(tool))) throw new Error('工具不属于可委派的原生能力。');
  return { id, name, template: input.template, enabled: input.enabled,
    description: text(input.description, 2000, '职责'), instructions: text(input.instructions, 16000, '指令'),
    model: text(input.model, 256, '模型') || 'inherit', thinking: input.thinking,
    tools, skills: strings(input.skills, 'Skills'), mcpTools: strings(input.mcpTools, 'MCP'), knowledge: input.knowledge,
    // Legacy round limits are deliberately retired, including saved task overrides.
    maxRounds: null, maxRequests: input.maxRequests == null ? null : integer(input.maxRequests, 1, 1000000, '请求上限'),
    maxTokens: input.maxTokens == null ? null : integer(input.maxTokens, 1024, 100000000, 'Token 上限'),
    maxSeconds: input.maxSeconds == null ? null : integer(input.maxSeconds, 10, 86400, '执行秒数'),
    concurrency: integer(input.concurrency, 1, 6, '角色并发') };
}
export function normalizeRoleSettings(value, { recovering = false } = {}) {
  if (!value || value.version !== 1 || !Array.isArray(value.profiles) || value.profiles.length > 65) throw new Error('专业角色配置格式无效。');
  const legacy = value.schedulingVersion !== 2;
  let roster = value.profiles;
  if (!roster.some(p => p.id === 'subagent' && p.template === 'subagent')) {
    // Old settings may already have 64 entries, including a user-defined
    // "subagent". Preserve the profile under a free ID instead of dropping it.
    let legacyId = 'subagent-legacy';
    while (roster.some(p => p.id === legacyId)) legacyId += 'x';
    if (roster.length > 64) throw new Error('专业角色配置格式无效。');
    roster = [defaultBuiltinRole('subagent'), ...roster.map(p => p.id === 'subagent'
      ? { ...p, id: legacyId } : !recovering && Object.hasOwn(ROLE_TEMPLATES, p.id) ? { ...p, enabled: false } : p)];
  }
  const profiles = roster.map(profile => normalizeRole({ ...profile,
    maxRequests: legacy && profile.maxRequests === 24 ? null : profile.maxRequests }));
  if (new Set(profiles.map(p => p.id)).size !== profiles.length) throw new Error('角色 ID 重复。');
  for (const id of Object.keys(ROLE_TEMPLATES)) if (!profiles.some(p => p.id === id)) throw new Error('内置角色只能禁用，不能删除。');
  return { version: 1, schedulingVersion: 2, revision: integer(value.revision, 0, Number.MAX_SAFE_INTEGER, '配置版本'),
    builderLimit: integer(value.builderLimit, 0, 6, 'Builder 并发'), maxActive: integer(value.maxActive, 1, 12, '总并发'),
    maxRequests: value.maxRequests == null || legacy && value.maxRequests === 120 ? null : integer(value.maxRequests, 1, 1000000, '本轮委派请求上限'), profiles };
}
export function effectiveRoleSettings(globalSettings, overrides) {
  const settings = normalizeRoleSettings(globalSettings);
  if (!overrides) return settings;
  const legacy = overrides.schedulingVersion !== 2;
  // Task overrides cannot insert a new profile or grant capabilities.
  const profiles = settings.profiles.map(profile => {
    const override = overrides.profiles?.[profile.id];
    if (!override) return profile;
    const allowed = Object.fromEntries(['model', 'thinking', 'maxRounds', 'maxRequests', 'maxTokens', 'maxSeconds', 'concurrency']
      .filter(key => Object.hasOwn(override, key)).map(key => [key, override[key]]));
    if (legacy && allowed.maxRequests === 24) allowed.maxRequests = null;
    return normalizeRole({ ...profile, ...allowed });
  });
  return normalizeRoleSettings({ ...settings, profiles,
    builderLimit: overrides.builderLimit ?? settings.builderLimit, maxActive: overrides.maxActive ?? settings.maxActive,
    maxRequests: Object.hasOwn(overrides, 'maxRequests') ? (legacy && overrides.maxRequests === 120 ? null : overrides.maxRequests) : settings.maxRequests });
}
