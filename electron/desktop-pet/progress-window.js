import { BrowserWindow, screen } from "electron";
import { fileURLToPath } from "node:url";
import { placePetProgress } from "./progress.js";

const localFile = file => fileURLToPath(new URL(file, import.meta.url));

export function createPetProgressWindow({ getAnchor, getView }) {
  let popup = null, ready = false, hovering = false, delay = null, lastWire = "";
  const hide = () => {
    if (popup && !popup.isDestroyed() && ready && lastWire) popup.webContents.send("desktop-pet:progress-view", null);
    lastWire = "";
    if (popup && !popup.isDestroyed() && popup.isVisible()) popup.hide();
  };
  function refresh() {
    if (!hovering || delay) return;
    const anchor = getAnchor();
    const view = anchor ? getView() : null;
    if (!view) { hide(); return; }
    const frame = placePetProgress(anchor, screen.getDisplayMatching(anchor).workArea);
    if (!popup) {
      const window = new BrowserWindow({
        ...frame, title: "AporiaX Progress", show: false, frame: false, transparent: true,
        backgroundColor: "#00000000", hasShadow: false, focusable: false, skipTaskbar: true, alwaysOnTop: true,
        resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
        webPreferences: { preload: localFile("progress-preload.cjs"), sandbox: true, contextIsolation: true,
          nodeIntegration: false, devTools: false },
      });
      popup = window;
      window.setIgnoreMouseEvents(true);
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      window.webContents.on("will-navigate", event => event.preventDefault());
      window.webContents.on("did-finish-load", () => {
        if (popup !== window) return;
        ready = true;
        refresh();
      });
      window.once("closed", () => {
        if (popup === window) { popup = null; ready = false; lastWire = ""; }
      });
      void window.loadFile(localFile("progress.html")).catch(() => { if (!window.isDestroyed()) window.destroy(); });
      return;
    }
    if (!ready || popup.isDestroyed()) return;
    const before = popup.getBounds();
    if (["width", "height", "x", "y"].some(key => before[key] !== frame[key])) popup.setBounds(frame);
    const payload = { ...view, side: frame.x < anchor.x ? "left" : "right" };
    const wire = JSON.stringify(payload);
    if (wire !== lastWire) {
      popup.webContents.send("desktop-pet:progress-view", payload);
      lastWire = wire;
    }
    if (!popup.isVisible()) popup.showInactive();
  }
  function hover(value) {
    if (value === hovering) return;
    hovering = value;
    if (!value) {
      clearTimeout(delay);
      delay = null;
      hide();
      return;
    }
    delay = setTimeout(() => {
      delay = null;
      // A tooltip is auxiliary; a native window error must not stop a run.
      try { refresh(); } catch { hide(); }
    }, 250);
    delay.unref?.();
  }
  function close() {
    hover(false);
    const window = popup;
    popup = null;
    ready = false;
    lastWire = "";
    if (window && !window.isDestroyed()) window.destroy();
  }
  return { hover, refresh, close, get hovering() { return hovering; } };
}
