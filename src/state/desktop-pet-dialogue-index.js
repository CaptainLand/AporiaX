import { petContextText, petDialogueText } from "../../shared/desktop-pet-task-context.js";

const EMPTY = [];
const PAGE = 12;
const MAX_PAGE = 24;
const READ_PAGE = 8;
const MAX_READ_PAGE = 24;
const TEXT_BUDGET = 8000;
const MAX_TEXT_BUDGET = 24000;
function encodeCursor(payload) {
  if (!payload) return null;
  return Buffer.from(JSON.stringify({ v: 1, ...payload }), "utf8").toString("base64url");
}
function decodeCursor(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 512) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!parsed || parsed.v !== 1) return null;
    return parsed;
  } catch {
    return null;
  }
}
function clampedPositive(value, fallback, max) {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(max, value) : fallback;
}
const internalSources = new Set(["harness", "retrieval", "delegation"]);
const offsetOf = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const inputText = value => typeof value === "string" ? value.trim() : "";
const asDate = value => typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
const byLatest = (a, b) => (Date.parse(b.last_at) || 0) - (Date.parse(a.last_at) || 0);
const escapeRegex = value => value.replace(/[.*+?^\${}()|[\]\\]/g, "\\$&");
const yieldToRenderer = () => new Promise(resolve => setTimeout(resolve, 0));

function textMessage(message) {
  return (message?.role === "user" || message?.role === "assistant") &&
    typeof message.content === "string" && message.content.length > 0 &&
    !message.queued && !message.supersededByRetryId && !internalSources.has(message.aporiaSource);
}

// Only metadata and a 32-bit position per visible message. The renderer's
// existing task store owns the text; nothing is copied to a second database.
export function createDesktopPetDialogueIndex() {
  const positionsByMessages = new WeakMap();
  let indexedProjects, projects, tasks;
  function positions(messages) {
    let supersededCount = 0;
    for (let i = 0; i < messages.length; i++) if (messages[i]?.supersededByRetryId) supersededCount++;
    const cached = positionsByMessages.get(messages);
    if (cached && cached.length === messages.length && cached.supersededCount === supersededCount && cached.last === messages.at(-1)) {
      return cached.ordinals;
    }
    const ordinals = [];
    for (let i = 0; i < messages.length; i++) if (textMessage(messages[i])) ordinals.push(i);
    const indexed = Uint32Array.from(ordinals);
    positionsByMessages.set(messages, { length: messages.length, supersededCount, last: messages.at(-1), ordinals: indexed });
    return indexed;
  }
  function rebuild(projectList) {
    let needsRebuild = indexedProjects?.deref() !== projectList;
    if (!needsRebuild && Array.isArray(projectList)) {
      for (const project of projectList) {
        for (const task of project.tasks || []) {
          const entry = tasks?.get(task?.id);
          const messages = Array.isArray(task?.messages) ? task.messages : EMPTY;
          if (!entry || entry.source.deref() !== messages || positions(messages) !== entry.ordinals) {
            needsRebuild = true;
            break;
          }
        }
        if (needsRebuild) break;
      }
    }
    if (!needsRebuild) return;
    indexedProjects = new WeakRef(projectList);
    tasks = new Map();
    projects = [];
    for (const project of projectList) {
      const group = { name: petContextText(project.name, 100) || "Untitled project", entries: [] };
      for (const task of project.tasks || []) {
        if (typeof task?.id !== "string" || !task.id || tasks.has(task.id)) continue;
        const messages = Array.isArray(task.messages) ? task.messages : EMPTY;
        const ordinals = positions(messages);
        const last = messages[ordinals.at(-1)];
        const entry = { id: task.id, title: petContextText(task.title, 120) || "Untitled task", group,
          source: new WeakRef(messages), messages: messages.map(m => textMessage(m)
            ? { role:m.role, content:m.content, status:m.status, completedAt:m.completedAt, createdAt:m.createdAt } : null),
          ordinals, last_at: asDate(last?.completedAt) || asDate(last?.createdAt) || asDate(task.createdAt) };
        group.entries.push(entry);
        tasks.set(task.id, entry);
      }
      if (!group.entries.length) continue;
      group.ref = group.entries[0].id; // Any indexed task in this project resolves the group.
      group.entries.sort(byLatest);
      group.last_at = group.entries[0].last_at;
      projects.push(group);
    }
    projects.sort(byLatest);
  }
  const projectRef = group => ({ project_ref: group.ref, project: group.name, task_count: group.entries.length, last_at: group.last_at });
  const taskRef = entry => ({ task_id: entry.id, title: entry.title, project: entry.group.name, message_count: entry.ordinals.length, last_at: entry.last_at });
  const taskOverview = entry => {
    const first = entry.ordinals.find(ordinal => entry.messages[ordinal].role === "user");
    return { ...taskRef(entry), goal: petContextText(entry.messages[first]?.content, 180) };
  };
  const page = (items, offset, projectItem, pageSize = PAGE) => {
    const nextOffset = offset + pageSize < items.length ? offset + pageSize : null;
    return {
      items: items.slice(offset, offset + pageSize).map(projectItem),
      next_offset: nextOffset,
      next_cursor: nextOffset !== null ? encodeCursor({ action: "page", offset: nextOffset }) : null,
    };
  };
  function read(entry, offset, charOffset, { maxItems = READ_PAGE, maxChars = TEXT_BUDGET } = {}) {
    const items = [];
    let budget = maxChars;
    while (offset < entry.ordinals.length && items.length < maxItems && budget > 0) {
      const message = entry.messages[entry.ordinals[offset]];
      const text = petDialogueText(message.content);
      const start = Math.min(charOffset, text.length);
      let end = Math.min(start + budget, text.length);
      // Do not bisect an astral Unicode character at the page boundary.
      if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end--;
      if (end === start && start < text.length) break;
      items.push({ offset, char_offset: start, role: message.role, text: text.slice(start, end),
        at: asDate(message.completedAt) || asDate(message.createdAt), status: message.status || undefined });
      budget -= end - start;
      if (end < text.length) { charOffset = end; break; }
      offset++;
      charOffset = 0;
    }
    const next = offset < entry.ordinals.length ? { offset, char_offset: charOffset } : null;
    return { status: "ok", task: taskRef(entry), items,
      next, next_cursor: next ? encodeCursor({ action: "read", task_id: entry.id, ...next }) : null };
  }
  async function search(entries, query, offset, pageSize = PAGE) {
    const needles = query.split(/\s+/u).map(word => new RegExp(escapeRegex(word), "iu"));
    const items = [];
    let matched = 0, scanned = 0;
    for (const entry of entries) {
      for (let i = entry.ordinals.length - 1; i >= 0; i--) {
        if (++scanned % 400 === 0) await yieldToRenderer();
        const message = entry.messages[entry.ordinals[i]];
        const content = petDialogueText(message.content);
        let first = null;
        if (!needles.every(needle => {
          const hit = needle.exec(content);
          if (!hit) return false;
          if (!first || hit.index < first.index) first = hit;
          return true;
        })) continue;
        if (matched++ < offset) continue;
        if (items.length === pageSize) {
          const nextOffset = offset + pageSize;
          return { status: "ok", items, next_offset: nextOffset, next_cursor: encodeCursor({ action: "search", offset: nextOffset }) };
        }
        const start = Math.max(0, first.index - 75);
        items.push({ task_id: entry.id, title: entry.title, project: entry.group.name, offset: i,
          role: message.role, snippet: content.slice(start, start + 320) });
      }
    }
    return { status: "ok", items, next_offset: null, next_cursor: null };
  }
  return {
    async lookup(projectList, input, activeTaskId) {
      rebuild(projectList);
      const parsedCursor = decodeCursor(input?.cursor);
      const offset = parsedCursor ? offsetOf(parsedCursor.offset) : offsetOf(input?.offset);
      const charOffset = parsedCursor && parsedCursor.char_offset !== undefined ? offsetOf(parsedCursor.char_offset) : offsetOf(input?.char_offset);
      const pageSize = clampedPositive(input?.limit, PAGE, MAX_PAGE);
      const readPageSize = clampedPositive(input?.limit, READ_PAGE, MAX_READ_PAGE);
      const maxChars = clampedPositive(input?.max_chars, TEXT_BUDGET, MAX_TEXT_BUDGET);
      const active = tasks.get(activeTaskId);
      const selected = inputText(input?.project);
      const name = selected.normalize("NFKC").toLowerCase();
      const matches = selected
        ? tasks.has(selected) ? [tasks.get(selected).group]
          : projects.filter(group => group.name.normalize("NFKC").toLowerCase() === name)
        : [];
      if (input?.action === "read") {
        const entry = tasks.get(inputText(input.task_id) || inputText(parsedCursor?.task_id));
        return entry ? read(entry, offset, charOffset, { maxItems: readPageSize, maxChars }) : { status: "task_not_found" };
      }
      if (selected && matches.length !== 1) return {
        status: matches.length ? "ambiguous_project" : "project_not_found",
        projects: (matches.length ? matches : projects).slice(0, PAGE).map(projectRef),
      };
      if (input?.action === "overview") return matches.length
        ? { status: "ok", project: projectRef(matches[0]), ...page(matches[0].entries, offset, taskOverview, pageSize) }
        : { status: "ok", active_project: active ? projectRef(active.group) : null, active_task: active ? taskRef(active) : null,
          ...page(projects, offset, projectRef, pageSize) };
      if (input?.action === "search") {
        const query = inputText(input.query).slice(0, 240);
        if (!query) return { status: "query_required" };
        const id = inputText(input.task_id);
        const entry = id && tasks.get(id);
        if (id && (!entry || (matches.length && matches[0] !== entry.group))) return { status: "task_not_found" };
        return search(entry ? [entry] : matches.length ? matches[0].entries : projects.flatMap(group => group.entries), query, offset, pageSize);
      }
      return { status: "invalid_query" };
    },
  };
}
