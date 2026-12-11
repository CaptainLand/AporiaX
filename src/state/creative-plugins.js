export const CREATIVE_PLUGINS_KEY = 'aporiax.creative-plugins.v1';

export const CREATIVE_PLUGINS = Object.freeze([
  { id: 'route', zh: '执行记录', en: 'Route', detailZh: '按轮查看任务过程、模型用量和文件变更。关闭后仍保留记录和对话里的 Witness。', detailEn: 'Review task activity, usage, and file changes by turn. Records and Witness in chat are still kept.' },
  { id: 'workspace', zh: '工作区', en: 'Workspace', detailZh: '浏览工作区的文件和代码。关闭不影响已绑定的目录或文件操作。', detailEn: 'Browse files and code. Turning this off does not change workspace bindings or file operations.' },
  { id: 'understanding', zh: '项目知识', en: 'Understanding', detailZh: '管理项目知识，供任务按需读取。关闭后，后续对话运行不再主动调用项目知识。', detailEn: 'Manage knowledge for on-demand use. Turning this off prevents new chat runs from actively using it.' },
  { id: 'office', zh: 'Agent 工位', en: 'Agent office', detailZh: '在 3D 工位查看 Agent 的实时状态。开启入口后，仍需对当前任务单独确认。', detailEn: 'See live Agent activity in the 3D office. Each task still needs separate confirmation.', experimental: true },
].map(Object.freeze));

const ids = new Set(CREATIVE_PLUGINS.map(plugin => plugin.id));

export function normalizeCreativePlugins(value) {
  return Object.fromEntries(CREATIVE_PLUGINS.map(({ id }) => [id, value?.[id] !== false]));
}

export function isCreativePluginEnabled(preferences, id) {
  return !ids.has(id) || preferences?.[id] !== false;
}

export function filterCreativePluginTabs(layout, preferences) {
  const tabs = layout.tabs.filter(tab => isCreativePluginEnabled(preferences, tab.kind));
  if (tabs.length === layout.tabs.length) return layout;
  return {
    ...layout,
    tabs,
    active: tabs.some(tab => tab.id === layout.active) ? layout.active : tabs.at(-1)?.id || null,
    open: layout.open && tabs.length > 0,
  };
}
