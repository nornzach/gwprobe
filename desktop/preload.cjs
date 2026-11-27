const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("gwprobeDesktop", {
  isDesktop: true,
  openReportsFolder: () => ipcRenderer.invoke("gwprobe:open-reports"),
  openExternal: (url) => ipcRenderer.invoke("gwprobe:open-external", url),
});
