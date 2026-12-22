const { contextBridge, ipcRenderer } = require("electron");

/**
 * Ana süreç (main.js) ile arayüz (index.html) arasındaki güvenli köprü.
 * Çoklu sayfa / mağaza yönetimi, Trendyol dinleme ve GitHub güncelleme / geri dönüş desteği içerir.
 */
contextBridge.exposeInMainWorld("electronAPI", {
  // Sistemdeki Windows yazıcılarını listeler
  getPrinters: () => ipcRenderer.invoke("printers:list"),

  // Gizli pencerede sıraya alarak sessiz termal baskı alır
  printSilent: (payload) => ipcRenderer.invoke("print:silent", payload),

  // Çoklu sayfa (mağaza) yönetimi
  getPages: () => ipcRenderer.invoke("pages:list"),
  savePage: (page) => ipcRenderer.invoke("pages:save", page),
  deletePage: (pageId) => ipcRenderer.invoke("pages:delete", pageId),
  getGlobalSettings: () => ipcRenderer.invoke("settings:get"),
  saveGlobalSettings: (patch) => ipcRenderer.invoke("settings:save", patch),

  // Sayfa bazlı Trendyol API testi ve otomatik dinleme kontrolleri
  testTrendyolConnection: (pageCfg) => ipcRenderer.invoke("trendyol:test", pageCfg),
  startPagePolling: (pageId) => ipcRenderer.invoke("trendyol:start", pageId),
  stopPagePolling: (pageId) => ipcRenderer.invoke("trendyol:stop", pageId),
  startAllPolling: () => ipcRenderer.invoke("trendyol:start-all"),
  stopAllPolling: () => ipcRenderer.invoke("trendyol:stop-all"),
  clearPrintedHistory: (pageId) => ipcRenderer.invoke("trendyol:clear-printed", pageId),

  // GitHub Otomatik Güncelleme ve Önceki Sürüme Geri Dönüş (Rollback)
  getUpdaterState: () => ipcRenderer.invoke("updater:state"),
  saveUpdaterConfig: (cfg) => ipcRenderer.invoke("updater:save-config", cfg),
  checkUpdates: (overrideCfg) => ipcRenderer.invoke("updater:check", overrideCfg),
  installRelease: (releaseInfo) => ipcRenderer.invoke("updater:install", releaseInfo),
  clearUpdateCache: () => ipcRenderer.invoke("updater:clear-cache"),
  openExternalUrl: (url) => ipcRenderer.invoke("app:open-external", url),

  // Ana süreçten arayüze gelen canlı olaylar
  onTrendyolStatus: (cb) => {
    const handler = (_event, data) => cb(data);
    ipcRenderer.on("trendyol:status", handler);
    return () => ipcRenderer.removeListener("trendyol:status", handler);
  },
  onTrendyolOrder: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("trendyol:order", handler);
    return () => ipcRenderer.removeListener("trendyol:order", handler);
  },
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