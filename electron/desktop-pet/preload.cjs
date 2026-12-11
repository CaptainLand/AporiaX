const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("pet", {
  open: () => ipcRenderer.send("desktop-pet:action", "open"),
  chat: () => ipcRenderer.send("desktop-pet:action", "chat"),
  menu: () => ipcRenderer.send("desktop-pet:action", "menu"),
  reveal: () => ipcRenderer.send("desktop-pet:action", "reveal"),
  hoverProgress: value => ipcRenderer.send("desktop-pet:progress-hover", value),
  closeComposer: draft => ipcRenderer.send("desktop-pet:action", "close-composer", draft),
  setDraft: draft => ipcRenderer.send("desktop-pet:action", "chat-draft", draft),
  stopChat: () => ipcRenderer.send("desktop-pet:action", "stop-chat"),
  resetChat: () => ipcRenderer.send("desktop-pet:action", "reset-chat"),
  drag: (phase, dx, dy) => ipcRenderer.send("desktop-pet:drag", phase, dx, dy),
  submit: content => ipcRenderer.invoke("desktop-pet:submit", content),
  onComposer: listener => {
    ipcRenderer.on("desktop-pet:composer", (_event, payload) => listener(payload));
  },
  onChat: listener => {
    ipcRenderer.on("desktop-pet:chat", (_event, payload) => listener(payload));
  },
  onChatPreview: listener => {
    ipcRenderer.on("desktop-pet:chat-preview", (_event, payload) => listener(payload));
  },
  subscribe: listener => {
    ipcRenderer.on("desktop-pet:state", (_event, payload) => listener(payload));
  },
});
