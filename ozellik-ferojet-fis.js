/* FeroPos özelliği: FEROJET OTOMATİK FİŞ
   Telefondan (veya başka cihazdan) girilen FeroJet siparişi bilgisayara düşünce fişi kendiliğinden basar
   ve Trendyol'un yeni sipariş sesini çalar. Bilgisayarda girilen siparişe dokunmaz, onun fişi zaten çıkıyor.

   Eklemek: bu dosyayı GitHub'da index.html'in yanına yükleyin. Kaldırmak: depodan silin.
   FeroPos'un iç yapısını kullanır (FeroHost, phone, sesler); app kapısında FeroJet yoktur. */

const LATE_MS = 2 * 60 * 60 * 1000;   // Program kapalıyken gelen sipariş bu süreden eskiyse basılmaz
const KEEP = 400;                     // Hatırlanan sipariş sayısı
const RING_GAP_MS = 4000;

const host = window.FeroHost, original = {}, timers = new Set();
let app = null;
let seen = null;        // Bu bilgisayarın bildiği siparişler. null: ilk kurulum
let settled = false;    // FeroJet açılıp ilk listeyi verdi mi
let mine = [];          // Bu bilgisayarda az önce verilen sipariş numaraları: [{ no, at }]

const later = (ms, fn) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); };

/* ---------- bilgisayar ---------- */
function isMine(o) {   // FeroJet numarayı alır almaz siparişi kaydeder; saat ve numara birlikte tutuyorsa sipariş buradan girilmiştir
  const i = mine.findIndex(m => m.no === o.no && Math.abs(o.createdAt - m.at) < 1500);
  if (i < 0) return false;
  mine.splice(i, 1);
  return true;
}
function newcomers(orders) {   // Listeden, başka cihazda girilmiş yeni siparişleri ayırır
  const first = !seen, fresh = [];
  seen ||= new Set();
  let changed = first;
  for (const o of orders) {
    if (seen.has(o.id)) continue;
    seen.add(o.id);
    changed = true;
    if (first || isMine(o) || ["iptal", "teslim_edildi"].includes(o.status) || Date.now() - o.createdAt > LATE_MS) continue;
    fresh.push(o);
  }
  if (changed) app.store.set("gorulen", [...seen].slice(-KEEP));
  return fresh.sort((a, b) => a.createdAt - b.createdAt);
}
function ring() {   // Trendyol'daki gibi: otomatik onay açıksa bir kez, kapalıysa üç kez çalar
  const once = () => { if (soundOn("order")) playOrderSound(); };
  once();
  if (!isAutoAcceptOn()) for (const n of [1, 2]) later(n * RING_GAP_MS, once);
}
function announce(fresh) {
  ring();
  for (const { id } of fresh) {
    const o = phone.orders.find(x => x.raw.id === id);
    if (!o || o.bucket === "done") continue;
    app.toast(`${o.sourceName}: ${orderTitle(o)}`, "ok");
    if (!phone.app?.print(id)) app.toast(`${orderTag(o)} numaralı siparişin fişi basılamadı.`, "err");
  }
}
function onFeed(data) {
  let fresh = [];
  if (data.state === "ready") try {
    fresh = newcomers(data.orders);
    for (const o of fresh) orderSeen.set(`${PHONE_PAGE}:${o.id}`, { status: phoneStatusOf(o).toLowerCase(), near: false });   // Sesler ayarındaki "telefon siparişi" sesi ayrıca çalmasın
  } catch (err) { console.warn("FeroJet otomatik fiş:", err); }
  original.feed.call(host, data);
  if (fresh.length) {
    if (settled) announce(fresh);
    else later(4000, () => announce(fresh));   // Program yeni açıldı: FeroJet'in fiş ayarları da gelsin
  }
  if (data.state === "ready") settled = true;
}
function startDesktop() {
  const saved = app.store.get("gorulen");
  seen = Array.isArray(saved) ? new Set(saved) : null;
  original.feed = host.feed;
  original.nextNo = host.nextNo;
  host.feed = onFeed;
  host.nextNo = () => {
    const no = original.nextNo.call(host), at = Date.now();
    mine = [...mine.filter(m => at - m.at < 60000), { no, at }];
    return no;
  };
  if (phone.state === "ready") {   // Özellik, program açıkken eklendi
    const fresh = newcomers(phone.orders.map(o => o.raw));
    settled = true;
    if (fresh.length) announce(fresh);
  }
}

/* ---------- telefon: "fiş basılmaz" uyarısı yerine nereden çıkacağını söyler ---------- */
function startPhone() {
  let ordered = 0, quietUntil = 0;
  original.nextNo = host.nextNo;
  original.print = host.print;
  host.nextNo = () => { ordered = Date.now(); return original.nextNo.call(host); };
  host.print = (...args) => {
    const now = Date.now();
    if (now < quietUntil) return Promise.resolve(true);        // Aynı siparişin mutfak fişi
    if (now - ordered > 30000) return original.print.apply(host, args);
    ordered = 0;
    quietUntil = now + 1000;
    app.toast("Fiş bilgisayardan çıkacak.", "ok");
    return Promise.resolve(true);
  };
}

Fero.feature({
  id: "ferojet-fis",
  name: "FeroJet otomatik fiş",
  version: "1.0.0",
  about: "Telefondan girilen siparişe fiş ve ses",
  color: "yesil",
  needs: "1.30.0",
  icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9.500 8h5M9.500 12h5"/></svg>`,
  start(api) {
    app = api;
    if (app.phone) startPhone(); else startDesktop();
  },
  stop() {
    Object.assign(host, original);
    timers.forEach(clearTimeout);
    timers.clear();
    if (!app.phone) app.store.set("gorulen", null);   // Kapalıyken gelenler, yeniden açılınca toplu basılmasın
  }
});
