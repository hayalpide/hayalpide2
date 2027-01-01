const { app, BrowserWindow, Menu, ipcMain, shell } = require("electron");
const { spawn, execFile } = require("child_process");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");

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
let cachedHead = "";            // Listesi okunan son dal kimligi
let cachedTagsKey = "";         // Surum listesi okundugunda depodaki etiketler
let cachedLatestBlobSha = "";
let releasesReadAt = 0;
let lastRefs = null;            // { key, at, promise }
let lastCrash = null;           // { at, reason } ekran beklenmedik kapanirsa
let crashTimes = [];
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

/* Ayar ve kayit dosyasi (feropos-kv.json). Her kayitta dosyanin tamami yazilir; bu is arka planda yapilir ki pencere takilmasin.
   Yazarken gelen yeni kayitlar bir sonraki yazmada birlikte gider. storageSet, kaydi diske gecince cevap verir. */
const kvText = new Map();   // Anahtarin yaziya cevrilmis hali; yalnizca degisen anahtar yeniden cevrilir
let kvBusy = false;
let kvDirty = false;
let kvClosing = false;
let kvWaiters = [];
let kvLeft = false;   // Diske gecemeyen kayit var, kapanirken yeniden denenir

function kvJson() {
  const rows = [];
  for (const key of Object.keys(kvStore)) {
    if (!kvText.has(key)) kvText.set(key, JSON.stringify(kvStore[key]));
    const text = kvText.get(key);
    if (text !== undefined) rows.push(`${JSON.stringify(key)}:${text}`);
  }
  return `{\n${rows.join(",\n")}\n}`;
}

async function kvFlush() {
  kvBusy = true;
  while (kvDirty && !kvClosing) {
    kvDirty = false;
    const waiters = kvWaiters;
    kvWaiters = [];
    const tmp = KV_FILE() + ".yaz";
    for (let attempt = 1; attempt <= 4 && !kvClosing; attempt++) {
      try {
        await fs.promises.writeFile(tmp, kvJson(), "utf8");
        if (!kvClosing) fs.renameSync(tmp, KV_FILE());
        kvLeft = false;
        break;
      } catch (err) {   // Virus programi dosyayi kisa sure tutabilir
        console.error("Kayit yazilamadi:", err.message);
        await new Promise((r) => setTimeout(r, 150 * attempt));
        if (attempt === 4) kvLeft = true;
      }
    }
    waiters.forEach((done) => done());
  }
  kvBusy = false;
}
function saveKv(key) {
  kvText.delete(key);
  if (kvClosing) { writeJsonAtomic(KV_FILE(), kvStore); return Promise.resolve(); }
  kvDirty = true;
  return new Promise((done) => {
    kvWaiters.push(done);
    if (!kvBusy) kvFlush();
  });
}

// Program kapanirken yarim kalan kayit hemen yazilir
function closeKv() {
  if (kvClosing) return;
  kvClosing = true;
  if (kvBusy || kvDirty || kvLeft) writeJsonAtomic(KV_FILE(), kvStore);
  kvWaiters.forEach((done) => done());
  kvWaiters = [];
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
   Duzenli kontrol, git istemcilerinin kullandigi adresten yapilir ve GitHub'in
   saatlik 60 istek hakkindan harcamaz. Yeni bir sey yoksa baska istek gonderilmez.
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

async function fetchText(url, headers, timeoutMs = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { cache: "no-store", headers, signal: ctrl.signal });
    return { res, text: res.ok ? await res.text() : "" };
  } finally {
    clearTimeout(timer);
  }
}

// Dalin ve etiketlerin guncel kimlikleri: { head, tags: ["v1.13.0", ...] }
function readGitRefs(repo, branch, token) {
  const key = `${repo}|${branch}|${token}`;
  if (lastRefs && lastRefs.key === key && Date.now() - lastRefs.at < 15 * 1000) return lastRefs.promise;
  const promise = (async () => {
    const headers = { "User-Agent": `git/2.0 (FeroPos ${app.getVersion()})` };
    if (token) headers.Authorization = "Basic " + Buffer.from(`x-access-token:${token}`).toString("base64");
    const { res, text } = await fetchText(`https://github.com/${repo}.git/info/refs?service=git-upload-pack`, headers);
    if (!res.ok) throw new Error(`GitHub'a ulasilamadi (${res.status}).`);
    const refs = new Map([...text.matchAll(/([0-9a-f]{40}) (refs\/[^\s\0^]+)/g)].map((m) => [m[2], m[1]]));
    const head = refs.get(`refs/heads/${branch}`) || "";
    if (!head) throw new Error(`"${branch}" dali bulunamadi.`);
    return { head, tags: [...refs.keys()].filter((r) => r.startsWith("refs/tags/")).map((r) => r.slice(10)).sort(compareVersions) };
  })();
  lastRefs = { key, at: Date.now(), promise };
  promise.catch(() => { if (lastRefs && lastRefs.promise === promise) lastRefs = null; });
  return promise;
}

const decodeXml = (t) => String(t).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, "&").trim();

async function readCommitsFromFeed(repo, branch) {
  const { res, text } = await fetchText(`https://github.com/${repo}/commits/${encodeURIComponent(branch)}/index.html.atom`, { "User-Agent": `FeroPos/${app.getVersion()}` });
  if (!res.ok) throw new Error(`GitHub listesi okunamadi (${res.status}).`);
  return text.split("<entry>").slice(1, 16).map((e) => ({
    sha: (e.match(/Commit\/([0-9a-f]{40})/) || [])[1] || "",
    message: decodeXml((e.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || ""),
    date: (e.match(/<updated>([^<]+)</) || [])[1] || "",
    author: decodeXml((e.match(/<name>([^<]*)</) || [])[1] || "")
  })).filter((c) => c.sha);
}

function githubApiError(res, repo, branch) {
  if (res.status === 404) return new Error(`Repo veya "${branch}" dalinda index.html bulunamadi (${repo}). Gizli repo ise Token girin.`);
  if ((res.status === 403 || res.status === 429) && res.headers.get("x-ratelimit-remaining") === "0") {
    const at = Number(res.headers.get("x-ratelimit-reset")) * 1000;
    const when = at ? new Date(at).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" }) : "";
    return new Error(`GitHub bu internet hattinin saatlik sinirini doldurdu.${when ? ` Saat ${when} itibariyla yeniden deneyin.` : ""}`);
  }
  return new Error(`GitHub hatasi (${res.status}).${res.status === 401 || res.status === 403 ? " Gizli repo ise Token girin." : ""}`);
}

async function readCommitsFromApi(repo, branch, token) {
  const res = await fetch(`https://api.github.com/repos/${repo}/commits?path=index.html&sha=${encodeURIComponent(branch)}&per_page=15`, { cache: "no-store", headers: githubHeaders(token) });
  if (!res.ok) throw githubApiError(res, repo, branch);
  return res.json();
}

// Ilk yol olmazsa ikincisi. Ikisi de olmazsa ikincinin hatasi gosterilir.
async function firstWorking(first, second) {
  try { return await first(); } catch { return second(); }
}

// index.html'i indirir, saglamligini denetler ve surum onbellegine yazar
async function downloadUi(repo, sha, token) {
  const target = getOtaHtmlPath(sha);
  if (!target) throw new Error("Gecersiz surum kimligi (SHA).");
  if (fs.existsSync(target)) return target;
  const read = async (url, headers) => {
    const res = await fetch(url, { cache: "no-store", headers });
    if (!res.ok) throw url.includes("api.github.com") ? githubApiError(res, repo, sha.slice(0, 7)) : new Error(`HTTP ${res.status}`);
    const data = Buffer.from(await res.arrayBuffer());
    const text = data.toString("utf8");
    if (text.length < 500 || !/<html[\s>]/i.test(text) || !/<\/html>\s*$/i.test(text)) throw new Error("Indirilen dosya eksik veya gecerli bir sayfa degil, islem iptal edildi.");
    return data;
  };
  const data = await firstWorking(
    () => read(`https://raw.githubusercontent.com/${repo}/${sha}/index.html`, { "User-Agent": `FeroPos/${app.getVersion()}`, ...(token ? { Authorization: `Bearer ${token}` } : {}) }),
    () => read(`https://api.github.com/repos/${repo}/contents/index.html?ref=${encodeURIComponent(sha)}`, githubHeaders(token, "application/vnd.github.raw+json"))
  );
  ensureDir(OTA_DIR());
  const tmp = target + ".tmp";
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, target);
  return target;
}

async function checkOtaUpdates(silent = false, overrideCfg = null) {
  try {
    const cfg = { ...otaManifest.config, ...(overrideCfg || {}) };
    const repo = normalizeRepo(cfg.repo);
    const branch = String(cfg.branch || "main").trim() || "main";
    const token = String(cfg.token || "").trim();
    if (!repo) throw new Error("GitHub deposu girilmedi (orn: hayalpide/hayalpide2).");

    let head = "";
    try { head = (await readGitRefs(repo, branch, token)).head; } catch (err) { if (silent) throw err; }   // Arka planda API'ye dusup hak harcama
    lastOtaCheckAt = Date.now();

    let rawCommits = lastCheckedCommits;
    if (!head || head !== cachedHead || !lastCheckedCommits.length) {
      const feed = () => readCommitsFromFeed(repo, branch);
      const api = () => readCommitsFromApi(repo, branch, token);
      rawCommits = await (token ? firstWorking(api, feed) : firstWorking(feed, api));
      cachedLatestBlobSha = "";
    }

    if (!Array.isArray(rawCommits) || !rawCommits.length) {
      lastOtaError = "";
      return { ok: true, updateAvailable: false, commits: [], latestCommit: null, checkedAt: lastOtaCheckAt };
    }

    // Yeni surum bir kez indirilir: ekrandakiyle ayni mi diye bakilir, "Yukle" denince beklemeden acilir
    if (!cachedLatestBlobSha) {
      try { cachedLatestBlobSha = [...computeGitBlobShas(await downloadUi(repo, String(rawCommits[0].sha), token))][0] || ""; } catch {}
    }
    cachedHead = cachedLatestBlobSha ? head : "";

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

    await downloadUi(repo, sha, String(cfg.token || "").trim());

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
  }, 30 * 1000);   // Yavas internette saglam surum bozuk sanilip eskiye donulmesin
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

function releaseAnswer() {
  const latestRelease = lastCheckedReleases.find((r) => r.comparison > 0 && r.asset) || null;
  return { ok: true, currentVersion: app.getVersion(), updateAvailable: Boolean(latestRelease), latestRelease, releases: lastCheckedReleases };
}

async function checkExeReleases(overrideCfg = null, silent = false) {
  try {
    const cfg = { ...otaManifest.config, ...(overrideCfg || {}) };
    const repo = normalizeRepo(cfg.repo);
    if (!repo) throw new Error("GitHub deposu girilmedi.");

    const token = String(cfg.token || "").trim();
    let tags = null;
    try { tags = (await readGitRefs(repo, String(cfg.branch || "main").trim() || "main", token)).tags; } catch (err) { if (silent) throw err; }
    const newest = tags?.filter((t) => /^v?\d+\.\d+/.test(t)).pop() || "";
    const tagsKey = tags ? `${repo}|${tags.join(",")}` : "";
    const complete = !newest || lastCheckedReleases.some((r) => r.tag === newest && r.asset);
    // Etiketler degismediyse liste ayni. Dosyasi henuz yuklenmemis surum 5 dakikada bir yeniden sorulur.
    if (tagsKey && tagsKey === cachedTagsKey && lastCheckedReleases.length && (complete || Date.now() - releasesReadAt < 5 * 60 * 1000)) return releaseAnswer();

    const raw = await firstWorking(async () => {
      const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=10`, { cache: "no-store", headers: githubHeaders(token) });
      if (!res.ok) throw githubApiError(res, repo, "releases");
      return res.json();
    }, async () => {   // API cevap vermezse kurulum dosyasinin bilinen adresi denenir
      const known = lastCheckedReleases.map((r) => ({ tag_name: r.tag, body: r.notes, published_at: r.publishedAt, assets: r.asset ? [{ name: r.asset.name, size: r.asset.size, url: r.asset.apiUrl, browser_download_url: r.asset.browserUrl }] : [] }));
      if (!newest || known.some((r) => r.tag_name === newest)) { if (known.length) return known; throw new Error("GitHub surum listesi okunamadi. Biraz sonra yeniden deneyin."); }
      const name = `FeroPos.Setup.${newest.replace(/^v/i, "")}.exe`;
      const url = `https://github.com/${repo}/releases/download/${newest}/${name}`;
      const res = await fetch(url, { method: "HEAD", redirect: "follow", cache: "no-store", headers: { "User-Agent": `FeroPos/${app.getVersion()}` } });
      if (!res.ok) throw new Error("GitHub surum listesi okunamadi. Biraz sonra yeniden deneyin.");
      return [{ tag_name: newest, assets: [{ name, size: Number(res.headers.get("content-length")) || 0, url: "", browser_download_url: url }] }, ...known];
    });
    cachedTagsKey = tagsKey;
    releasesReadAt = Date.now();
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
    return releaseAnswer();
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
   AG YAZICISI (LAN): Windows surucusu olmadan, dogrudan kabloyla
   Fisi index.html resme cevirip ESC/POS olarak hazirlar. Burasi yalnizca
   baytlari yazicinin 9100 kapisina yollar ve agdaki yazicilari bulur.
   Yalnizca yerel ag adreslerine baglanir.
   ========================================================= */
const LAN_PORT = 9100;
const isLanIp = (ip) => net.isIPv4(String(ip)) && /^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
const lanQueues = new Map();   // Ayni yaziciya giden fisler sirayla cikar

// pace: saniyede yollanacak bayt. settleMs: yazici "bitti" cevabi vermezse hattin acik tutulacagi sure
function sendToLanPrinter(host, port, data, { pace = 0, settleMs = 3000 } = {}) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    let connected = false, written = false, replied = false, done = false, timer = null;
    const finish = (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(error ? { ok: false, error, connected } : { ok: true, replied });
    };
    const after = (ms, fn) => { clearTimeout(timer); timer = setTimeout(fn, ms); };
    const hangUp = () => { after(2000, () => finish("")); sock.end(); };
    after(4000, () => finish("cevap vermiyor"));
    sock.setNoDelay(true);
    // Fisin sonundaki soruya (GS r 1) gelen cevap, yazicinin her seyi basip bitirdigini gosterir.
    // Hat o ana kadar acik kalir: bazi yazicilar hat kapaninca arabellekte kalan fisi atar, fis yarida kesilir
    sock.on("data", () => { if (written && !replied) { replied = true; hangUp(); } });
    sock.on("error", (err) => finish(connected ? `bağlantısı koptu, fiş yarım kalmış olabilir (${err.code || err.message})` : `bağlantı kabul etmiyor (${err.code || err.message})`));
    sock.on("close", () => finish(written ? "" : "fişi yarıda bıraktı"));
    sock.on("connect", async () => {
      connected = true;
      const start = Date.now(), step = 2048;
      for (let at = 0; at < data.length && !done; at += step) {
        after(20000, () => finish("fişi yarıda bıraktı, kâğıdına ve kapağına bakın"));
        await new Promise((r) => sock.write(data.subarray(at, at + step), r));
        const early = pace > 0 ? ((at + step - 16384) / pace) * 1000 - (Date.now() - start) : 0;   // Ilk 16 KB hemen, kalani baski hizinda
        if (early > 8) await new Promise((r) => setTimeout(r, early));
      }
      if (done) return;
      written = true;
      after(settleMs, hangUp);
    });
  });
}
function printToLan({ host, port, data, pace, settleMs } = {}) {
  const to = Number(port) || LAN_PORT;
  if (!isLanIp(host)) return Promise.resolve({ ok: false, error: "adresi geçersiz" });
  if (to < 9100 || to > 9109) return Promise.resolve({ ok: false, error: "kapısı geçersiz" });
  const bytes = Buffer.from(String(data || ""), "base64");
  if (!bytes.length || bytes.length > 12 * 1024 * 1024) return Promise.resolve({ ok: false, error: "için fiş hazırlanamadı" });
  const how = { pace: Math.max(0, Math.min(1e6, Number(pace) || 0)), settleMs: Math.max(500, Math.min(20000, Number(settleMs) || 3000)) };
  const run = async () => {
    let res;
    for (let i = 0; i < 3; i++) {   // Yazici ayni anda tek baglanti kabul eder; hic bayt gitmediyse yeniden denenir
      if (i) await new Promise((r) => setTimeout(r, 1200));
      res = await sendToLanPrinter(host, to, bytes, how);
      if (res.ok || res.connected) break;
    }
    return res.ok ? { ok: true, replied: res.replied } : { ok: false, error: `${host} ${res.error}` };
  };
  const key = `${host}:${to}`, next = (lanQueues.get(key) || Promise.resolve()).then(run, run);
  lanQueues.set(key, next);
  return next;
}

// Windows'a ekli yazicilarin ag adresi (varsa): listede tanidik adiyla gorunsun
function windowsLanPrinters() {
  if (process.platform !== "win32") return Promise.resolve([]);
  const script = "$OutputEncoding=[Console]::OutputEncoding=[Text.Encoding]::UTF8;$h=@{};Get-PrinterPort -ErrorAction SilentlyContinue|ForEach-Object{if($_.PrinterHostAddress){$h[$_.Name]=[string]$_.PrinterHostAddress}};$l=@(Get-Printer -ErrorAction SilentlyContinue|ForEach-Object{[pscustomobject]@{name=$_.Name;driver=$_.DriverName;host=[string]$h[$_.PortName]}});ConvertTo-Json -Compress -InputObject $l";
  return new Promise((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 15000, encoding: "utf8", maxBuffer: 1024 * 1024 }, (_err, out) => {
      try { const list = JSON.parse(String(out || "[]").replace(/^\uFEFF/, "").trim() || "[]"); resolve((Array.isArray(list) ? list : [list]).filter((p) => p && isLanIp(p.host))); } catch { resolve([]); }
    });
  });
}
function knock(host, ms = 700) {   // 9100 kapisi acik mi
  return new Promise((resolve) => {
    const sock = net.connect({ host, port: LAN_PORT });
    const end = (ok) => { clearTimeout(timer); sock.destroy(); resolve(ok); };
    const timer = setTimeout(() => end(false), ms);
    sock.on("connect", () => end(true));
    sock.on("error", () => end(false));
  });
}
async function findLanPrinters(quick = false) {   // quick: ag taranmaz, yalnizca Windows'a ekli olanlara bakilir
  const own = [], bases = new Set();
  for (const list of Object.values(os.networkInterfaces()))
    for (const a of list || []) if (a.family === "IPv4" && !a.internal && isLanIp(a.address)) { own.push(a.address); if (bases.size < 4) bases.add(a.address.replace(/\d+$/, "")); }
  const known = windowsLanPrinters(), left = (quick ? [] : [...bases]).flatMap((b) => Array.from({ length: 254 }, (_, i) => `${b}${i + 1}`)).filter((ip) => !own.includes(ip)), open = new Set();
  await Promise.all(Array.from({ length: 64 }, async () => { while (left.length) { const ip = left.shift(); if (await knock(ip)) open.add(ip); } }));
  const win = await known;
  for (const p of win) if (!open.has(p.host) && (await knock(p.host, 2500))) open.add(p.host);   // Baska bir agda olabilir
  const names = (ip) => win.filter((p) => p.host === ip);
  return {
    ok: true, own,
    printers: [...open].sort((a, b) => a.localeCompare(b, "en", { numeric: true })).map((ip) => ({ host: ip, port: LAN_PORT, windows: names(ip).map((p) => p.name), driver: names(ip)[0]?.driver || "" })),
    closed: win.filter((p) => !open.has(p.host)).map((p) => ({ name: p.name, host: p.host }))   // Windows'ta kayitli ama su an cevap vermeyen
  };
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
  ipcMain.handle("storage:set", async (_e, { key, value }) => {
    kvStore[key] = value;
    await saveKv(key);
    return { ok: true };
  });
  ipcMain.handle("storage:delete", async (_e, key) => {
    delete kvStore[key];
    await saveKv(key);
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

  ipcMain.handle("print:lan", async (_e, payload) => {
    try { return await printToLan(payload); } catch (err) { return { ok: false, error: err.message }; }
  });
  ipcMain.handle("printers:lan", async (_e, opts) => {
    try { return await findLanPrinters(Boolean(opts?.quick)); } catch (err) { return { ok: false, error: err.message, printers: [] }; }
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
    lastCrash,
    config: { ...DEFAULT_OTA_CONFIG, ...(otaManifest.config || {}) },
    commits: lastCheckedCommits,
    releases: lastCheckedReleases
  }));

  ipcMain.handle("ota:save-config", (_e, cfg) => {
    const before = JSON.stringify([otaManifest.config?.repo, otaManifest.config?.branch, otaManifest.config?.token]);
    otaManifest.config = {
      ...DEFAULT_OTA_CONFIG,
      ...(otaManifest.config || {}),
      ...(cfg || {}),
      repo: normalizeRepo(cfg?.repo || ""),
      branch: String(cfg?.branch || "main").trim() || "main"
    };
    const after = JSON.stringify([otaManifest.config.repo, otaManifest.config.branch, otaManifest.config.token]);
    if (before !== after) {
      cachedHead = cachedTagsKey = cachedLatestBlobSha = "";
      lastCheckedCommits = [];
      lastCheckedReleases = [];
    }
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
// Ekran (sayfa) cokerse program bos kalmasin: neden kaydedilir ve ekran yeniden acilir
const CRASH_LOG = () => path.join(app.getPath("userData"), "kapanma-kaydi.txt");
function noteCrash(kind, reason) {
  try {
    const old = fs.existsSync(CRASH_LOG()) ? fs.readFileSync(CRASH_LOG(), "utf8").split("\n").slice(-200).join("\n") : "";
    fs.writeFileSync(CRASH_LOG(), `${old}${new Date().toLocaleString("tr-TR")} | v${app.getVersion()} | ${kind} | ${reason}\n`, "utf8");
  } catch {}
}
function recoverWindow(details) {
  const reason = `${details?.reason || "bilinmiyor"} (kod ${details?.exitCode ?? "-"})`;
  if (details?.reason === "clean-exit" || !mainWindow || mainWindow.isDestroyed()) return;
  noteCrash("ekran kapandi", reason);
  const now = Date.now();
  crashTimes = crashTimes.filter((t) => now - t < 5 * 60 * 1000).concat(now);
  lastCrash = { at: now, reason };
  clearWatchdog();
  setTimeout(loadActiveUiIntoWindow, crashTimes.length > 3 ? 30 * 1000 : 800);   // Ust uste cokuyorsa araliklari ac
}

// Hazir menudeki Ctrl+W (kapat) ve Ctrl+R (yenile) yanlislikla basilinca ekrani kapatiyordu; yalnizca yakinlastirma kalir
function setupMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([{
    label: "Görünüm",
    submenu: [
      { role: "resetZoom", label: "Normal boyut" },
      { role: "zoomIn", label: "Yakınlaştır", accelerator: "CommandOrControl+Plus" },
      { role: "zoomIn", visible: false, accelerator: "CommandOrControl+=" },
      { role: "zoomOut", label: "Uzaklaştır" },
      { role: "togglefullscreen", label: "Tam ekran" },
      { role: "toggleDevTools", label: "Teknik pencere" }
    ]
  }]));
}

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

  mainWindow.webContents.on("render-process-gone", (_e, details) => recoverWindow(details));
  mainWindow.on("unresponsive", () => noteCrash("ekran dondu", "yanit vermiyor"));
  // Sayfanin yerine baska bir adres veya suruklenen dosya acilmasin
  mainWindow.webContents.on("will-navigate", (e, url) => {
    e.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: "deny" };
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
app.on("child-process-gone", (_e, d) => { if (d?.reason !== "clean-exit") noteCrash(`${d?.type || "yardimci"} kapandi`, `${d?.reason} (kod ${d?.exitCode ?? "-"})`); });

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
  setupMenu();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("before-quit", closeKv);

app.on("window-all-closed", () => {
  clearWatchdog();
  if (otaCheckTimer) clearInterval(otaCheckTimer);
  if (process.platform !== "darwin") app.quit();
});