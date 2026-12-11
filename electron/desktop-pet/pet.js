const button = document.getElementById("companion");
const dockHandle = document.getElementById("dock-handle");
const sprite = document.getElementById("sprite");
const badge = document.getElementById("badge");
const reaction = document.getElementById("reaction");
const composer = document.getElementById("composer");
const composeForm = document.getElementById("compose-form");
const composeBox = composeForm.querySelector(".compose-box");
const composeInput = document.getElementById("compose-input");
const composeStatus = document.getElementById("compose-status");
const composeClose = document.getElementById("compose-close");
const composeReset = document.getElementById("compose-reset");
const composeStop = document.getElementById("compose-stop");
const composeSend = document.getElementById("compose-send");
const chatScroll = document.getElementById("chat-scroll");
const chatThread = document.getElementById("chat-thread");
const welcome = document.getElementById("chat-welcome");
const isChatSurface = new URLSearchParams(location.search).get("surface") === "chat";
if (isChatSurface) button.hidden = true;
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const copy = {
  idle: ["AporiaX · 待机", "AporiaX · Idle"],
  working: ["AporiaX · 任务执行中", "AporiaX · Task in progress"],
  complete: ["AporiaX · 任务已完成", "AporiaX · Task completed"],
  rest: ["AporiaX · 任务已暂停", "AporiaX · Task paused"],
  stopped: ["AporiaX · 有任务未完成", "AporiaX · Task did not complete"],
};
const idleReactions = [
  ["我在", "I'm here"], ["来了", "Here!"], ["怎么啦？", "What's up?"],
  ["嘿！", "Hey!"], ["随时叫我", "Just say the word"], ["嗯哼", "Mm-hm"],
];
let idleReaction = 0;
let current = { state: "idle", pending: 0, unread: 0, language: "zh-CN" };
let idleTimer = null, idleBlink = false;
let gesture = null, dragFrame = 0, suppressClick = false;
let reactionTimer = 0, openTimer = 0;
let composeOpen = false, chat = null, sending = false, sendError = false;
let preview = null;
let compactChat = false;
const messageNodes = new Map();
const tr = (zh, en) => current.language === "en" ? en : zh;
function restartIdleCycle() {
  clearTimeout(idleTimer);
  idleTimer = null;
  idleBlink = false;
  if (current.state !== "idle" || current.dockSide || composeOpen || reducedMotion.matches || document.hidden) return;
  idleTimer = setTimeout(() => {
    idleBlink = true;
    render();
    idleTimer = setTimeout(() => { restartIdleCycle(); render(); }, 3130);
  }, 14500);
}
function renderSurface() {
  const dockSide = !composeOpen && current.dockSide;
  dockHandle.hidden = !dockSide;
  button.hidden = Boolean(isChatSurface || dockSide);
  composer.hidden = !composeOpen;
  if (dockSide) dockHandle.dataset.side = dockSide;
}
function render() {
  const { state, pending, unread, language, dockSide } = current;
  const english = language === "en";
  document.documentElement.lang = language;
  const text = pending
    ? english ? `AporiaX · ${pending} item(s) need your attention` : `AporiaX · 有 ${pending} 件事需要你处理`
    : unread && state === "idle"
      ? english ? `AporiaX · ${unread} new result(s)` : `AporiaX · 有 ${unread} 项新结果`
      : copy[state]?.[english ? 1 : 0] || copy.idle[english ? 1 : 0];
  button.dataset.state = state;
  button.title = state === "idle" && !unread ? text : "";
  button.setAttribute("aria-label", text);
  const reveal = tr("展开 AporiaX", "Show AporiaX");
  dockHandle.title = state === "idle" && !unread ? reveal : "";
  dockHandle.setAttribute("aria-label", `${reveal} · ${text}`);
  const count = pending || unread;
  dockHandle.dataset.notice = String(Boolean(count));
  badge.hidden = count === 0;
  badge.textContent = count > 9 ? "9+" : String(count);
  const art = state === "attention" || state === "complete" ? state
    : state === "rest" || state === "stopped" ? "rest" : "idle";
  // The idle pet only animates for an occasional blink instead of redrawing continuously.
  const animate = !dockSide && !composeOpen && !reducedMotion.matches && !document.hidden && (state === "idle" ? idleBlink : state !== "stopped");
  const source = `aporia-${art}.${animate ? "webp" : "png"}`;
  if (sprite.getAttribute("src") !== source) sprite.setAttribute("src", source);
  renderSurface();
  if (composeOpen) renderChat();
}
function stopReaction() {
  clearTimeout(reactionTimer);
  clearTimeout(openTimer);
  reaction.hidden = true;
  delete button.dataset.reacting;
}
function playReaction() {
  stopReaction();
  const { pending, unread, state } = current;
  reaction.textContent = pending ? tr("有事找你", "Needs you")
    : unread ? tr("有新结果", "New result")
    : state === "working" ? tr("正在忙", "On it")
    : state === "rest" ? tr("休息中", "Paused")
    : tr(...idleReactions[idleReaction++ % idleReactions.length]);
  reaction.hidden = false;
  button.dataset.reacting = "true";
  reactionTimer = setTimeout(stopReaction, 1050);
  // Leave the first click's task navigation pending long enough for a second
  // click to turn it into a chat gesture.
  if (pending || unread || state !== "idle") openTimer = setTimeout(() => window.pet.open(), 500);
}
function reportDrag() {
  dragFrame = 0;
  if (gesture?.moving) window.pet.drag("move", gesture.dx, gesture.dy);
}
function finishDrag(event) {
  if (gesture?.pointerId !== event.pointerId) return;
  if (event.type === "lostpointercapture" && event.target !== gesture.captureTarget) return;
  if (dragFrame) {
    cancelAnimationFrame(dragFrame);
    reportDrag();
  }
  if (gesture.moving) window.pet.drag(event.type === "pointerup" ? "end" : "cancel");
  delete gesture.surface.dataset.dragging;
  gesture = null;
}
// Renderer input events can have unset screenX/Y (e.g. forwarded input).
// Combine the top-level window's DIP origin with the local pointer instead.
const pointerPosition = event => ({ x: window.screenX + event.clientX, y: window.screenY + event.clientY });
for (const surface of [button, dockHandle, composeBox]) {
  surface.addEventListener("pointerdown", event => {
    if (event.button !== 0 || !event.isPrimary || gesture ||
        (surface === composeBox && event.target.closest("button,textarea"))) return;
    suppressClick = false;
    gesture = { surface, captureTarget: surface, pointerId: event.pointerId, ...pointerPosition(event), dx: 0, dy: 0, moving: false };
    surface.setPointerCapture(event.pointerId);
  });
}
document.addEventListener("pointermove", event => {
  if (gesture?.pointerId !== event.pointerId) return;
  const point = pointerPosition(event);
  gesture.dx = point.x - gesture.x;
  gesture.dy = point.y - gesture.y;
  if (!gesture.moving && Math.hypot(gesture.dx, gesture.dy) >= 5) {
    gesture.moving = true;
    suppressClick = true;
    stopReaction();
    gesture.surface.dataset.dragging = "true";
    // The original blue-line button will be hidden when the pet unfolds.
    // Capture on a stable element so the same pointer can keep dragging it.
    gesture.captureTarget = document.body;
    document.body.setPointerCapture(event.pointerId);
    window.pet.drag("start");
  }
  if (gesture.moving && !dragFrame) dragFrame = requestAnimationFrame(reportDrag);
});
for (const phase of ["pointerup", "pointercancel", "lostpointercapture"]) document.addEventListener(phase, finishDrag);

const hasDraft = () => Boolean(composeInput.value.trim());
const canSend = () => hasDraft() && !sending && !chat?.busy;
const canCloseFromSend = () => !hasDraft() && !sending && !chat?.busy;
function renderControls() {
  composer.setAttribute("aria-label", tr("AporiaX 对话", "AporiaX chat"));
  composeInput.setAttribute("aria-label", tr("消息输入", "Message input"));
  composeInput.placeholder = compactChat ? tr("问问工作进度或者日常吧", "Ask about progress or just chat") : "";
  composeInput.rows = compactChat ? 1 : 2;
  composeClose.title = tr("关闭", "Close");
  composeReset.title = tr("清空聊天", "Clear chat");
  composeClose.setAttribute("aria-label", composeClose.title);
  composeReset.setAttribute("aria-label", composeReset.title);
  composeStop.textContent = tr("停止", "Stop");
  composeStop.hidden = !chat?.busy;
  const canClose = canCloseFromSend();
  composeSend.dataset.action = canClose ? "close" : "send";
  composeSend.type = canClose ? "button" : "submit";
  composeSend.setAttribute("aria-label", canClose ? tr("关闭", "Close") : tr("发送", "Send"));
  composeSend.disabled = !canClose && !canSend();
  composeStatus.textContent = chat?.stage === "searching" ? tr("正在查找项目资料…", "Searching project sources…")
    : chat?.busy ? tr("AporiaX 正在回答…", "AporiaX is answering…")
    : sendError ? tr("暂时无法发送，输入已保留。", "Could not send. Your draft is kept.")
    : chat?.storageError ? tr("无法读取或保存本机聊天记录。", "Could not read or save local chat history.") : "";
  composeStatus.hidden = !composeStatus.textContent;
}
function renderBubble(nodes, content, assistant) {
  if (nodes.rawContent === content) return;
  nodes.rawContent = content;
  if (!assistant || !content.includes("**")) {
    nodes.bubble.textContent = content;
    return;
  }
  const fragment = document.createDocumentFragment();
  const inline = /\\([*\\`])|(`+)([\s\S]*?)\2(?!`)|\*\*((?=\S)[^\r\n]+?)\*\*/g;
  let end = 0;
  for (const match of content.matchAll(inline)) {
    fragment.append(content.slice(end, match.index));
    if (match[4]) {
      const bold = document.createElement("strong");
      bold.textContent = match[4];
      fragment.append(bold);
    } else {
      fragment.append(match[1] || match[0]);
    }
    end = match.index + match[0].length;
  }
  fragment.append(content.slice(end));
  nodes.bubble.replaceChildren(fragment);
}
function renderChat() {
  renderControls();
  const stick = chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight < 44;
  const messages = chat?.messages || [];
  const live = new Set(messages.map(item => item.id));
  for (const [id, nodes] of messageNodes) {
    if (!live.has(id)) { nodes.article.remove(); messageNodes.delete(id); }
  }
  welcome.hidden = messages.length > 0;
  document.getElementById("chat-hello").textContent = tr("嗨，我是 AporiaX。", "Hi, I’m AporiaX.");
  for (const item of messages) {
    let nodes = messageNodes.get(item.id);
    if (!nodes) {
      const article = document.createElement("article");
      article.className = "chat-message";
      article.dataset.role = item.role;
      const bubble = document.createElement("p");
      bubble.className = "bubble";
      const author = document.createElement("div");
      author.className = "chat-author";
      const notice = document.createElement("p");
      notice.className = "chat-notice";
      const sources = document.createElement("details");
      sources.className = "chat-sources";
      const summary = document.createElement("summary");
      const list = document.createElement("ul");
      sources.append(summary, list);
      article.append(author, bubble, notice, sources);
      chatThread.append(article);
      nodes = { article, author, bubble, notice, sources, summary, list, sourceKey: "" };
      messageNodes.set(item.id, nodes);
    }
    const content = preview?.messageId === item.id ? preview.content : item.content;
    renderBubble(nodes, content, item.role === "assistant");
    const notice = item.notice || (item.status === "interrupted" ? tr("上次回复未结束。", "The previous reply was interrupted.") : "");
    nodes.author.hidden = item.role !== "assistant" || (!content && !notice);
    nodes.author.textContent = "AporiaX";
    nodes.bubble.hidden = !content;
    nodes.notice.textContent = notice;
    nodes.notice.hidden = !notice;
    nodes.sources.hidden = !item.sources?.length;
    nodes.summary.textContent = tr("查阅来源", "Sources");
    const sourceKey = JSON.stringify(item.sources || []);
    if (sourceKey !== nodes.sourceKey) {
      nodes.sourceKey = sourceKey;
      nodes.list.replaceChildren(...(item.sources || []).map(source => {
        const row = document.createElement("li");
        row.textContent = source.kind === "conversation"
          ? `${source.project} / ${source.path} · ${tr("对话", "Message")} #${source.line}`
          : `${source.project} / ${source.path}${source.line ? ":" + source.line : ""}`;
        return row;
      }));
    }
  }
  if (stick) chatScroll.scrollTop = chatScroll.scrollHeight;
}
window.pet.onComposer(layout => {
  stopReaction();
  const wasOpen = composeOpen;
  const moved = compactChat !== layout?.compact;
  composeOpen = Boolean(layout);
  compactChat = layout?.compact === true;
  if (layout?.language) current = { ...current, language: layout.language };
  if (layout?.theme) {
    for (const [key, value] of Object.entries(layout.theme)) composer.style.setProperty(`--chat-${key}`, value);
  }
  composer.dataset.view = compactChat ? "compact" : "full";
  if (!wasOpen || !composeOpen) {
    sending = false;
    sendError = false;
  }
  if (!composeOpen) { chat = preview = null; composeInput.value = ""; }
  restartIdleCycle();
  render();
  if (composeOpen && (!wasOpen || moved)) composeInput.focus();
});
window.pet.onChat(value => {
  if (!composeOpen) return;
  preview = null;
  if (chat?.id !== value.id) {
    composeInput.value = value.draft || "";
    sendError = false;
  }
  chat = value;
  renderChat();
});
window.pet.onChatPreview(({ sessionId, messageId, content }) => {
  const last = chat?.messages.at(-1);
  if (!composeOpen || !chat?.busy || chat.id !== sessionId || last?.id !== messageId) return;
  const nodes = messageNodes.get(messageId);
  if (!nodes) return;
  const stick = chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight < 44;
  preview = { messageId, content };
  renderBubble(nodes, content, true);
  nodes.bubble.hidden = nodes.author.hidden = !content;
  if (stick) chatScroll.scrollTop = chatScroll.scrollHeight;
});
composeInput.addEventListener("input", () => {
  sendError = false;
  window.pet.setDraft(composeInput.value);
  renderControls();
});
composeInput.addEventListener("keydown", event => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && canSend()) {
    event.preventDefault();
    composeForm.requestSubmit();
  }
});
composeForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (!canSend()) return;
  sending = true;
  sendError = false;
  renderControls();
  const content = composeInput.value;
  const accepted = await window.pet.submit(content).catch(() => false);
  sending = false;
  if (!composeOpen) return;
  if (accepted && composeInput.value === content) composeInput.value = "";
  if (accepted) chatScroll.scrollTop = chatScroll.scrollHeight;
  else sendError = true;
  renderControls();
  composeInput.focus();
});
const closeChatWindow = () => window.pet.closeComposer(sending ? undefined : composeInput.value);
composeClose.addEventListener("click", closeChatWindow);
composeSend.addEventListener("click", () => {
  if (canCloseFromSend()) closeChatWindow();
});
composeReset.addEventListener("click", () => {
  window.pet.resetChat();
});
composeStop.addEventListener("click", () => window.pet.stopChat());
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && composeOpen) closeChatWindow();
});
window.pet.subscribe(payload => {
  const changed = current.state !== payload.state || current.dockSide !== payload.dockSide;
  current = payload;
  if (changed || current.state === "idle" && !idleTimer) restartIdleCycle();
  render();
});
const onMotionOrVisibilityChange = () => { restartIdleCycle(); render(); };
reducedMotion.addEventListener("change", onMotionOrVisibilityChange);
document.addEventListener("visibilitychange", onMotionOrVisibilityChange);
for (const surface of [button, dockHandle]) {
  surface.addEventListener("pointerenter", event => { if (event.pointerType !== "touch" && !gesture) window.pet.hoverProgress(true); });
  surface.addEventListener("pointerleave", () => window.pet.hoverProgress(false));
}
document.addEventListener("visibilitychange", () => { if (document.hidden) window.pet.hoverProgress(false); });
function whenClicked(event, activate) {
  if (suppressClick && event.detail > 0) { suppressClick = false; return; }
  activate();
}
button.addEventListener("click", event => whenClicked(event, () => {
  if (event.detail > 1) stopReaction();
  else playReaction();
}));
button.addEventListener("dblclick", event => whenClicked(event, () => {
  stopReaction();
  window.pet.chat();
}));
dockHandle.addEventListener("click", event => whenClicked(event, window.pet.reveal));
document.addEventListener("contextmenu", event => {
  if (composeOpen) return;
  event.preventDefault();
  stopReaction();
  window.pet.menu();
});
