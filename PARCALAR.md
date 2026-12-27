# FeroPos parçaları

Program tek dev dosya olarak düzenlenmez. Her özellik `parcalar` klasöründe kendi dosyasındadır. GitHub bu dosyaları birleştirip `index.html`'i kendisi kurar.

- **`parca-`** ile başlayanlar özelliklerdir. İstediğinizi silebilirsiniz.
- **`cekirdek-`** ile başlayanlar programın kendisidir: sipariş ekranı, fiş, ayarlar. Bunlar silinmez, değiştirilebilir.

## Kullanım

- **Silmek:** `parcalar` klasöründe dosyayı açın, sağ üstteki **⋯** → **Delete file** → **Commit changes**. Bir iki dakika içinde özellik programdan kalkar: sayfası, düğmeleri, ayarı.
- **Geri getirmek:** Dosyayı yeniden yükleyin. Eski ayarları ve kayıtlarıyla döner, silerken hiçbir kayıt silinmez.
- **Değiştirmek:** Yeni dosyayı aynı adla yükleyin. `index.html`'in yanına yüklemeniz yeter, yerine kendisi taşınır. Adın sonuna `(1)` eklenmesi sorun olmaz.
- **Yeni özellik eklemek:** `ozellik-` dosyası yükleyin (`OZELLIK-REHBERI.md`).
- **`index.html`'i artık elle yüklemeyin.** GitHub kurar, sürümün son hanesini kendisi artırır.
- **Hata olursa** hiçbir şey yayınlanmaz, programlar eskisiyle çalışır. Hangi dosyada, hangi satırda olduğu Actions sayfasında yazar, GitHub e-posta da gönderir.

## Silinebilen özellikler

| Dosya | İçindekiler | Silinince |
|---|---|---|
| `parca-raporlar.html` | Raporlar ekranı. | Ekranı ve düğmeleri kalkar. |
| `parca-gecmis.html` | Geçmiş Siparişler ekranı. | Ekranı ve düğmeleri kalkar. |
| `parca-hakedis.html` | Siparişe özel hakediş. | Ekranı ve düğmeleri kalkar. |
| `parca-odemeler.html` | Trendyol ödemeleri: ne kadar, ne zaman. | Ekranı ve düğmeleri kalkar. |
| `parca-yorumlar.html` | Yorumlara cevap ve hazır cevaplar. | Yorumlar okunur, cevap yazılmaz. |
| `parca-trendyol-takibi.html` | Trendyol Takibi: yorumlar, puan, bölge, menü değişiklikleri. | Yorumlar, hakediş ve ödemeler bu sayfanın içinde açıldığı için onlar da görünmez olur. |
| `parca-yapay-zeka.html` | Yapay zekâya sor. | Ekranı ve düğmeleri kalkar. |
| `parca-yazarkasa.html` | Yazarkasa bağlantısı ve ayarları. | Yazarkasa fişi kesilmez. |
| `parca-sesler.html` | Bildirim sesleri ve Sesler ayarı. | Yeni sipariş sesi de çalmaz. |
| `parca-kupon.html` | Hızlı kupon, ikram ayarı, basılan kuponlar. | Kupon fişi basılmaz. |
| `parca-ferofinans.html` | FeroFinans: kasa, borç, alacak, gider. Kendi sayfası ve FeroPos'a bağlantısı. | Ekranı ve düğmeleri kalkar. |
| `parca-ferojet.html` | FeroJet'in programdaki yeri: ekranı, siparişlerin aktarılması, kurye seçme. | Bütün FeroJet kalkar. |
| `parca-ferojet-rapor.html` | FeroJet: günlük rapor ve gün sonu. | Gün sonu alınamaz. |
| `parca-ferojet-musteriler.html` | FeroJet: müşteri rehberi. | Rehber sayfası kalkar, müşteri yeni siparişte yine tanınır. |
| `parca-google-hesabi.html` | Google ile giriş ve yedek. | Yedek alınmaz. |
| `parca-telefon.html` | Telefon uygulaması: alt menü, karekod, aktarma, Cloudflare aracısı. | Telefonda program açılmaz, bilgisayar etkilenmez. |

## Programın kendisi

| Dosya | İçindekiler |
|---|---|
| `cekirdek-iskelet.html` | Bütün parçaların programdaki yeri. Yeni bölüm eklenirse buraya da yazılır. |
| `cekirdek-temel.html` | Ortak ayarlar ve durum, sayfalar arası geçiş, üst çubuk, onay penceresi, kısa bildirimler. |
| `cekirdek-gorunum.html` | Programın görünümü: açık ve koyu renkler, iPhone tarzı düğmeler, anahtarlar, pencereler ve hareketler. Renk değiştirmek için yalnızca bu dosya yeter. |
| `cekirdek-ortak.html` | Birden çok özelliğin kullandığı araçlar: karekod, harita, hesaplar, yapay zekâ ve bulut bağlantısı. |
| `cekirdek-veri.html` | Trendyol'dan okunan geçmiş, hakediş, ödeme ve yorum kayıtları. Ekranı yoktur. |
| `cekirdek-anasayfa.html` | Ana sayfadaki kutular ve bugünün özeti. |
| `cekirdek-siparis-motoru.html` | Trendyol bağlantısı, siparişlerin okunması, otomatik onay, otomatik fiş, iptal, sipariş numarası. |
| `cekirdek-siparis-ekrani.html` | Online Sipariş ekranı: sütunlar, kartlar, hızlı ayarlar, iptal ve müşteriyi arama pencereleri. |
| `cekirdek-siparis-detay.html` | Tek siparişin detayı ve müşterinin geçmişi. |
| `cekirdek-restoranlar.html` | Restoran bağlama, aç ve kapat, restoran kapandı uyarısı. |
| `cekirdek-fis.html` | Sipariş ve mutfak fişinin tasarımı, fiş ayarları, fiş önizleme. |
| `cekirdek-yazdirma.html` | Yazıcı ayarları ve yazdırma. |
| `cekirdek-ozellikler.html` | GitHub'dan kendiliğinden gelen ozellik- dosyaları. |
| `cekirdek-ayarlar.html` | Ayarlar sayfasının çerçevesi ve Arayüz ayarları. |
| `cekirdek-guncelleme.html` | Güncelleme ve eski sürüme dönüş. |
| `cekirdek-dugmeler.html` | Düğmelerin ve kutuların neyi çalıştırdığı. |
| `cekirdek-baslatma.html` | Program açılırken yapılanlar. |
| `cekirdek-ferojet-gorunum.html` | FeroJet: görünüm ve sayfalar. |
| `cekirdek-ferojet-temel.html` | FeroJet: kurulum, adres, sesler, veri dinleme, gezinme, düğmeler, FeroPos köprüsü. |
| `cekirdek-ferojet-hesap.html` | FeroJet: giriş, işletme ve kurye hesapları. |
| `cekirdek-ferojet-siparis.html` | FeroJet: yeni sipariş, sipariş kartı, canlı pano, geçmiş. |
| `cekirdek-ferojet-kuryeler.html` | FeroJet: kurye yönetimi ve kurye ekranları. |
| `cekirdek-ferojet-menu.html` | FeroJet: menü yönetimi. |
| `cekirdek-ferojet-ayarlar.html` | FeroJet: ayarlar. |
| `cekirdek-ferojet-fis.html` | FeroJet: fişler ve yazdırma. |
| `cekirdek-yedek.html` | Silinen özelliğin yerine geçen küçük kodlar ve gizlenecek düğmeler. |

## Yapay zekâya düzenletirken

Bu rehberi ve yalnızca ilgili dosyayı verin. Kurallar:

1. Dosya bölümlerden oluşur: `<!-- BÖLÜM stil -->` görünüm, `ekran` sayfa, `kod` işleyiş. Bölüm başlıkları silinmez, adları değişmez.
2. Yeni bölüm açılırsa yeri `cekirdek-iskelet.html` içine `%%dosya/bolum%%` diye yazılır (`parca-` ve `cekirdek-` yazılmaz). En kolayı var olan bölüme eklemektir.
3. FeroPos kodunun hepsi (`ferojet-` ile başlayanlar ve FeroFinans sayfası dışında) tek betikte birleşir. Bir dosyadaki işlev diğerlerinden çağrılabilir; aynı ad iki dosyada tanımlanamaz.
4. Bir `parca-` dosyasındaki işlev veya değişken başka dosyadan kullanılacaksa karşılığı `cekirdek-yedek.html` içindeki `ozellik-adi-kod` bölümüne de yazılır. Özellik silinince onun yerine bu kısa hâli çalışır. Karşılık `function` ile yazılır ve hiçbir şey kaydetmez. Gizlenecek düğmeler aynı dosyadaki `ozellik-adi` bölümündedir. Birden çok özelliğin gerçekten kullandığı kod `cekirdek-ortak.html` veya `cekirdek-veri.html` içine konur.
5. Başka dosyalarda kullanılan işlevin adı veya kutunun `id` değeri değişecekse onu kullanan dosyalar da birlikte yüklenir.
6. `ferojet-` dosyaları (`parca-ferojet.html` hariç) ayrı bir sayfadır. FeroPos'a yalnızca `cekirdek-ferojet-temel.html` içindeki köprüden bağlanır. Değişince kuryelerin açtığı `ferojet.html` de yenilenir.
7. Kayıt adları (`persistKey`, `lsSet`, Firebase yolları) değiştirilmez; ayarlar onlara bağlıdır.
8. Renk kodla yazılmaz; `var(--card)`, `var(--ink)`, `var(--soft)`, `var(--go)` gibi adlar kullanılır, yoksa koyu görünümde bozulur. Adların listesi `cekirdek-gorunum.html` başındadır.
9. Sürüm yazılmaz, `%%SURUM%%` ve `%%YEDEK%%` olduğu gibi kalır.
10. Teslimde dosyanın tamamı aynı adla verilir.

`birlestir.js` birleştiren ve denetleyen dosyadır, `parcalar/kayit.json` onun kaydıdır; ikisine dokunulmaz.
