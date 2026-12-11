const label = document.querySelector(".pet-progress-label");
const text = document.getElementById("progress-text");
const time = document.getElementById("progress-time");
let timer = null;
window.petProgress.subscribe(view => {
  clearInterval(timer);
  timer = null;
  label.hidden = !view;
  if (!view) return;
  document.documentElement.lang = view.language;
  document.body.dataset.side = view.side;
  text.textContent = view.text;
  time.hidden = !Number.isFinite(view.startedAt);
  if (time.hidden) return;
  const tick = () => {
    const seconds = Math.max(0, Math.floor((Date.now() - view.startedAt) / 1000));
    const minute = Math.floor(seconds / 60);
    time.textContent = view.language === "en"
      ? (minute ? ` · ${minute}m ${seconds % 60}s` : ` · ${seconds}s`)
      : (minute ? ` · ${minute} 分 ${seconds % 60} 秒` : ` · ${seconds} 秒`);
  };
  tick();
  timer = setInterval(tick, 1000);
});
