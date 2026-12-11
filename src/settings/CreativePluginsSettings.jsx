import { Armchair, Brain, Folder, History } from 'lucide-react';
import { Switch } from '../components/Controls.jsx';
import { useI18n } from '../i18n';
import { CREATIVE_PLUGINS, isCreativePluginEnabled } from '../state/creative-plugins.js';
import { DesktopPetPreference } from './DesktopPetPreference.jsx';
import './creative-plugins.css';

const icons = { route: History, workspace: Folder, understanding: Brain, office: Armchair };

export function CreativePluginsSettings({ preferences, onChange }) {
  const { tr } = useI18n();
  return <section className="creative-plugins-settings" aria-labelledby="creative-plugins-heading">
    <header>
      <h3 id="creative-plugins-heading">{tr('创意插件', 'Creative plugins')}</h3>
      <p>{tr('按需开启任务视图和桌面功能。设置在本机生效，不删除已有文件、知识或记录。', 'Choose which task views and desktop features are available on this device. Files, knowledge, and records are kept.')}</p>
    </header>
    <ul className="creative-plugins-list">
      {CREATIVE_PLUGINS.map(plugin => {
        const Icon = icons[plugin.id];
        const name = tr(plugin.zh, plugin.en);
        return <li key={plugin.id} className="creative-plugin-row">
          <span className="creative-plugin-icon" aria-hidden="true"><Icon size={16} /></span>
          <div className="creative-plugin-copy">
            <div className="creative-plugin-name"><strong>{name}</strong>{plugin.experimental && <span>{tr('实验功能', 'Experimental')}</span>}</div>
            <p>{tr(plugin.detailZh, plugin.detailEn)}</p>
          </div>
          <Switch checked={isCreativePluginEnabled(preferences, plugin.id)} label={name} onChange={enabled => onChange(plugin.id, enabled)} />
        </li>;
      })}
      <DesktopPetPreference />
    </ul>
  </section>;
}
