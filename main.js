const { app, BrowserWindow, ipcMain } = require("electron");
const path = require("path");
const fs = require("fs");

/* =========================================================
   YEREL DOSYA YOLLARI (Firebase olmadan tamamen bilgisayarda)
   ========================================================= */
const CONFIG_FILE = () => path.join(app.getPath("userData"), "trendyol-config.json");
const PRINTED_FILE = () => path.join(app.getPath("userData"), "printed-orders.json");

// Menünüzdeki içecekler ve içecekli fırsat menüleri için varsayılan kelimeler
const DEFAULT_DRINK_KEYWORDS = [
  "menü",
  "menu",
  "yılbaşı özel",
  "kanka",
  "süper menü",
  "aile menü",
  "öğrenci menü",
  "on numara",
  "pepsi",
  "yedigün",
  "yedigun",
  "ayran",
  "soda",
  "kola",
  "cola",
  "fanta",
  "sprite",
  "gazoz",
  "şalgam",
  "salgam",
  "ice tea",
  "lipton",
  "fuse tea",
  "içecek",
  "icecek",
  "33 cl",
  "33cl",
  "1 lt",
  "1lt",
  "200 ml",
  "200ml",
  "330 ml",
  "50 cl",
  "50cl"
];

const DEFAULT_CONFIG = {
  supplierId: "",
  storeId: "",
  apiKey: "",
  apiSecret: "",
  executorEmail: "",
  agentName: "HayalPideSelfIntegration",
  pollSeconds: 20,
  triggerStatuses: "Created,Picking", // Yeni gelen veya onaylanan siparişler
  printerName: "",                    // Boş bırakılırsa Windows varsayılan yazıcısı
  printMode: "roll297",               // "roll297" (önerilen) | "auto" | "driver"
  firstNameOnly: true,                // "AHMET YILMAZ" -> "AHMET"
  autoNoteReply: false,               // Siparişte müşteri notu varsa not kutusunu otomatik ekle
  autoStart: false,                   // Program açılınca otomatik dinlemeye başla
  keywords: DEFAULT_DRINK_KEYWORDS.join(", ")
};

let mainWindow = null;
let pollTimer = null;
let isPolling = false;
let isFetching = false;
let firstPollSeeded = false;
let config = { ...DEFAULT_CONFIG };
let printedIds = new Set();

/* =========================================================
   YARDIMCI FONKSİYONLAR
   ========================================================= */
function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    console.warn("JSON okunamadı:", filePath, err.message);
    return fallback;
  }
}

function writeJsonSafe(filePath, data) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
  } catch (err) {
    console.error("JSON yazılamadı:", filePath, err.message);
  }
}

function loadLocalData() {
  config = { ...DEFAULT_CONFIG, ...readJsonSafe(CONFIG_FILE(), {}) };
  const savedIds = readJsonSafe(PRINTED_FILE(), []);
  printedIds = new Set(Array.isArray(savedIds) ? savedIds.slice(-1500) : []);
}

function savePrintedIds() {
  const list = [...printedIds].slice(-1500);
  printedIds = new Set(list);
  writeJsonSafe(PRINTED_FILE(), list);
}

function foldTr(text) {
  return String(text || "")
    .toLocaleLowerCase("tr-TR")
    .replace(/ı/g, "i")
    .replace(/İ/g, "i")
    .trim();
}

function toUpperTr(text) {
  return String(text || "").trim().replace(/\s+/g, " ").toLocaleUpperCase("tr-TR");
}

function sendStatus(state, message, extra = {}) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("trendyol:status", {
      state, // "idle" | "running" | "error"
      message,
      isPolling,
      lastCheck: new Date().toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
      ...extra
    });
  }
}

/* =========================================================
   İÇECEK VE İÇECEKLİ MENÜ ANALİZ MOTORU
   ========================================================= */
function collectLineTexts(lines) {
  const names = [];
  const walk = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const title = item.name || item.productName || item.title || item.merchantSku || "";
      if (title) names.push(String(title).trim());
      if (Array.isArray(item.modifierProducts)) walk(item.modifierProducts);
      if (Array.isArray(item.extraIngredients)) walk(item.extraIngredients);
      if (Array.isArray(item.options)) walk(item.options);
      if (Array.isArray(item.items)) walk(item.items);
    }
  };
  walk(lines);
  return names;
}

function analyzeTrendyolPackage(pkg, cfg) {
  const pkgId = String(pkg.id || pkg.packageId || pkg.orderNumber || "");
  const orderNumber = String(pkg.orderNumber || pkg.orderCode || pkgId);

  const firstName =
    pkg.customer?.firstName ||
    pkg.customer?.customerFirstName ||
    pkg.address?.firstName ||
    pkg.customerFirstName ||
    "";
  const lastName =
    pkg.customer?.lastName ||
    pkg.customer?.customerLastName ||
    pkg.address?.lastName ||
    pkg.customerLastName ||
    "";

  const fullName = [firstName, lastName].filter(Boolean).join(" ").trim();
  const displayName = toUpperTr(cfg.firstNameOnly && firstName ? firstName : fullName);

  const allItemTexts = collectLineTexts(pkg.lines || pkg.items || []);

  const rawKeywords = String(cfg.keywords || DEFAULT_DRINK_KEYWORDS.join(","))
    .split(/[\n,;]+/)
    .map((k) => foldTr(k))
    .filter(Boolean);

  let matchedReason = "";
  for (const text of allItemTexts) {
    const folded = foldTr(text);
    if (/\bsu\b/.test(folded) && !/boreg|börek/.test(folded)) {
      matchedReason = `${text} (Su)`;
      break;
    }
    for (const kw of rawKeywords) {
      if (folded.includes(kw)) {
        matchedReason = `${text}`;
        break;
      }
    }
    if (matchedReason) break;
  }

  const rawNote = String(pkg.customerNote || pkg.customer?.customerNote || pkg.note || "").trim();
  const foldedNote = foldTr(rawNote);
  const isMeaningfulNote =
    rawNote.length > 0 &&
    !/^(servis istiyorum|servis istemiyorum|çatal bıçak istemiyorum|catal bicak istemiyorum)\.?$/i.test(foldedNote);

  const hasDrinkOrMenu = Boolean(matchedReason);
  const isGift = !hasDrinkOrMenu;

  return {
    id: pkgId,
    orderNumber,
    status: String(pkg.packageStatus || pkg.status || ""),
    customerName: displayName,
    fullName: toUpperTr(fullName),
    items: allItemTexts,
    hasDrinkOrMenu,
    isGift,
    matchedReason: matchedReason || "İçecek / menü yok → İkramlı",
    customerNote: rawNote,
    autoNoteReply: Boolean(cfg.autoNoteReply && isMeaningfulNote),
    createdAt: pkg.packageCreationDate || pkg.orderDate || Date.now()
  };
}

/* =========================================================
   TRENDYOL GO YEMEK API İSTEĞİ
   ========================================================= */
async function fetchTrendyolPackages(cfg) {
  const supplierId = String(cfg.supplierId || "").trim();
  const apiKey = String(cfg.apiKey || "").trim();
  const apiSecret = String(cfg.apiSecret || "").trim();
  const storeId = String(cfg.storeId || "").trim();
  const executorEmail = String(cfg.executorEmail || "").trim() || "pos@hayalpide.local";
  const agentName = String(cfg.agentName || "HayalPideSelfIntegration").trim();

  if (!supplierId || !apiKey || !apiSecret) {
    throw new Error("Supplier ID, API Key ve API Secret alanlarını doldurun.");
  }

  const now = Date.now();
  const startDate = now - 3 * 60 * 60 * 1000;

  const params = new URLSearchParams({
    packageStartDate: String(startDate),
    packageEndDate: String(now),
    size: "50",
    page: "0"
  });

  if (cfg.triggerStatuses) {
    params.set("packageStatuses", String(cfg.triggerStatuses));
  }
  if (storeId) {
    params.set("storeId", storeId);
  }

  const url = `https://api.tgoapis.com/integrator/order/meal/suppliers/${encodeURIComponent(supplierId)}/packages?${params.toString()}`;
  const basicAuth = Buffer.from(`${apiKey}:${apiSecret}`, "utf8").toString("base64");

  const res = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Basic ${basicAuth}`,
      "User-Agent": `${supplierId} - ${agentName}`,
      "x-agentname": agentName,
      "x-executor-user": executorEmail,
      Accept: "application/json"
    }
  });

  if (res.status === 401 || res.status === 403) {
    throw new Error(`Yetki hatası (${res.status}): Supplier ID, API Key veya API Secret hatalı olabilir.`);
  }
  if (res.status === 429) {
    throw new Error("Çok sık istek gönderildi (429). Bir sonraki döngüde tekrar denenecek.");
  }
  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(`Trendyol API hatası (${res.status}): ${errBody.slice(0, 140)}`);
  }

  const data = await res.json();
  return Array.isArray(data?.content) ? data.content : Array.isArray(data) ? data : [];
}

/* =========================================================
   OTOMATİK SİPARİŞ DİNLEME DÖNGÜSÜ (POLLING)
   ========================================================= */
async function pollOnce() {
  if (!isPolling || isFetching) return;
  isFetching = true;

  try {
    const packages = await fetchTrendyolPackages(config);
    const analyzed = packages.map((p) => analyzeTrendyolPackage(p, config)).filter((o) => o.id);

    if (!firstPollSeeded) {
      firstPollSeeded = true;
      for (const order of analyzed) {
        printedIds.add(order.id);
      }
      savePrintedIds();
      sendStatus("running", `Bağlı · Yeni sipariş bekleniyor (${analyzed.length} mevcut sipariş atlandı)`, {
        recentOrders: analyzed.slice(0, 12)
      });
      return;
    }

    let printedCount = 0;
    for (const order of analyzed) {
      if (printedIds.has(order.id)) continue;

      printedIds.add(order.id);
      savePrintedIds();
      printedCount++;

      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("trendyol:order", order);
      }
    }

    sendStatus(
      "running",
      printedCount > 0
        ? `Bağlı · ${printedCount} yeni sipariş yazdırıldı`
        : "Bağlı · Yeni sipariş bekleniyor",
      { recentOrders: analyzed.slice(0, 12) }
    );
  } catch (err) {
    console.error("Trendyol sorgu hatası:", err.message);
    sendStatus("error", err.message);
  } finally {
    isFetching = false;
  }
}

function startPolling() {
  stopPolling();
  isPolling = true;
  firstPollSeeded = false;
  const sec = Math.max(10, Math.min(120, Number(config.pollSeconds) || 20));
  sendStatus("running", `Trendyol'a bağlanılıyor (${sec} sn aralıkla)...`);
  pollOnce();
  pollTimer = setInterval(pollOnce, sec * 1000);
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  isPolling = false;
  sendStatus("idle", "Otomatik dinleme kapalı");
}

/* =========================================================
   SESSİZ TERMAL YAZDIRMA MOTORU (Üst boşluk & yarım kesme düzeltmeli)

   ÖNEMLİ DÜZELTMELER:
   1. margins: { marginType: "none" } kullanılıyor ("custom" yerine).
   2. scaleFactor verilmiyor (Windows %125/%150 ekran ölçeğinde kayma yapmasın).
   3. Varsayılan "roll297" modunda sayfa 80x297 mm gönderilir:
      - Windows termal sürücünün 80x297 mm formuna birebir uyduğu için
        Chromium sayfayı dikeyde ortalamaz (üstteki 5 cm boşluk kalkar).
      - 297 mm yükseklik sayesinde 130 mm'lik fiş asla 200 TL ortasında kesilmez.
      - Termal yazıcı son siyah satırdan ("HAYAL PİDE") hemen sonra keser.
   4. Yazıcınız 297 mm'de alttan boş kağıt veriyorsa Ayarlardan "auto"
      modunu seçebilirsiniz (+25 mm güvenli pay ile dinamik ölçüm yapar).
   ========================================================= */
async function printHtmlSilently({
  html,
  widthMm = 80,
  printerName = "",
  printMode = "roll297",
  silent = true
}) {
  return new Promise((resolve, reject) => {
    const contentWidthPx = Math.ceil((widthMm * 96) / 25.4);
    const printWin = new BrowserWindow({
      show: false,
      useContentSize: true,
      width: contentWidthPx,
      height: 1600,
      webPreferences: {
        sandbox: true,
        contextIsolation: true
      }
    });

    const cleanup = () => {
      if (!printWin.isDestroyed()) printWin.close();
    };

    printWin.webContents.once("did-finish-load", async () => {
      try {
        // Yerleşimin tamamlanması için 2 kare bekle ve gerçek fiş yüksekliğini ölç
        const measuredPx = await printWin.webContents.executeJavaScript(`
          new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => {
            const slips = [...document.querySelectorAll('.slip')];
            const bodyH = Math.ceil(document.body.scrollHeight || 0);
            if (!slips.length) return r(Math.max(150, bodyH));
            const maxSlipH = Math.max(...slips.map(s => Math.ceil(s.getBoundingClientRect().height)));
            r(Math.max(150, maxSlipH, bodyH));
          })))
        `);

        // Dinamik ölçüm modu için +25 mm güvenlik payı (asla yarım kesilmesin)
        const autoHeightMm = Math.max(140, Math.ceil((measuredPx * 25.4) / 96) + 25);
        const mode = printMode === "auto" || printMode === "driver" ? printMode : "roll297";

        let targetHeightMm = 297;
        let pageCss = `@page { size: ${widthMm}mm 297mm; margin: 0 !important; }`;

        if (mode === "auto") {
          targetHeightMm = autoHeightMm;
          pageCss = `@page { size: ${widthMm}mm ${autoHeightMm}mm; margin: 0 !important; }`;
        } else if (mode === "driver") {
          targetHeightMm = null;
          pageCss = `@page { margin: 0 !important; }`;
        }

        await printWin.webContents.executeJavaScript(`
          (() => {
            let st = document.getElementById('dynPageSize');
            if (!st) {
              st = document.createElement('style');
              st.id = 'dynPageSize';
              document.head.appendChild(st);
            }
            st.textContent = ${JSON.stringify(pageCss)};
          })()
        `);

        const printOptions = {
          silent: Boolean(silent),
          printBackground: true,
          landscape: false,
          margins: {
            marginType: "none"
          }
        };

        if (targetHeightMm !== null) {
          printOptions.pageSize = {
            width: widthMm * 1000,
            height: targetHeightMm * 1000
          };
        }

        if (printerName) {
          printOptions.deviceName = printerName;
        }

        printWin.webContents.print(printOptions, (success, failureReason) => {
          cleanup();
          if (success) resolve({ ok: true, heightMm: targetHeightMm || autoHeightMm, mode });
          else reject(new Error(failureReason || "Yazdırma iptal edildi veya yazıcı yanıt vermedi."));
        });
      } catch (err) {
        cleanup();
        reject(err);
      }
    });

    printWin.webContents.once("did-fail-load", (_e, _code, desc) => {
      cleanup();
      reject(new Error("Yazdırma sayfası yüklenemedi: " + desc));
    });

    printWin.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
  });
}

/* =========================================================
   IPC KANALLARI
   ========================================================= */
function registerIpc() {
  ipcMain.handle("printers:list", async () => {
    if (!mainWindow) return [];
    const list = await mainWindow.webContents.getPrintersAsync();
    return list.map((p) => ({
      name: p.name,
      displayName: p.displayName || p.name,
      isDefault: Boolean(p.isDefault)
    }));
  });

  ipcMain.handle("print:silent", async (_event, payload) => {
    try {
      const targetPrinter = payload.printerName !== undefined ? payload.printerName : config.printerName;
      const mode = payload.printMode || config.printMode || "roll297";
      const silent = payload.silent !== undefined ? Boolean(payload.silent) : true;
      return await printHtmlSilently({
        html: payload.html,
        widthMm: Number(payload.widthMm) === 58 ? 58 : 80,
        printerName: targetPrinter || "",
        printMode: mode,
        silent
      });
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle("trendyol:get-config", () => ({
    ...config,
    isPolling,
    printedCount: printedIds.size
  }));

  ipcMain.handle("trendyol:save-config", (_event, nextCfg) => {
    config = { ...config, ...nextCfg };
    writeJsonSafe(CONFIG_FILE(), config);
    if (isPolling) {
      startPolling();
    }
    return { ok: true };
  });

  ipcMain.handle("trendyol:test", async (_event, tempCfg) => {
    try {
      const testCfg = { ...config, ...(tempCfg || {}) };
      const packages = await fetchTrendyolPackages(testCfg);
      const analyzed = packages.map((p) => analyzeTrendyolPackage(p, testCfg)).filter((o) => o.id);
      return {
        ok: true,
        count: analyzed.length,
        orders: analyzed.slice(0, 12)
      };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle("trendyol:start", () => {
    startPolling();
    return { ok: true };
  });

  ipcMain.handle("trendyol:stop", () => {
    stopPolling();
    return { ok: true };
  });

  ipcMain.handle("trendyol:clear-printed", () => {
    printedIds.clear();
    savePrintedIds();
    return { ok: true };
  });
}

/* =========================================================
   PENCERE OLUŞTURMA
   ========================================================= */
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1240,
    height: 860,
    minWidth: 920,
    minHeight: 660,
    title: "Hayal Pide | Kupon Fişi Yazdırıcı",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, "index.html"));

  mainWindow.webContents.once("did-finish-load", () => {
    if (config.autoStart && config.supplierId && config.apiKey && config.apiSecret) {
      startPolling();
    }
  });
}

app.whenReady().then(() => {
  loadLocalData();
  registerIpc();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  stopPolling();
  if (process.platform !== "darwin") app.quit();
});