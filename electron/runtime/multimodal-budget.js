import { INTERNAL_MESSAGE_FIELD_SET } from "./task-conversation.js";

// Token estimates are planning heuristics, not provider billing. Encoded image
// bytes belong to transport limits, never text-token accounting.
function dimensions(url) {
  if (!/^data:image\/[^;,]+;base64,/i.test(url || "")) return null;
  const comma = url.indexOf(",");
  const b = Buffer.from(url.slice(comma + 1, comma + 1 + 87384), "base64");
  if (b.length >= 24 && b.toString("hex", 0, 8) === "89504e470d0a1a0a") return [b.readUInt32BE(16), b.readUInt32BE(20)];
  if (b.length >= 10 && b.toString("ascii", 0, 3) === "GIF") return [b.readUInt16LE(6), b.readUInt16LE(8)];
  // WebP (RIFF....WEBP with VP8X, VP8 , or VP8L chunks)
  if (b.length >= 30 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") {
    const chunk = b.toString("ascii", 12, 16);
    if (chunk === "VP8X" && b.length >= 30) {
      const w = 1 + (b[24] | (b[25] << 8) | (b[26] << 16));
      const h = 1 + (b[27] | (b[28] << 8) | (b[29] << 16));
      return [w, h];
    }
    if (chunk === "VP8 " && b.length >= 30 && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
      return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
    }
    if (chunk === "VP8L" && b.length >= 25 && b[20] === 0x2f) {
      const bits = b.readUInt32LE(21);
      return [(bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1];
    }
  }
  if (b[0] === 255 && b[1] === 216) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i++] !== 255) break;
      while (b[i] === 255) i++;
      const marker = b[i++];
      if (marker === 217 || marker === 218) break;
      if (marker === 1 || (marker >= 208 && marker <= 215)) continue;
      const size = b.readUInt16BE(i);
      if (size < 2 || i + size > b.length) break;
      if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker))
        return [b.readUInt16BE(i + 5), b.readUInt16BE(i + 3)];
      i += size;
    }
  }
  return null;
}

function estimateImageTokens(detail, size) {
  if (detail === "low") return 1024;
  if (!size?.every((n) => Number.isFinite(n) && n > 0)) return 4096;
  // Modern vision APIs downscale images above ~1568px on the longest edge before tiling.
  const longest = Math.max(size[0], size[1]);
  const scale = longest > 1568 ? 1568 / longest : 1;
  const w = Math.max(1, Math.round(size[0] * scale));
  const h = Math.max(1, Math.round(size[1] * scale));
  return Math.max(256, Math.min(2400, Math.ceil(w / 32) * Math.ceil(h / 32)));
}

export function conversationTokenMaterial(conversation) {
  let visionImageTokens = 0;
  let imageCount = 0;
  let opaqueTokens = 0;
  function visit(value) {
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== "object") return value;
    if (value.aporiaNative?.items) {
      // Opaque signatures/encrypted bytes are transport data. Track separately
      // from imageCount so text/provider-usage calibration stays active on
      // OpenAI Responses and Anthropic Messages runs.
      const reported = Number(value.aporiaNative.outputTokens);
      const measured = Number.isFinite(reported) && reported > 0;
      opaqueTokens += measured ? Math.min(128000, reported) : 1024;
      const { aporiaNative, content, tool_calls, reasoning_content, ...rest } = value;
      // Without usage, count visible arguments once. A 50 KiB write is not a fixed-size signature.
      return { ...visit(rest), ...(!measured ? { content: visit(content), tool_calls: visit(tool_calls) } : {}),
        nativeAssistant: "[provider-bound continuation]" };
    }
    if (["image_url", "input_image", "image"].includes(value.type)) {
      imageCount++;
      const image = value.image_url;
      const url = typeof image === "string" ? image : image?.url || value.url || "";
      const size = dimensions(url);
      visionImageTokens += estimateImageTokens(image?.detail || value.detail, size);
      return { type: value.type, image: "[image]" };
    }
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !INTERNAL_MESSAGE_FIELD_SET.has(key))
        .map(([key, item]) => [key, visit(item)]),
    );
  }
  return {
    serialized: JSON.stringify(visit(conversation || [])),
    imageTokens: visionImageTokens + opaqueTokens,
    visionImageTokens,
    opaqueTokens,
    imageCount,
  };
}
