const { contextBridge, ipcRenderer } = require("electron");

/**
 * Evrensel ve kalici Electron koprusu.
 * Tum is mantigi (Trendyol, ikram kurallari, yeni platformlar, tasarim) index.html icinde calisir.
 * Bu dosya ve main.js bir daha guncelleme gerektirmez.
 */
contextBridge.exposeInMainWorld("electronAPI", {
  // Uygulama bilgisi ve saglikli acilis sinyali (bozuk index.html korumasi icin)
  getAppInfo: () => ipcRenderer.invoke("app:info"),
  signalReady: () => ipcRenderer.invoke("app:ready"),
  openExternalUrl: (url) => ipcRenderer.invoke("app:open-external", url),

  // Evrensel CORS'suz HTTP istemcisi (Trendyol, Yemeksepeti, Getir, GitHub vb. tum API'ler icin)
  httpRequest: (opts) => ipcRenderer.invoke("http:request", opts),

  // Kalici yerel veri depolama (OTA guncelleme ve geri donuste asla silinmez)
  storageGet: (key) => ipcRenderer.invoke("storage:get", key),
  storageSet: (key, value) => ipcRenderer.invoke("storage:set", { key, value }),
  storageDelete: (key) => ipcRenderer.invoke("storage:delete", key),
  storageGetAll: () => ipcRenderer.invoke("storage:all"),

  // Termal yazici listesi ve sirali sessiz baski motoru
  getPrinters: () => ipcRenderer.invoke("printers:list"),
  printSilent: (payload) => ipcRenderer.invoke("print:silent", payload),

  // LAN kablosuyla bagli yazici: { host, port, data: base64, pace, settleMs } dogrudan yollanir, Windows surucusu kullanilmaz
  printLan: (payload) => ipcRenderer.invoke("print:lan", payload),
  findLanPrinters: (opts) => ipcRenderer.invoke("printers:lan", opts),

  // Anlik index.html OTA Guncelleme ve 1 Saniyede Geri Donus (Rollback)
  otaGetState: () => ipcRenderer.invoke("ota:state"),
  otaSaveConfig: (cfg) => ipcRenderer.invoke("ota:save-config", cfg),
  otaCheck: (overrideCfg) => ipcRenderer.invoke("ota:check", overrideCfg),
  otaInstall: (commitInfo) => ipcRenderer.invoke("ota:install", commitInfo),
  otaResetBundled: () => ipcRenderer.invoke("ota:reset-bundled"),
  otaClearCache: () => ipcRenderer.invoke("ota:clear-cache"),

  // Istege bagli tam .exe kurulum guncellemeleri (ileride gerekirse diye hazir)
  checkExeUpdates: (overrideCfg) => ipcRenderer.invoke("exe-updater:check", overrideCfg),
  installExeRelease: (releaseInfo) => ipcRenderer.invoke("exe-updater:install", releaseInfo),

  // Programin icindeki yazarkasa modulu: "start" | "stop" | "state"
  fiscalBridge: (action) => ipcRenderer.invoke("fiscal:bridge", action),

  // Ana surecten gelen canli bildirimler
  onOtaAvailable: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("ota:available", handler);
    return () => ipcRenderer.removeListener("ota:available", handler);
  },
  onExeUpdaterProgress: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("exe-updater:progress", handler);
    return () => ipcRenderer.removeListener("exe-updater:progress", handler);
  }
});