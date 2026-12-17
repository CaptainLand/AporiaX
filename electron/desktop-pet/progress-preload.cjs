const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("petProgress", {
  subscribe: listener => {
    ipcRenderer.on("desktop-pet:progress-view", (_event, payload) => listener(payload));
  },
});
