import React, { useEffect, useState } from "react";
import { Sparkles } from "lucide-react";
import { Switch } from "../components/Controls.jsx";
import { useI18n } from "../i18n.jsx";

export function DesktopPetPreference() {
  const { tr } = useI18n();
  const [state, setState] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const api = window.desktop?.desktopPet;
  useEffect(() => {
    if (!api) return undefined;
    let mounted = true;
    const setPreference = next => { if (mounted) setState(next); };
    const unsubscribe = api.subscribe(setPreference);
    void api.status().then(setPreference).catch(() => undefined);
    return () => { mounted = false; unsubscribe(); };
  }, [api]);

  if (!state?.supported) return null;
  const toggle = async enabled => {
    setSaving(true);
    setError(false);
    try { setState(await api.setEnabled(enabled)); }
    catch { setError(true); }
    finally { setSaving(false); }
  };
  return (
    <li className="creative-plugin-row" data-testid="desktop-pet-preference">
      <span className="creative-plugin-icon" aria-hidden="true"><Sparkles size={16} /></span>
      <div className="creative-plugin-copy">
        <div className="creative-plugin-name"><strong>{tr("AporiaX 桌宠", "AporiaX desktop companion")}</strong></div>
        <p role={error ? "alert" : undefined}>{error
          ? tr("未能更新桌宠设置，请重试。", "Couldn't update the companion setting. Try again.")
          : tr("拖动调整位置，点击查看待办和结果，双击与 AporiaX 聊天。", "Drag to reposition, click for requests and results, or double-click to chat with AporiaX.")}</p>
      </div>
      <Switch checked={state.enabled} disabled={saving} label={tr("启用 AporiaX 桌宠", "Enable AporiaX desktop companion")} onChange={toggle} />
    </li>
  );
}
