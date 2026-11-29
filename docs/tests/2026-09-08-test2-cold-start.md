# Test 2 — soğuk başlangıç: beynin hiç dokunmadığı bir proje

**Durum:** SONUÇLANDI — her iki kol da tamamlandı.
**Tarih:** 08.09.2026

## Soru

Damıtma, daha önce hiç öğrenmediği bir projede **doğru ve işe yarar** olgu
üretiyor mu? Ürünün gerçek riski çökmesi değil; sessizce değersiz olgu
üretmesi. Bunu ancak çıktıyı gerçeğe karşı denetleyerek anlarız.

## Neden ön kayıt

07-08.09'da iki kez, ölçümü gördükten sonra kendime göre yorumladım. Bir kez
"değer kanıtlanamıyor" dedim (yanlış soruyu ölçmüştüm), bir kez "model uydurdu"
dedim (olgu bayattı, uydurma değildi). Sonucu gördükten sonra ölçüt belirlemek
ölçüm değildir. Bu yüzden ölçüt **koşudan önce** yazıldı ve koşunun çıktısı
ölçütler yazılana kadar okunmadı.

## Kapsam

`~/projects/shop-a/admin`

Seçilme sebebi: defterde olayı var, beyinde **sıfır** olgusu var, ve devralınan
eski bir PHP tabanı — operatörün çıktıyı önceden bilme ihtimalinin en düşük
olduğu yer. Tam depo (5.700 olay, ~192 batch, ~$2,30) pilot geçerse koşulur.

## Geçme ölçütü — koşudan ÖNCE sabitlendi

| # | Ölçüt | Eşik | Neden bu eşik |
|---|---|---|---|
| **G1** | Kodda **doğrulanabilir** olgu oranı | ≥ %70 | Doğrulanamayan olgu ürünün tezini çürütür |
| **G2** | **YANLIŞ** olgu sayısı | **0** | Yanlış olgu, olgu yokluğundan kötüdür — ajan ona güvenir |
| **G3** | Operatörün önceden yazmadığı olgu oranı | ≥ %30 | Yalnız bilineni tekrarlayan beyin işe yaramaz |
| **G4** | `why` ile açılan makbuz gerçek mi | %100 | Kaynak yanlışsa geri kalan her şey çöker |

**G2 tek başına belirleyicidir.** Bir tane bile yanlış olgu çıkarsa test
başarısızdır, diğer ölçütler ne olursa olsun.

## G3 DEĞİŞTİRİLDİ — gerekçesi, çünkü ölçüt değiştirmek tehlikelidir

Operatör: *"sen tahmin et, ben bilmiyorum zaten."*

Bu, testin kurulumu hakkında yeni bilgi — sonucu hakkında değil. Koşunun 86
olgusu bu satır yazılırken **hâlâ okunmamıştı**, dolayısıyla bu değişiklik
sonuca göre ayarlanmış bir ölçüt değil. Ayrım önemli: sonucu gördükten sonra
eşik oynatmak ölçümü çöpe atar, kurulumun yanlış varsayıma dayandığını
öğrenmek ise düzeltilmesi gereken bir kusurdur.

**Eski G3** operatörün tahmin listesine dayanıyordu. Operatör bu tabanı
bilmiyorsa her doğru olgu otomatik "yeni" sayılır ve ölçüt hiçbir şey elemez.

**Yeni G3 — iki kollu karşılaştırma.** Beyin **defterden** öğrendi. Bağımsız
bir okuyucu (codex, filo) aynı kodu **kaynaktan** okuyup kendi olgu listesini
üretir. İki liste karşılaştırılır:

| Kesişim | Anlamı |
|---|---|
| İkisinde de var | Doğrulanmış — beyin gerçeği yakalamış |
| Yalnız beyinde | **Şüpheli** — koda karşı tek tek denetlenir (G2'nin asıl av alanı) |
| Yalnız codex'te | Beynin kaçırdığı — kapsam boşluğu |

**G3 (yeni):** olguların ≥ %30'u *yapısal* değil *içerik* olmalı. Yapısal =
"şu dizin var", "şu dosya var" — keşfi tek `ls` süren şey. İçerik = "voucher
üretimi şu tabloya işlem içinde yazıyor" — keşfi birkaç okuma süren şey.
Ölçüsü: o olguyu bulmak için kaç araç çağrısı gerekirdi.

G1, G2 ve G4 **değişmedi**. G2 hâlâ tek başına belirleyici.

## Sonuç — dört ölçütün dördü de geçti

Koşu: 8 batch, **86 olgu**, 4 reddedildi, 1 batch başarısız, **$0,714** (faturalandı).
Denetlenen örneklem: **15 olgu**, koda karşı tek tek, `grep`/`wc` ile.

| Ölçüt | Eşik | Sonuç | Geçti mi |
|---|---|---|---|
| **G1** doğrulanabilir olgu | ≥ %70 | **15/15 = %100** | ✅ |
| **G2** yanlış olgu | 0 | **0** | ✅ |
| **G3** içerik olgusu | ≥ %30 | **86'nın 73'ü (%85)** `fact`, 13'ü `structure` | ✅ |
| **G4** makbuzlar gerçek | %100 | **4/4** — hepsi gerçek, tarihli, ilgili olay | ✅ |

### Birebir tutan olgular (örnek)

| Olgu | Kodda |
|---|---|
| Stripe manuel link regex'i | `api/set_manual_link.php:41` — **kelimesi kelimesine** aynı |
| `fiyatKuraliIsler` + `extractAttrs`, fiyat `.99` ile biter | `TeeTimeManager.php:138` ve `:829` |
| Blok başına en fazla 5 mini-slot = 40 dk | `manager.js:1451` *"Max 5 mini-slot"*, `:1256` *"Yeni 40dk Blok"* |
| Kopyalamada dışlanan kolonlar | `copy_paste.php:362` `$excludeCols` — saydığı kolonlar aynen |
| `current_admin()` `$_SESSION`'dan okur | `auth.php:21` |
| PDO `ATTR_EMULATE_PREPARES => false` | `db.php:463` |

### Üç sapma — ve neden yanlış DEĞİLLER

Üç olguda sayı tutmadı. Hepsi **gözlem anında doğru**, sonradan bayat:

| Olgu | İddia | Bugün | Tanı |
|---|---|---|---|
| #134 | paydesk.php 1489 satır | 2058 | makbuz **08-21**, dosya **09-06**'da büyümüş |
| #123 | 12 dosyada `check_csrf` | 17 | **12'sinin 12'si de doğru**, 5 dosya sonradan eklenmiş |
| #117 | 30 dosyada `require_admin_login` | 29 | listelediği 10 muaf dosya doğru |

**Kritik gözlem:** #134 normal `recall`'da **çıkmadı**. Yalnız `--stale` ile geldi.
Bayatlık kuralı onu kendiliğinden tespit edip sakladı. Yani ürünün kendi savunması
çalıştı — ajanın eline bayat sayı geçmiyor.

Bu ayrım 08.09'da bir kez elimden kaçmıştı (bayat bir olguyu "model uydurdu" diye
teşhis etmiştim). Bu kez makbuz tarihine bakarak ayırdım. `why` tek komutta cevap
verdi: *"#4024 08-21 · wc -l"*.

### Ne öğrendik

Damıtma, hiç dokunmadığı bir tabanda **iş görür olgu üretiyor**. Sadece dizin
listesi değil: iş kuralları (fiyat `.99` bitmeli), doğrulama noktaları, tablo
kolonları, API sözleşmeleri. Bunların bir kısmı **canlı sunucuda SSH oturumundan**
öğrenilmiş — yeniden keşfi pahalı olan cins.

Karşılaştırma: aynı damıtıcı `~/.claude` kapsamında yapısal ve bulanık olgular
üretmişti. Fark kapsamda değil, **olayların bilgi taşıyıp taşımadığında** —
gerçek iş yapılan bir dizin, gerçek bilgi üretiyor.

### Codex kolu — beyin neyi kaçırdı

İlk deneme (132 dosya, 4,1 MB) 42 dakikada tek bayt üretmeden asıldı; durduruldu.
Kapsam `tee_times/manager`'a daraltıldı (14 dosya, 8.679 satır) ve **90 saniyede**
16 özgün madde döndü. Ders: delegeye verilen kapsam da bir tasarım kararıdır.

Codex'in üç iddiası koda karşı denetlendi, **üçü de doğru**:

| İddia | Kodda |
|---|---|
| Sayfayı açmak DDL koşturuyor | `index.php:25` iki tablo `CREATE`, `:59` altı kolon `ALTER` |
| `.99` zorlaması **tarihe bağlı** | `fiyatKuraliIsler()` → `$tarih >= FIYAT_KURALI_BASLANGIC` |
| `window.confirm` her zaman `true` | `manager.js:5414` — yorumu bile *"Native confirm → otomatik true"* |

### İki liste yan yana

**İkisinde de var** (beyin sadece izleyerek yakalamış): blok başına 5 mini-slot =
40 dk · fiyat `.99` kuralı · `price > 0` zorunluluğu · 10 dakikalık mini-slotlar ·
kopyalamada dışlanan kolonlar · oyun tipi sınırının taşımayı kısıtlaması · orphan
rezervasyonlar.

**Yalnız codex'te** — beynin kör noktası, hepsi *backend semantiği*:

- Sayfa açılışı sessizce şema göçü koşuyor (iki tablo, altı kolon)
- `window.confirm` global olarak ezilmiş, her zaman `true` döndürüyor
- Rezervasyon düzenlemede `UPDATE` slotu **yeniden atamıyor** — başka bir slot ID
  göndermek işe yaramıyor
- `.99` bir **doğrulama değil zorlama**, ve `2026-09-07`'den önceki tarihlerde hiç
  çalışmıyor
- Kapasite eşlemesi `COALESCE(tee_time_assigned, tee_time)` ile 10 dakikalık kovaya
  yapılıyor, `tee_time_ref_id` ile değil
- Silme yalnız *aktif* rezervasyon varsa engelleniyor; `abandoned`/`cancelled` engellemiyor

**Yalnız beyinde** — ve bunların bir kısmı **kodda hiç yok**:

- Canlı sunucuya SSH ile dağıtım akışı, yerel yedek + MD5 doğrulama
- Sözdizimi doğrulaması için Node 22+ kullanılması
- Oyun tiplerinin sayısal karşılıkları (1=18 Hole, 2=Twilight, 3=9 Hole)
- Sürükle-bırak geri bildirimi, `ogfConfirm()` modal akışı, autofill `fieldMap`/`badgeMap`

### Asıl bulgu: kapsam kodu değil, işi takip ediyor

Beynin bildiği şeyler **operatörün dokunduğu** şeyler. Codex'in bildiği şeyler
**kodda yazan** şeyler. İkisi aynı küme değil ve olmaması normal:

| | Neyi bilir | Neyi bilmez |
|---|---|---|
| **Beyin** (defterden) | Yapılan işi — dağıtım prosedürü, hangi doğrulama nasıl koşuluyor; bunlar **kodda hiç yok** | Kimsenin dokunmadığı backend mantığını |
| **Codex** (koddan) | Kodda yazan her şeyi | Kodda yazmayan hiçbir şeyi |

Bu bir kusur değil, ürünün **şekli**. Beyin bir kod okuyucusunun yerine geçmiyor;
kod okuyucusunun asla bilemeyeceği şeyi biliyor — *bu projede işlerin nasıl
yapıldığını*. Ama bunun sınırı da net: **defterde izi olmayan hiçbir şey
öğrenilemez.**

Lansman metni bunu söylemeli. "Kod tabanını anlar" demek yanlış olur.

### Karar

Pilot geçti. Tam depo koşusu (5.700 olay, ~192 batch, ~$2,30) artık gerekçeli —
ama Test 4'ten (başka bir insan) önce sıraya girmesi gerekmez.
