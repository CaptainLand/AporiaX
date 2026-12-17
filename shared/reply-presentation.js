// Only a final, explicit section opts in. Never guess from reply length,
// filenames or bullets. Headings inside Markdown examples are literal text.
export function splitReplySections(text) {
  if (typeof text !== 'string' || !/^ {0,3}##[ \t]+(?:补充说明|Details)[ \t]*\r?$/im.test(text)) return null;
  let fence = null, start = -1, end = -1;
  for (const match of text.matchAll(/^ {0,3}(?:`{3,}|~{3,}|#{1,2}(?=[ \t]|$))[^\r\n]*/gm)) {
    const line = match[0].trim();
    const marker = line.match(/^(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (line[0] === fence[0] && marker[1].length >= fence.length && line === marker[1]) fence = null;
    } else if (!fence) {
      start = /^##[ \t]+(?:补充说明|Details)$/i.test(line) ? match.index : -1;
      end = match.index + match[0].length;
    }
  }
  if (start < 0) return null;
  const content = text.slice(0, start).trimEnd();
  const deliveryDetails = text.slice(end).trim();
  return content.trim() && deliveryDetails ? { content, deliveryDetails } : null;
}

// Split the model's answer before attaching warnings from finish_task or
// the host. A later warning must never become part of the folded section.
export function presentAssistantReply(summary, { warnings, details, limitations } = {}) {
  const sections = splitReplySections(summary);
  const content = [sections?.content ?? summary, warnings].filter(Boolean).join('\n\n');
  const deliveryDetails = supportingReply(content, sections?.deliveryDetails, details, limitations);
  return deliveryDetails ? { content, deliveryDetails } : { content };
}

// Presentation only: retain limitations and failures, without report labels or
// duplicate disclosure content. Fenced examples must remain byte-for-byte text.
export function conversationalReplyDetails(value) {
  if (typeof value !== 'string') return '';
  let fence = null;
  return value.split(/\r?\n/).map(line => {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      return line;
    }
    if (fence) return line;
    return line.replace(/^\s*(?:#{1,6}\s+)?(?:\*\*)?(?:验证与限制|验证说明|视觉效果未(?:由我)?验证|Verification and limitations|Verification note|Visual effects unverified)(?:\*\*)?\s*(?:[：:]\s*(?:\*\*)?\s*|$)/i, '');
  }).join('\n').trim();
}

export function supportingReply(summary, ...parts) {
  // Keep fenced blocks intact, including blank lines and repeated code lines.
  const chunks = text => /^ {0,3}(?:`{3,}|~{3,})/m.test(text) ? [text] : text.split(/\n\s*\n/);
  const main = conversationalReplyDetails(summary);
  const visible = new Set([main, ...chunks(main)].map(part => part.trim()));
  return parts.flatMap(part => chunks(conversationalReplyDetails(part))).filter(part => {
    const key = part.trim();
    if (!key || visible.has(key)) return false;
    visible.add(key);
    return true;
  }).join('\n\n').trim();
}
