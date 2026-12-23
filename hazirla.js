/* FeroPos .exe derlenmeden once calisir (npm run build).
   1. Butun dosyalarin ayni surume ait oldugunu denetler.
   2. Token'in resmi kutuphanesini indirir, dogru dosya oldugunu parmak iziyle kontrol eder.
   3. yazarkasa.cs dosyasini 32 bit FeroPosYazarkasa.exe olarak derler ve sinar.
   Bir sorun varsa surum yayinlanmaz, kullanicidaki program oldugu gibi kalir. */
const { execFileSync, spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const OUT = path.join(__dirname, "yazarkasa-derleme");
const HUB_URL = "https://raw.githubusercontent.com/TokenPublication/hizlisepet-clienttemplate/38d19911236cde75ab0760843eda373ab7692292/TokenDotNet/bin/Release/IntegrationHub.dll";
const HUB_SHA256 = "6aea621f422f10f0436963651099bd22ff161b685b2e3bd1e67a191a09188d8e";
const HUB = path.join(OUT, "IntegrationHub.dll");
const EXE = path.join(OUT, "FeroPosYazarkasa.exe");

function stop(message) {
  console.log(`::error::${message}`);
  process.exit(1);
}
const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const read = (name) => (fs.existsSync(path.join(__dirname, name)) ? fs.readFileSync(path.join(__dirname, name), "utf8") : "");

function checkFiles() {
  const version = require("./package.json").version;
  const missing = [];
  if (!read("index.html").includes(`UI_VERSION = "${version}"`)) missing.push("index.html");
  if (!read("main.js").includes("fiscal:bridge")) missing.push("main.js");
  if (!read("preload.js").includes("fiscalBridge")) missing.push("preload.js");
  if (!read("yazarkasa.cs").includes("FeroPosYazarkasa")) missing.push("yazarkasa.cs");
  if (missing.length) stop(`Su dosyalar eksik veya eski: ${missing.join(", ")}. Yeni hallerini yukleyin, derleme kendiliginden yeniden baslar.`);
}

async function downloadHub() {
  if (fs.existsSync(HUB) && sha256(HUB) === HUB_SHA256) return;
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(HUB_URL);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      fs.writeFileSync(HUB, Buffer.from(await res.arrayBuffer()));
      break;
    } catch (err) {
      if (i === 4) stop(`Token kutuphanesi indirilemedi: ${err.message}`);
      await new Promise((r) => setTimeout(r, 3000 * i));
    }
  }
  if (sha256(HUB) !== HUB_SHA256) stop("Token kutuphanesi beklenen dosya degil, guvenlik icin durduruldu.");
}

// Visual C++ calisma dosyalari (x86): musterinin bilgisayarinda kurulu olmasi gerekmesin
function copyRuntime() {
  const names = ["msvcp140.dll", "vcruntime140.dll"];
  const dirs = [];
  const vswhere = path.join(process.env["ProgramFiles(x86)"] || "", "Microsoft Visual Studio", "Installer", "vswhere.exe");
  if (fs.existsSync(vswhere)) {
    const root = execFileSync(vswhere, ["-latest", "-products", "*", "-property", "installationPath"], { encoding: "utf8" }).trim().split(/\r?\n/)[0];
    const redist = path.join(root, "VC", "Redist", "MSVC");
    if (root && fs.existsSync(redist)) {
      for (const v of fs.readdirSync(redist).sort().reverse()) {
        const x86 = path.join(redist, v, "x86");
        if (fs.existsSync(x86)) for (const d of fs.readdirSync(x86)) if (/\.CRT$/i.test(d)) dirs.push(path.join(x86, d));
      }
    }
  }
  dirs.push(path.join(process.env.SystemRoot, "SysWOW64"));
  const dir = dirs.find((d) => names.every((n) => fs.existsSync(path.join(d, n))));
  if (!dir) stop("Visual C++ x86 dosyalari bulunamadi.");
  names.forEach((n) => fs.copyFileSync(path.join(dir, n), path.join(OUT, n)));
  console.log("Visual C++ dosyalari:", dir);
}

function compile() {
  const csc = path.join(process.env.SystemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe");
  const r = spawnSync(csc, ["/nologo", "/optimize+", "/platform:x86", "/target:exe", `/out:${EXE}`, path.join(__dirname, "yazarkasa.cs")], { encoding: "utf8" });
  const out = `${r.stdout || ""}${r.stderr || ""}${r.error ? r.error.message : ""}`.trim();
  if (out) console.log(out);
  if (r.status !== 0) {
    const first = out.split(/\r?\n/).find((l) => /error/i.test(l)) || out.slice(0, 300);
    stop(`Yazarkasa modulu derlenemedi: ${first}`);
  }
}

function test() {
  const data = path.join(__dirname, "yazarkasa-sinama");
  const r = spawnSync(EXE, ["--dene", "--veri", data], { encoding: "utf8", timeout: 60000 });
  const out = `${r.stdout || ""}${r.stderr || ""}${r.error ? r.error.message : ""}`.trim();
  console.log(out);
  if (!out.includes("DERLEME TAMAM")) stop(`Yazarkasa modulu acilmadi: ${out.slice(-300) || "yanit yok"}`);
  if (!out.includes("KUTUPHANE TAMAM")) console.log(`::warning::Token kutuphanesi derleme makinesinde baslamadi: ${out.split(/\r?\n/).pop()}`);
  else console.log("::notice::Yazarkasa modulu derlendi ve Token kutuphanesi acildi.");
}

(async () => {
  if (process.platform !== "win32") stop("Bu derleme yalnizca Windows'ta calisir.");
  checkFiles();
  fs.mkdirSync(OUT, { recursive: true });
  await downloadHub();
  copyRuntime();
  compile();
  test();
})().catch((err) => stop(err.message));
