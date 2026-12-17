import { KeyRound } from "lucide-react";
import { useI18n } from "../i18n";
import { TutorialLink } from "../help/TutorialLink.jsx";
import "./model-setup.css";

export function ModelSetupActions({ onManageProviders, compact = false }) {
  const { tr } = useI18n();
  return <div className={"model-setup" + (compact ? " compact" : "")}>
    {!compact && <p>{tr("连接本地模型或添加自己的 API。", "Connect a local model or use your own API.")}</p>}
    <div className="model-setup-actions">
      <TutorialLink section="api-key" />
      {onManageProviders && <button type="button" onClick={onManageProviders}>
        <KeyRound size={14} />{tr("添加自己的 API", "Add your own API")}
      </button>}
    </div>
  </div>;
}
