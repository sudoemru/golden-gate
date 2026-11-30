# Opengate — Ürün Spesifikasyonu

> Bu belge **ne inşa ettiğimizi ve neden** anlatır. Nasıl inşa edileceği faz
> planlarındadır: `docs/plans/`. Kod haritası için `CLAUDE.md`.

**Durum:** F0 defter + F1 ölçüm canlı (05.09.2026) · **Sonraki:** F2 Beyin
**Lisans modeli:** open-core — motor MIT, bulut/takım katmanı paralı
**Paket:** npm `@sudoemru/open-gate` · komut `opengate` · domain `opengate.run`

---

## 1. Problem

AI kodlama ajanları artık gözetimsiz ve **filo hâlinde** çalışıyor. İki ayrı acı
üretiyorlar ve ikisi de aynı boşluktan doğuyor:

**Acı 1 — Kıtlık.** Her oturum kör başlar. Ajan aynı dosyaları yeniden okur, aynı
kod tabanını yeniden keşfeder, aynı olguyu üçüncü kez türetir. Filoda bu israf
lane sayısıyla çarpılır: beş codex lane'i aynı `package.json`'ı beş kez okur.
Kullanıcı kotasını gerçek işe değil, **yeniden öğrenmeye** harcar. Operatörün
elindeki tek çare bugün elle yazılmış yönlendirme kuralları ve "bunu şu modele
ver" refleksi.

**Acı 2 — Hesap verememe.** Ajanın ne yaptığı bir düzine transkript formatına
dağılmış ya da yok. Geri alınamaz bir işlem yapmadan önce duraklayıp soran bir
katman yok; izin modelleri "her şeyi sor" (akışı öldürür) ile "hiçbir şeyi sorma"
(tehlikeli) arasında salınıyor.

Aynı boşluk: **ajanlarla operatör arasında, hafızayı ve güveni taşıyan bir katman
yok.** Ajan zeki ama amnezik; hızlı ama hesapsız.

## 2. Tez

> **Ajanların ortak beyni — ve her bildiğinin bir makbuzu var.**

Opengate zekâyı çalıştırmaz. Zekânın etrafına **süreklilik** ve **hesap
verebilirlik** koyar:

- **Süreklilik:** bir kez öğrenilen bir daha öğrenilmez. Oturumlar arasında,
  ajanlar arasında, filo lane'leri arasında tek beyin.
- **Hesap verebilirlik:** her bilginin kaynağı, her eylemin makbuzu var; geri
  alınamaz olan kapıda bekler.

**Konumlandırma cümlesi:** *"The shared brain your coding agents remember with —
and the receipts to prove where every fact came from."*

## 3. Mimari kararı: tek primitif, dört görünüm

Dört sütunu dört ayrı ürün olarak yazmıyoruz. **Tek çekirdek primitif** var:

> **İmzalı, append-only olay defteri + üzerine oturan politika katmanı.**

| Sütun | Defterin hangi görünümü | Faz |
|---|---|---|
| **Ölçüm** | Defterin istatistiksel görünümü — israf nerede? | F1 |
| **Hafıza** | Defterin damıtılmış görünümü — her olgu bir makbuza bağlı | F2 |
| **Makbuzlar** | Defterin kendisi — okuma görünümü | F0 ✅ |
| **Onay kapısı** | Yazma yolundaki politika kontrolü; karar da deftere işlenir | F3 |
| **Yönlendirme** | Politika katmanının ta kendisi, farklı tetikleyiciyle | F4 |

Defter **ürün değil, hammadde**. Ürün onun üstünde duran beyin.

### Farklılaştırıcı

Hafıza katmanı pazarı kalabalık (mem0/OpenMemory, Memorix, SuperLocalMemory);
kontrol düzlemi de var (HumanLayer ACP, agentcontrol.dev ve diğerleri). Ayrıştığımız yer:

> **Kaynağı kanıtlanabilir hafıza.** Diğer hafıza katmanlarında bir bilginin
> nereden geldiği belirsizdir — halüsinasyon eden hafıza, hafızasızlıktan
> beterdir çünkü ajan ona güvenir. Opengate'te her hafıza kaydı, onu üreten
> makbuza yabancı anahtarla bağlıdır. *"Bunu nereden biliyorsun?"* sorusunun
> cevabı olan tek hafıza katmanı: `opengate why "<olgu>"` → kaynak makbuzlar.

İkinci ayrım: **ölçülebilir tasarruf.** Rakipler "daha iyi hafıza" vaat eder;
biz **önce israfı ölçer, sonra kestiğimizi aynı ölçüyle kanıtlarız.**

Üçüncü ayrım: **yerel-öncelikli, sıfır bağımlılık.** Defter senin diskinde,
`node:sqlite` üzerinde; derlenen native modül yok, dışarı giden paket yok.

## 4. Kıtlık matematiği — dürüst hesap

Kotanın nereye gittiği ve beynin neye dokunduğu:

| Maliyet kalemi | Beyin çözer mi | Neden |
|---|---|---|
| Aynı dosyaları her oturumda yeniden okumak | ✅ | Damıtılmış olgu 200 token, dosya 8.000 |
| Kod tabanını yeniden keşfetmek (geniş grep, dizin gezme) | ✅ | Harita bir kez çıkar, tekrar kullanılır |
| **Filo lane'lerinin her birinin sıfırdan başlaması** | ✅ | En büyük kalem: israf lane sayısıyla çarpılıyor |
| Üçüncü kez aynı olguyu türetmek | ✅ | `recall()` |
| Büyük araç çıktılarının bağlamı doldurması | Kısmen | Damıtma ham çıktının yerini alır; ilk okuma yine gerekir |
| Gerçek muhakeme, kod üretimi, tasarım | ❌ | Zor iş zor kalır |

**İddia sınırı:** Bu bir çarpan değil, **israf kesme**. "%90 tasarruf" diyen
yalan söylüyor. Ne kestiğimizi F1'in ölçüsüyle söyleyeceğiz, tahminle değil.
Pazarlama metninde asla ölçülmemiş bir yüzde geçmez.

## 5. Kapsam sınırları (ne DEĞİL)

- **Ajan değiliz.** Model çalıştırmıyoruz, prompt yazmıyoruz.
- **İnsanın ikinci beyni değiliz.** O ayrı bir ürün kategorisi (Obsidian vb.).
  Opengate'in hafızasını **ajan** okur, MCP üzerinden. Tüketici farklı.
- **Tamper-proof değiliz, tamper-evident'iz.** Ajan aynı kullanıcı hesabındadır;
  kapı *alarm ve kanıt*tır, kafes değil.
- **Bulut zorunlu değil.** Ürün internetsiz tam çalışır.

## 6. Hedef kullanıcı

**Birincil:** Ajan filosu çalıştıran tek kişilik geliştirici/operatör. Claude Code
+ Codex + omp'yi aynı anda kullanan, kotası her gün dolan, arka planda iş bırakan
kişi. *İlk kullanıcı: biz — ve bu tesadüf değil, ürünün motoru.*

**İkincil (F4):** Ajanları üretimde çalıştıran küçük ekipler.

## 7. Yayın arkı

| Faz | Ne yayınlanır | Neden bu sırada |
|---|---|---|
| **F0 — Defter** ✅ | Hash zincirli olay defteri, Claude Code kayıt hook'ları, CLI | Her şeyin hammaddesi |
| **F1 — Ölçüm** ✅ | `opengate waste`: tekrar eden okumalar, oturumlar/ajanlar arası çift iş, tahmini token israfı | **Çözdüğünü iddia etmeden önce israfın var olduğunu kendi verinle kanıtla.** Bir haftada çıkar, referans çizgisini kurar, lansman yazısını yazar |
| **F2 — Beyin** | Damıtma (`distill`), `recall()` MCP sunucusu, `opengate why`, filo paylaşımı | Asıl ürün. F1'in ölçüsü kazancı **kanıtlar**: aynı görev, X% daha az token |
| **F3 — Kapı** | Politika, PreToolUse durdurma, Telegram onayı | Beyin yerleştikten sonra: aynı politika katmanı, farklı tetikleyici |
| **F4 — Kontrol düzlemi** | MCP yönlendirme, panel, bulut senkron + takım | Paralı katman |

**Faz kapısı:** Bir faz, bir öncekinin gerçek kullanıcı sinyali olmadan başlamaz.
*(webMake dersi: inşa etmek darboğaz değildi, dağıtım darboğazdı.)*

## 8. F1 kapsamı — İsraf Ölçümü

**Kullanıcı hikâyesi:** `opengate waste` yazarım; son 7 günde ajanlarımın aynı işi
kaç kez tekrar yaptığını ve bunun tahmini token karşılığını görürüm.

**Örnek çıktı (biçim taahhüdü):**
```
Last 7 days · 4 agents · 1,284 events

Redundant file reads          47 reads of 12 files      ~148k tokens
  src/lib/pseo.ts             9× across 4 sessions       ~31k
  package.json                7× across 3 agents         ~4k
Repeated searches             9 identical greps          ~22k
Cross-agent duplication       claude-code + codex read the same 8 files
Estimated waste               ~180k tokens (31% of measured tool output)
```

### Dahil
- `payload_bytes` sütunu + göç altyapısı (`user_version`, ADR-004)
- **Parmak izi**: bir araç çağrısını kararlı bir anahtara indirgeme (saf fonksiyon)
- **İsraf motoru**: tekrar eden parmak izleri, oturumlar arası, **ajanlar arası**
- `opengate waste [--days N] [--json]`
- **Üç tavsiye raporu** (`docs/prior-art.md` P-1, P-3, P-4): oturum açılış maliyeti,
  katman dengesi (kıt katmanda ne kadar okuma koştu), efor uyumsuzluğu
- **Compaction sayacı** (P-2): `PreCompact` kaydı — her compaction saf kayıp
- README'ye gerçek çıktı örneği

### Hariç (F2)
- Damıtma, `recall()`, MCP sunucusu, öneri üretimi

### Kritik doğruluk kısıtı
**Yazmadan sonraki okuma israf değildir.** Bir dosya `Write`/`Edit` gördükten
sonra yeniden okunması meşrudur. Motor bunu hesaba katmazsa rakamı şişirir ve
araç güvenilmez olur — *fazla rapor etmek, az rapor etmekten kötüdür*, çünkü
tek bir şişirilmiş sayı tüm iddiayı çürütür.

**İkinci kısıt:** token sayıları **tahmindir** (bayt/4). Tam metodoloji ve
karıştırıcılar: `docs/measurement.md` (ADR-008). Payload 32 KB'ta
kırpıldığı için ham bayt `originalBytes` işaretinden okunur. Çıktı her yerde
`~` işaretiyle tahmin olduğunu söyler; "ölçüldü" demez.

## 9. Ölçüm (kendi başarımız)

| Sinyal | F1+F2 hedefi (lansmandan 30 gün) |
|---|---|
| GitHub yıldız | 50 |
| npm haftalık indirme | 100 |
| Kendi kullanımımız | Emru'nun tüm ajanları kayıtta; beyin filoda paylaşımlı |
| **Kanıtlanmış tasarruf** | Aynı görev tipinde ölçülü token düşüşü — rakam ne çıkarsa o yayınlanır |
| Nitel | 3 kişiden "bu bende gerçekten bir şey kesti" |

## 10. Kilometre taşları

| Tarih | Kilometre taşı |
|---|---|
| 2026-08-30 | F0 defter ✅ (`c488d18`, 10 test) |
| 2026-09-02 | Plan seti ✅; yön ölçüm-önce olarak düzeltildi |
| 2026-09-05 | **Dağıtım 1/3:** npm `0.1.0` + GitHub public (+ domain) — `launch.md §A.1` |
| 2026-09-11 | **F1 Ölçüm** tamam (5 görev — tavsiye raporları eklendi); ilk gerçek israf raporu → **Dağıtım 2/3:** sayıyı paylaş (`launch.md §A.2`) |
| 2026-09-23 | **F2 Beyin** tamam; `recall()` filoda; kazanç F1 ölçüsüyle doğrulandı |
| 2026-09-25 | **Dağıtım 3/3: Show HN** — demo: aynı görev, ölçülü token düşüşü (`launch.md §A.3`) |
| 2026-10-25 | Faz kapısı: 50★ / 100 indirme / 3 hikâye |
| 2026-11 | F3 Kapı (kapı geçilirse) |
| 2027 Q1 | F4 yönlendirme + bulut, yalnız talep varsa |

## 11. Açık kararlar

| Konu | Durum |
|---|---|
| `opengate.run` + `opengatehq.com` satın alma | **Emru'da** |
| npm `@sudoemru/open-gate` yayını (adı kapatır) | **Emru'da — Dağıtım 1/3, F1'i beklemez** |
| GitHub repo public açılışı | **Emru'da — Dağıtım 1/3** |
| Damıtma hangi modelle (yerel Ollama / ucuz uzak) | F2 planında; maliyet kendi kendini yemesin |

## 12. Rakip karşısında kapsam kararı

Diğerlerinin (`launch.md §B`) dört alanda önde göründüğü vaatleri var. Dördü eşit
değil; hepsini kovalamak kapsam ölümüdür. Karar:

| Alan | Karar | Gerekçe |
|---|---|---|
| Derlenmiş bağlam | ✅ **Geç** | Zaten F2. Üstüne kaynak kanıtı koyuyoruz — onlarda yok |
| Araç yönlendirme | ✅ **Geç** | F4. Router, hook desteklemeyen ajanlarda bile kapı sağlar — onların kapatamadığı boşluk |
| İş akışları | ❌ **Kovalama** | Vaatlerinin en bulanık kısmı; tanımsız bir şeyle yarışılmaz |
| Takım | ⏸ **Ertele** | Önce ödeyen tek kişi. Müşterisiz yazılan takım özelliği boşa gider |

**İlke:** kapsamda değil, keskinlikte yarışıyoruz. Onlar yedi şey vaat ediyor;
biz üç şeyi kanıtlanabilir yapıyoruz.

## 13. Belge haritası

| Belge | Ne için |
|---|---|
| `docs/spec.md` | Bu — ne, neden, fazlar, kilometre taşları |
| `docs/architecture.md` | ADR'ler, veri modeli, yapılandırma, performans bütçesi |
| `docs/threat-model.md` | Varlıklar, T-1…T-12, kapsam dışı, koda inen zorunluluklar |
| `docs/launch.md` | Konumlandırma, demo, lansman planı, SEO/AEO |
| `docs/risks.md` | R-1…R-12, erken uyarı, hamle |
| `docs/plans/2026-09-02-f1-waste.md` | **F1 görev-görev TDD planı** |
| `docs/measurement.md` | **Ölçüm metodolojisi** — sayı nasıl üretilir, nasıl yanlışlanır (herkese açık) |
| `docs/prior-art.md` | Diğerlerinden **alınan ve alınmayan** desenler, gerekçeleriyle; atıf ilkesi |
| `docs/plans/2026-09-05-f2-brain.md` | **F2 görev-görev TDD planı** (7 görev) |
| `docs/plans/f2-brain.md` | F2 tasarımı ve kabul ölçütleri |
| `docs/plans/2026-08-30-f3-approval-gate.md` | F3 kapı — TDD planı hazır, sırası ertelendi |
| `docs/plans/f4-control-plane.md` | F4 yönlendirme + bulut |
