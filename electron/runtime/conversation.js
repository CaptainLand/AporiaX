import { isAnchorRestoreNotice } from "../anchor-restore-notice.js";

const MAX_FILE_READ_CHARS = 120_000;
const MAX_DOCUMENT_CONTEXT_CHARS = 240_000;
const MAX_IMAGE_DATA_URL_CHARS = 12_000_000;

export function isStandaloneSocialTurn(message) {
  if (
    message?.role !== "user" ||
    message?.attachments?.length ||
    typeof message?.content !== "string"
  ) {
    return false;
  }
  return /^(?:你好|您好|嗨|哈喽|在吗|早上好|下午好|晚上好|谢谢|多谢|hi|hello|hey|thanks|thank\s+you)[\s!！。,.，?？~～]*$/i.test(
    message.content.trim(),
  );
}

// The renderer can have old pending/queued rows on disk. They are not user
// input for a new run, even if a legacy client appended one after the prompt.
export function scopeRunMessages(messages, recoveryRunId) {
  if (!Array.isArray(messages)) return [];
  return messages.filter(m => m?.role !== 'user' || (!m.queued && !m.supersededByRetryId &&
    (!m.steeringStatus || (m.steeringStatus === 'pending' && recoveryRunId && m.steeringRunId === recoveryRunId))));
}

function coherentConversationMessages(messages, { keepPendingSteering = false } = {}) {
  const latestUserIndex = messages.findLastIndex(
    (message) =>
      message?.role === "user" &&
      !isAnchorRestoreNotice(message) &&
      typeof message?.content === "string" &&
      (message.content.trim() || message.attachments?.length),
  );
  const assistantStateBySource = new Map();
  for (const message of messages) {
    if (message?.role !== "assistant" || !message.sourceUserId) continue;
    const sourceId = String(message.sourceUserId);
    const state = assistantStateBySource.get(sourceId) || {
      completed: false,
      incomplete: false,
    };
    const incomplete =
      Boolean(message.error) ||
      ["failed", "interrupted", "running"].includes(message.status);
    state.incomplete ||= incomplete;
    state.completed ||= !incomplete && !message.supersededByRetryId;
    assistantStateBySource.set(sourceId, state);
  }

  return messages.filter((message, index) => {
    if (message?.role !== "user") return true;
    if (isAnchorRestoreNotice(message)) return true;
    if (index === latestUserIndex) return true;
    // Steering is consumed by the active run. Re-injecting it as a later
    // standalone user turn makes a future run repeat work that already ran.
    if (message.steeringStatus || message.queued) return keepPendingSteering && message.steeringStatus === "pending";
    const state = message.id
      ? assistantStateBySource.get(String(message.id))
      : null;
    if (state?.incomplete && !state.completed) return false;
    return true;
  });
}

export function normalizeImageAttachment(attachment) {
  if (
    !attachment ||
    typeof attachment.dataUrl !== "string" ||
    !attachment.dataUrl.startsWith("data:image/") ||
    attachment.dataUrl.length > MAX_IMAGE_DATA_URL_CHARS
  ) {
    return null;
  }
  return {
    type: "image_url",
    image_url: { url: attachment.dataUrl },
  };
}

export function normalizeDocumentAttachment(
  attachment,
  { maxFileReadChars = MAX_FILE_READ_CHARS } = {},
) {
  if (
    !attachment ||
    attachment.kind !== "document" ||
    typeof attachment.content !== "string"
  ) {
    return null;
  }
  const name = String(attachment.name || "未命名附件")
    .replace(/[\r\n\t]/g, " ")
    .slice(0, 240);
  const format = String(attachment.format || "文件")
    .replace(/[\r\n\t]/g, " ")
    .slice(0, 80);
  const pageDescription = Number.isInteger(attachment.pageCount)
    ? `，${attachment.pageCount} 页`
    : "";
  const notices = [
    attachment.truncated || attachment.content.length > maxFileReadChars ? "内容已按本地安全上限截断" : "",
    attachment.requiresOcr ? "未提取到正文，可能需要 OCR" : "",
  ].filter(Boolean);
  const noticeText = notices.length ? `\n说明：${notices.join("；")}` : "";
  return [
    `[附件开始：${name}｜${format}${pageDescription}]`,
    attachment.content.slice(0, maxFileReadChars),
    `${noticeText}\n[附件结束：${name}]`,
  ].join("\n");
}

export function sanitizeConversation(
  messages,
  {
    supportsImages = false,
    keepSocialHistory = false,
    maxFileReadChars = MAX_FILE_READ_CHARS,
    deferHistoricalImages = false,
    strictAllImages = false,
  } = {},
) {
  if (!Array.isArray(messages)) return [];

  let coherent = coherentConversationMessages(messages, { keepPendingSteering: strictAllImages });
  const latestUser = coherent.findLast(
    (message) => message?.role === "user",
  );
  // A greeting is a new, context-independent turn. Keeping a large project
  // history here encourages some models to resume the most salient old task.
  if (!keepSocialHistory && isStandaloneSocialTurn(latestUser)) coherent = [latestUser];

  const filtered = coherent.filter(
      (message) =>
        ["user", "assistant"].includes(message?.role) &&
        typeof message?.content === "string" &&
        !message?.error &&
        !["failed", "interrupted", "running"].includes(message?.status) &&
        (message.content.trim() || message.attachments?.length),
    );
  const latestFilteredUserIndex = filtered.findLastIndex(
    (message) => message?.role === "user" && !isAnchorRestoreNotice(message),
  );

  return filtered
    .map((message, filteredIndex) => {
      // Normalization is lossless for conversation text. Only the model-aware
      // context controller may compact it, or explicitly reject an oversized
      // protected request. Never drop the tail of a human instruction here.
      const guidance = String(message.aporiaSkillContext || "");
      let text = guidance && message.content.endsWith("\n\n" + guidance)
        ? message.content.slice(0, -(guidance.length + 2)) : message.content;
      const references = String(message.aporiaWorkspaceContext || "");
      if (references && text.endsWith("\n\n" + references)) text = text.slice(0, -(references.length + 2));
      if (message.role === 'assistant' && typeof message.deliveryDetails === 'string' && message.deliveryDetails.trim()) {
        const details = message.deliveryDetails.trim();
        text += '\n\n[Supporting details from this assistant reply]\n' + details.slice(0, 3000) +
          (details.length > 3000 ? '\n[More details in original reply.]' : '');
      }
      const createdAt = typeof message.createdAt === "string" ? Date.parse(message.createdAt) : NaN;
      const historyMetaFields = {
        ...(Number.isFinite(createdAt) ? { createdAt: new Date(createdAt).toISOString() } : {}),
        ...(typeof message.appVersion === "string" && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(message.appVersion)
          ? { appVersion: message.appVersion } : {}),
      };
      const metadata = Object.keys(historyMetaFields).length ? { aporiaHistoryMeta: historyMetaFields } : {};
      const provenance = {
        ...metadata,
        ...(message.role === 'assistant' && typeof message.deliveryDetails === 'string' && message.deliveryDetails.trim().length > 3000
          ? { aporiaDeliveryTail: message.deliveryDetails.trim().slice(3000) } : {}),
        ...(guidance ? { aporiaSkillContext: guidance } : {}),
        ...(references ? { aporiaWorkspaceContext: references } : {}),
        ...(["human", "harness", "retrieval", "delegation"].includes(message.aporiaSource) ? { aporiaSource: message.aporiaSource } : {}),
        ...(message.aporiaPinned === true ? { aporiaPinned: true } : {}),
        ...(message.aporiaSupersededBy ? { aporiaSupersededBy: String(message.aporiaSupersededBy) } : {}),
      };
      if (isAnchorRestoreNotice(message)) {
        return {
          role: "user",
          content: text,
          aporiaSource: "harness",
          aporiaPinned: true,
          kind: "anchor-restore",
          ...metadata,
        };
      }
      if (message.role !== "user" || !message.attachments?.length) {
        return { role: message.role, content: text, ...provenance };
      }
      const documentAttachments = message.attachments.filter(attachment => attachment?.kind === 'document');
      const documents = documentAttachments
        .slice(0, 6)
        .map((attachment) =>
          normalizeDocumentAttachment(attachment, { maxFileReadChars }),
        )
        .filter(Boolean)
        .join("\n\n");
      const documentText = documents.slice(0, MAX_DOCUMENT_CONTEXT_CHARS) +
        (documents.length > MAX_DOCUMENT_CONTEXT_CHARS || documentAttachments.length > 6
          ? "\n[附件上下文超出上限，部分内容未注入；请按文件路径读取原文。]" : "");
      const combinedText = [text, documentText].filter(Boolean).join("\n\n");
      const isCurrentOrPending =
        strictAllImages ||
        filteredIndex === latestFilteredUserIndex ||
        message.steeringStatus === "pending";
      const imageAttachments = message.attachments.filter(
        (attachment) =>
          attachment?.kind === "image" ||
          (typeof attachment?.dataUrl === "string" && attachment.dataUrl.startsWith("data:image/")),
      );
      if (!imageAttachments.length) {
        return { role: message.role, content: combinedText, ...provenance };
      }
      if (!supportsImages) {
        const attachmentNotice =
          "[系统提示：当前模型不支持读取本消息中的图片附件，图片已从模型请求中省略。]";
        return {
          role: message.role,
          ...provenance,
          content: combinedText
            ? `${combinedText}\n\n${attachmentNotice}`
            : attachmentNotice,
        };
      }
      if (isCurrentOrPending) {
        const imageParts = imageAttachments
          .map((attachment) => (attachment?.hydrateError ? null : normalizeImageAttachment(attachment)))
          .filter(Boolean);
        if (imageParts.length !== imageAttachments.length) {
          throw new Error("图片附件无法完整读取或超过单张大小限制，请移除后重新添加。");
        }
        if (!imageParts.length) {
          return { role: message.role, content: combinedText, ...provenance };
        }
        return {
          role: message.role,
          ...provenance,
          content: [
            {
              type: "text",
              text: combinedText || "请检查所附图片。",
            },
            ...imageParts,
          ],
        };
      }
      // Historical user message: isolate per-image faults and preserve exact 0-based
      // slot indices so a bad historical image never blocks new text or shifts later indices.
      const historySlots = [];
      const inlineImageParts = [];
      const missingNotices = [];
      imageAttachments.forEach((attachment, slotIndex) => {
        if (deferHistoricalImages && attachment?.hash && !attachment.dataUrl && !attachment.hydrateError) {
          historySlots.push({
            status: "lazy",
            hash: String(attachment.hash),
            type: String(attachment.type || ""),
            name: String(attachment.name || ""),
          });
          return;
        }
        const normalized = attachment?.hydrateError ? null : normalizeImageAttachment(attachment);
        if (normalized) {
          historySlots.push({ status: "ready", part: normalized, name: String(attachment?.name || "") });
          if (!deferHistoricalImages) inlineImageParts.push(normalized);
        } else {
          const label = attachment?.name ? ` (${String(attachment.name).slice(0, 120)})` : "";
          historySlots.push({
            status: "unavailable",
            name: String(attachment?.name || ""),
            reason: attachment?.hydrateError ? "missing" : "invalid_or_oversized",
          });
          missingNotices.push(`[历史图片 #${slotIndex + 1}${label} 无法读取或超过大小限制，已省略；后续图片序号不变。]`);
        }
      });
      const textWithNotes = [combinedText, ...missingNotices].filter(Boolean).join("\n");
      const historyMeta = { aporiaHistoryImages: historySlots };
      if (!inlineImageParts.length) {
        return {
          role: message.role,
          ...provenance,
          ...historyMeta,
          content: textWithNotes || "[历史消息包含图片附件。]",
        };
      }
      return {
        role: message.role,
        ...provenance,
        ...historyMeta,
        content: [
          {
            type: "text",
            text: textWithNotes || "请检查所附图片。",
          },
          ...inlineImageParts,
        ],
      };
    }).flatMap(({ aporiaSkillContext, aporiaWorkspaceContext, ...message }) => [message,
      ...[aporiaWorkspaceContext, aporiaSkillContext].filter(Boolean).map(content => ({ role: "user", content, aporiaSource: "retrieval" })),
    ]);
}

export function sanitizeFinalAnswer(content) {
  return String(content || "")
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, "")
    .replace(
      /!\[[^\]]*\]\((?:data:image\/svg\+xml|[^)\s]+\.svg)[^)]*\)/gi,
      "",
    )
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

export function formatToolStepDetail(
  toolName,
  modelResult,
  language = "zh-CN",
) {
  if (['find_files', 'search_text'].includes(toolName) && Array.isArray(modelResult?.results)) {
    const count = modelResult.results.length;
    return language.startsWith('en') ? `${count} matches${modelResult.truncated ? ' · partial results' : ''}`
      : `找到 ${count} ${toolName === 'find_files' ? '个文件' : '处匹配'}${modelResult.truncated ? ' · 结果未完全列出' : ''}`;
  }
  if (toolName === 'web_search' && Array.isArray(modelResult?.results)) return language === 'en'
    ? `${modelResult.results.length} web sources · ${modelResult.query}` : `${modelResult.results.length} 条网络来源 · ${modelResult.query}`;
  if (toolName === 'web_fetch' && modelResult?.url) return `${modelResult.title || modelResult.url}${modelResult.truncated ? (language === 'en' ? ' · partial text' : ' · 正文分段') : ''}`;
  if (modelResult?.reason) return modelResult.reason;
  if (modelResult?.isError === true) {
    const detail = (modelResult.content || []).filter(item => item.type === "text").map(item => item.text).join("\n").slice(0, 800);
    return detail || (language === "en" ? "MCP service reported a tool error" : "MCP 服务返回工具错误");
  }
  const error = String(modelResult?.error || "");
  if (!error) return null;
  if (/Invalid arguments/i.test(error)) {
    return language === "en"
      ? "Invalid tool arguments; the agent will regenerate them"
      : "工具参数格式无效，Agent 将重新生成参数";
  }
  if (/^PATCH_FORMAT_|^PATCH_CONTEXT_MISMATCH/.test(error)) return language === 'en'
    ? (error.startsWith('PATCH_CONTEXT_MISMATCH') ? 'Patch context no longer matches; re-read the file before editing.' : 'Patch syntax is invalid or unsupported; no files were changed. Use delete_file for deletion.')
    : (error.startsWith('PATCH_CONTEXT_MISMATCH') ? '补丁上下文不匹配，请重新读取文件后修改。' : '补丁格式无效或暂不支持，未修改文件；删除文件请使用 delete_file。');
  if (/Mandatory self-check has not started yet/i.test(error)) {
    return language === "en"
      ? "Harness started the mandatory self-check and will continue reviewing this turn"
      : "Harness 已自动进入强制自检，继续复核本轮修改";
  }
  if (/Re-read these changed files/i.test(error)) {
    return error.replace(
      /^Re-read these changed files after their latest write before completing self-check:\s*/i,
      language === "en" ? "Still needs re-reading: " : "仍需重新读取：",
    );
  }
  if (/Run at least one detected project verification command/i.test(error)) {
    return language === "en"
      ? "At least one detected project verification command still needs to run"
      : "仍需运行一项已检测到的项目验证命令";
  }
  return error;
}
