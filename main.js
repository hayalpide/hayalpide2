const { app, BrowserWindow, ipcMain } = require("electron");
const path = require("path");
const fs = require("fs");

/* =========================================================
   YEREL DOSYA YOLLARI (Firebase olmadan tamamen bilgisayarda)
   ========================================================= */
const PAGES_FILE = () => path.join(app.getPath("userData"), "pages-config.json");
const LEGACY_CONFIG_FILE = () => path.join(app.getPath("userData"), "trendyol-config.json");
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

function createDefaultPage(overrides = {}) {
  return {
    id: overrides.id || "page-" + Date.now(),
    // Marka ve Fiş Tasarım Bilgileri
    brandName: "HAYAL PİDE",
    slogan: "Geleneksel Lezzet, Modern Dokunuş",
    icon: "🥙",
    couponAmount: "200 TL",
    couponTopText: "5 YILDIZLI YORUMUNUZA",
    couponGiftText: "KUPON HEDİYE!",
    couponSubtitle: "Bir sonraki siparişinizde geçerlidir.",
    giftRibbonText: "BU ÜRÜN BİZDEN SİZE İKRAMIMIZDIR",
    platformText: "Trendyol'da",
    // Trendyol API Bilgileri (Her sayfa bağımsız bağlanır)
    supplierId: "",
    storeId: "",
    apiKey: "",
    apiSecret: "",
    executorEmail: "",
    agentName: "HayalPideSelfIntegration",
    pollSeconds: 20,
    triggerStatuses: "Created,Picking",
    printerName: "",
    firstNameOnly: true,
    autoNoteReply: false,
    autoStart: false,
    keywords: DEFAULT_DRINK_KEYWORDS.join(", "),
    ...overrides
  };
}

let mainWindow = null;
let storeData = {
  printMode: "roll297",
  pages: [createDefaultPage({ id: "hayal-pide" })]
};
let printedIds = new Set();

// Her sayfa için bağımsız dinleme durumu (pageId -> { timer, isPolling, isFetching, firstPollSeeded, status })
const pollers = new Map();

// Eşzamanlı gelen siparişlerin termal yazıcıda çakışmaması için sıralı baskı kuyruğu
let printQueue = Promise.resolve();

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
  const savedStore = readJsonSafe(PAGES_FILE(), null);
  if (savedStore && Array.isArray(savedStore.pages) && savedStore.pages.length > 0) {
    storeData = {
      printMode: savedStore.printMode || "roll297",
      pages: savedStore.pages.map((p) => createDefaultPage(p))
    };
  } else {
    // Eski tek sayfalık trendyol-config.json varsa ilk sayfaya otomatik aktar
    const legacy = readJsonSafe(LEGACY_CONFIG_FILE(), null);
    if (legacy && typeof legacy === "object") {
      storeData = {
        printMode: legacy.printMode || "roll297",
        pages: [createDefaultPage({ ...legacy, id: "hayal-pide" })]
      };
    } else {
      storeData = {
        printMode: "roll297",
        pages: [createDefaultPage({ id: "hayal-pide" })]
      };
    }
    writeJsonSafe(PAGES_FILE(), storeData);
  }

  const savedIds = readJsonSafe(PRINTED_FILE(), []);
  printedIds = new Set(Array.isArray(savedIds) ? savedIds.slice(-3000) : []);
}

function saveStore() {
  writeJsonSafe(PAGES_FILE(), storeData);
}

function savePrintedIds() {
  const list = [...printedIds].slice(-3000);
  printedIds = new Set(list);
  writeJsonSafe(PRINTED_FILE(), list);
}

function getPageById(pageId) {
  return storeData.pages.find((p) => p.id === pageId) || null;
}

function ensurePoller(pageId) {
  if (!pollers.has(pageId)) {
    pollers.set(pageId, {
      timer: null,
      isPolling: false,
      isFetching: false,
      firstPollSeeded: false,
      status: {
        pageId,
        state: "idle",
        message: "Otomatik dinleme kapalı",
        isPolling: false,
        lastCheck: "",
        recentOrders: []
      }
    });
  }
  return pollers.get(pageId);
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

function sendStatus(pageId, state, message, extra = {}) {
  const poller = ensurePoller(pageId);
  const payload = {
    ...poller.status,
    pageId,
    state, // "idle" | "running" | "error"
    message,
    isPolling: poller.isPolling,
    lastCheck: new Date().toLocaleTimeString("tr-TR", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    }),
    ...extra
  };
  poller.status = payload;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("trendyol:status", payload);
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
   SAYFA BAZLI BAĞIMSIZ SİPARİŞ DİNLEME DÖNGÜSÜ (MULTI-POLLING)
   ========================================================= */
async function pollPageOnce(pageId) {
  const pageCfg = getPageById(pageId);
  const poller = ensurePoller(pageId);
  if (!pageCfg || !poller.isPolling || poller.isFetching) return;

  poller.isFetching = true;
  try {
    const packages = await fetchTrendyolPackages(pageCfg);
    const analyzed = packages.map((p) => analyzeTrendyolPackage(p, pageCfg)).filter((o) => o.id);

    if (!poller.firstPollSeeded) {
      poller.firstPollSeeded = true;
      for (const order of analyzed) {
        printedIds.add(`${pageId}::${order.id}`);
      }
      savePrintedIds();
      sendStatus(pageId, "running", `Bağlı · Yeni sipariş bekleniyor (${analyzed.length} mevcut atlandı)`, {
        recentOrders: analyzed.slice(0, 12)
      });
      return;
    }

    let printedCount = 0;
    for (const order of analyzed) {
      const compositeKey = `${pageId}::${order.id}`;
      // Eski tek sayfa hafızasında düz ID varsa da tekrar basma
      if (printedIds.has(compositeKey) || printedIds.has(order.id)) continue;

      printedIds.add(compositeKey);
      savePrintedIds();
      printedCount++;

      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("trendyol:order", { pageId, order });
      }
    }

    sendStatus(
      pageId,
      "running",
      printedCount > 0
        ? `Bağlı · ${printedCount} yeni sipariş yazdırıldı`
        : "Bağlı · Yeni sipariş bekleniyor",
      { recentOrders: analyzed.slice(0, 12) }
    );
  } catch (err) {
    console.error(`[${pageCfg.brandName}] Trendyol sorgu hatası:`, err.message);
    sendStatus(pageId, "error", err.message);
  } finally {
    poller.isFetching = false;
  }
}

function startPagePolling(pageId) {
  const pageCfg = getPageById(pageId);
  if (!pageCfg) return { ok: false, error: "Sayfa bulunamadı." };

  stopPagePolling(pageId, false);
  const poller = ensurePoller(pageId);
  poller.isPolling = true;
  poller.firstPollSeeded = false;

  const sec = Math.max(10, Math.min(120, Number(pageCfg.pollSeconds) || 20));
  sendStatus(pageId, "running", `Trendyol'a bağlanılıyor (${sec} sn aralıkla)...`);
  pollPageOnce(pageId);
  poller.timer = setInterval(() => pollPageOnce(pageId), sec * 1000);
  return { ok: true };
}

function stopPagePolling(pageId, notify = true) {
  const poller = pollers.get(pageId);
  if (poller) {
    if (poller.timer) {
      clearInterval(poller.timer);
      poller.timer = null;
    }
    poller.isPolling = false;
  }
  if (notify) {
    sendStatus(pageId, "idle", "Otomatik dinleme kapalı");
  }
}

function startAllPolling() {
  let started = 0;
  for (const p of storeData.pages) {
    if (p.supplierId && p.apiKey && p.apiSecret) {
      startPagePolling(p.id);
      started++;
    }
  }
  return { ok: true, started };
}

function stopAllPolling() {
  for (const p of storeData.pages) {
    stopPagePolling(p.id, true);
  }
  return { ok: true };
}

/* =========================================================
   SESSİZ TERMAL YAZDIRMA MOTORU (Sıralı Kuyruk + Boşluk Düzeltmeli)
   ========================================================= */
function enqueuePrint(job) {
  const next = printQueue.then(() => printHtmlSilently(job));
  // Hata olsa bile sonraki baskıların kuyruğu tıkanmasın
  printQueue = next.catch(() => {});
  return next;
}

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
        const measuredPx = await printWin.webContents.executeJavaScript(`
          new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => {
            const slips = [...document.querySelectorAll('.slip')];
            const bodyH = Math.ceil(document.body.scrollHeight || 0);
            if (!slips.length) return r(Math.max(150, bodyH));
            const maxSlipH = Math.max(...slips.map(s => Math.ceil(s.getBoundingClientRect().height)));
            r(Math.max(150, maxSlipH, bodyH));
          })))
        `);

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
      const pageCfg = payload.pageId ? getPageById(payload.pageId) : null;
      const targetPrinter =
        payload.printerName !== undefined
          ? payload.printerName
          : pageCfg?.printerName || "";
      const mode = payload.printMode || storeData.printMode || "roll297";
      const silent = payload.silent !== undefined ? Boolean(payload.silent) : true;
      return await enqueuePrint({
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

  ipcMain.handle("pages:list", () => {
    return storeData.pages.map((p) => {
      const poller = ensurePoller(p.id);
      return {
        ...p,
        _status: poller.status
      };
    });
  });

  ipcMain.handle("pages:save", (_event, pageInput) => {
    if (!pageInput || !pageInput.id) {
      return { ok: false, error: "Geçersiz sayfa verisi." };
    }
    const idx = storeData.pages.findIndex((p) => p.id === pageInput.id);
    const cleanPage = createDefaultPage(
      idx >= 0 ? { ...storeData.pages[idx], ...pageInput } : pageInput
    );
    delete cleanPage._status;

    if (idx >= 0) {
      storeData.pages[idx] = cleanPage;
    } else {
      storeData.pages.push(cleanPage);
    }
    saveStore();

    // Eğer bu sayfa aktif dinliyorsa yeni ayarlarla yeniden başlat
    const poller = pollers.get(cleanPage.id);
    if (poller && poller.isPolling) {
      startPagePolling(cleanPage.id);
    }
    return { ok: true, page: cleanPage };
  });

  ipcMain.handle("pages:delete", (_event, pageId) => {
    if (storeData.pages.length <= 1) {
      return { ok: false, error: "En az 1 sayfa kalmalıdır." };
    }
    stopPagePolling(pageId, false);
    pollers.delete(pageId);
    storeData.pages = storeData.pages.filter((p) => p.id !== pageId);
    saveStore();
    return { ok: true };
  });

  ipcMain.handle("settings:get", () => ({
    printMode: storeData.printMode || "roll297"
  }));

  ipcMain.handle("settings:save", (_event, patch) => {
    if (patch && patch.printMode) {
      storeData.printMode = patch.printMode;
      saveStore();
    }
    return { ok: true };
  });

  ipcMain.handle("trendyol:test", async (_event, tempCfg) => {
    try {
      const base = tempCfg?.id ? getPageById(tempCfg.id) : null;
      const testCfg = createDefaultPage({ ...(base || {}), ...(tempCfg || {}) });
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

  ipcMain.handle("trendyol:start", (_event, pageId) => startPagePolling(pageId));
  ipcMain.handle("trendyol:stop", (_event, pageId) => {
    stopPagePolling(pageId, true);
    return { ok: true };
  });
  ipcMain.handle("trendyol:start-all", () => startAllPolling());
  ipcMain.handle("trendyol:stop-all", () => stopAllPolling());

  ipcMain.handle("trendyol:clear-printed", (_event, pageId) => {
    if (pageId) {
      const prefix = `${pageId}::`;
      for (const k of [...printedIds]) {
        if (k.startsWith(prefix)) printedIds.delete(k);
      }
    } else {
      printedIds.clear();
    }
    savePrintedIds();
    return { ok: true };
  });
}

/* =========================================================
   PENCERE OLUŞTURMA
   ========================================================= */
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1260,
    height: 880,
    minWidth: 920,
    minHeight: 660,
    title: "Hayal Pide | Çoklu Sayfa Kupon Yazdırıcı",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, "index.html"));

  mainWindow.webContents.once("did-finish-load", () => {
    for (const p of storeData.pages) {
      if (p.autoStart && p.supplierId && p.apiKey && p.apiSecret) {
        startPagePolling(p.id);
      }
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
  stopAllPolling();
  if (process.platform !== "darwin") app.quit();
});