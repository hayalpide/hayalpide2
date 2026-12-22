const { app, BrowserWindow, ipcMain, shell } = require("electron");
const { spawn } = require("child_process");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");

/* =========================================================
   KALICI VERİ VE ÖNBELLEK YOLLARI
   ========================================================= */
const userDataDir = () => app.getPath("userData");
const safeStoragePath = (name) => {
  const clean = String(name || "data").replace(/[^a-zA-Z0-9._-]/g, "");
  return path.join(userDataDir(), clean.endsWith(".json") ? clean : `${clean}.json`);
};

const UPDATER_CFG_FILE = () => path.join(userDataDir(), "updater-config.json");
const UI_STATE_FILE = () => path.join(userDataDir(), "ui-state.json");
const UI_VERSIONS_DIR = () => path.join(userDataDir(), "ui-versions");
const EXE_CACHE_DIR = () => path.join(userDataDir(), "updates-cache");
const BUNDLED_INDEX = () => path.join(__dirname, "index.html");

const DEFAULT_UPDATER_CFG = {
  repo: "hayalpide/hayalpide2",
  branch: "main",
  token: "",
  autoCheck: true,
  silentInstall: false
};

let mainWindow = null;
let updaterConfig = { ...DEFAULT_UPDATER_CFG };
let uiState = {
  bundledVersion: "",
  activeFile: null,
  activeSha: null,
  activeShortSha: null,
  activeMessage: "",
  activeDate: "",
  previousFile: null,
  previousSha: null,
  previousShortSha: null,
  previousMessage: "",
  previousDate: "",
  pendingVerify: false,
  lastRollbackNotice: ""
};

let printQueue = Promise.resolve();
let updateCheckTimer = null;
let bootWatchdogTimer = null;
let isInstallingExe = false;
let lastWebCommits = [];
let lastReleases = [];

/* =========================================================
   DOSYA YARDIMCILARI VE ESKİ SÜRÜM VERİ KURTARMA (MİGRASYON)
   ========================================================= */
function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function readJsonSafe(filePath, fallback = null) {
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
    ensureDir(path.dirname(filePath));
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
    return true;
  } catch (err) {
    console.error("JSON yazılamadı:", filePath, err.message);
    return false;
  }
}

function hasRealPagesData(data) {
  if (!data || typeof data !== "object") return false;
  const pages = Array.isArray(data.pages) ? data.pages : [];
  return pages.some(
    (p) =>
      p &&
      (String(p.supplierId || "").trim() ||
        String(p.apiKey || "").trim() ||
        String(p.apiSecret || "").trim() ||
        (String(p.brandName || "").trim() &&
          String(p.brandName).trim().toUpperCase() !== "RESTORAN ADINIZ"))
  );
}

/**
 * v1.2.0 ("Hayal Pide Kupon") veya geliştirici klasöründeki ("hayal-pide-kupon")
 * tüm Trendyol API entegrasyonlarını ve sayfa ayarlarını kayıpsız olarak FeroPos'a aktarır.
 */
function importLegacyData(force = false) {
  const curPagesFile = safeStoragePath("pages-config.json");
  const curPrintedFile = safeStoragePath("printed-orders.json");
  const curData = readJsonSafe(curPagesFile, null);

  if (!force && hasRealPagesData(curData)) {
    return { ok: true, imported: false, reason: "Mevcut ayarlar zaten yüklü." };
  }

  const appDataRoot = app.getPath("appData");
  const candidateDirs = [
    path.join(appDataRoot, "Hayal Pide Kupon"),
    path.join(appDataRoot, "hayal-pide-kupon"),
    path.join(appDataRoot, "feropos")
  ].filter((d) => path.resolve(d) !== path.resolve(userDataDir()));

  for (const dir of candidateDirs) {
    if (!fs.existsSync(dir)) continue;

    // 1) Çoklu sayfa dosyası (v1.2.0+)
    const oldPagesPath = path.join(dir, "pages-config.json");
    const oldPagesData = readJsonSafe(oldPagesPath, null);
    if (hasRealPagesData(oldPagesData)) {
      writeJsonSafe(curPagesFile, oldPagesData);
      if (oldPagesData.updater?.repo) {
        updaterConfig = { ...DEFAULT_UPDATER_CFG, ...updaterConfig, ...oldPagesData.updater };
        writeJsonSafe(UPDATER_CFG_FILE(), updaterConfig);
      }
      const oldPrinted = path.join(dir, "printed-orders.json");
      if (fs.existsSync(oldPrinted)) {
        try {
          fs.copyFileSync(oldPrinted, curPrintedFile);
        } catch {}
      }
      return { ok: true, imported: true, source: path.basename(dir), count: oldPagesData.pages.length };
    }

    // 2) Tek mağazalı eski dosya (v1.1)
    const oldLegacyPath = path.join(dir, "trendyol-config.json");
    const oldLegacy = readJsonSafe(oldLegacyPath, null);
    if (oldLegacy && (oldLegacy.supplierId || oldLegacy.apiKey)) {
      const converted = {
        printMode: oldLegacy.printMode || "roll297",
        pages: [{ id: "restoran-1", brandName: "HAYAL PİDE", icon: "🥙", giftEnabled: true, ...oldLegacy }]
      };
      writeJsonSafe(curPagesFile, converted);
      const oldPrinted = path.join(dir, "printed-orders.json");
      if (fs.existsSync(oldPrinted)) {
        try {
          fs.copyFileSync(oldPrinted, curPrintedFile);
        } catch {}
      }
      return { ok: true, imported: true, source: path.basename(dir), count: 1 };
    }
  }

  return { ok: true, imported: false, reason: "Eski klasörlerde aktarılacak yeni veri bulunamadı." };
}

function loadSystemConfigs() {
  ensureDir(userDataDir());
  importLegacyData(false);

  const savedUpd = readJsonSafe(UPDATER_CFG_FILE(), null);
  updaterConfig = { ...DEFAULT_UPDATER_CFG, ...(savedUpd || {}) };
  if (!updaterConfig.repo) updaterConfig.repo = DEFAULT_UPDATER_CFG.repo;
  if (!updaterConfig.branch) updaterConfig.branch = DEFAULT_UPDATER_CFG.branch;

  const savedUi = readJsonSafe(UI_STATE_FILE(), null);
  if (savedUi && typeof savedUi === "object") {
    uiState = { ...uiState, ...savedUi };
  }

  // Yeni bir .exe kurulduysa eski sıcak index.html önbelleğini sıfırla ki yeni .exe'nin dosyası açılsın
  if (uiState.bundledVersion && uiState.bundledVersion !== app.getVersion()) {
    uiState.activeFile = null;
    uiState.activeSha = null;
    uiState.activeShortSha = null;
    uiState.activeMessage = "";
    uiState.activeDate = "";
    uiState.pendingVerify = false;
  }
  uiState.bundledVersion = app.getVersion();
  writeJsonSafe(UI_STATE_FILE(), uiState);
}

/* =========================================================
   GITHUB CANLI ARAYÜZ (index.html) + .EXE GÜNCELLEME MOTORU
   ========================================================= */
function normalizeRepo(raw) {
  let s = String(raw || "").trim();
  s = s.replace(/^https?:\/\/(www\.)?github\.com\//i, "");
  s = s.replace(/\.git$/i, "");
  s = s.replace(/^\/+|\/+$/g, "");
  const parts = s.split("/").filter(Boolean);
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : "";
}

function githubHeaders(token = "", accept = "application/vnd.github+json") {
  const h = {
    Accept: accept,
    "User-Agent": `FeroPos/${app.getVersion()}`
  };
  if (token && token.trim()) h.Authorization = `Bearer ${token.trim()}`;
  return h;
}

function computeGitBlobSha(buf) {
  return crypto
    .createHash("sha1")
    .update(`blob ${buf.length}\0`)
    .update(buf)
    .digest("hex");
}

function getCurrentRunningIndexPath() {
  if (uiState.activeFile && fs.existsSync(uiState.activeFile)) {
    return uiState.activeFile;
  }
  return BUNDLED_INDEX();
}

function getCurrentIndexBlobShas() {
  try {
    const filePath = getCurrentRunningIndexPath();
    const raw = fs.readFileSync(filePath);
    const lf = Buffer.from(raw.toString("utf8").replace(/\r\n/g, "\n"), "utf8");
    return {
      raw: computeGitBlobSha(raw),
      lf: computeGitBlobSha(lf)
    };
  } catch {
    return { raw: "", lf: "" };
  }
}

function parseVersionParts(v) {
  const cleaned = String(v || "").trim().replace(/^v/i, "").split("-")[0];
  return cleaned.split(".").map((n) => parseInt(n, 10) || 0);
}

function compareVersions(a, b) {
  const pa = parseVersionParts(a);
  const pb = parseVersionParts(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const na = pa[i] || 0;
    const nb = pb[i] || 0;
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
}

function pickWindowsInstaller(assets) {
  if (!Array.isArray(assets)) return null;
  const exes = assets.filter((a) => a && typeof a.name === "string" && a.name.toLowerCase().endsWith(".exe"));
  if (!exes.length) return null;
  return exes.find((a) => /setup/i.test(a.name)) || exes.find((a) => !/portable/i.test(a.name)) || exes[0];
}

function safeCacheFileName(tag, assetName) {
  const cleanTag = String(tag || "ver").replace(/[^a-zA-Z0-9._-]/g, "_");
  const cleanAsset = String(assetName || "installer.exe").replace(/[^a-zA-Z0-9._-]/g, "_");
  return `${cleanTag}__${cleanAsset}`;
}

function getCachedExePath(tag, assetName, expectedSize = 0) {
  const fullPath = path.join(EXE_CACHE_DIR(), safeCacheFileName(tag, assetName));
  if (!fs.existsSync(fullPath)) return null;
  try {
    const st = fs.statSync(fullPath);
    if (st.size < 1024 * 100) return null;
    if (expectedSize > 0 && st.size !== expectedSize) return null;
    return fullPath;
  } catch {
    return null;
  }
}

function pruneDirFiles(dir, ext, keepCount = 8) {
  try {
    if (!fs.existsSync(dir)) return;
    const activeResolved = uiState.activeFile ? path.resolve(uiState.activeFile) : "";
    const prevResolved = uiState.previousFile ? path.resolve(uiState.previousFile) : "";
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(ext))
      .map((f) => {
        const p = path.join(dir, f);
        return { p, mtime: fs.statSync(p).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);

    for (const old of files.slice(keepCount)) {
      const rp = path.resolve(old.p);
      if (rp === activeResolved || rp === prevResolved) continue;
      fs.unlinkSync(old.p);
    }
  } catch {}
}

async function fetchWebCommitsAndBlob(cfg) {
  const repo = normalizeRepo(cfg.repo);
  const branch = String(cfg.branch || "main").trim() || "main";
  const token = String(cfg.token || "").trim();
  const headers = githubHeaders(token);

  const [commitsRes, contentRes] = await Promise.all([
    fetch(`https://api.github.com/repos/${repo}/commits?path=index.html&sha=${encodeURIComponent(branch)}&per_page=12`, {
      method: "GET",
      headers
    }),
    fetch(`https://api.github.com/repos/${repo}/contents/index.html?ref=${encodeURIComponent(branch)}`, {
      method: "GET",
      headers
    })
  ]);

  if (commitsRes.status === 404) {
    throw new Error(`Repo veya index.html bulunamadı (${repo}). Gizli repo ise GitHub Token girin.`);
  }
  if (commitsRes.status === 401 || commitsRes.status === 403) {
    throw new Error(`GitHub erişim hatası (${commitsRes.status}). Token veya limit kontrolü yapın.`);
  }
  if (!commitsRes.ok) {
    throw new Error(`GitHub API hatası (${commitsRes.status})`);
  }

  const rawCommits = await commitsRes.json();
  const contentMeta = contentRes.ok ? await contentRes.json() : null;
  const remoteBlobSha = String(contentMeta?.sha || "");
  const localShas = getCurrentIndexBlobShas();

  const commits = (Array.isArray(rawCommits) ? rawCommits : []).map((c, idx) => {
    const sha = String(c.sha || "");
    const shortSha = sha.slice(0, 7);
    const fullMsg = String(c.commit?.message || "").trim();
    const firstLine = fullMsg.split(/\r?\n/)[0] || "Arayüz güncellemesi";
    const date = c.commit?.committer?.date || c.commit?.author?.date || "";
    const cachedFile = path.join(UI_VERSIONS_DIR(), `${shortSha}.html`);

    const isLatest = idx === 0;
    const matchesBlob = isLatest && Boolean(remoteBlobSha && (remoteBlobSha === localShas.raw || remoteBlobSha === localShas.lf));
    const isCurrent = Boolean((uiState.activeSha && uiState.activeSha === sha) || (!uiState.activeSha && matchesBlob));

    return {
      sha,
      shortSha,
      message: firstLine,
      date,
      isLatest,
      isCurrent,
      isCached: fs.existsSync(cachedFile)
    };
  });

  // Eğer aktif sha yoksa ama en son sürümle blob SHA eşleşiyorsa ilk satırı yüklü işaretle
  const latestCommit = commits[0] || null;
  const webUpdateAvailable = Boolean(
    latestCommit &&
      !latestCommit.isCurrent &&
      !(remoteBlobSha && (remoteBlobSha === localShas.raw || remoteBlobSha === localShas.lf))
  );

  lastWebCommits = commits;
  return { commits, latestCommit, webUpdateAvailable };
}

async function fetchGithubReleases(cfg) {
  const repo = normalizeRepo(cfg.repo);
  const token = String(cfg.token || "").trim();
  const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=10`, {
    method: "GET",
    headers: githubHeaders(token)
  });
  if (!res.ok) return [];
  const rawList = await res.json();
  if (!Array.isArray(rawList)) return [];

  const currentVersion = app.getVersion();
  const formatted = rawList
    .filter((r) => r && !r.draft)
    .map((r) => {
      const tag = String(r.tag_name || r.name || "").trim();
      const version = tag.replace(/^v/i, "");
      const asset = pickWindowsInstaller(r.assets);
      const cmp = compareVersions(version, currentVersion);
      return {
        id: r.id,
        tag,
        version,
        name: String(r.name || tag),
        notes: String(r.body || "").trim(),
        publishedAt: r.published_at || r.created_at || "",
        isPrerelease: Boolean(r.prerelease),
        comparison: cmp,
        asset: asset
          ? {
              name: asset.name,
              size: Number(asset.size) || 0,
              apiUrl: asset.url,
              browserUrl: asset.browser_download_url
            }
          : null,
        isCached: Boolean(asset && getCachedExePath(tag, asset.name, asset.size))
      };
    });

  lastReleases = formatted;
  return formatted;
}

async function checkAllUpdatesAndNotify(silent = false, overrideCfg = null) {
  const cfg = { ...updaterConfig, ...(overrideCfg || {}) };
  const repo = normalizeRepo(cfg.repo);
  if (!repo) {
    return { ok: false, error: "GitHub deposu girilmedi. Örn: hayalpide/hayalpide2" };
  }

  try {
    const [{ commits, latestCommit, webUpdateAvailable }, releases] = await Promise.all([
      fetchWebCommitsAndBlob(cfg),
      fetchGithubReleases(cfg).catch(() => lastReleases)
    ]);

    const currentVersion = app.getVersion();
    const latestRelease = releases.find((r) => !r.isPrerelease && r.asset) || releases[0] || null;
    const exeUpdateAvailable = Boolean(latestRelease && latestRelease.comparison > 0);

    const payload = {
      ok: true,
      currentVersion,
      uiState,
      webUpdateAvailable,
      latestWebCommit: latestCommit,
      webCommits: commits,
      exeUpdateAvailable,
      latestRelease,
      releases
    };

    if ((webUpdateAvailable || exeUpdateAvailable) && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("updater:available", payload);
    }

    return payload;
  } catch (err) {
    if (!silent) {
      return {
        ok: false,
        error: err.message,
        currentVersion: app.getVersion(),
        uiState,
        webCommits: lastWebCommits,
        releases: lastReleases
      };
    }
    return { ok: false, error: err.message };
  }
}

function sendUpdateProgress(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("updater:progress", payload);
  }
}

/**
 * Yalnızca index.html dosyasını 1 saniyede indirip uygular ve pencereyi yeniler.
 * Eğer yeni index.html bozuksa 7 saniyelik bekçi (watchdog) otomatik olarak eski sürüme döner.
 */
async function applyWebUpdate(commitInfo) {
  if (!commitInfo || !commitInfo.sha) {
    return { ok: false, error: "Geçersiz sürüm bilgisi." };
  }

  const repo = normalizeRepo(updaterConfig.repo);
  if (!repo) return { ok: false, error: "GitHub deposu ayarlı değil." };

  const sha = String(commitInfo.sha).trim();
  const shortSha = sha.slice(0, 7);
  const versionsDir = UI_VERSIONS_DIR();
  ensureDir(versionsDir);
  const targetFile = path.join(versionsDir, `${shortSha}.html`);

  try {
    if (!fs.existsSync(targetFile)) {
      sendUpdateProgress({
        stage: "downloading",
        percent: 35,
        message: `Yeni arayüz (${shortSha}) indiriliyor...`
      });

      const token = String(updaterConfig.token || "").trim();
      const apiUrl = `https://api.github.com/repos/${repo}/contents/index.html?ref=${encodeURIComponent(sha)}`;
      const res = await fetch(apiUrl, {
        method: "GET",
        headers: githubHeaders(token, "application/vnd.github.raw+json")
      });

      if (!res.ok) {
        throw new Error(`index.html indirilemedi (HTTP ${res.status}).`);
      }

      const htmlText = await res.text();
      if (!/<!doctype\s+html/i.test(htmlText) || !/<\/html>/i.test(htmlText) || htmlText.length < 1000) {
        throw new Error("İndirilen index.html dosyası eksik veya bozuk görünüyor. İşlem iptal edildi.");
      }

      fs.writeFileSync(targetFile, htmlText, "utf8");
      pruneDirFiles(versionsDir, ".html", 12);
    }

    sendUpdateProgress({
      stage: "applying",
      percent: 90,
      message: `${shortSha} uygulanıyor, sayfa yenileniyor...`
    });

    const prevFile = uiState.activeFile && fs.existsSync(uiState.activeFile) ? uiState.activeFile : null;
    uiState = {
      ...uiState,
      previousFile: prevFile,
      previousSha: uiState.activeSha || null,
      previousShortSha: uiState.activeShortSha || null,
      previousMessage: uiState.activeMessage || "",
      previousDate: uiState.activeDate || "",
      activeFile: targetFile,
      activeSha: sha,
      activeShortSha: shortSha,
      activeMessage: String(commitInfo.message || ""),
      activeDate: String(commitInfo.date || ""),
      pendingVerify: true,
      lastRollbackNotice: ""
    };
    writeJsonSafe(UI_STATE_FILE(), uiState);

    loadCurrentUiIntoWindow(true);
    return { ok: true, shortSha };
  } catch (err) {
    sendUpdateProgress({ stage: "error", percent: 0, message: `Güncelleme hatası: ${err.message}` });
    return { ok: false, error: err.message };
  }
}

function resetWebUpdateToBundled() {
  uiState = {
    ...uiState,
    activeFile: null,
    activeSha: null,
    activeShortSha: null,
    activeMessage: "",
    activeDate: "",
    pendingVerify: false,
    lastRollbackNotice: ""
  };
  writeJsonSafe(UI_STATE_FILE(), uiState);
  loadCurrentUiIntoWindow(false);
  return { ok: true };
}

function loadCurrentUiIntoWindow(armWatchdog = false) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (bootWatchdogTimer) {
    clearTimeout(bootWatchdogTimer);
    bootWatchdogTimer = null;
  }

  const targetPath = getCurrentRunningIndexPath();
  mainWindow.loadFile(targetPath);

  if (armWatchdog && uiState.activeFile) {
    bootWatchdogTimer = setTimeout(() => {
      if (!uiState.pendingVerify) return;
      console.error("Yeni index.html 7 saniyede yanıt vermedi, önceki sürüme geri dönülüyor!");
      const fallbackFile =
        uiState.previousFile && fs.existsSync(uiState.previousFile) ? uiState.previousFile : null;
      uiState = {
        ...uiState,
        activeFile: fallbackFile,
        activeSha: fallbackFile ? uiState.previousSha : null,
        activeShortSha: fallbackFile ? uiState.previousShortSha : null,
        activeMessage: fallbackFile ? uiState.previousMessage : "",
        activeDate: fallbackFile ? uiState.previousDate : "",
        pendingVerify: false,
        lastRollbackNotice: "Yeni arayüz başlatılamadığı için otomatik olarak önceki çalışan sürüme dönüldü."
      };
      writeJsonSafe(UI_STATE_FILE(), uiState);
      loadCurrentUiIntoWindow(false);
    }, 7000);
  }
}

async function downloadAndInstallExeRelease(releaseInfo) {
  if (isInstallingExe) return { ok: false, error: "Zaten bir .exe kurulumu indiriliyor." };
  if (!releaseInfo || !releaseInfo.asset) return { ok: false, error: "Bu sürümde .exe dosyası yok." };

  isInstallingExe = true;
  const { tag, asset } = releaseInfo;

  try {
    const cacheDir = EXE_CACHE_DIR();
    ensureDir(cacheDir);
    let finalPath = getCachedExePath(tag, asset.name, asset.size);

    if (finalPath) {
      sendUpdateProgress({ stage: "ready", percent: 100, message: `${tag} önbellekten başlatılıyor...` });
    } else {
      const targetPath = path.join(cacheDir, safeCacheFileName(tag, asset.name));
      const tmpPath = targetPath + ".tmp";
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);

      const token = String(updaterConfig.token || "").trim();
      const useApiAsset = Boolean(token && asset.apiUrl);
      const downloadUrl = useApiAsset ? asset.apiUrl : asset.browserUrl || asset.apiUrl;
      const headers = githubHeaders(useApiAsset ? token : "", useApiAsset ? "application/octet-stream" : "*/*");

      sendUpdateProgress({ stage: "downloading", percent: 0, message: `${tag} (.exe) indiriliyor...` });
      const res = await fetch(downloadUrl, { method: "GET", headers, redirect: "follow" });
      if (!res.ok || !res.body) throw new Error(`İndirme başarısız (${res.status}).`);

      const totalBytes = Number(res.headers.get("content-length")) || Number(asset.size) || 0;
      const writer = fs.createWriteStream(tmpPath);
      const reader = res.body.getReader();
      let downloaded = 0;
      let lastReport = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        writer.write(Buffer.from(value));
        downloaded += value.byteLength;
        const now = Date.now();
        if (now - lastReport > 180) {
          lastReport = now;
          const pct = totalBytes > 0 ? Math.min(99, Math.round((downloaded / totalBytes) * 100)) : 50;
          const mbDown = (downloaded / (1024 * 1024)).toFixed(1);
          const mbTot = totalBytes > 0 ? (totalBytes / (1024 * 1024)).toFixed(1) : "?";
          sendUpdateProgress({
            stage: "downloading",
            percent: pct,
            message: `${tag} indiriliyor: ${mbDown} / ${mbTot} MB (%${pct})`
          });
        }
      }

      await new Promise((resolve, reject) => {
        writer.on("finish", resolve);
        writer.on("error", reject);
        writer.end();
      });

      fs.renameSync(tmpPath, targetPath);
      finalPath = targetPath;
      pruneDirFiles(cacheDir, ".exe", 6);
    }

    sendUpdateProgress({
      stage: "launching",
      percent: 100,
      message: `${tag} kurulumu başlatılıyor...`
    });

    const args = updaterConfig.silentInstall ? ["/S"] : [];
    const child = spawn(finalPath, args, { detached: true, stdio: "ignore", windowsHide: false });
    child.unref();

    setTimeout(() => app.quit(), 900);
    return { ok: true };
  } catch (err) {
    isInstallingExe = false;
    sendUpdateProgress({ stage: "error", percent: 0, message: `Kurulum hatası: ${err.message}` });
    return { ok: false, error: err.message };
  }
}

function setupAutoUpdateTimer() {
  if (updateCheckTimer) {
    clearInterval(updateCheckTimer);
    updateCheckTimer = null;
  }
  if (updaterConfig.autoCheck && normalizeRepo(updaterConfig.repo)) {
    updateCheckTimer = setInterval(() => checkAllUpdatesAndNotify(true), 15 * 60 * 1000);
  }
}

/* =========================================================
   SESSİZ TERMAL YAZDIRMA MOTORU (Sıralı Kuyruk + Boşluk Düzeltmeli)
   ========================================================= */
function enqueuePrint(job) {
  const next = printQueue.then(() => printHtmlSilently(job));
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
          margins: { marginType: "none" }
        };
        if (targetHeightMm !== null) {
          printOptions.pageSize = { width: widthMm * 1000, height: targetHeightMm * 1000 };
        }
        if (printerName) printOptions.deviceName = printerName;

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
   EVRENSEL IPC KANALLARI
   ========================================================= */
function registerIpc() {
  ipcMain.handle("app:info", () => {
    const notice = uiState.lastRollbackNotice || "";
    if (notice) {
      uiState.lastRollbackNotice = "";
      writeJsonSafe(UI_STATE_FILE(), uiState);
    }
    return {
      version: app.getVersion(),
      isPackaged: app.isPackaged,
      uiState,
      rollbackNotice: notice
    };
  });

  ipcMain.handle("app:boot-ok", () => {
    if (bootWatchdogTimer) {
      clearTimeout(bootWatchdogTimer);
      bootWatchdogTimer = null;
    }
    if (uiState.pendingVerify) {
      uiState.pendingVerify = false;
      writeJsonSafe(UI_STATE_FILE(), uiState);
    }
    return { ok: true };
  });

  ipcMain.handle("app:open-external", (_event, url) => {
    if (typeof url === "string" && /^https?:\/\//i.test(url)) shell.openExternal(url);
  });

  // Evrensel HTTP isteği (index.html her türlü API ile CORS olmadan konuşabilir)
  ipcMain.handle("http:request", async (_event, opts = {}) => {
    try {
      const url = String(opts.url || "").trim();
      if (!/^https?:\/\//i.test(url)) throw new Error("Geçersiz URL.");
      const method = String(opts.method || "GET").toUpperCase();
      const headers = opts.headers && typeof opts.headers === "object" ? opts.headers : {};
      const fetchOpts = { method, headers };
      if (opts.body !== undefined && opts.body !== null && method !== "GET" && method !== "HEAD") {
        fetchOpts.body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
      }
      const res = await fetch(url, fetchOpts);
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {}
      return { ok: res.ok, status: res.status, text, json };
    } catch (err) {
      return { ok: false, status: 0, error: err.message, text: "", json: null };
    }
  });

  // Kalıcı yerel JSON depolama
  ipcMain.handle("storage:read", (_event, name) => readJsonSafe(safeStoragePath(name), null));
  ipcMain.handle("storage:write", (_event, name, data) => ({
    ok: writeJsonSafe(safeStoragePath(name), data)
  }));
  ipcMain.handle("storage:import-legacy", () => importLegacyData(true));

  // Yazıcılar ve sessiz baskı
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
      return await enqueuePrint({
        html: payload.html,
        widthMm: Number(payload.widthMm) === 58 ? 58 : 80,
        printerName: payload.printerName || "",
        printMode: payload.printMode || "roll297",
        silent: payload.silent !== undefined ? Boolean(payload.silent) : true
      });
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // Güncelleme & Geri Dönüş
  ipcMain.handle("updater:state", () => ({
    currentVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    config: updaterConfig,
    uiState,
    webCommits: lastWebCommits,
    releases: lastReleases
  }));

  ipcMain.handle("updater:save-config", (_event, cfg) => {
    updaterConfig = {
      ...DEFAULT_UPDATER_CFG,
      ...updaterConfig,
      ...(cfg || {}),
      repo: normalizeRepo(cfg?.repo || "") || DEFAULT_UPDATER_CFG.repo,
      branch: String(cfg?.branch || "main").trim() || "main"
    };
    writeJsonSafe(UPDATER_CFG_FILE(), updaterConfig);
    setupAutoUpdateTimer();
    return { ok: true, config: updaterConfig };
  });

  ipcMain.handle("updater:check-all", (_event, overrideCfg) => checkAllUpdatesAndNotify(false, overrideCfg));
  ipcMain.handle("updater:apply-web", (_event, commitInfo) => applyWebUpdate(commitInfo));
  ipcMain.handle("updater:reset-web", () => resetWebUpdateToBundled());
  ipcMain.handle("updater:install-release", (_event, releaseInfo) => downloadAndInstallExeRelease(releaseInfo));

  ipcMain.handle("updater:clear-cache", () => {
    try {
      for (const dir of [EXE_CACHE_DIR(), UI_VERSIONS_DIR()]) {
        if (!fs.existsSync(dir)) continue;
        for (const f of fs.readdirSync(dir)) {
          const p = path.join(dir, f);
          if (uiState.activeFile && path.resolve(p) === path.resolve(uiState.activeFile)) continue;
          fs.unlinkSync(p);
        }
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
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
    title: `FeroPos (v${app.getVersion()})`,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false // Arka plandayken Trendyol zamanlayıcıları durmasın
    }
  });

  loadCurrentUiIntoWindow(Boolean(uiState.pendingVerify));

  mainWindow.webContents.once("did-finish-load", () => {
    if (updaterConfig.autoCheck && normalizeRepo(updaterConfig.repo)) {
      setTimeout(() => checkAllUpdatesAndNotify(true), 3500);
      setupAutoUpdateTimer();
    }
  });
}

app.whenReady().then(() => {
  loadSystemConfigs();
  registerIpc();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (updateCheckTimer) clearInterval(updateCheckTimer);
  if (bootWatchdogTimer) clearTimeout(bootWatchdogTimer);
  if (process.platform !== "darwin") app.quit();
});