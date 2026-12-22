const { contextBridge, ipcRenderer } = require("electron");

/**
 * Ana süreç (main.js) ile arayüz (index.html) arasındaki güvenli köprü.
 * contextIsolation: true korunduğu için Node.js doğrudan arayüze açılmaz.
 */
contextBridge.exposeInMainWorld("electronAPI", {
  // Sistemdeki Windows yazıcılarını listeler
  getPrinters: () => ipcRenderer.invoke("printers:list"),

  // Gizli pencerede pencere açmadan sessiz termal baskı alır
  printSilent: (payload) => ipcRenderer.invoke("print:silent", payload),

  // Trendyol API ve otomatik yazdırma ayarlarını okur / kaydeder
  getTrendyolConfig: () => ipcRenderer.invoke("trendyol:get-config"),
  saveTrendyolConfig: (cfg) => ipcRenderer.invoke("trendyol:save-config", cfg),

  // Trendyol API bağlantısını test eder (baskı almadan son siparişleri çeker)
  testTrendyolConnection: (cfg) => ipcRenderer.invoke("trendyol:test", cfg),

  // Otomatik sipariş dinlemeyi başlatır / durdurur
  startTrendyolPolling: () => ipcRenderer.invoke("trendyol:start"),
  stopTrendyolPolling: () => ipcRenderer.invoke("trendyol:stop"),

  // Daha önce yazdırılmış sipariş hafızasını temizler
  clearPrintedHistory: () => ipcRenderer.invoke("trendyol:clear-printed"),

  // Ana süreçten arayüze gelen canlı olaylar
  onTrendyolStatus: (cb) => {
    const handler = (_event, data) => cb(data);
    ipcRenderer.on("trendyol:status", handler);
    return () => ipcRenderer.removeListener("trendyol:status", handler);
  },
  onTrendyolOrder: (cb) => {
    const handler = (_event, order) => cb(order);
    ipcRenderer.on("trendyol:order", handler);
    return () => ipcRenderer.removeListener("trendyol:order", handler);
  }
});