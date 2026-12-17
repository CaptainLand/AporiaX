const button = document.getElementById("companion");
const dockHandle = document.getElementById("dock-handle");
const sprite = document.getElementById("sprite");
const spriteAlt = document.getElementById("sprite-alt");
const spriteStage = document.getElementById("sprite-stage");
const groundShadow = document.getElementById("ground-shadow");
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
let idleTimer = null, idleTiltTimer = null, idleBlink = false;
let gesture = null, dragFrame = 0, suppressClick = false, tiltResetTimer = 0;
let reactionTimer = 0, openTimer = 0;
let composeOpen = false, chat = null, sending = false, sendError = false, closingChat = false;
let preview = null, previewFrame = 0, hydratedSessionId = "", composerAnimTimer = 0;
let compactChat = false;
let activeSprite = sprite, currentSpriteSource = sprite.getAttribute("src") || "aporia-idle.png", spriteSwapToken = 0;
let stageMotion = null, shadowMotion = null, lastBadgeText = "";
const preloadedAssets = [];
const messageNodes = new Map();
const tr = (zh, en) => current.language === "en" ? en : zh;

function preloadSprites() {
  if (isChatSurface) return;
  for (const art of ["idle", "attention", "complete", "rest"]) {
    for (const ext of ["png", "webp"]) {
      const img = new Image();
      img.decoding = "async";
      img.src = `aporia-${art}.${ext}`;
      img.decode?.().catch(() => {});
      preloadedAssets.push(img);
    }
  }
}
preloadSprites();

function playStageMotion(keyframes, options, shadowKeyframes = null) {
  if (reducedMotion.matches || document.hidden || !spriteStage?.animate) return;
  stageMotion?.cancel();
  shadowMotion?.cancel();
  stageMotion = spriteStage.animate(keyframes, { easing: "cubic-bezier(.22, 1, .36, 1)", ...options });
  if (shadowKeyframes && groundShadow?.animate) {
    shadowMotion = groundShadow.animate(shadowKeyframes, { easing: "cubic-bezier(.22, 1, .36, 1)", ...options });
  }
}

function playRevealMotion(fromSide) {
  const offset = fromSide === "left" ? -26 : 26;
  const overshoot = fromSide === "left" ? 4 : -4;
  playStageMotion([
    { transform: `translateX(${offset}px) scale(.82)`, opacity: 0 },
    { transform: `translateX(${overshoot}px) scale(1.04)`, opacity: 1, offset: .68 },
    { transform: "translateX(0) scale(1)", opacity: 1 },
  ], { duration: 280 });
}

function playStateEntrance(state) {
  if (state === "complete") {
    playStageMotion([
      { transform: "translateY(0) scale(1, 1)" },
      { transform: "translateY(3px) scale(1.07, .92)", offset: .14 },
      { transform: "translateY(-13px) scale(.95, 1.07)", offset: .42 },
      { transform: "translateY(2px) scale(1.05, .95)", offset: .68 },
      { transform: "translateY(-4px) scale(.99, 1.02)", offset: .84 },
      { transform: "translateY(0) scale(1, 1)" },
    ], { duration: 560 }, [
      { transform: "scale(1)", opacity: .9 },
      { transform: "scale(1.12)", opacity: 1, offset: .14 },
      { transform: "scale(.66)", opacity: .4, offset: .42 },
      { transform: "scale(1.06)", opacity: .95, offset: .68 },
      { transform: "scale(.88)", opacity: .75, offset: .84 },
      { transform: "scale(1)", opacity: .9 },
    ]);
  } else if (state === "attention") {
    playStageMotion([
      { transform: "rotate(0deg) translateY(0)" },
      { transform: "rotate(-7deg) translateY(-4px)", offset: .24 },
      { transform: "rotate(6deg) translateY(-2px)", offset: .52 },
      { transform: "rotate(-3.5deg) translateY(-1px)", offset: .78 },
      { transform: "rotate(0deg) translateY(0)" },
    ], { duration: 480 });
  }
}

function setSpriteSource(source) {
  if (source === currentSpriteSource) return;
  currentSpriteSource = source;
  const token = ++spriteSwapToken;
  if (reducedMotion.matches || document.hidden || !spriteAlt) {
    activeSprite.setAttribute("src", source);
    return;
  }
  const nextSprite = activeSprite === sprite ? spriteAlt : sprite;
  const commit = () => {
    if (token !== spriteSwapToken) return;
    nextSprite.classList.add("is-front");
    activeSprite.classList.remove("is-front");
    activeSprite = nextSprite;
  };
  nextSprite.setAttribute("src", source);
  if (typeof nextSprite.decode === "function") {
    nextSprite.decode().then(commit, commit);
  } else {
    commit();
  }
}

function restartIdleCycle() {
  clearTimeout(idleTimer);
  clearTimeout(idleTiltTimer);
  idleTimer = null;
  idleTiltTimer = null;
  idleBlink = false;
  if (current.state !== "idle" || current.dockSide || composeOpen || reducedMotion.matches || document.hidden) return;
  idleTiltTimer = setTimeout(() => {
    if (current.state !== "idle" || current.dockSide || composeOpen || gesture?.moving) return;
    const angle = idleReaction % 2 === 0 ? 4.5 : -4.5;
    playStageMotion([
      { transform: "rotate(0deg) translateY(0)" },
      { transform: `rotate(${angle}deg) translateY(-1.5px)`, offset: .36 },
      { transform: `rotate(${angle}deg) translateY(-1.5px)`, offset: .68 },
      { transform: "rotate(0deg) translateY(0)" },
    ], { duration: 920 });
  }, 6800);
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
  button.dataset.chatMood = current.chatMood || "";
  button.title = state === "idle" && !unread ? text : "";
  button.setAttribute("aria-label", text);
  const reveal = tr("展开 AporiaX", "Show AporiaX");
  dockHandle.title = state === "idle" && !unread ? reveal : "";
  dockHandle.setAttribute("aria-label", `${reveal} · ${text}`);
  const count = pending || unread;
  const badgeText = count > 9 ? "9+" : String(count);
  dockHandle.dataset.notice = String(Boolean(count));
  const badgeWasHidden = badge.hidden;
  badge.hidden = count === 0;
  badge.textContent = badgeText;
  if (count > 0 && !badgeWasHidden && lastBadgeText && lastBadgeText !== badgeText && !reducedMotion.matches && badge.animate) {
    badge.animate([
      { transform: "scale(.72)" },
      { transform: "scale(1.22)", offset: .55 },
      { transform: "scale(1)" },
    ], { duration: 260, easing: "cubic-bezier(.34, 1.56, .64, 1)" });
  }
  lastBadgeText = count > 0 ? badgeText : "";
  const art = state === "attention" || state === "complete" ? state
    : state === "rest" || state === "stopped" ? "rest" : "idle";
  // The idle pet only animates for an occasional blink instead of redrawing continuously.
  const animate = !dockSide && !composeOpen && !reducedMotion.matches && !document.hidden && (state === "idle" ? idleBlink : state !== "stopped");
  setSpriteSource(`aporia-${art}.${animate ? "webp" : "png"}`);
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
  playStageMotion([
    { transform: "translateY(0) scale(1, 1)" },
    { transform: "translateY(-10px) scale(1.06, .96)", offset: .42 },
    { transform: "translateY(1.5px) scale(.97, 1.03)", offset: .76 },
    { transform: "translateY(0) scale(1, 1)" },
  ], { duration: 360 }, [
    { transform: "scale(1)", opacity: .9 },
    { transform: "scale(.72)", opacity: .45, offset: .42 },
    { transform: "scale(1.05)", opacity: .96, offset: .76 },
    { transform: "scale(1)", opacity: .9 },
  ]);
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
  const wasMoving = gesture.moving;
  const wasButton = gesture.surface === button;
  if (wasMoving) window.pet.drag(event.type === "pointerup" ? "end" : "cancel");
  delete gesture.surface.dataset.dragging;
  delete button.dataset.pressed;
  clearTimeout(tiltResetTimer);
  button.style.removeProperty("--drag-tilt");
  gesture = null;
  if (wasMoving && wasButton && !current.dockSide) {
    playStageMotion([
      { transform: "translateY(0) scale(1.04, .95)" },
      { transform: "translateY(2.5px) scale(1.06, .93)", offset: .35 },
      { transform: "translateY(-1.5px) scale(.98, 1.02)", offset: .72 },
      { transform: "translateY(0) scale(1, 1)" },
    ], { duration: 260 });
  }
}
// Renderer input events can have unset screenX/Y (e.g. forwarded input).
// Combine the top-level window's DIP origin with the local pointer instead.
const pointerPosition = event => ({ x: window.screenX + event.clientX, y: window.screenY + event.clientY });
for (const surface of [button, dockHandle, composeBox]) {
  surface.addEventListener("pointerdown", event => {
    if (event.button !== 0 || !event.isPrimary || gesture ||
        (surface === composeBox && event.target.closest("button,textarea"))) return;
    suppressClick = false;
    const pos = pointerPosition(event);
    gesture = { surface, captureTarget: surface, pointerId: event.pointerId, ...pos, lastX: pos.x, lastTime: performance.now(), tilt: 0, dx: 0, dy: 0, moving: false };
    if (surface === button) button.dataset.pressed = "true";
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
    delete button.dataset.pressed;
    gesture.surface.dataset.dragging = "true";
    // The original blue-line button will be hidden when the pet unfolds.
    // Capture on a stable element so the same pointer can keep dragging it.
    gesture.captureTarget = document.body;
    document.body.setPointerCapture(event.pointerId);
    window.pet.drag("start");
  }
  if (gesture.moving) {
    if (gesture.surface === button && !reducedMotion.matches) {
      const now = performance.now();
      const dt = Math.max(8, now - gesture.lastTime);
      const vx = (point.x - gesture.lastX) / dt;
      gesture.lastX = point.x;
      gesture.lastTime = now;
      const targetTilt = Math.max(-11, Math.min(11, vx * 12));
      gesture.tilt = gesture.tilt * 0.55 + targetTilt * 0.45;
      button.style.setProperty("--drag-tilt", `${gesture.tilt.toFixed(1)}deg`);
      clearTimeout(tiltResetTimer);
      tiltResetTimer = setTimeout(() => {
        if (gesture?.moving) {
          gesture.tilt = 0;
          button.style.setProperty("--drag-tilt", "0deg");
        }
      }, 95);
    }
    if (!dragFrame) dragFrame = requestAnimationFrame(reportDrag);
  }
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
  const statusText = chat?.stage === "searching" ? tr("正在查找项目资料…", "Searching project sources…")
    : chat?.busy ? tr("AporiaX 正在回答…", "AporiaX is answering…")
    : sendError ? tr("暂时无法发送，输入已保留。", "Could not send. Your draft is kept.")
    : chat?.storageError ? tr("无法读取或保存本机聊天记录。", "Could not read or save local chat history.") : "";
  const isBusyStatus = Boolean(chat?.stage === "searching" || chat?.busy);
  if (statusText !== composeStatus.dataset.text || String(isBusyStatus) !== composeStatus.dataset.busy) {
    composeStatus.dataset.text = statusText;
    composeStatus.dataset.busy = String(isBusyStatus);
    if (isBusyStatus) {
      const dots = document.createElement("span");
      dots.className = "typing-dots";
      dots.setAttribute("aria-hidden", "true");
      dots.append(document.createElement("i"), document.createElement("i"), document.createElement("i"));
      const label = document.createElement("span");
      label.textContent = statusText;
      composeStatus.replaceChildren(dots, label);
    } else {
      composeStatus.textContent = statusText;
    }
  }
  composeStatus.hidden = !statusText;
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
  const animateNew = Boolean(chat?.id && hydratedSessionId === chat.id && !reducedMotion.matches);
  for (const item of messages) {
    let nodes = messageNodes.get(item.id);
    if (!nodes) {
      const article = document.createElement("article");
      article.className = animateNew ? "chat-message is-entering" : "chat-message";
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
    const content = preview?.messageId === item.id ? preview.shown : item.content;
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
  if (chat?.id) hydratedSessionId = chat.id;
  if (stick) chatScroll.scrollTop = chatScroll.scrollHeight;
}
function stopPreviewStream() {
  if (previewFrame) {
    cancelAnimationFrame(previewFrame);
    previewFrame = 0;
  }
}
function stepPreviewStream() {
  previewFrame = 0;
  if (!preview || !composeOpen || !chat?.busy) return;
  const nodes = messageNodes.get(preview.messageId);
  if (!nodes) return;
  const target = preview.target;
  const shown = preview.shown;
  if (shown === target) return;
  const remaining = target.length - shown.length;
  const nextLen = (reducedMotion.matches || remaining <= 0 || !target.startsWith(shown))
    ? target.length
    : Math.min(target.length, shown.length + Math.max(3, Math.ceil(remaining * 0.45)));
  preview.shown = target.slice(0, nextLen);
  const stick = chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight < 44;
  renderBubble(nodes, preview.shown, true);
  nodes.bubble.hidden = nodes.author.hidden = !preview.shown;
  if (stick) chatScroll.scrollTop = chatScroll.scrollHeight;
  if (preview.shown.length < target.length) {
    previewFrame = requestAnimationFrame(stepPreviewStream);
  }
}
window.pet.onComposer(layout => {
  stopReaction();
  clearTimeout(composerAnimTimer);
  closingChat = false;
  delete composer.dataset.closing;
  const wasOpen = composeOpen;
  const moved = compactChat !== layout?.compact;
  composeOpen = Boolean(layout);
  compactChat = layout?.compact === true;
  if (layout?.language) current = { ...current, language: layout.language };
  if (layout?.theme) {
    for (const [key, value] of Object.entries(layout.theme)) composer.style.setProperty(`--chat-${key}`, value);
  }
  composer.dataset.view = compactChat ? "compact" : "full";
  if (layout?.origin) composer.dataset.origin = layout.origin;
  if (!wasOpen || !composeOpen) {
    sending = false;
    sendError = false;
  }
  if (!composeOpen) {
    stopPreviewStream();
    chat = preview = null;
    hydratedSessionId = "";
    composeInput.value = "";
    delete composer.dataset.anim;
  } else if (!reducedMotion.matches && (!wasOpen || (moved && !compactChat))) {
    delete composer.dataset.anim;
    void composer.offsetWidth;
    composer.dataset.anim = !wasOpen ? "open" : "expand";
    composerAnimTimer = setTimeout(() => delete composer.dataset.anim, 240);
  }
  restartIdleCycle();
  render();
  if (composeOpen && (!wasOpen || moved)) composeInput.focus();
});
window.pet.onChat(value => {
  if (!composeOpen) return;
  stopPreviewStream();
  preview = null;
  if (chat?.id !== value.id) {
    hydratedSessionId = "";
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
  if (reducedMotion.matches) {
    stopPreviewStream();
    const stick = chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight < 44;
    preview = { messageId, target: content, shown: content };
    renderBubble(nodes, content, true);
    nodes.bubble.hidden = nodes.author.hidden = !content;
    if (stick) chatScroll.scrollTop = chatScroll.scrollHeight;
    return;
  }
  const prevShown = preview?.messageId === messageId ? preview.shown : (nodes.rawContent || "");
  preview = {
    messageId,
    target: content,
    shown: content.startsWith(prevShown) ? prevShown : "",
  };
  if (!previewFrame) previewFrame = requestAnimationFrame(stepPreviewStream);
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
const closeChatWindow = () => {
  if (closingChat) return;
  const draft = sending ? undefined : composeInput.value;
  stopPreviewStream();
  if (reducedMotion.matches || !composeOpen) {
    window.pet.closeComposer(draft);
    return;
  }
  closingChat = true;
  composer.dataset.closing = "true";
  setTimeout(() => window.pet.closeComposer(draft), 130);
};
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
  const prevState = current.state;
  const prevDockSide = current.dockSide;
  const prevChatMood = current.chatMood;
  const changed = prevState !== payload.state || prevDockSide !== payload.dockSide;
  current = payload;
  if (changed || current.state === "idle" && !idleTimer) restartIdleCycle();
  render();
  if (prevDockSide && !payload.dockSide && !composeOpen) playRevealMotion(prevDockSide);
  else if (prevState !== payload.state && !payload.dockSide && !composeOpen) playStateEntrance(payload.state);
  else if (payload.chatMood === "replied" && prevChatMood !== "replied" && !payload.dockSide && !composeOpen) {
    playStageMotion([
      { transform: "translateY(0) scale(1, 1)" },
      { transform: "translateY(-8px) scale(1.05, .96)", offset: .42 },
      { transform: "translateY(1px) scale(.98, 1.02)", offset: .76 },
      { transform: "translateY(0) scale(1, 1)" },
    ], { duration: 340 });
  }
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
