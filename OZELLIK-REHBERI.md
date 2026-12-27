# FeroPos özellik rehberi

Her yeni özellik ayrı bir dosyadır. `index.html` açılmaz, okunmaz, değiştirilmez.

## Kullanım

| İstediğiniz | Yapılacak |
|---|---|
| Eklemek | `ozellik-` ile başlayan `.js` dosyasını GitHub'da `index.html`'in yanına yükleyin |
| Güncellemek | Aynı adla yeniden yükleyin |
| Kaldırmak | Dosyayı GitHub'dan silin |
| Kısa süre kapatmak | Ayarlar → Güncelleme ve özellikler → anahtarı kapatın |

- Bilgisayar GitHub'a iki dakikada bir, telefon uygulaması on dakikada bir bakar.
- Dosya cihazda saklanır, internet yokken de çalışır.
- Dosya hatalıysa çalışan eski sürüm kalır, hata Ayarlar'da yazar.
- Özellik kaldırılınca kayıtları silinmez. Dosya geri yüklenirse kaldığı yerden devam eder.

Yeni özellik yazdırırken yapay zekâya yalnızca bu rehberi, düzenletirken bu rehberi ve özelliğin kendi dosyasını verin.

## Dosya kuralları

1. Dosya adı: `ozellik-<ad>.js`, küçük harf, Türkçe karaktersiz. Örnek: `ozellik-stok.js`
2. Dosyada bir tane `Fero.feature({...})` bulunur.
3. `id` hiç değişmez; kayıtlar ona bağlıdır. Küçük harf, rakam ve tire, 2-31 karakter, harfle başlar.
4. Her değişiklikte `version` artar. Aynı `id` iki dosyada varsa sürümü yüksek olan çalışır.
5. Kod kendi içinde kalır: başka dosya yüklemez, FeroPos'un iç değişkenlerine dokunmaz, yalnızca `app` kapısını kullanır.
6. CSS adları özelliğe özel bir ön ekle başlar (`.stok-liste` gibi).
7. Ekrana yazılan her kullanıcı metni `app.esc()` içinden geçer.
8. Renkler `var(--card)` (kutu), `var(--ground)` (sayfa), `var(--ink)` (yazı), `var(--soft)` (soluk yazı), `var(--line)` (çizgi), `var(--go)` (yeşil düğme) adlarıyla yazılır; açık ve koyu görünümde kendiliğinden doğru olur.
9. Anahtar ve şifre dosyaya yazılmaz; depo herkese açıktır.

## Örnek

```js
Fero.feature({
  id: "deneme",
  name: "Deneme",
  version: "1.0.0",
  about: "Kısa not tutar",
  color: "yesil",
  css: `.dn { max-width: 720px; margin: 0 auto; padding: 24px; } .dn textarea { width: 100%; min-height: 160px; padding: 14px; border: 1px solid var(--line); background: var(--card); color: var(--ink); border-radius: 14px; font-size: 16px; }`,
  page(root, app) {
    root.className = "dn";
    root.innerHTML = `<h1 style="font-size:20px;font-weight:800;margin-bottom:12px">Deneme</h1><textarea aria-label="Not" placeholder="Notunuz">${app.esc(app.store.get("not", ""))}</textarea>`;
    app.on(root, "input", ev => app.store.set("not", ev.target.value));
  }
});
```

## Tanım alanları

| Alan | Anlamı |
|---|---|
| `id`, `name` | Zorunlu |
| `version` | `"1.0.0"` biçiminde |
| `about` | Ana sayfa kutusunun alt yazısı, 25 harfi geçmesin |
| `icon` | `<svg viewBox="0 0 24 24" …>`; yoksa kutu simgesi |
| `color` | `gri`, `mavi`, `yesil`, `turuncu`, `kirmizi`, `mor`, `sari` |
| `needs` | Gereken en düşük FeroPos sürümü. Örnek: `"1.30.0"` |
| `css` | Özellik kapanınca kaldırılır |
| `page(root, app)` | Sayfa ilk açılınca bir kez çalışır. Yoksa ana sayfada kutu olmaz |
| `show(app)`, `hide(app)` | Sayfa her açılıp kapandığında |
| `start(app)` | Program açılınca, sayfa açılmadan. Arka plan işi buraya |
| `stop(app)` | Özellik kapanınca |

Dosyanın her yerinde `Fero.version` (FeroPos sürümü) ve `Fero.phone` (telefon mu) okunabilir.

## `app` kapısı

| Çağrı | İşi |
|---|---|
| `app.id`, `app.version`, `app.phone` | Özelliğin kimliği, FeroPos sürümü, telefon mu |
| `app.open()`, `app.close()`, `app.isOpen()` | Sayfayı açar, kapatır, açık mı söyler |
| `app.badge("3 yeni", "kirmizi")` | Ana sayfa kutusuna etiket. `app.badge("")` kaldırır |
| `app.toast("Kaydedildi", "ok")` | Kısa bildirim: `ok`, `warn`, `err` |
| `app.confirm({ title, message, okText, danger })` | Onay penceresi, sonucu `true` veya `false` |
| `app.esc(metin)` | Metni ekrana güvenli yazar |
| `app.copy(metin)` | Panoya kopyalar |
| `app.download(blob, "dosya.jpg")` | Bilgisayarda indirir, telefonda paylaş penceresini açar |
| `app.openUrl(adres)` | Adresi tarayıcıda açar |
| `app.every(ms, fn)`, `app.on(hedef, olay, fn)` | Zamanlayıcı ve dinleyici; özellik kapanınca kendiliğinden durur |
| `app.store.get(ad, yoksa)`, `app.store.set(ad, değer)` | Küçük ayarlar. Google hesabı bağlıysa yedeğe girer |
| `await app.files.get/set/remove/keys` | Fotoğraf gibi büyük kayıtlar. Yalnızca o cihazda durur |
| `app.stores()` | Restoranlar: `[{ id, name, icon }]` |
| `await app.menu()` | Trendyol menüsü: `[{ store, name, price, off }]` |
| `await app.http({ url, method, headers, body })` | İnternet isteği, `{ ok, status, text, json }`. Telefonda çalışmaz |
| `app.ai.ready()`, `app.ai.setup()` | Google yapay zekâ anahtarı var mı, anahtar penceresini aç |
| `app.jet.state()` | FeroJet: `ready`, `loading`, `signedout`, `courier`, `error` |
| `app.jet.menu()` | FeroJet menüsü: `[{ cat, items: [{ name, price, off }] }]` |
| `app.jet.shop()`, `app.jet.payments()`, `app.jet.places()` | Dükkân bilgisi, ödeme yöntemleri, bilinen mahalle ve sokak adları |
| `app.jet.customer(telefon)` | Kayıtlı müşterinin adı ve adresi: `{ name, address }` veya `null` |
| `app.jet.orders()` | Bugünün FeroJet siparişleri |
| `await app.jet.create(sipariş)` | FeroJet'e sipariş yazar, fişi basar, numarasını döndürür: `{ phone, name, items: [{ name, qty, note }], addr, useSaved, addressNote, payment, cashGiven, note }` |
| `app.jet.fill(sipariş)`, `app.jet.open()` | Siparişi FeroJet formuna yazar, FeroJet'i açar |
| `app.jet.share(ad, fn)` | Telefonda ve bilgisayarda ortak kayıt. `fn(değer)` her değişmede çalışır; dönen `{ ready(), set(değer) }` ile yazılır. İki cihazda da FeroJet'e giriş yapılmış olmalı |
| `app.ring()` | Yeni sipariş sesini çalar |

Trendyol siparişleri, fiş düzeni ve FeroFinans bu kapıda yoktur. Onları kullanacak bir özellik için `cekirdek-ozellikler.html` içindeki `featureApi`'ye kapı eklemek gerekir.
