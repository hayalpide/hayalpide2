const { app, BrowserWindow, ipcMain, shell } = require("electron");
const { spawn } = require("child_process");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const http = require("http");

/* =========================================================
   KALICI YEREL DOSYA YOLLARI (Guncellemede asla silinmez)
   ========================================================= */
const KV_FILE = () => path.join(app.getPath("userData"), "feropos-kv.json");
const OTA_DIR = () => path.join(app.getPath("userData"), "ui-versions");
const OTA_MANIFEST_FILE = () => path.join(app.getPath("userData"), "ui-manifest.json");
const EXE_CACHE_DIR = () => path.join(app.getPath("userData"), "exe-cache");

// Eski surumlerden kayipsiz veri aktarimi
const LEGACY_PAGES_FILE = () => path.join(app.getPath("userData"), "pages-config.json");
const LEGACY_PRINTED_FILE = () => path.join(app.getPath("userData"), "printed-orders.json");
const OLD_APP_DIR = () => path.join(app.getPath("appData"), "hayal-pide-kupon");

const DEFAULT_OTA_CONFIG = {
  repo: "hayalpide/hayalpide2",
  branch: "main",
  token: "",
  autoCheck: true,
  silentInstall: false
};

let mainWindow = null;
let kvStore = {};
let otaManifest = {
  config: { ...DEFAULT_OTA_CONFIG },
  activeSource: "bundled", // "bundled" | "ota"
  activeSha: "",
  activeMessage: "",
  activeDate: "",
  previousSha: "",
  previousSource: "bundled",
  previousMessage: "",
  previousDate: "",
  didFallback: false
};

let printQueue = Promise.resolve();
let otaCheckTimer = null;
let readyWatchdog = null;
let lastCheckedCommits = [];
let lastCheckedReleases = [];
let lastOtaCheckAt = 0;
let lastOtaError = "";
let cachedCommitsEtag = "";
let cachedLatestBlobSha = "";
let isInstallingExe = false;

/* =========================================================
   GUVENLI DOSYA OKUMA / ATOMIK YAZMA
   ========================================================= */
function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    console.warn("JSON okunamadi:", filePath, err.message);
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  try {
    ensureDir(path.dirname(filePath));
    const tmp = filePath + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, filePath);
  } catch (err) {
    console.error("JSON yazilamadi:", filePath, err.message);
  }
}

function initStorageAndMigrate() {
  ensureDir(app.getPath("userData"));
  ensureDir(OTA_DIR());

  const savedManifest = readJsonSafe(OTA_MANIFEST_FILE(), null);
  if (savedManifest && typeof savedManifest === "object") {
    otaManifest = {
      ...otaManifest,
      ...savedManifest,
      config: { ...DEFAULT_OTA_CONFIG, ...(savedManifest.config || {}) }
    };
    if (!otaManifest.config.repo) otaManifest.config.repo = DEFAULT_OTA_CONFIG.repo;
    if (!otaManifest.config.branch) otaManifest.config.branch = DEFAULT_OTA_CONFIG.branch;
  }

  // Yeni .exe surumu kurulduysa (orn. 1.4.0 -> 1.5.0), eski OTA onbellegi yeni gomulu arayuzu ezmesin
  const curVer = app.getVersion();
  if (otaManifest.bundledAppVersion && otaManifest.bundledAppVersion !== curVer) {
    otaManifest.activeSource = "bundled";
    otaManifest.activeSha = "";
    otaManifest.activeMessage = `Gomulu v${curVer}`;
    otaManifest.activeDate = "";
    otaManifest.didFallback = false;
  }
  otaManifest.bundledAppVersion = curVer;
  writeJsonAtomic(OTA_MANIFEST_FILE(), otaManifest);

  const savedKv = readJsonSafe(KV_FILE(), null);
  if (savedKv && typeof savedKv === "object") {
    kvStore = savedKv;
  } else {
    kvStore = {};
    const candidates = [
      LEGACY_PAGES_FILE(),
      path.join(OLD_APP_DIR(), "pages-config.json"),
      path.join(app.getPath("userData"), "trendyol-config.json"),
      path.join(OLD_APP_DIR(), "trendyol-config.json")
    ];
    for (const file of candidates) {
      const data = readJsonSafe(file, null);
      if (!data || typeof data !== "object") continue;
      if (Array.isArray(data.pages) && data.pages.length) {
        kvStore.pages = data.pages;
        if (data.printMode) kvStore.settings = { ...(kvStore.settings || {}), printMode: data.printMode };
        if (data.updater && data.updater.repo) {
          otaManifest.config = { ...otaManifest.config, ...data.updater };
        }
        break;
      } else if (data.supplierId || data.apiKey) {
        kvStore.pages = [{ id: "restoran-1", ...data }];
        break;
      }
    }

    const printedCandidates = [LEGACY_PRINTED_FILE(), path.join(OLD_APP_DIR(), "printed-orders.json")];
    for (const pf of printedCandidates) {
      const pList = readJsonSafe(pf, null);
      if (Array.isArray(pList) && pList.length) {
        kvStore.printedIds = pList.slice(-3000);
        break;
      }
    }

    writeJsonAtomic(KV_FILE(), kvStore);
    writeJsonAtomic(OTA_MANIFEST_FILE(), otaManifest);
  }
}

/* =========================================================
   ANLIK index.html OTA GUNCELLEME & GERI DONUS (1 SANIYE)
   ETag + no-store kullanarak hem aninda yakalar hem GitHub
   hiz limitine takilmaz.
   ========================================================= */
function normalizeRepo(raw) {
  let s = String(raw || "").trim();
  s = s.replace(/^https?:\/\/(www\.)?github\.com\//i, "");
  s = s.replace(/\.git$/i, "");
  s = s.replace(/^\/+|\/+$/g, "");
  const parts = s.split("/").filter(Boolean);
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : "";
}

function getBundledHtmlPath() {
  return path.join(__dirname, "index.html");
}

function getOtaHtmlPath(sha) {
  const safe = String(sha || "").replace(/[^a-fA-F0-9_-]/g, "");
  return safe ? path.join(OTA_DIR(), `${safe}.html`) : "";
}

function getActiveHtmlPath() {
  if (otaManifest.activeSource === "ota" && otaManifest.activeSha) {
    const p = getOtaHtmlPath(otaManifest.activeSha);
    if (p && fs.existsSync(p)) return p;
  }
  return getBundledHtmlPath();
}

function computeGitBlobShas(filePath) {
  try {
    const rawBuf = fs.readFileSync(filePath);
    const shaRaw = crypto
      .createHash("sha1")
      .update(Buffer.from(`blob ${rawBuf.length}\0`, "utf8"))
      .update(rawBuf)
      .digest("hex");

    const lfBuf = Buffer.from(rawBuf.toString("utf8").replace(/\r\n/g, "\n"), "utf8");
    const shaLf = crypto
      .createHash("sha1")
      .update(Buffer.from(`blob ${lfBuf.length}\0`, "utf8"))
      .update(lfBuf)
      .digest("hex");

    return new Set([shaRaw, shaLf]);
  } catch {
    return new Set();
  }
}

function pruneOtaCache(keepCount = 15) {
  try {
    ensureDir(OTA_DIR());
    const activeName = otaManifest.activeSha ? `${otaManifest.activeSha}.html` : "";
    const prevName = otaManifest.previousSha ? `${otaManifest.previousSha}.html` : "";
    const files = fs
      .readdirSync(OTA_DIR())
      .filter((f) => f.endsWith(".html"))
      .map((f) => {
        const p = path.join(OTA_DIR(), f);
        return { f, p, mtime: fs.statSync(p).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);

    for (const item of files.slice(keepCount)) {
      if (item.f === activeName || item.f === prevName) continue;
      fs.unlinkSync(item.p);
    }
  } catch (err) {
    console.warn("OTA onbellek temizlenemedi:", err.message);
  }
}

function githubHeaders(token, accept = "application/vnd.github+json", extra = {}) {
  const h = {
    Accept: accept,
    "Cache-Control": "no-cache",
    "User-Agent": `FeroPos/${app.getVersion()}`,
    ...extra
  };
  if (token && String(token).trim()) {
    h.Authorization = `Bearer ${String(token).trim()}`;
  }
  return h;
}

function decorateCommits(rawList, isExactMatchWithLatest) {
  return (Array.isArray(rawList) ? rawList : []).map((c, idx) => {
    const sha = String(c.sha || "");
    const cachedPath = getOtaHtmlPath(sha);
    const isCached = Boolean(cachedPath && fs.existsSync(cachedPath));
    const isActive =
      (otaManifest.activeSource === "ota" && otaManifest.activeSha === sha) ||
      (otaManifest.activeSource === "bundled" && idx === 0 && isExactMatchWithLatest);

    return {
      sha,
      shortSha: sha.slice(0, 7),
      message: String(c.message || c.commit?.message || "Arayuz guncellemesi").split("\n")[0].trim(),
      date: c.date || c.commit?.author?.date || c.commit?.committer?.date || "",
      author: c.author?.name || c.commit?.author?.name || c.author?.login || (typeof c.author === "string" ? c.author : ""),
      isLatest: idx === 0,
      isActive,
      isCached
    };
  });
}

async function checkOtaUpdates(silent = false, overrideCfg = null) {
  try {
    const cfg = { ...otaManifest.config, ...(overrideCfg || {}) };
    const repo = normalizeRepo(cfg.repo);
    const branch = String(cfg.branch || "main").trim() || "main";
    if (!repo) throw new Error("GitHub deposu girilmedi (orn: hayalpide/hayalpide2).");

    const commitsUrl = `https://api.github.com/repos/${repo}/commits?path=index.html&sha=${encodeURIComponent(branch)}&per_page=15`;
    const extraHeaders = silent && cachedCommitsEtag && lastCheckedCommits.length
      ? { "If-None-Match": cachedCommitsEtag }
      : {};

    const cRes = await fetch(commitsUrl, {
      cache: "no-store",
      headers: githubHeaders(cfg.token, "application/vnd.github+json", extraHeaders)
    });

    lastOtaCheckAt = Date.now();

    let rawCommits = null;
    let changed = false;

    if (cRes.status === 304 && lastCheckedCommits.length) {
      rawCommits = lastCheckedCommits;
    } else {
      if (cRes.status === 404) {
        throw new Error(`Repo veya "${branch}" dalinda index.html bulunamadi (${repo}). Gizli repo ise Token girin.`);
      }
      if (cRes.status === 401 || cRes.status === 403) {
        const rem = cRes.headers.get("x-ratelimit-remaining");
        if (rem === "0") {
          throw new Error("GitHub saatlik istek limiti doldu. Token eklerseniz limit 5000'e cikar.");
        }
        throw new Error(`GitHub erisim hatasi (${cRes.status}). Gizli repo ise Token girin.`);
      }
      if (!cRes.ok) throw new Error(`GitHub API hatasi (${cRes.status})`);

      const newEtag = cRes.headers.get("etag") || "";
      if (newEtag) cachedCommitsEtag = newEtag;
      rawCommits = await cRes.json();
      changed = true;
    }

    if (!Array.isArray(rawCommits) || !rawCommits.length) {
      lastOtaError = "";
      return { ok: true, updateAvailable: false, commits: [], latestCommit: null, checkedAt: lastOtaCheckAt };
    }

    // Yalnızca yeni commit varsa veya ilk kez kontrol ediliyorsa blob SHA'yi cek
    const latestSha = String(rawCommits[0]?.sha || "");
    if (changed || !cachedLatestBlobSha || (lastCheckedCommits[0] && lastCheckedCommits[0].sha !== latestSha)) {
      try {
        const metaUrl = `https://api.github.com/repos/${repo}/contents/index.html?ref=${encodeURIComponent(branch)}`;
        const mRes = await fetch(metaUrl, { cache: "no-store", headers: githubHeaders(cfg.token) });
        if (mRes.ok) {
          const metaJson = await mRes.json();
          cachedLatestBlobSha = String(metaJson?.sha || "");
        }
      } catch {}
    }

    const activePath = getActiveHtmlPath();
    const localBlobShas = computeGitBlobShas(activePath);
    const isExactMatchWithLatest = Boolean(cachedLatestBlobSha && localBlobShas.has(cachedLatestBlobSha));

    const commits = decorateCommits(rawCommits, isExactMatchWithLatest);
    lastCheckedCommits = commits;
    lastOtaError = "";

    const latestCommit = commits[0] || null;
    const updateAvailable = Boolean(
      latestCommit &&
        !isExactMatchWithLatest &&
        !(otaManifest.activeSource === "ota" && otaManifest.activeSha === latestCommit.sha)
    );

    if (updateAvailable && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("ota:available", {
        type: "ota",
        latestCommit,
        commits,
        activeSha: otaManifest.activeSha,
        activeSource: otaManifest.activeSource
      });
    }

    return {
      ok: true,
      updateAvailable,
      latestCommit,
      commits,
      activeSha: otaManifest.activeSha,
      activeSource: otaManifest.activeSource,
      checkedAt: lastOtaCheckAt
    };
  } catch (err) {
    lastOtaError = err.message || "GitHub kontrol hatasi";
    return {
      ok: false,
      error: lastOtaError,
      commits: lastCheckedCommits,
      checkedAt: lastOtaCheckAt
    };
  }
}

async function installOtaCommit(commitInfo) {
  try {
    const sha = String(commitInfo?.sha || "").trim();
    if (!sha) throw new Error("Gecersiz surum kimligi (SHA).");

    const cfg = { ...otaManifest.config, ...(commitInfo?.config || {}) };
    const repo = normalizeRepo(cfg.repo);
    if (!repo) throw new Error("GitHub deposu ayarli degil.");

    ensureDir(OTA_DIR());
    const targetPath = getOtaHtmlPath(sha);

    if (!fs.existsSync(targetPath)) {
      const rawUrl = `https://api.github.com/repos/${repo}/contents/index.html?ref=${encodeURIComponent(sha)}`;
      const res = await fetch(rawUrl, {
        cache: "no-store",
        headers: githubHeaders(cfg.token, "application/vnd.github.raw+json")
      });
      if (!res.ok) throw new Error(`index.html indirilemedi (HTTP ${res.status}).`);
      const htmlText = await res.text();
      if (htmlText.length < 500 || !/<html[\s>]/i.test(htmlText) || !/<\/html>/i.test(htmlText)) {
        throw new Error("Indirilen dosya gecerli bir HTML sayfasi degil, islem iptal edildi.");
      }

      const tmp = targetPath + ".tmp";
      fs.writeFileSync(tmp, htmlText, "utf8");
      fs.renameSync(tmp, targetPath);
    }

    if (otaManifest.activeSha !== sha) {
      otaManifest.previousSha = otaManifest.activeSha;
      otaManifest.previousSource = otaManifest.activeSource;
      otaManifest.previousMessage = otaManifest.activeMessage;
      otaManifest.previousDate = otaManifest.activeDate;
    }

    otaManifest.activeSource = "ota";
    otaManifest.activeSha = sha;
    otaManifest.activeMessage = String(commitInfo?.message || "GitHub Guncellemesi");
    otaManifest.activeDate = String(commitInfo?.date || new Date().toISOString());
    otaManifest.didFallback = false;

    writeJsonAtomic(OTA_MANIFEST_FILE(), otaManifest);
    pruneOtaCache(15);

    // Gecmis listesini aninda guncelle ki yeniden yuklenince "Yuklu" rozeti dogru gorunsun
    lastCheckedCommits = decorateCommits(lastCheckedCommits, false);

    loadActiveUiIntoWindow();
    return { ok: true, sha };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function resetToBundledUi() {
  otaManifest.activeSource = "bundled";
  otaManifest.activeSha = "";
  otaManifest.activeMessage = `Gomulu v${app.getVersion()}`;
  otaManifest.activeDate = "";
  otaManifest.didFallback = false;
  writeJsonAtomic(OTA_MANIFEST_FILE(), otaManifest);
  lastCheckedCommits = decorateCommits(lastCheckedCommits, false);
  loadActiveUiIntoWindow();
  return { ok: true };
}

function armWatchdog() {
  clearWatchdog();
  if (otaManifest.activeSource !== "ota") return;

  readyWatchdog = setTimeout(() => {
    console.warn("OTA index.html hazir sinyali vermedi! Onceki calisan surume otomatik donuluyor...");
    const prevPath = otaManifest.previousSha ? getOtaHtmlPath(otaManifest.previousSha) : "";
    if (otaManifest.previousSource === "ota" && prevPath && fs.existsSync(prevPath)) {
      otaManifest.activeSource = "ota";
      otaManifest.activeSha = otaManifest.previousSha;
      otaManifest.activeMessage = otaManifest.previousMessage || "Onceki Surum";
      otaManifest.activeDate = otaManifest.previousDate || "";
    } else {
      otaManifest.activeSource = "bundled";
      otaManifest.activeSha = "";
      otaManifest.activeMessage = `Gomulu v${app.getVersion()}`;
      otaManifest.activeDate = "";
    }
    otaManifest.didFallback = true;
    writeJsonAtomic(OTA_MANIFEST_FILE(), otaManifest);
    loadActiveUiIntoWindow();
  }, 8000);
}

function clearWatchdog() {
  if (readyWatchdog) {
    clearTimeout(readyWatchdog);
    readyWatchdog = null;
  }
}

function loadActiveUiIntoWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const target = getActiveHtmlPath();
  armWatchdog();
  mainWindow.loadFile(target);
}

async function runCombinedAutoCheck() {
  const otaRes = await checkOtaUpdates(true);
  // Yeni bir .exe cekirdek surumu varsa (orn. 1.5.0 -> 1.6.0) onu da kontrol et
  const exeRes = await checkExeReleases(null, true);
  if (exeRes.ok && exeRes.updateAvailable && exeRes.latestRelease && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("ota:available", {
      type: "exe",
      latestRelease: exeRes.latestRelease,
      releases: exeRes.releases,
      commits: otaRes.commits || lastCheckedCommits
    });
  }
}

function setupOtaAutoCheckTimer() {
  if (otaCheckTimer) {
    clearInterval(otaCheckTimer);
    otaCheckTimer = null;
  }
  if (otaManifest.config?.autoCheck && normalizeRepo(otaManifest.config?.repo)) {
    // ETag kullandigi icin 2 dakikada bir kontrol rate limit harcamaz
    otaCheckTimer = setInterval(() => runCombinedAutoCheck(), 2 * 60 * 1000);
  }
}

/* =========================================================
   TAM .EXE SURUM GUNCELLEME & GERI DONUS (GitHub Releases)
   ========================================================= */
function parseVersionParts(v) {
  return String(v || "").replace(/^v/i, "").split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
}
function compareVersions(a, b) {
  const pa = parseVersionParts(a);
  const pb = parseVersionParts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}
function pickWindowsInstaller(assets) {
  if (!Array.isArray(assets)) return null;
  const exes = assets.filter((a) => a && typeof a.name === "string" && a.name.toLowerCase().endsWith(".exe"));
  if (!exes.length) return null;
  return exes.find((a) => /setup/i.test(a.name)) || exes.find((a) => !/portable/i.test(a.name)) || exes[0];
}

async function checkExeReleases(overrideCfg = null, silent = false) {
  try {
    const cfg = { ...otaManifest.config, ...(overrideCfg || {}) };
    const repo = normalizeRepo(cfg.repo);
    if (!repo) throw new Error("GitHub deposu girilmedi.");

    const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=10`, {
      cache: "no-store",
      headers: githubHeaders(cfg.token)
    });
    if (!res.ok) throw new Error(`GitHub Release API hatasi (${res.status})`);

    const raw = await res.json();
    const curVer = app.getVersion();
    const releases = (Array.isArray(raw) ? raw : [])
      .filter((r) => r && !r.draft)
      .map((r) => {
        const tag = String(r.tag_name || r.name || "").trim();
        const version = tag.replace(/^v/i, "");
        const asset = pickWindowsInstaller(r.assets);
        const safeName = asset
          ? `${tag.replace(/[^a-zA-Z0-9._-]/g, "_")}__${asset.name.replace(/[^a-zA-Z0-9._-]/g, "_")}`
          : "";
        const isCached = Boolean(safeName && fs.existsSync(path.join(EXE_CACHE_DIR(), safeName)));

        return {
          tag,
          version,
          notes: String(r.body || "").trim(),
          publishedAt: r.published_at || r.created_at || "",
          comparison: compareVersions(version, curVer),
          isCached,
          asset: asset
            ? {
                name: asset.name,
                size: Number(asset.size) || 0,
                apiUrl: asset.url,
                browserUrl: asset.browser_download_url
              }
            : null
        };
      });

    lastCheckedReleases = releases;
    const latestRelease = releases.find((r) => r.comparison > 0 && r.asset) || null;
    return {
      ok: true,
      currentVersion: curVer,
      updateAvailable: Boolean(latestRelease),
      latestRelease,
      releases
    };
  } catch (err) {
    if (!silent) return { ok: false, error: err.message, releases: lastCheckedReleases };
    return { ok: false, error: err.message, releases: lastCheckedReleases };
  }
}

async function installExeRelease(releaseInfo) {
  if (isInstallingExe) return { ok: false, error: "Zaten bir kurulum indiriliyor." };
  if (!releaseInfo?.asset) return { ok: false, error: "Bu surumde .exe dosyasi yok." };

  isInstallingExe = true;
  const { tag, asset } = releaseInfo;
  const sendProg = (p) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("exe-updater:progress", p);
  };

  try {
    ensureDir(EXE_CACHE_DIR());
    const safeName = `${tag.replace(/[^a-zA-Z0-9._-]/g, "_")}__${asset.name.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
    const finalPath = path.join(EXE_CACHE_DIR(), safeName);

    if (!fs.existsSync(finalPath)) {
      const tmp = finalPath + ".tmp";
      const token = String(otaManifest.config?.token || "").trim();
      const useApi = Boolean(token && asset.apiUrl);
      const url = useApi ? asset.apiUrl : asset.browserUrl || asset.apiUrl;
      const headers = useApi
        ? githubHeaders(token, "application/octet-stream")
        : { "User-Agent": `FeroPos/${app.getVersion()}` };

      sendProg({ percent: 0, message: `${tag} indiriliyor...` });
      const res = await fetch(url, { headers, redirect: "follow", cache: "no-store" });
      if (!res.ok || !res.body) throw new Error(`Indirme hatasi (${res.status})`);

      const total = Number(res.headers.get("content-length")) || Number(asset.size) || 0;
      const writer = fs.createWriteStream(tmp);
      const reader = res.body.getReader();
      let down = 0;
      let lastT = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        writer.write(Buffer.from(value));
        down += value.byteLength;
        if (Date.now() - lastT > 180) {
          lastT = Date.now();
          const pct = total > 0 ? Math.min(99, Math.round((down / total) * 100)) : 50;
          sendProg({ percent: pct, message: `${tag} indiriliyor (%${pct})` });
        }
      }
      await new Promise((r, j) => {
        writer.on("finish", r);
        writer.on("error", j);
        writer.end();
      });
      fs.renameSync(tmp, finalPath);
    }

    sendProg({ percent: 100, message: `${tag} kurulumu baslatiliyor...` });
    const args = otaManifest.config?.silentInstall ? ["/S"] : [];
    const child = spawn(finalPath, args, { detached: true, stdio: "ignore", windowsHide: false });
    child.unref();

    setTimeout(() => app.quit(), 900);
    return { ok: true };
  } catch (err) {
    isInstallingExe = false;
    return { ok: false, error: err.message };
  }
}

/* =========================================================
   EVRENSEL CORS'SUZ HTTP ISTEMCISI
   ========================================================= */
async function performHttpRequest(opts = {}) {
  const url = String(opts.url || "").trim();
  if (!/^https?:\/\//i.test(url)) return { ok: false, status: 0, error: "Gecersiz URL" };

  const controller = new AbortController();
  const timeoutMs = Math.max(2000, Math.min(60000, Number(opts.timeoutMs) || 20000));
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const fetchOpts = {
      method: String(opts.method || "GET").toUpperCase(),
      headers: opts.headers && typeof opts.headers === "object" ? opts.headers : {},
      cache: "no-store",
      signal: controller.signal
    };
    if (opts.body !== undefined && opts.body !== null && fetchOpts.method !== "GET" && fetchOpts.method !== "HEAD") {
      fetchOpts.body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    }

    const res = await fetch(url, fetchOpts);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}

    return { ok: res.ok, status: res.status, statusText: res.statusText, text, json };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err.name === "AbortError" ? "Istek zaman asimina ugradi." : err.message
    };
  } finally {
    clearTimeout(timer);
  }
}

/* =========================================================
   SESSIZ TERMAL YAZDIRMA MOTORU
   ========================================================= */
function enqueuePrint(job) {
  const next = printQueue.then(() => printHtmlSilently(job));
  printQueue = next.catch(() => {});
  return next;
}

async function printHtmlSilently({ html, widthMm = 80, printerName = "", printMode = "roll297", silent = true }) {
  return new Promise((resolve, reject) => {
    const contentWidthPx = Math.ceil((widthMm * 96) / 25.4);
    const printWin = new BrowserWindow({
      show: false,
      useContentSize: true,
      width: contentWidthPx,
      height: 1600,
      webPreferences: { sandbox: true, contextIsolation: true }
    });

    const cleanup = () => { if (!printWin.isDestroyed()) printWin.close(); };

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
            if (!st) { st = document.createElement('style'); st.id = 'dynPageSize'; document.head.appendChild(st); }
            st.textContent = ${JSON.stringify(pageCss)};
          })()
        `);

        const printOptions = {
          silent: Boolean(silent),
          printBackground: true,
          landscape: false,
          margins: { marginType: "none" }
        };
        if (targetHeightMm !== null) printOptions.pageSize = { width: widthMm * 1000, height: targetHeightMm * 1000 };
        if (printerName) printOptions.deviceName = printerName;

        printWin.webContents.print(printOptions, (success, failureReason) => {
          cleanup();
          if (success) resolve({ ok: true, heightMm: targetHeightMm || autoHeightMm, mode });
          else reject(new Error(failureReason || "Yazdirma iptal edildi veya yazici yanit vermedi."));
        });
      } catch (err) {
        cleanup();
        reject(err);
      }
    });

    printWin.webContents.once("did-fail-load", (_e, _code, desc) => {
      cleanup();
      reject(new Error("Yazdirma sayfasi yuklenemedi: " + desc));
    });

    printWin.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
  });
}

/* =========================================================
   YAZARKASA MODULU (Beko X30TR / 300TR)
   Programin icinde gelen FeroPosYazarkasa.exe dosyasini acar, kapatir ve
   beklenmedik kapanirsa yeniden baslatir. Fis kayitlari userData icinde
   kalir, guncellemede silinmez.
   ========================================================= */
const FISCAL_DIR = () => path.join(app.getPath("userData"), "yazarkasa");
const fiscal = { child: null, wanted: false, timer: null, failures: 0, startedAt: 0, lines: [], error: "", checkedAt: 0 };
// Token kutuphanesinin sifre veya veri bozuklugu kayitlari: cihazla oturum kopmus olabilir
const FISCAL_TROUBLE = /bad decrypt|valid tlv|decryption or json|check ?sum is not valid/i;

function fiscalLog(text) {
  for (const line of String(text).split(/\r?\n/)) {
    const t = line.replace(/^\uFEFF/, "").trim();
    if (t) fiscal.lines.push(t);
    if (FISCAL_TROUBLE.test(t) && Date.now() - fiscal.checkedAt > 15 * 1000) {
      fiscal.checkedAt = Date.now();
      fiscalPost("/yokla");   // Modul cihaza sorar, yanit gelmezse baglantiyi yeniler
    }
  }
  fiscal.lines = fiscal.lines.slice(-40);
}

function fiscalPost(route) {
  const req = http.request({ host: "127.0.0.1", port: 47811, path: route, method: "POST", timeout: 20000, headers: { "X-FeroPos": "1", "Content-Length": 0 } }, (res) => res.resume());
  req.on("error", () => {});
  req.on("timeout", () => req.destroy());
  req.end();
}

// Program dosyalari userData altindan calisir; boylece FeroPos guncellenirken dosya kilitli kalmaz
function prepareFiscalFiles() {
  const source = path.join(process.resourcesPath || "", "yazarkasa");
  const exe = "FeroPosYazarkasa.exe";
  if (!fs.existsSync(path.join(source, exe))) throw new Error("Yazarkasa modulu bu surumde yok. FeroPos'un guncel kurulumunu yukleyin.");
  const target = path.join(FISCAL_DIR(), "program-" + app.getVersion().replace(/[^0-9A-Za-z.-]/g, ""));
  ensureDir(target);
  for (const f of fs.readdirSync(source)) {
    const from = path.join(source, f);
    const to = path.join(target, f);
    if (fs.existsSync(to) && fs.statSync(to).size === fs.statSync(from).size) continue;
    fs.copyFileSync(from, to);
  }
  return path.join(target, exe);
}

function startFiscal() {
  fiscal.wanted = true;
  if (fiscal.child) return;
  clearTimeout(fiscal.timer);
  if (process.platform !== "win32") {
    fiscal.error = "Yazarkasa yalnizca Windows'ta calisir.";
    return;
  }
  try {
    const exe = prepareFiscalFiles();
    const child = spawn(exe, ["--veri", FISCAL_DIR(), "--ana", String(process.pid)], {
      cwd: path.dirname(exe), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      detached: true   // FeroPos kapaninca Windows aniden sonlandirmasin; modul cihaza haber verip kendisi kapanir
    });
    child.unref();
    fiscal.child = child;
    fiscal.startedAt = Date.now();
    fiscal.error = "";
    child.stdout.on("data", (d) => fiscalLog(d.toString("utf8")));
    child.stderr.on("data", (d) => fiscalLog(d.toString("utf8")));
    child.on("error", (err) => fiscalEnded(child, err.message));
    child.on("exit", (code) => fiscalEnded(child, code === 3 ? "" : code === 4 ? "Cihaz yanıt vermedi, bağlantı yenileniyor." : `Yazarkasa modulu kapandi (kod ${code}).`));
  } catch (err) {
    fiscal.error = err.message;
    fiscalLog(err.message);
    fiscal.timer = setTimeout(() => fiscal.wanted && startFiscal(), 60 * 1000);
  }
}

function fiscalEnded(child, message) {
  if (fiscal.child !== child) return;
  fiscal.child = null;
  if (!fiscal.wanted) return;
  fiscal.error = message;
  fiscal.failures = Date.now() - fiscal.startedAt > 60 * 1000 ? 1 : fiscal.failures + 1;
  fiscal.timer = setTimeout(() => fiscal.wanted && startFiscal(), Math.min(60, 3 * 2 ** (fiscal.failures - 1)) * 1000);
}

function stopFiscal() {
  fiscal.wanted = false;
  fiscal.failures = 0;
  fiscal.error = "";
  clearTimeout(fiscal.timer);
  const child = fiscal.child;
  fiscal.child = null;
  if (!child) return;
  fiscalPost("/kapat");   // Once cihaza "baglanti kesildi" bildirilir, yoksa eski oturumda takili kalabilir
  setTimeout(() => { if (child.exitCode === null) try { child.kill(); } catch {} }, 9000);
}

/* =========================================================
   IPC KANALLARI
   ========================================================= */
function registerIpc() {
  ipcMain.handle("app:info", () => ({
    version: app.getVersion(),
    isPackaged: app.isPackaged,
    platform: process.platform,
    activeSource: otaManifest.activeSource,
    activeSha: otaManifest.activeSha,
    activeMessage: otaManifest.activeMessage,
    activeDate: otaManifest.activeDate,
    didFallback: Boolean(otaManifest.didFallback)
  }));

  ipcMain.handle("app:ready", () => {
    clearWatchdog();
    if (otaManifest.didFallback) {
      otaManifest.didFallback = false;
      writeJsonAtomic(OTA_MANIFEST_FILE(), otaManifest);
    }
    return { ok: true };
  });

  ipcMain.handle("app:open-external", (_e, url) => {
    if (typeof url === "string" && /^https?:\/\//i.test(url)) shell.openExternal(url);
  });

  ipcMain.handle("http:request", (_e, opts) => performHttpRequest(opts));

  ipcMain.handle("storage:get", (_e, key) => (key in kvStore ? kvStore[key] : null));
  ipcMain.handle("storage:set", (_e, { key, value }) => {
    kvStore[key] = value;
    writeJsonAtomic(KV_FILE(), kvStore);
    return { ok: true };
  });
  ipcMain.handle("storage:delete", (_e, key) => {
    delete kvStore[key];
    writeJsonAtomic(KV_FILE(), kvStore);
    return { ok: true };
  });
  ipcMain.handle("storage:all", () => kvStore);

  ipcMain.handle("printers:list", async () => {
    if (!mainWindow) return [];
    const list = await mainWindow.webContents.getPrintersAsync();
    return list.map((p) => ({
      name: p.name,
      displayName: p.displayName || p.name,
      isDefault: Boolean(p.isDefault)
    }));
  });

  ipcMain.handle("print:silent", async (_e, payload) => {
    try {
      return await enqueuePrint({
        html: payload.html,
        widthMm: Number(payload.widthMm) === 58 ? 58 : 80,
        printerName: String(payload.printerName || ""),
        printMode: payload.printMode || "roll297",
        silent: payload.silent !== undefined ? Boolean(payload.silent) : true
      });
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle("ota:state", () => ({
    appVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    activeSource: otaManifest.activeSource,
    activeSha: otaManifest.activeSha,
    activeMessage: otaManifest.activeMessage,
    activeDate: otaManifest.activeDate,
    didFallback: Boolean(otaManifest.didFallback),
    lastCheckedAt: lastOtaCheckAt,
    lastError: lastOtaError,
    config: { ...DEFAULT_OTA_CONFIG, ...(otaManifest.config || {}) },
    commits: lastCheckedCommits,
    releases: lastCheckedReleases
  }));

  ipcMain.handle("ota:save-config", (_e, cfg) => {
    otaManifest.config = {
      ...DEFAULT_OTA_CONFIG,
      ...(otaManifest.config || {}),
      ...(cfg || {}),
      repo: normalizeRepo(cfg?.repo || ""),
      branch: String(cfg?.branch || "main").trim() || "main"
    };
    cachedCommitsEtag = "";
    cachedLatestBlobSha = "";
    writeJsonAtomic(OTA_MANIFEST_FILE(), otaManifest);
    setupOtaAutoCheckTimer();
    return { ok: true, config: otaManifest.config };
  });

  ipcMain.handle("ota:check", (_e, overrideCfg) => checkOtaUpdates(false, overrideCfg));
  ipcMain.handle("ota:install", (_e, commitInfo) => installOtaCommit(commitInfo));
  ipcMain.handle("ota:reset-bundled", () => resetToBundledUi());
  ipcMain.handle("ota:clear-cache", () => {
    try {
      const activeName = otaManifest.activeSha ? `${otaManifest.activeSha}.html` : "";
      if (fs.existsSync(OTA_DIR())) {
        for (const f of fs.readdirSync(OTA_DIR())) {
          if (f !== activeName) fs.unlinkSync(path.join(OTA_DIR(), f));
        }
      }
      if (fs.existsSync(EXE_CACHE_DIR())) {
        for (const f of fs.readdirSync(EXE_CACHE_DIR())) {
          fs.unlinkSync(path.join(EXE_CACHE_DIR(), f));
        }
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle("exe-updater:check", (_e, overrideCfg) => checkExeReleases(overrideCfg, false));
  ipcMain.handle("exe-updater:install", (_e, rel) => installExeRelease(rel));

  ipcMain.handle("fiscal:bridge", (_e, action) => {
    if (action === "start") startFiscal();
    else if (action === "stop") stopFiscal();
    return { wanted: fiscal.wanted, running: Boolean(fiscal.child), error: fiscal.error, lines: fiscal.lines };
  });
}

/* =========================================================
   PENCERE OLUSTURMA
   ========================================================= */
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1260,
    height: 880,
    minWidth: 920,
    minHeight: 660,
    title: `FeroPos v${app.getVersion()}`,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  loadActiveUiIntoWindow();

  mainWindow.webContents.once("did-finish-load", () => {
    if (otaManifest.config?.autoCheck && normalizeRepo(otaManifest.config?.repo)) {
      setTimeout(() => runCombinedAutoCheck(), 2500);
      setupOtaAutoCheckTimer();
    }
  });

  // Uygulamaya geri donuldugunde 45 sn gectiyse hizlica yeni guncelleme var mi bak
  mainWindow.on("focus", () => {
    if (!otaManifest.config?.autoCheck || !normalizeRepo(otaManifest.config?.repo)) return;
    if (Date.now() - lastOtaCheckAt > 45 * 1000) {
      runCombinedAutoCheck();
    }
  });
}

// Ayni anda iki FeroPos acilirsa siparisler iki kez islenir, bu yuzden tek kopya calisir
const isFirstInstance = app.requestSingleInstanceLock();
if (!isFirstInstance) app.quit();
app.on("second-instance", () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

app.whenReady().then(() => {
  if (!isFirstInstance) return;
  initStorageAndMigrate();
  registerIpc();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  clearWatchdog();
  if (otaCheckTimer) clearInterval(otaCheckTimer);
  if (process.platform !== "darwin") app.quit();
});