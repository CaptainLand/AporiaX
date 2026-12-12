import { Brain, Zap } from "lucide-react";
import { claudeReasoningProfile, effectiveReasoningProfile } from "../../shared/model-reasoning.js";

export const EMPTY_MODEL = {
  id: "",
  providerId: "",
  providerName: "未配置 Provider",
  source: "user-provider",
  billing: "user-provider",
  name: "未配置模型",
  shortName: "未配置",
  description: "请先添加模型 API",
  descriptionZh: "请先添加模型 API",
  descriptionEn: "Add a model API to begin",
  supportsImages: false,
  supportsThinking: false,
  supportsTools: false,
  icon: Brain,
};

export const DEFAULT_TASK_OPTIONS = {
  thinking: true,
  effort: "high",
  permission: "workspace-write",
  approvalMode: "full-auto",
  executionMode: "direct",
  builderLimit: null,
};

const MODEL_SOURCE_GROUPS = [
  {
    source: "aporia-cloud",
    titleZh: "Aporia Cloud",
    titleEn: "Aporia Cloud",
    noteZh: "由 AporiaX 提供 · 使用每周额度",
    noteEn: "Provided by AporiaX · Uses weekly quota",
  },
  {
    source: 'chatgpt-personal',
    titleZh: '个人 ChatGPT',
    titleEn: 'Personal ChatGPT',
    noteZh: '使用你授权的个人套餐 · 不使用 Cloud 额度',
    noteEn: 'Your authorized personal plan · Not Cloud quota',
  },
  {
    source: "user-provider",
    titleZh: "你的 Provider",
    titleEn: "Your Providers",
    noteZh: "使用你自己的 API Key 与余额",
    noteEn: "Uses your own API key and provider balance",
  },
  {
    source: "local",
    titleZh: "本地模型",
    titleEn: "Local",
    noteZh: "使用这台电脑上的本地 Endpoint",
    noteEn: "Uses a local endpoint on this computer",
  },
];

function providerSource(provider) {
  if (provider?.id === 'chatgpt-personal' || provider?.kind === 'chatgpt-personal') return 'chatgpt-personal';
  if (provider?.id === "aporia-cloud" || provider?.source === "aporia-cloud" || provider?.kind === "aporia-cloud") {
    return "aporia-cloud";
  }
  if (provider?.source === "local" || provider?.vendor === "local") return "local";
  return "user-provider";
}

function modelDescription(provider, source, language) {
  if (source === 'chatgpt-personal') return language === 'zh' ? '个人 ChatGPT · 套餐额度' : 'Personal ChatGPT · Plan usage';
  if (source === "aporia-cloud") {
    return language === "zh"
      ? "Aporia Cloud · 每周额度"
      : "Aporia Cloud · Weekly quota";
  }
  if (source === "local") {
    return language === "zh"
      ? `${provider.name} · 本地`
      : `${provider.name} · Local`;
  }
  return language === "zh"
    ? `${provider.name} · 你的 API`
    : `${provider.name} · Your API`;
}

export function getAvailableModels(providers) {
  return (providers || []).flatMap((provider) => {
    const source = providerSource(provider);
    const billing = provider.billing || (
      source === "aporia-cloud"
        ? "weekly-quota"
        : source === "local"
          ? "none"
          : "user-provider"
    );
    return (provider.models || []).map((model) => ({
      ...model,
      ...(effectiveReasoningProfile(model, model.id) || {}),
      ...(claudeReasoningProfile(model.id) ? { ...claudeReasoningProfile(model.id), supportsThinking: true } : {}),
      providerId: provider.id,
      providerName: provider.name,
      providerKind: provider.kind,
      source,
      billing,
      managed: Boolean(provider.managed),
      disabled: Boolean(model.disabled || provider.disabled || (source === "aporia-cloud" && (provider.accountStatus !== "authenticated" || provider.cloudCatalogVerified !== true))),
      disabledReasonZh: source === "aporia-cloud" && provider.accountStatus !== "authenticated"
        ? provider.accountStatus === "booting" ? "正在检查登录状态…" : "登录 Aporia Cloud 后可用"
        : model.disabledReasonZh || provider.disabledReasonZh,
      disabledReasonEn: source === "aporia-cloud" && provider.accountStatus !== "authenticated"
        ? provider.accountStatus === "booting" ? "Checking sign-in…" : "Sign in to Aporia Cloud to use"
        : model.disabledReasonEn || provider.disabledReasonEn,
      description: modelDescription(provider, source, "zh"),
      descriptionZh: modelDescription(provider, source, "zh"),
      descriptionEn: modelDescription(provider, source, "en"),
      icon: model.supportsThinking ? Brain : Zap,
    }));
  });
}

export function getModelGroups(providers) {
  const models = getAvailableModels(providers);
  return MODEL_SOURCE_GROUPS
    .map((group) => ({
      ...group,
      models: models.filter((model) => model.source === group.source),
    }))
    .filter((group) => group.models.length > 0);
}

export function getModel(providers, providerId, modelId) {
  const models = getAvailableModels(providers);
  // Keep an explicit selection, including a signed-out Cloud model. Never
  // silently move an existing task to a different provider/billing route.
  if (providerId || modelId) {
    return models.find((model) => model.id === modelId && (!providerId || model.providerId === providerId))
      || { ...EMPTY_MODEL, providerId: providerId || "", id: modelId || "", name: "模型不可用", shortName: "选择模型", disabled: true };
  }
  return (
    models.find((model) => !model.disabled) ||
    EMPTY_MODEL
  );
}

export function resolveDesktopPetModel(providers, activeTask) {
  if (activeTask && (activeTask.providerId || activeTask.modelId)) {
    const selected = getModel(providers, activeTask.providerId, activeTask.modelId);
    if (
      selected?.id &&
      !selected.disabled &&
      (!activeTask.providerId || selected.providerId === activeTask.providerId) &&
      (!activeTask.modelId || selected.id === activeTask.modelId)
    ) {
      return { model: { providerId: selected.providerId, modelId: selected.id }, unavailableModel: null };
    }
    return {
      model: null,
      unavailableModel: { providerId: activeTask.providerId || "", modelId: activeTask.modelId || "" },
    };
  }
  const fallback = getAvailableModels(providers).find((item) => !item.disabled);
  return {
    model: fallback?.id ? { providerId: fallback.providerId, modelId: fallback.id } : null,
    unavailableModel: null,
  };
}

export function getDefaultTaskConfig(providers) {
  const model = getAvailableModels(providers).find((model) => !model.disabled) || EMPTY_MODEL;
  return {
    ...DEFAULT_TASK_OPTIONS,
    thinking: Boolean(model.supportsThinking),
    effort: model.defaultEffort || DEFAULT_TASK_OPTIONS.effort,
    providerId: model.providerId || "",
    modelId: model.id || "",
  };
}
