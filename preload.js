const { contextBridge, ipcRenderer } = require("electron");

/**
 * Evrensel ve kalıcı IPC köprüsü.
 * Tüm iş mantığı (Trendyol, ikram ayarı, yeni entegrasyonlar vb.) artık index.html içindedir;
 * bu dosya bir daha güncellenmeye gerek kalmadan tüm yeni özellikleri destekler.
 */
contextBridge.exposeInMainWorld("electronAPI", {
  // Uygulama bilgisi ve açılış güvenlik onayı (otomatik geri dönüş koruması için)
  getAppInfo: () => ipcRenderer.invoke("app:info"),
  notifyBootOk: () => ipcRenderer.invoke("app:boot-ok"),
  openExternalUrl: (url) => ipcRenderer.invoke("app:open-external", url),

  // Evrensel HTTP istemcisi (CORS kısıtlaması olmadan Trendyol / diğer API'ler için)
  httpRequest: (opts) => ipcRenderer.invoke("http:request", opts),

  // Kalıcı yerel JSON depolama (güncellemelerde ve geri dönüşlerde silinmez)
  storageRead: (name) => ipcRenderer.invoke("storage:read", name),
  storageWrite: (name, data) => ipcRenderer.invoke("storage:write", name, data),
  importLegacyData: () => ipcRenderer.invoke("storage:import-legacy"),

  // Termal yazıcı listeleme ve sıralı sessiz baskı
  getPrinters: () => ipcRenderer.invoke("printers:list"),
  printSilent: (payload) => ipcRenderer.invoke("print:silent", payload),

  // Canlı index.html güncellemesi + Tam .exe güncellemesi + Geri dönüş (Rollback)
  getUpdaterState: () => ipcRenderer.invoke("updater:state"),
  saveUpdaterConfig: (cfg) => ipcRenderer.invoke("updater:save-config", cfg),
  checkAllUpdates: (overrideCfg) => ipcRenderer.invoke("updater:check-all", overrideCfg),
  applyWebUpdate: (commitInfo) => ipcRenderer.invoke("updater:apply-web", commitInfo),
  resetWebUpdate: () => ipcRenderer.invoke("updater:reset-web"),
  installRelease: (releaseInfo) => ipcRenderer.invoke("updater:install-release", releaseInfo),
  clearUpdateCache: () => ipcRenderer.invoke("updater:clear-cache"),

  // Ana süreçten arayüze gelen güncelleme olayları
  onUpdaterAvailable: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("updater:available", handler);
    return () => ipcRenderer.removeListener("updater:available", handler);
  },
  onUpdaterProgress: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("updater:progress", handler);
    return () => ipcRenderer.removeListener("updater:progress", handler);
  }
});