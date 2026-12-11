import { petContextText, petDialogueText } from "../../shared/desktop-pet-task-context.js";

const EMPTY = [];
const PAGE = 12;
const READ_PAGE = 8;
const TEXT_BUDGET = 8000;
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
    !message.queued && !internalSources.has(message.aporiaSource);
}

// Only metadata and a 32-bit position per visible message. The renderer's
// existing task store owns the text; nothing is copied to a second database.
export function createDesktopPetDialogueIndex() {
  const positionsByMessages = new WeakMap();
  let indexedProjects, projects, tasks;
  function positions(messages) {
    let indexed = positionsByMessages.get(messages);
    if (indexed) return indexed;
    const ordinals = [];
    for (let i = 0; i < messages.length; i++) if (textMessage(messages[i])) ordinals.push(i);
    indexed = Uint32Array.from(ordinals);
    positionsByMessages.set(messages, indexed);
    return indexed;
  }
  function rebuild(projectList) {
    if (indexedProjects === projectList) return;
    indexedProjects = projectList;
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
          messages, ordinals, last_at: asDate(last?.completedAt) || asDate(last?.createdAt) || asDate(task.createdAt) };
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
  const page = (items, offset, projectItem) => ({
    items: items.slice(offset, offset + PAGE).map(projectItem),
    next_offset: offset + PAGE < items.length ? offset + PAGE : null,
  });
  function read(entry, offset, charOffset) {
    const items = [];
    let budget = TEXT_BUDGET;
    while (offset < entry.ordinals.length && items.length < READ_PAGE && budget > 0) {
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
    return { status: "ok", task: taskRef(entry), items,
      next: offset < entry.ordinals.length ? { offset, char_offset: charOffset } : null };
  }
  async function search(entries, query, offset) {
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
        if (items.length === PAGE) return { status: "ok", items, next_offset: offset + PAGE };
        const start = Math.max(0, first.index - 75);
        items.push({ task_id: entry.id, title: entry.title, project: entry.group.name, offset: i,
          role: message.role, snippet: content.slice(start, start + 320) });
      }
    }
    return { status: "ok", items, next_offset: null };
  }
  return {
    async lookup(projectList, input, activeTaskId) {
      rebuild(projectList);
      const offset = offsetOf(input?.offset);
      const active = tasks.get(activeTaskId);
      const selected = inputText(input?.project);
      const name = selected.normalize("NFKC").toLowerCase();
      const matches = selected
        ? tasks.has(selected) ? [tasks.get(selected).group]
          : projects.filter(group => group.name.normalize("NFKC").toLowerCase() === name)
        : [];
      if (input?.action === "read") {
        const entry = tasks.get(inputText(input.task_id));
        return entry ? read(entry, offset, offsetOf(input.char_offset)) : { status: "task_not_found" };
      }
      if (selected && matches.length !== 1) return {
        status: matches.length ? "ambiguous_project" : "project_not_found",
        projects: (matches.length ? matches : projects).slice(0, PAGE).map(projectRef),
      };
      if (input?.action === "overview") return matches.length
        ? { status: "ok", project: projectRef(matches[0]), ...page(matches[0].entries, offset, taskOverview) }
        : { status: "ok", active_project: active ? projectRef(active.group) : null, active_task: active ? taskRef(active) : null,
          ...page(projects, offset, projectRef) };
      if (input?.action === "search") {
        const query = inputText(input.query).slice(0, 240);
        if (!query) return { status: "query_required" };
        const id = inputText(input.task_id);
        const entry = id && tasks.get(id);
        if (id && (!entry || (matches.length && matches[0] !== entry.group))) return { status: "task_not_found" };
        return search(entry ? [entry] : matches.length ? matches[0].entries : projects.flatMap(group => group.entries), query, offset);
      }
      return { status: "invalid_query" };
    },
  };
}
