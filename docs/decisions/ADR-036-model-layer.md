# ADR-036 · Model katmanı: üç güven katmanı (`ask` / `inspect` / `delegate`), çıkış sözleşmesi, fail-closed (17.12.2026)

> Durum: **kabul edildi (tasarım)**. Bu ADR kod eklemez; model katmanının her PR'ının uymak zorunda olduğu sözleşmeyi
> yazar. Tehditler ve kalan riskler: [`docs/threat-model.md`](../threat-model.md) → T-27.x. Diğer ADR'ler:
> [`docs/architecture.md`](../architecture.md).
>
> Her bölümde **[var]** bugün kodda olanı, **[F1]** ilk dilimde (yerel, yalnız istem) geleni, **[sonra]** sözü verilmiş ama
> yazılmamış olanı gösterir. Yazılmamış bir şey bu belgede "yapar" diye değil "yapacak" diye geçer (kural 0).

## Bağlam

Golden Gate bugüne kadar başkasının çalıştırdığı modeli **izledi** (kanca, kapı, defter). Model katmanı ilk kez Golden
Gate'in kendisinin bir modele istek göndermesi demektir: yeni bir veri çıkışı, yeni bir sır sınıfı (sağlayıcı anahtarı),
yeni bir harcama ve — araç kullanan bir alt ajan başlatılırsa — yeni bir yetki devri.

İlk tasarım tek bir slogan taşıyordu: "misafir beyin, ev sahibi eller". Bağımsız inceleme bunun iki ayrı güven sınırını
tek cümlede topladığını gösterdi: araçsız tek atış bir API çağrısı yalnız **veri** üretir; kendi araçlarıyla çalışan bir
CLI ise dosya, ağ ve kabuk erişimi olan **ikinci bir ajandır**. İkisine aynı söz verilemez.

Aynı inceleme beş zorunlu düzeltme istedi; bu ADR onları karara bağlar:

1. Mevcut çıkış (egress) kuralları kabuk/araç **girdisini** yargılar; Golden Gate'in kendi `fetch` çağrısını denetlemez.
   Model taşıyıcısına ayrı bir uç doğrulayıcı gerekir.
2. `thirdPartyEnv` bir **yasak listesidir**: bildiği sırları çıkarır, gerisini (`AWS_*`, `GITHUB_TOKEN`, müşteri DB
   değişkenleri) aynen geçirir. Model alt süreçleri için izin listesi gerekir.
3. Git worktree bir **sandbox değildir**.
4. İş durumu bir `state.json` + PID dosyasında tutulamaz (PID yeniden kullanılır, iki sahiplenme yarışır, durum ile defter
   atomik değildir).
5. İstem, cevap ve iş çıktısı şifresiz diskte kalamaz; uzak anahtar desteği şifrelemeden **önce** gelemez.

## Karar

### 1. Üç güven katmanı — her birinin sözü ayrı

| Katman | Misafir modelin yetkisi | Golden Gate'in sözü | Sözün **dışında** kalan | Durum |
|---|---|---|---|---|
| **`ask`** | Verilen istem + (sonra) seçilmiş, redakte bağlam paketi. Araç yok. | İzin listesinde olmayan sağlayıcıya istek gitmez. Uç doğrulayıcıdan geçmeyen adrese soket açılmaz. Kritik sır şekli taşıyan istek gönderilmez. Defterde istem ve cevap **metni yoktur**. Bütçe/defter/saat okunamıyorsa çağrı yoktur. | Ev sahibi modelin misafirin önerisini uygulaması: o, ev sahibinin kendi araç çağrısıdır ve kapıdan geçer. Sağlayıcının veriyi ne kadar sakladığı. | [F1] yalnız yerel sağlayıcı, yalnız istem |
| **`inspect`** | `read_file`, `grep`, `list` — proje kökü içinde, sır dosyaları hariç, en çok N adım (varsayılan 12). | Yazma, kabuk ve ağ aracı **tanımlı değildir** (araçlar Golden Gate sürecinde koşar; modele başka araç bildirilmez). Her okuma `decide()` ve bağlam süzgecinden geçer ve makbuzludur. | Okunan içeriğin sağlayıcıya gitmesi — çıkış izniyle sınırlıdır ama gider. | [sonra] F3 |
| **`delegate`** | Kullanıcının kendi CLI harness'i, kendi araçlarıyla. | Alt harness'e Golden Gate kapısı bağlı değilse **başlamaz** (`carrier_ungated`). Kapıyı atlatan bayraklar reddedilir. Ortam izin listesidir. Salt-okur yalnız **doğrulanmış** taşıyıcıda vaat edilir (bugün: yalnız codex `--sandbox read-only`). | **Kapı alarmdır, kafes değil.** `write` kipinde alt ajan kullanıcının tam yetkisiyle çalışır. Worktree yalıtım değildir (madde 8). | [sonra] F3 |

Bir özellik hangi katmanda olduğunu **adıyla** söyler; `ask`'ın sözü `delegate`'e, `delegate`'in yetkisi `ask`'a
taşınmaz. Pazarlama metni bu tablonun önüne geçemez: "her modeli her harness'ten çağır" ya da "her doları gör" yazılmaz
(maliyet `costBasis: provider | table | unknown` taşır; bilinmeyen sıfır diye toplanmaz).

### 2. Üç yeni değişmez kural (AGENTS.md "Asla ihlal edilmeyecekler" 10–12)

- **K10 — Kapı yolu model kodunu yüklemez.** `gate.ts`, `policy.ts`, `ledger.ts`, `hook.ts` (ve onların ince girişleri)
  `src/models/**` altından hiçbir şeyi statik ya da dinamik içe aktarmaz. Kanıt iki testtir: statik içe aktarma taraması
  ve soğuk süreçte yüklenen modül listesi. Gerekçe: kapı gecikmesi ölçülen bir sözdür (ADR-031) ve model katmanı ağ kodu
  taşır; kapının saldırı yüzeyine girmemelidir.
- **K11 — Golden Gate, bir model adına yan etkili araç çalıştırmaz.** Kendi yürüttüğü tek araç ailesi `inspect`'in
  salt-okur depo araçlarıdır. Bir modelin cevabındaki "şu komutu çalıştır" metni hiçbir kod yolunda komuta dönüşmez;
  sahte bir araç-çağrısı JSON'u veridir.
- **K12 — Model katmanı fail-closed'dır.** Defter açılamıyor, bütçe sayacı okunamıyor, yapılandırma geçersiz, saat son
  defter olayından geride, (uzak sağlayıcıda) fiyat bilinmiyor → **çağrı yok**. Bu, kaydedicinin fail-open sözleşmesiyle
  (kural 1) karışmaz: kaydedici oturumu durdurmaz; model katmanı para ve veri çıkarır, şüphede çıkarmaz.

### 3. Yapılandırma: `models.json`

- Ev dosyası `$OPENGATE_HOME/models.json` (0600). **Dosya yoksa katman kapalıdır** ve hiçbir davranış değişmez; politika
  dosyasının (`policy.json`) bir anahtarı değildir — kapı onu hiç okumaz (K10).
- Proje dosyası `<proje>/.opengate/models.json` **yalnız daraltır** (ADR-005 ile aynı yön): sağlayıcı/model/takma ad
  ekleyemez, uç adresi değiştiremez, tavan yükseltemez, kapsam genişletemez. Yapabildiği: ev dosyasının verdiklerinden
  bir alt küme seçmek, tavanı düşürmek, katmanı kapatmak. Tanınmayan ya da gevşeten her alan **yok sayılır ve adlandırılır**,
  dosyanın geri kalanı geçerli kalır; okunamayan proje dosyası "katman bu projede kapalı" demektir (fail-closed).
- **Operatör dışında kimse** sağlayıcı, tavan ya da rıza değiştiremez: `model add|remove` ve dosyaya yazma, kapının
  yönetişim sınıfındadır (ajan koşarsa `ask`); MCP yüzeyinde yapılandırma yazan araç **yoktur**.
- İlk dilimde [F1] yalnız `kind: "local"` sağlayıcı vardır: loopback adresi, anahtar yok, fiyat 0. Uzak URL ve anahtar
  alanı taşıyan dosya **reddedilir** (yok sayılmaz — sessizce düşen bir alan "uzak sağlayıcı çalışıyor" yanılgısı üretir).

### 4. Kapsam eşleşmesi

Bir sağlayıcının/takma adın hangi dizinlerde kullanılabileceği `scope` listesiyle söylenir. Eşleşme:

- `realpath` üzerinden (var olan en uzun önek çözülür, kalan kısım metin olarak eklenir); `~` açılır;
- **segment bazlıdır**: `~/work/myproject`, `~/work/myproject-old`'u **kapsamaz**; `..` ve boş segment kabul edilmez;
- büyük/küçük harf katlaması yalnız harf duyarsız dosya sistemlerinde (macOS, Windows);
- symlink ile başka bir kapsama açılan dizin, hedefinin kapsamıyla yargılanır;
- **eşleşme yoksa çıkış yoktur.** "Kapsam yazılmamış" = "her yer" değil, "hiçbir yer"dir; her yeri isteyen `"*"` yazar.

### 5. Çıkış (egress) sözleşmesi: `ModelEndpoint`

Model taşıyıcısı soket açmadan önce adresi `endpoint.ts`'ten geçirir; doğrulayıcı tek yaptırım noktasıdır.

| Kural | Yerel sağlayıcı [F1] | Uzak sağlayıcı [sonra] |
|---|---|---|
| Şema | `http` ya da `https`, yalnız loopback | yalnız `https` |
| Ana makine | `127.0.0.0/8`, `::1`, `localhost` (çözülen her adres loopback olmalı) | çözülen **her** adres genel olmalı; özel/bağlantı-yerel/CGNAT/loopback/metadata (`169.254.169.254`) → ret |
| Kullanıcı bilgisi (`user:pw@`), fragment | ret | ret |
| Port | açıkça yazılmış olmalı ya da şemanın varsayılanı | 443 ya da dosyada açıkça yazılmış |
| Yönlendirme (3xx) | **izlenmez** (`redirect: "manual"`); 3xx bir hatadır | izlenmez; izlenecekse her sıçrama yeniden doğrulanır |
| DNS | ad çözülür, **çözülen adrese** bağlanılır (doğrula-sonra-yeniden-çöz penceresi yok) | aynı |
| `HTTP(S)_PROXY` / `ALL_PROXY` | yerel çağrı vekile **verilmez**; vekil değişkeni varsa makbuza yazılır | varsa makbuza yazılır; `local-only` kapsamda ret |
| Anahtar | yok | yalnız başlıkta; URL yolunda/sorgusunda asla |
| Hata gövdesi | `redact()` + kırpma; ajana ve deftere ham gövde gitmez | aynı |
| Makbuz | sağlayıcı adı **ve** gerçek origin (`http://127.0.0.1:11434`) | aynı |

Sayısal/alışılmadık IP yazımları (`0x7f.1`, `2130706433`, `127.1`, IPv4-eşlemeli IPv6, `[::ffff:…]`) ayrıştırıldıktan
sonra **kanonik adrese** göre yargılanır; ayrıştırılamayan ret edilir. Yerel sağlayıcının dürüst sınırı: loopback'te
dinleyen süreç operatörün Ollama'sı olmayabilir (T-27.15) — "yerel" bir **ağ** sözüdür, bir **kimlik** sözü değil.

### 6. Alt süreç ortamı: izin listesi

Model katmanının başlattığı her süreç (CLI taşıyıcısı, `git diff`) ortamını `env.ts`'ten alır:

- geçer: `PATH`, `HOME`, `USER`/`LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TZ`, `TMPDIR`/`TMP`/`TEMP`, `TERM`, Windows'un süreç
  başlatmak için istediği sistem değişkenleri, taşıyıcının **kendi** ev değişkeni (ör. `CODEX_HOME`) ve — yalnız uzak
  taşıyıcıda, yalnız seçilen sağlayıcının — tek anahtar değişkeni;
- geçmez: geri kalan **her şey**. `AWS_*`, `GITHUB_TOKEN`, `DATABASE_URL`, `OPENGATE_*` sırları, başka sağlayıcıların
  anahtarları, `HTTP(S)_PROXY`, `NODE_OPTIONS`, `LD_PRELOAD`/`DYLD_*`, `GIT_*`.

`thirdPartyEnv` (yasak listesi) model alt süreçlerinde **kullanılmaz**. Kanıt: çocuk sürecin gördüğü ortamı döken test.

### 7. Anahtarlar

- Yapılandırmada anahtar **değeri** asla durmaz; yalnız `vault:AD`, `env:AD` ya da `null` (yerel). Değer çağrı anında
  okunur, yalnız istek başlığına konur, hiçbir argv'ye, hata iletisine, makbuza ya da ajana dönen cevaba girmez.
- Uzak anahtar desteği iki ön koşula bağlıdır ve ikisi de sağlanmadan birleştirilmez: (a) madde 5'in uzak sütunu testli,
  (b) madde 10'un şifreleme şartı sağlanmış. İlk dilimde anahtar alanı reddedilir.
- Bir sağlayıcının anahtarı başka bir sağlayıcının isteğine ya da alt sürecine verilmez (madde 6).

### 8. `delegate`: worktree sandbox değildir

`access: "write"` için açılan ayrı worktree yalnız **ana dalı düzenli tutar**; şunların hiçbirini engellemez: `~/.ssh`,
`~/.claude`, `~/.opengate` ya da başka bir depoya yazma; ağ çağrısı; git kimlik yardımcısı kullanımı; süreç başlatma;
worktree dışına mutlak yolla yazma; yan etkili paket betikleri. Bu yüzden:

- belge, CLI yardımı ve MCP araç açıklaması worktree'yi "yalıtım" ya da "güvenli" diye **adlandırmaz**; "değişiklikleri
  ayrı tutar" der;
- salt-okur sözü taşıyıcı başına **doğrulanmış yetenek matrisinden** gelir (`carrier.ts`): bir taşıyıcının salt-okur
  bayrağı canlı sınanmadıysa `access: "read"` o taşıyıcıda **reddedilir**, "en iyi çaba" diye sunulmaz;
- alt harness'e Golden Gate kapısı bağlı değilse iş başlamaz; bağlıysa bile söz "kapının gördüğü çağrılar yargılanır"dır
  (kural 3: tamper-evident, tamper-proof değil);
- `write` kipi her başlatmada açık bir uyarı taşır: *tam kullanıcı yetkisi; kapı yalnız alarmdır*.

### 9. Model çıktısı veridir; oturum bağı

- Bir modelin cevabı ev sahibine **araç sonucu** olarak döner, kaynağı etiketlidir (`model:<sağlayıcı>/<model>`), ve
  başka bir modele gönderilecekse **veri bölümünde** gider — asla sistem talimatı olarak. Zincir `ModelCall.parents[]`
  ile makbuzlanır [sonra].
- Cevaptaki terminal kontrol karakterleri ve görünmez karakterler CLI çıktısında etkisizleştirilir.
- **Enjeksiyon lekesi (taint) sözü oturum bağına bağlıdır ve bugün verilmez.** Mevcut leke aynı `sessionId`'deki
  `UntrustedContentSeen` olayına bakar; MCP sunucusu ise çağrının hangi harness oturumundan geldiğini **güvenilir biçimde
  bilmez** (ajanın yazdığı bir `session` alanı güvenilmezdir). Bu yüzden harness yetenek alanı `taintLink:
  "post-tool-use" | "none"` taşır: kaydedicisi araç sonuçlarını gören harness'te (`post-tool-use`) model cevabı sıradan
  bir araç sonucu gibi taranır; `none` olanlarda **söz verilmez** ve `models` aracı bunu açıkça söyler. İmzalı oturum
  yeteneği (adaptörün MCP sürecine verdiği capability) ayrı bir ADR'dir.

### 10. Bütçe ve kalıcılık

**Bütçe.** İlk dilimde [F1] bütçe bir **çağrı sayısı** tavanıdır (`limits.perDayCalls`); sayma ve rezervasyon tek `BEGIN
IMMEDIATE` işlemindedir (kapının `reserveCall` deseni: eşzamanlı 6 çağrıdan tavan kaçsa o kadarı geçer). Bu bir **hacim**
tavanıdır; abonelik ya da dolar maliyetini sınırlamaz ve öyle yazılır. Dolar bütçesi [sonra] en kötü durum rezervidir:

```
girişTok~  = ceil(paketBayt / 4 × 1,25)                    # tahmin, "~" ile yazılır
enKötü     = girişTok~ × inPerMTok + max_tokens × outPerMTok # max_tokens her istekte gönderilir
kabul      ⇔ enKötü ≤ perCallUsd ∧ harcanan(gün) + açıkRezervler + enKötü ≤ perDayUsd      (tek BEGIN IMMEDIATE)
makbuzlar  ModelCallStarted{reservedUsd} → ModelCall{costUsd, costBasis} | ModelCallAbandoned (rezerv SAYILI kalır)
```

`min(tahmin, tavan)` rezervasyonu **reddedildi** (düşük tahmin tavanı aşar). Uzak sağlayıcıda fiyat eksik ya da 0 →
dosya reddedilir. Gün penceresi UTC'dir. Sürüm ölçütü "bütçe aşımı 0" değil: *kabul edilen hiçbir çağrı, kabul anındaki
bilinen sert tavanı aşmadı*.

**Kalıcılık (spool).** `ask` [F1] **kalıcılıksızdır**: istem ve cevap diske yazılmaz; defterdeki `ModelCall` yalnız
sağlayıcı, model, origin, bayt/token sayıları, süre, durum ve istem/cevabın **özetini (hash)** taşır. Konuşma (thread) ve
iş çıktısı [sonra] yalnız at-rest şifreleme anahtarı (`OPENGATE_KEY`) varken yazılır; **anahtar yoksa kalıcılık
kapalıdır** — "anahtar varsa şifrele, yoksa düz yaz" yolu yoktur. Çıktı dosyaları saklama süresi ve operatör silme komutu
taşır.

**İş durumu [sonra].** Doğrunun kaynağı defterden türeyen `model_jobs` tablosudur (göç ister). Sahiplenme `BEGIN
IMMEDIATE` altında; işçi kimliği PID değil **nonce + süreç başlama zamanı**; kalp atışı atomik; iptal ile bitişin yarışı
tek işlemde çözülür; semantik açıkça **en-az-bir-kez**dir (tam-bir-kez sözü verilmez). Spool yalnız büyük istek/çıktı
blob'unu taşır, **otorite değildir**.

### 11. MCP yüzeyi

Model araçları çekirdek MCP sunucusuna (≤ 30 araç, 1.900 token bütçe) **eklenmez**; ayrı, isteğe bağlı bir sunucudadır
(`opengate-models`). İlk dilimde iki araç: `ask`, `models`; şema bütçesi ≤ 700 tahmini token, testle tutulur. Kayıt
operatörün işidir; `init` onu kendiliğinden kaydetmez.

## Sonuçlar

- **Artı:** her katmanın sözü ayrı sınanır; kapı yolu etkilenmez (K10); dosya yoksa hiçbir şey değişmez; yerel-önce
  sıralama sayesinde ilk dilim hiçbir veriyi makineden çıkarmaz.
- **Eksi:** `ask` tek başına "çok-modelli ajan" değildir — çapraz-model **danışmandır**; ürün metni bunu söyler.
  `inspect` küçük bir araç döngüsüdür (adım tavanlı) ve Golden Gate'in yürüttüğü ilk döngü olacaktır. `delegate`'in sözü
  zayıftır ve öyle yazılır.
- **Satır tavanı (tahmin):** `src/models/**` test dışı ≤ 7.500 satır; aşım yeni bir ADR ister.

## Reddedilen seçenekler

| Seçenek | Neden reddedildi |
|---|---|
| **A. Yalnız `ask`** | En güvenlisi, ama "tek görevde model karıştırma" hedefini karşılamaz. Kapı açık bırakıldı: `inspect` ve `delegate` aynı sözleşmenin sonraki katmanları. |
| **C. Golden Gate kendi tam araç döngüsünü yürütür** | Golden Gate bir harness olur; "kendi terminali yok" ilkesi biter; sandbox sorumluluğu bize geçer (K11 bunu yasaklar). |
| SDK bağımlılığı (OpenAI/Anthropic) | Kural 7 (runtime bağımlılığı yok). İki tel biçimi yerleşik `fetch` ile yazılır. |
| Model ayarlarını `policy.json`'a koymak | Kapı o dosyayı her çağrıda okur; model yapılandırması kapı yoluna girer (K10) ve senkron politika izdüşümüne karışır. |
| `thirdPartyEnv`'i yeniden kullanmak | Yasak listesi; bilmediği sırrı geçirir (madde 6). |
| Varsayılan dolar tavanları (0,50/3/10 $) | Ölçülmemiş sayılar sahte güven verir. Varsayılan yerel-only; uzak çağrı operatör tavanı yazınca açılır. |

## Kabul ölçütleri (sonraki PR'ların testleri)

| Söz | Test |
|---|---|
| K10 | `src/models/isolation.test.ts`: kapı yolu `src/models` yüklemez (statik + soğuk süreç modül listesi) |
| Proje dosyası yalnız daraltır | `src/models/config.test.ts` (property) |
| Kapsam: kardeş önek, symlink, harf katlama | `src/models/scope.test.ts` (property) |
| Çıkış sözleşmesi | `src/models/endpoint.test.ts`: redirect, özel IP, vekil, userinfo → ret ve **istek sayacı 0** |
| Ortam izin listesi | `src/models/env.test.ts`: çocuk `AWS_*`/`GITHUB_TOKEN` görmez |
| Defterde metin yok | `ModelCall` yükünde test istemi/cevabı için ham eşleşme 0 |
| Bütçe yarışı | tavan 2, eşzamanlı 6 → tam 2 |
| Şema bütçesi | `opengate-models` araç şeması ≤ 700 tahmini token |

## Açık kararlar (operatör)

1. Uzak sağlayıcıların sırası (inceleme: önce doğrudan bir sağlayıcı; toplayıcı sonra ve isteğe bağlı).
2. İmzalı oturum yeteneği (madde 9) hangi fazda — o gelene kadar `taintLink: "none"` harness'lerde söz yok.
3. `inspect` adım tavanı (12) ve sır dosyası listesi.
