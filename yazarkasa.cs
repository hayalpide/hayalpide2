using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

// FeroPos yazarkasa modulu. FeroPos ile Beko X30TR / 300TR arasinda calisir.
// FeroPos tarafindan acilir ve kapatilir. Token'in resmi IntegrationHub.dll dosyasini kullanir.
// Yalnizca bu bilgisayardan (127.0.0.1) gelen ve FeroPos basligi tasiyan istekleri kabul eder.
// 32 bit derlenmelidir (hazirla.js bunu yapar).
public static class FeroPosYazarkasa
{
    const int Port = 47811;
    static readonly object Kilit = new object();
    static readonly object CihazKilidi = new object();   // Cihaza ayni anda tek soru veya sepet gider
    static readonly Dictionary<string, string> Durumlar = new Dictionary<string, string>();   // sepet no -> durum
    static readonly Dictionary<string, string> Veriler = new Dictionary<string, string>();    // sepet no -> cihazin yaniti
    static string kayitDosyasi;
    static object hub;
    static Type hubTipi;
    static Delegate durumBildirimi, veriBildirimi;   // Cop toplayici silmesin diye saklanir
    static volatile bool bagli;
    static volatile bool bilgiOkunuyor;
    static int basarisizOkuma, kapaniyor;
    static string maliNo = "", bilgi = "", hata = "";
    static string sonGonderilen = "";

    static void Yaz(string metin)
    {
        Console.WriteLine(DateTime.Now.ToString("HH:mm:ss") + "  " + metin);
    }

    // Program kapanip acilsa bile hangi sepetin gonderildigi unutulmaz
    static void Kaydet(string id, string durum, string veri)
    {
        lock (Kilit)
        {
            Durumlar[id] = durum;
            Veriler[id] = veri;
            string tekSatir = (veri ?? "").Replace("\r", " ").Replace("\n", " ").Replace("\t", " ");
            File.AppendAllText(kayitDosyasi, DateTime.Now.ToString("s") + "\t" + id + "\t" + durum + "\t" + tekSatir + "\r\n", new UTF8Encoding(false));
        }
    }

    static void KayitlariOku()
    {
        if (!File.Exists(kayitDosyasi)) return;
        foreach (string satir in File.ReadAllLines(kayitDosyasi, Encoding.UTF8))
        {
            string[] p = satir.Split('\t');
            if (p.Length < 4) continue;
            Durumlar[p[1]] = p[2] == "bekliyor" ? "belirsiz" : p[2];
            Veriler[p[1]] = p[3];
        }
    }

    public static void CihazDurumu(bool baglandi, string id)
    {
        bagli = baglandi;
        if (baglandi) maliNo = id ?? "";
        bilgi = "";
        Yaz(baglandi ? "Yazarkasa baglandi: " + maliNo : "Yazarkasa baglantisi kesildi");
        basarisizOkuma = 0;
        if (baglandi) BilgiOku();
    }

    // Token kutuphanesi cihaz yanit vermezse 5 saniye bekleyip ESKI bilgiyi dondurur. Bu yuzden sure olculur:
    // yalnizca suresi icinde gelen yanit, cihazla iki yonlu konusulabildigini gosterir.
    static bool CihazYanitVeriyor()
    {
        lock (CihazKilidi)
        {
            if (!bagli) return false;
            Stopwatch sure = Stopwatch.StartNew();
            string s = (string)hubTipi.GetMethod("getFiscalInfo", Type.EmptyTypes).Invoke(hub, null);
            if (sure.ElapsedMilliseconds < 4900 && bagli && !string.IsNullOrEmpty(s) && s.TrimStart().StartsWith("{"))
            {
                if (bilgi == "") Yaz("KDV kisimlari okundu, cihaz hazir");
                bilgi = s;
                hata = "";
                basarisizOkuma = 0;
                return true;
            }
            bilgi = "";
            Yaz("Cihaz soruya yanit vermedi");
            return false;
        }
    }

    // Oturum bozulduysa en temiz yol: cihaza haber verip kapanmak. FeroPos modulu hemen yeniden acar.
    static void Yenile()
    {
        Yaz("Cihazla baglanti yenileniyor");
        Thread t = new Thread(delegate() { Thread.Sleep(500); Kapan(4); });
        t.IsBackground = true;
        t.Start();
    }

    static void Kapan(int kod)
    {
        if (Interlocked.Exchange(ref kapaniyor, 1) == 1) return;
        // Token kutuphanesi kapanirken takilirsa beklenmez
        Thread bekci = new Thread(delegate() { Thread.Sleep(7000); Process.GetCurrentProcess().Kill(); });
        bekci.IsBackground = true;
        bekci.Start();
        Thread t = new Thread(delegate()
        {
            try
            {
                MethodInfo m = hubTipi == null ? null : hubTipi.GetMethod("deleteCommunication", Type.EmptyTypes);
                if (hub != null && m != null) m.Invoke(hub, null);   // Cihaza "baglanti kesildi" bildirir
            }
            catch (Exception ex) { Yaz("Baglanti kapatilirken: " + Kok(ex).Message); }
        });
        t.IsBackground = true;
        t.Start();
        t.Join(4000);
        Environment.Exit(kod);
    }

    static bool SatisSuruyor()
    {
        lock (Kilit) { return sonGonderilen != "" && Oku(Durumlar, sonGonderilen) == "bekliyor" && (DateTime.Now - sonZaman).TotalMinutes < 5; }
    }

    static string Yokla()
    {
        if (SatisSuruyor()) return "{\"mesgul\":true,\"tamam\":false}";
        bool tamam = CihazYanitVeriyor() || CihazYanitVeriyor();   // Geciken yanit ikinci sorusta hemen gelir
        if (!tamam && bagli) Yenile();
        return "{\"mesgul\":false,\"tamam\":" + (tamam ? "true" : "false") + "}";
    }

    // Token kurali: baglanti kurulunca KDV kisimlari okunmadan satis gonderilmez
    static void BilgiOku()
    {
        lock (Kilit)
        {
            if (bilgiOkunuyor) return;
            bilgiOkunuyor = true;
        }
        Thread t = new Thread(delegate()
        {
            try
            {
                if (!CihazYanitVeriyor() && bagli && Interlocked.Increment(ref basarisizOkuma) >= 3) Yenile();
            }
            catch (Exception ex) { hata = "KDV kisimlari okunamadi: " + Kok(ex).Message; Yaz(hata); }
            finally { bilgiOkunuyor = false; }
        });
        t.IsBackground = true;
        t.Start();
    }

    public static void VeriGeldi(int tip, string deger)
    {
        try
        {
            string v = deger ?? "";
            if (tip == 3)
            {
                Match m = Regex.Match(v, "\"basketID\"\\s*:\\s*\"([^\"]+)\"", RegexOptions.IgnoreCase);
                string id = m.Success ? m.Groups[1].Value.ToLowerInvariant() : sonGonderilen;
                string duz = Regex.Replace(v, "\\[[^\\[\\]]*\\]", "[]");   // Odeme satirlarindaki "status" karismasin
                Match st = Regex.Match(duz, "\"status\"\\s*:\\s*\"?(-?\\d+)");
                bool tamam = st.Success && st.Groups[1].Value == "0";
                if (id == "") return;
                Kaydet(id, tamam ? "tamam" : st.Success ? "basarisiz" : "belirsiz", v);
                Yaz(tamam ? "Fis kesildi" : "Cihaz satisi tamamlamadi");
            }
            else if (tip == 9)
            {
                string id = sonGonderilen;
                if (id != "" && Oku(Durumlar, id) == "bekliyor") Kaydet(id, "ekran-kapali", "");
                Yaz("Cihazda TokenX Connect (Kablolu) ekrani acik degil");
            }
        }
        catch (Exception ex) { Yaz("Yanit islenemedi: " + ex.Message); }
    }

    static string Oku(Dictionary<string, string> d, string id)
    {
        lock (Kilit) { string v; return d.TryGetValue(id, out v) ? v : ""; }
    }

    static Exception Kok(Exception ex) { while (ex.InnerException != null) ex = ex.InnerException; return ex; }

    static string Json(string s)
    {
        StringBuilder b = new StringBuilder("\"");
        foreach (char c in s ?? "")
        {
            if (c == '"' || c == '\\') b.Append('\\').Append(c);
            else if (c < ' ') b.Append("\\u").Append(((int)c).ToString("x4"));
            else b.Append(c);
        }
        return b.Append('"').ToString();
    }

    static bool Hazir() { return bagli && bilgi != ""; }

    static string SepetGonder(string govde)
    {
        Match m = Regex.Match(govde, "\"basketID\"\\s*:\\s*\"([0-9a-fA-F-]{36})\"");
        if (!m.Success) return "{\"sonuc\":\"gecersiz\"}";
        string id = m.Groups[1].Value.ToLowerInvariant();
        if (Oku(Durumlar, id) == "" && bagli && !SatisSuruyor() && !CihazYanitVeriyor() && !CihazYanitVeriyor())
        {
            if (bagli) Yenile();
            return "{\"sonuc\":\"bagli-degil\"}";   // Bozuk oturuma sepet gonderilirse kaybolur, o yuzden hic gonderilmedi
        }
        lock (Kilit)
        {
            if (Durumlar.ContainsKey(id)) return "{\"sonuc\":\"tekrar\"}";              // Ayni sepet iki kez gonderilmez
            // Token kutuphanesi, cihaz yokken gelen sepeti siraya alip sonra keser. Bu yuzden cihaz hazir degilse hic gonderilmez.
            if (!Hazir()) return "{\"sonuc\":\"bagli-degil\"}";
            if (SatisSuruyor()) return "{\"sonuc\":\"mesgul\"}";
            sonGonderilen = id;
            sonZaman = DateTime.Now;
            Kaydet(id, "bekliyor", "");
        }
        Yaz("Sepet cihaza gonderiliyor");
        try
        {
            int r;
            lock (CihazKilidi) { r = (int)hubTipi.GetMethod("sendBasket", new Type[] { typeof(string) }).Invoke(hub, new object[] { govde }); }
            if (r == 1) return "{\"sonuc\":\"gonderildi\"}";
            Yaz("Cihaz sepeti hemen almadi. Baglanti gelince kesebilir, cihazi kontrol edin.");
        }
        catch (Exception ex) { hata = "Sepet gonderilemedi: " + Kok(ex).Message; Yaz(hata); }
        if (Oku(Durumlar, id) == "bekliyor") Kaydet(id, "belirsiz", "");
        return "{\"sonuc\":\"belirsiz\"}";
    }
    static DateTime sonZaman = DateTime.MinValue;

    static string Yanitla(string yontem, string yol, string govde)
    {
        if (yontem == "GET" && yol == "/durum")
            return "{\"ok\":true,\"surum\":\"1.1\",\"bagli\":" + (bagli ? "true" : "false") + ",\"hazir\":" + (Hazir() ? "true" : "false") +
                ",\"maliNo\":" + Json(maliNo) + ",\"hata\":" + Json(hata) + ",\"bilgi\":" + (bilgi == "" ? "null" : bilgi) + "}";
        if (yontem == "GET" && yol.StartsWith("/sonuc?id=", StringComparison.Ordinal))
        {
            string id = Uri.UnescapeDataString(yol.Substring(10)).ToLowerInvariant();
            string d = Oku(Durumlar, id);
            string v = Oku(Veriler, id).Trim();
            return "{\"durum\":" + Json(d == "" ? "yok" : d) + ",\"veri\":" + (v.StartsWith("{") ? v : "null") + "}";
        }
        if (yontem == "POST" && yol == "/sepet") return SepetGonder(govde);
        if (yontem == "POST" && yol == "/yokla") return Yokla();
        if (yontem == "POST" && yol == "/kapat")
        {
            Thread t = new Thread(delegate() { Thread.Sleep(200); Kapan(0); });
            t.IsBackground = true;
            t.Start();
            return "{\"tamam\":true}";
        }
        return null;
    }

    static void Istek(object o)
    {
        using (TcpClient c = (TcpClient)o)
        {
            try
            {
                c.ReceiveTimeout = 10000;
                NetworkStream s = c.GetStream();
                MemoryStream ham = new MemoryStream();
                byte[] tampon = new byte[8192];
                int bas = -1, uzunluk = 0;
                string ust = "";
                while (true)
                {
                    int n = s.Read(tampon, 0, tampon.Length);
                    if (n <= 0) break;
                    ham.Write(tampon, 0, n);
                    if (ham.Length > 2000000) return;
                    if (bas < 0)
                    {
                        ust = Encoding.ASCII.GetString(ham.ToArray());
                        int k = ust.IndexOf("\r\n\r\n", StringComparison.Ordinal);
                        if (k < 0) continue;
                        bas = k + 4;
                        ust = ust.Substring(0, k + 2);
                        Match u = Regex.Match(ust, "\r\ncontent-length:\\s*(\\d+)", RegexOptions.IgnoreCase);
                        uzunluk = u.Success ? int.Parse(u.Groups[1].Value) : 0;
                    }
                    if (ham.Length >= bas + uzunluk) break;
                }
                if (bas < 0) return;
                string[] ilk = ust.Substring(0, ust.IndexOf("\r\n", StringComparison.Ordinal)).Split(' ');
                string govde = Encoding.UTF8.GetString(ham.ToArray(), bas, uzunluk);
                // Tarayicidaki bir web sitesi bu basligi gonderemez, boylece disaridan fis kestirilemez
                bool izinli = ilk.Length >= 2 && Regex.IsMatch(ust, "\r\nx-feropos:\\s*1\r\n", RegexOptions.IgnoreCase) && Regex.IsMatch(ust, "\r\nhost:\\s*127\\.0\\.0\\.1:" + Port + "\r\n", RegexOptions.IgnoreCase);
                string yanit = izinli ? Yanitla(ilk[0], ilk[1], govde) : null;
                byte[] b = Encoding.UTF8.GetBytes(yanit ?? "{}");
                byte[] h = Encoding.ASCII.GetBytes("HTTP/1.1 " + (yanit != null ? "200 OK" : izinli ? "404 Not Found" : "403 Forbidden") + "\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: " + b.Length + "\r\nConnection: close\r\n\r\n");
                s.Write(h, 0, h.Length);
                s.Write(b, 0, b.Length);
                s.Flush();
            }
            catch (IOException) { }
            catch (Exception ex) { Yaz("Istek hatasi: " + ex.Message); }
        }
    }

    static void KutuphaneyiYukle(string klasor)
    {
        Assembly a = Assembly.LoadFrom(Path.Combine(klasor, "IntegrationHub.dll"));
        hubTipi = a.GetType("IntegrationHub.POSCommunication", true);
        // Beklenen islevler yoksa burada anlasilir
        foreach (string ad in new string[] { "getInstance", "getFiscalInfo", "sendBasket", "setDeviceStateCallback", "setSerialInCallback" })
            if (hubTipi.GetMethod(ad) == null) throw new Exception("Token kutuphanesinde " + ad + " bulunamadi");
        durumBildirimi = Delegate.CreateDelegate(hubTipi.GetMethod("setDeviceStateCallback").GetParameters()[0].ParameterType, typeof(FeroPosYazarkasa).GetMethod("CihazDurumu"));
        veriBildirimi = Delegate.CreateDelegate(hubTipi.GetMethod("setSerialInCallback").GetParameters()[0].ParameterType, typeof(FeroPosYazarkasa).GetMethod("VeriGeldi"));
        Yaz("Token kutuphanesi " + a.GetName().Version + " yuklendi");
    }

    static void KutuphaneyiBaslat()
    {
        hub = hubTipi.GetMethod("getInstance", new Type[] { typeof(string) }).Invoke(null, new object[] { "FeroPos" });
        hubTipi.GetMethod("setSerialInCallback").Invoke(hub, new object[] { veriBildirimi });
        hubTipi.GetMethod("setDeviceStateCallback").Invoke(hub, new object[] { durumBildirimi });
    }

    // FeroPos kapanirsa (cokse bile) bu modul de kapanir
    static void AnaProgramiIzle(int pid)
    {
        Thread t = new Thread(delegate()
        {
            try { Process.GetProcessById(pid).WaitForExit(); } catch { }
            Kapan(0);
        });
        t.IsBackground = true;
        t.Start();
    }

    static void Calistir(string klasor, string veriKlasoru)
    {
        kayitDosyasi = Path.Combine(veriKlasoru, "fis-kayitlari.txt");
        KayitlariOku();

        TcpListener dinleyici = new TcpListener(IPAddress.Loopback, Port);
        dinleyici.Start();   // Modul zaten aciksa burada durur, ikinci kopya cihaza baglanmaz
        KutuphaneyiYukle(klasor);

        Thread kur = new Thread(delegate()
        {
            try { KutuphaneyiBaslat(); Yaz("Yazarkasa bekleniyor"); }
            catch (Exception ex) { hata = "Token kutuphanesi baslatilamadi: " + Kok(ex).Message; Yaz(hata); }
        });
        kur.IsBackground = true;
        kur.Start();

        Timer yokla = new Timer(delegate(object x) { if (bagli && bilgi == "" && !SatisSuruyor()) BilgiOku(); }, null, 10000, 10000);
        while (true)
        {
            TcpClient c = dinleyici.AcceptTcpClient();
            ThreadPool.QueueUserWorkItem(Istek, c);
            GC.KeepAlive(yokla);
        }
    }

    // Derleme sirasinda cihaz olmadan yapilan sinama
    static int Dene(string klasor)
    {
        KutuphaneyiYukle(klasor);
        Yaz("DERLEME TAMAM");
        Thread t = new Thread(delegate()
        {
            try { KutuphaneyiBaslat(); Yaz("KUTUPHANE TAMAM"); }
            catch (Exception ex) { Yaz("KUTUPHANE HATASI: " + Kok(ex).Message); }
        });
        t.IsBackground = true;
        t.Start();
        t.Join(20000);
        Kapan(0);
        return 0;
    }

    public static int Main(string[] args)
    {
        try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }
        string klasor = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
        string veri = klasor;
        bool dene = false;
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--dene") dene = true;
            else if (args[i] == "--veri" && i + 1 < args.Length) veri = args[++i];
            else if (args[i] == "--ana" && i + 1 < args.Length) AnaProgramiIzle(int.Parse(args[++i]));
        }
        try
        {
            Directory.CreateDirectory(veri);
            Environment.CurrentDirectory = veri;   // Token kutuphanesi kayitlarini buraya yazar
            if (dene) return Dene(klasor);
            Calistir(klasor, veri);
            return 0;
        }
        catch (SocketException) { Yaz("Yazarkasa modulu zaten calisiyor"); return 3; }
        catch (Exception ex) { Yaz("HATA: " + Kok(ex).Message); return 1; }
    }
}
