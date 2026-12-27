/* FeroPos parça birleştirici. GitHub'da kendiliğinden çalışır (.github/workflows/birlestir.yml).
   parcalar klasöründeki dosyaları denetler ve index.html'i kurar.
   parca-*.html: özellikler. Dosyası silinen özellik programdan kalkar, geri yüklenince döner.
   cekirdek-*.html: programın kendisi. Biri eksikse yayınlanmaz.
   Bir hata varsa hiçbir şey yayınlanmaz, programlar eskisiyle çalışmayı sürdürür.

   Kullanım: node birlestir.js [--zorla]
   --zorla: elle değiştirilmiş index.html'in üstüne yazar ve eksik kutu denetimini atlar. */
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");

const ROOT = __dirname, DIR = path.join(ROOT, "parcalar"), RECORD = path.join(DIR, "kayit.json");
const FORCE = process.argv.includes("--zorla") || process.env.ZORLA === "true";
const FILE = /^(parca|cekirdek)-([a-z0-9-]+?)(?:[ _-]*\((\d+)\))?\.html$/i;
const errors = [];
const hash = t => crypto.createHash("sha256").update(t).digest("hex");
const read = f => fs.readFileSync(f, "utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
const embed = t => t.replaceAll("</script", "<\\/script").replaceAll("<!--", "<\\!--");
const say = t => { console.log(t); if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${t}\n\n`); };
function stop(list) {
  for (const e of list) console.log(`::error::${e}`);
  say(`**Yayınlanmadı, program eskisi gibi çalışıyor.**\n\n${list.map(e => `- ${e}`).join("\n")}`);
  process.exit(1);
}

/* ---------- 1) Parçaları bul: yanlış klasöre yüklenen veya "parca-x (1).html" olan da kabul edilir ---------- */
function findFiles(dir, out = []) {
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, f.name);
    if (f.isDirectory()) { if (![".git", "node_modules"].includes(f.name)) findFiles(full, out); continue; }
    const m = f.name.match(FILE);
    if (m) out.push({ full, name: m[2].toLowerCase(), file: `${m[1]}-${m[2]}.html`.toLowerCase(), home: dir === DIR, copy: Number(m[3]) || 0 });
  }
  return out;
}
const found = findFiles(ROOT), chosen = new Map();
const standInFile = found.filter(f => f.file === "cekirdek-yedek.html").sort((x, y) => x.home - y.home || y.copy - x.copy)[0];
if (!standInFile) stop(["cekirdek-yedek.html yok. Program bu dosya olmadan kurulamaz."]);
const optional = [...read(standInFile.full).matchAll(/^<!-- BÖLÜM (.+)-kod -->$/gm)].map(m => m[1]);
const rightName = f => f.file === `${optional.includes(f.name) ? "parca" : "cekirdek"}-${f.name}.html`;   // Eski paketten kalan parca-iskelet.html gibi dosyalar sayılmaz
for (const f of found.filter(rightName)) {   // Yeni yüklenen: önce klasör dışındaki, sonra numarası büyük olan
  const c = chosen.get(f.name);
  if (!c || (!f.home && c.home) || (f.home === c.home && f.copy > c.copy)) chosen.set(f.name, f);
}
const record = fs.existsSync(RECORD) ? JSON.parse(fs.readFileSync(RECORD, "utf8")) : null;
const fileOf = name => chosen.get(name)?.file || `cekirdek-${name}.html`;
if (!chosen.has("iskelet")) stop([`${fileOf("iskelet")} yok. Program bu dosya olmadan kurulamaz.`]);

/* ---------- 2) Bölümleri oku ---------- */
const parts = new Map(), sections = new Map(), used = new Set();
for (const [name, f] of chosen) {
  const raw = read(f.full), text = raw.endsWith("\n") ? raw : `${raw}\n`;
  parts.set(name, text);
  let key = "", lines = [];
  const close = () => { if (key) sections.set(key, lines.join("\n")); };
  for (const line of text.replace(/\n$/, "").split("\n")) {
    const m = line.match(/^<!-- BÖLÜM ([a-z0-9-]+) -->$/);
    if (m) {
      close();
      key = `${name}/${m[1]}`; lines = [];
      if (sections.has(key)) errors.push(`${f.file} içinde "${m[1]}" bölümü iki kez var.`);
    } else if (key) lines.push(line);
    else if (line.trim() && !line.startsWith("<!-- PARÇA ")) errors.push(`${f.file} bir bölüm başlığıyla başlamalı.`);
  }
  close();
  if (![...sections.keys()].some(k => k.startsWith(`${name}/`))) errors.push(`${f.file} boş veya yarım.`);
}
// Dosyası olmayan özellikler. Yerlerine cekirdek-yedek.html içindeki küçük kodlar geçer
const missing = optional.filter(n => !chosen.has(n)).sort();
const isGone = name => missing.includes(name) || (name.startsWith("ferojet-") && missing.includes("ferojet"));
const gone = missing.filter(n => !(n.startsWith("ferojet-") && missing.includes("ferojet")));
if (!record && gone.length && !FORCE) stop([`İlk kurulumda bütün dosyalar gerekir. Eksik: ${gone.map(n => `parca-${n}.html`).join(", ")}. İstemediğinizi kurulumdan sonra silebilirsiniz.`]);

/* ---------- 3) Birleştir ---------- */
const standIn = new Set();
function replace(name, part) {   // Silinen özelliğin yeri: kodun ilk bölümüne yedek kod, ekranına yedek ekran, kalanına boşluk
  let key = `yedek/${name}-${part}`;
  if (part.startsWith("kod")) { key = `yedek/${name}-kod`; if (standIn.has(key)) return ""; standIn.add(key); }
  return sections.get(key) || "";
}
const SLOT = /%%(!?)([a-z0-9-]+\/[a-z0-9-]+)%%/g;
function fill(key, stack = []) {
  used.add(key);
  if (stack.includes(key)) { errors.push(`"${key}" kendi içine yerleştirilmiş.`); return ""; }
  return sections.get(key).replace(SLOT, (_, wrap, k) => {
    const [name, part] = k.split("/");
    if (!isGone(name) && !sections.has(k)) {
      errors.push(chosen.has(name) ? `${fileOf(name)} içinde "${part}" bölümü yok.` : `${fileOf(name)} yok. Program bu dosya olmadan kurulamaz.`);
      return "";
    }
    const text = isGone(name) ? replace(name, part) : fill(k, [...stack, key]);
    return wrap ? embed(text) : text;
  });
}
if (!sections.has("iskelet/sayfa")) stop([`${fileOf("iskelet")} içinde "sayfa" bölümü yok.`]);
let page = fill("iskelet/sayfa");
for (const k of sections.keys()) if (!used.has(k) && !k.startsWith("yedek/") && !isGone(k.split("/")[0])) errors.push(`"${k}" bölümünün yeri iskelette yazılı değil.`);
if (errors.length) stop([...new Set(errors)]);

const EMBEDDED = /<script[^>]*type="text\/plain"[^>]*>[\s\S]*?<\/script>/g;
const outer = html => html.replace(EMBEDDED, m => m.slice(0, m.indexOf(">") + 1));   // FeroJet ve FeroFinans'ın içi çıkar, kendi içlerinde aranır
function lacking(t) {   // Kodun aradığı ama sayfada olmayan kutular
  const has = new Set([...t.matchAll(/\bid=\\?["'`]([\w-]+)/g), ...t.matchAll(/\.id = "([\w-]+)"/g)].map(m => m[1]));
  return [...new Set([...t.matchAll(/getElementById\("([\w-]+)"\)/g)].map(m => m[1]).filter(id => !has.has(id)))];
}
const missingBoxes = html => new Set([outer(html), ...(html.match(EMBEDDED) || []).map(m => m.slice(m.indexOf(">") + 1))].flatMap(lacking));
const boxes = { ...record?.kutular };   // Her özelliğin kendi kutuları; silinince boş karşılıkları konur
for (const n of optional) if (chosen.has(n))
  boxes[n] = [...new Set([...sections].filter(([k]) => k.startsWith(`${n}/`) && !k.endsWith("/sayfa")).flatMap(([, t]) => [...t.matchAll(/\bid="([\w-]+)"/g), ...t.matchAll(/\.id = "([\w-]+)"/g)].map(m => m[1])))].sort().join(" ");
let extra = "";
if (gone.length) {   // Gizlenecek düğmeler ve kalan kodun aradığı kutuların boş karşılıkları
  const known = new Set(gone.flatMap(n => (boxes[n] || "").split(" "))), sure = gone.every(n => n in boxes);
  extra = gone.map(n => sections.get(`yedek/${n}`) || "").filter(Boolean).join("\n");
  extra += lacking(outer(page) + extra).filter(id => known.has(id) || !sure).map(id => `\n<input type="hidden" class="hidden" id="${id}">`).join("");
  extra = `\n  <div id="yedek" hidden data-yok="${gone.join(" ")}">\n<style>.yok{display:none!important}</style>\n${extra}\n  </div>`;
}
if (!page.includes("%%YEDEK%%")) errors.push(`${fileOf("iskelet")} içinde %%YEDEK%% yazısı yok.`);
if (errors.length) stop([...new Set(errors)]);
page = page.replace("%%YEDEK%%", () => extra);

/* ---------- 4) Sürüm: içerik değiştiyse son hane kendiliğinden artar ---------- */
const INDEX = path.join(ROOT, "index.html"), COURIER = path.join(ROOT, "ferojet.html");
const now = fs.existsSync(INDEX) ? read(INDEX) : "";
const nowVersion = now.match(/UI_VERSION = "(\d+\.\d+\.\d+)"/)?.[1] || "";
const wanted = (parts.get("iskelet").match(/^<!-- PARÇA .*\[en az (\d+\.\d+\.\d+)\]/m) || [])[1] || "1.0.0";
const newer = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };
const build = v => page.replaceAll("%%SURUM%%", v);
let version = nowVersion || wanted;
if (now && (record ? record.index !== hash(now) : build(nowVersion) !== now) && !FORCE)
  stop(["index.html parçalardan ayrı olarak değiştirilmiş. Üstüne yazılmadı. Parçalardaki hâli yayınlamak için Actions → Parçaları birleştir → Run workflow → zorla seçeneğini kullanın."]);
if (build(version) !== now) {
  if (nowVersion) { const [a, b, c] = nowVersion.split(".").map(Number); version = `${a}.${b}.${c + 1}`; }
  if (newer(wanted, version)) version = wanted;
}
const out = build(version);

/* ---------- 5) Denetle ---------- */
function checkScripts(html, label) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "feropos-"));
  let n = 0;
  for (const m of html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)) {
    const [, attrs, code] = m;
    if (/\bsrc=/.test(attrs) || !code.trim()) continue;
    const inner = code.replaceAll("<\\/script", "</script").replaceAll("<\\!--", "<!--");
    if (/type="text\/plain"/.test(attrs)) {
      const id = (attrs.match(/id="([^"]+)"/) || [])[1] || label;
      if (/^\s*<!doctype/i.test(inner)) checkScripts(inner, id); else checkCode(inner, path.join(tmp, `${++n}.mjs`), id);
    } else checkCode(code, path.join(tmp, `${++n}.${/type="module"/.test(attrs) ? "mjs" : "cjs"}`), label);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}
function whereIs(line, first) {   // Hatalı satır hangi parçada
  const text = line.trim();
  if (text.length < 4) return "";
  for (const [name, t] of [...parts].sort(([a], [b]) => (b === first) - (a === first))) { const i = t.split("\n").findIndex(l => l.trim() === text); if (i >= 0) return ` ${fileOf(name)}, satır ${i + 1}:`; }
  return "";
}
function checkCode(code, file, label) {
  fs.writeFileSync(file, code);
  const r = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (!r.status) return;
  const lines = r.stderr.split("\n"), message = lines.find(l => /^\w*Error/.test(l)) || "Yazım hatası";
  errors.push(`Kodda yazım hatası (${label}).${whereIs(lines[1] || "", label)} ${message}`.slice(0, 400));
}
if (out !== now) {
  // Önce değişen parçaların kodu tek tek: hata doğru dosyada ve satırda görünsün
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "feropos-"));
  for (const [key, code] of sections) {
    const [name, part] = key.split("/");
    if (part.startsWith("kod") && record?.parcalar?.[name] !== hash(parts.get(name))) checkCode(code, path.join(tmp, `p.${name.startsWith("ferojet-") ? "mjs" : "cjs"}`), name);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  if (!errors.length) checkScripts(out, "FeroPos");
  if (out.length < 500000 || !/bootApp\(\);\s*<\/script>\s*<\/body>\s*<\/html>\s*$/.test(out)) errors.push("Kurulan program yarım görünüyor.");
  if (/%%/.test(out)) errors.push("Doldurulmamış bir yer kaldı (%%).");
  const before = missingBoxes(now);
  if (now && !FORCE) for (const id of missingBoxes(out)) if (!before.has(id)) errors.push(`Kod "${id}" kutusunu arıyor ama sayfada yok.`);
}
if (errors.length) stop([...new Set(errors)]);

/* ---------- 6) Yaz ---------- */
const removed = gone.filter(n => !record?.kaldirilan?.includes(n)), returned = (record?.kaldirilan || []).filter(n => chosen.has(n));
const changed = [...parts].filter(([n, t]) => record?.parcalar?.[n] !== hash(t) && !returned.includes(n)).map(([n]) => n);
const news = [...removed.map(n => `${n} kaldırıldı`), ...returned.map(n => `${n} geri geldi`), ...changed].join(", ");
fs.mkdirSync(DIR, { recursive: true });
for (const f of found) if (path.basename(f.full) !== fileOf(f.name) || !f.home) fs.rmSync(f.full);
for (const [name, text] of parts) fs.writeFileSync(path.join(DIR, fileOf(name)), text);
let note = "Program değişmedi.";
if (out !== now) { fs.writeFileSync(INDEX, out); note = `FeroPos ${version} yayınlandı.`; }
// Kuryelerin açtığı sayfa FeroJet'in aynısıdır; FeroJet değişince o da yenilenir
standIn.clear();
const jet = !isGone("ferojet-gorunum") && sections.has("ferojet-gorunum/sayfa") ? `${fill("ferojet-gorunum/sayfa").trim()}\n` : "";
if (jet && record && record.ferojet !== hash(jet)) { fs.writeFileSync(COURIER, jet); note += " Kurye sayfası da yenilendi."; }
const saved = { surum: version, index: hash(out), ferojet: jet ? hash(jet) : record?.ferojet || "", kaldirilan: gone, kutular: boxes, parcalar: Object.fromEntries([...parts].sort().map(([n, t]) => [n, hash(t)])) };
fs.writeFileSync(RECORD, `${JSON.stringify(saved, null, 1)}\n`);
const title = !record ? `Parçalar ayrıldı (FeroPos ${version})` : out !== now ? `FeroPos ${version}: ${news}` : `Parçalar: ${news || "değişiklik yok"}`;
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `baslik=${title}\n`);
say(`**${note}**\n\n${news && record ? `${news}\n\n` : ""}${gone.length ? `Şu an programda olmayanlar: ${gone.join(", ")}` : ""}`);
