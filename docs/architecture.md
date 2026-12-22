# Opengate — Mimari ve Karar Kayıtları

> Spec (`docs/spec.md`) *ne* ve *neden*'i anlatır; bu belge *nasıl*'ın kalıcı
> kararlarını tutar. Her ADR bir kez verilir; değişirse üstüne yeni ADR yazılır,
> eskisi silinmez ("superseded by" notu alır).

## Sistem görünümü

```
 ┌──────────────┐  hook stdin JSON   ┌─────────────────────────────┐
 │ Claude Code  │ ─────────────────▶ │  opengate hook / gate        │
 │ Codex / omp  │ ◀───────────────── │  (kısa ömürlü süreç, F1-F3)  │
 │ Cursor       │  JSON + exit code  │  adapter → policy → approver │
 └──────────────┘                    └──────────────┬──────────────┘
                                                    │ append()
                                        ┌───────────▼───────────┐
                                        │ ~/.opengate/ledger.db │  ← tek gerçek kaynak
                                        │ (SQLite WAL, hash zinciri) │
                                        └───────────┬───────────┘
                          ┌─────────────────────────┼─────────────────────┐
                          ▼                         ▼                     ▼
                   opengate log/waste         hafıza damıtma       panel + router
                   (F0 ✅ / F1)              (F2: memories →      (F4)
                                             source_event_ids)
```

Dört sütun tek tablonun dört okuma/yazma deseni. Yeni bir özellik "yeni tablo"
değil "defterin yeni görünümü" olarak düşünülür; olamıyorsa ADR gerekir.

---

## ADR-001 · Tek primitif: append-only defter + politika

**Karar:** Makbuz, kapı, hafıza ve yönlendirme ayrı alt sistemler değil; hepsi
`events` tablosu üzerinde görünüm ya da yazma-yolu kontrolüdür.

**Gerekçe:** Solo geliştirilebilirlik + "kaynağı kanıtlanabilir hafıza"
farklılaştırıcısı ancak hafıza kayıtları makbuz satırlarına yabancı anahtarla
bağlıysa mümkün. Ayrı depolar bu bağı koparır.

**Sonuç:** Her yeni özellik önce "hangi olay tipi, hangi sorgu?" sorusuna cevap
verir. `events` şeması değişirse şema sürümü artar (ADR-004).

**Dışarıdan doğrulama:** Benzer bir sistemin bağımsız denetiminde dönen asıl bulgu, verimlilik sorununun
yönetişim fazlalığından çok **aynı yaşam döngüsünün çoklu temsilleri** olduğuydu — tek kapanış
puanı birkaç depoya yazılıyordu. Bu ADR'nin engellediği şey tam olarak budur.

---

## ADR-002 · Süreç modeli: hook-başına-süreç önce, daemon F4'te

**Bağlam:** Her hook olayı yeni bir Node süreci başlatır (~40 ms soğuk başlangıç,
Node 24). Kayıt için kabul edilebilir; kapı için iki gerçek sorun doğurur:
(1) her tool call'a gecikme, (2) Telegram `getUpdates` tek tüketici kısıtı —
iki eşzamanlı kapı süreci 409 alır (spec §7 kısıt 7).

**Karar:** F1-F3 hook-başına-süreçle çıkar (basit, bağımlılıksız, kurulumu tek
komut). F4'te `opengate serve` daemon'ı gelir: hook'lar Unix soketi üzerinden
daemon'a yazan ince istemcilere döner; daemon **tek** Telegram tüketicisi olur,
onay kuyruğunu sıralar, hafızayı ve politikayı bellekte tutar, paneli servis eder.

**F2 için ek gerekçe:** `recall()` bir MCP sunucusudur ve MCP zaten uzun ömürlü
bir süreçtir — yani beyin, daemon'ı beklemeden kendi sürecinde yaşar. Hook
tarafı kısa ömürlü kalmaya devam eder.

**Sonuç:** Tüm faz kodu daemon'a taşınabilir yazılır — `analyze(events, opts)`
ve `runGate(raw, deps)` saf ve bağımlılık-enjeksiyonlu olduğundan hook
sürecinden de daemon'dan da aynı biçimde çağrılır. Daemon yoksa her şey
süreç-içi yola düşer; **daemon hiçbir zaman zorunlu değildir.**

---

## ADR-003 · Kanonik hash malzemesi sabit sözleşmedir

**Karar:** `eventHash` girdisi şu sıralı JSON dizisidir ve **değiştirilemez**:

```
[prevHash, ts, agent, sessionId, eventType, toolName|null, payload|null, cwd|null]
```

**Gerekçe:** Malzeme sırası değişirse eski defterler `verify`'dan geçmez. Bu bir
uyumluluk kırılmasıdır, refactor değil.

**Sonuç:** Yeni alan eklemek gerekiyorsa (F3: `actor`, `approvalId`), malzemeye
eklenmez; ya `payload` içinde taşınır ya da yeni bir **zincir dönemi** (epoch)
açılır: `schema_version` artar, yeni dönemin ilk olayı `prevHash` olarak eski
dönemin son hash'ini alır (zincir kopmaz, algoritma sürümü olayda kayıtlıdır).

---

## ADR-004 · Şema evrimi: `PRAGMA user_version`, ileri-yönlü göçler

**Karar:** Şema sürümü SQLite `user_version`'da tutulur. Göçler `src/migrate.ts`
içinde sıralı, **yalnız ileri**, idempotent ve `Ledger` açılışında otomatik.
Geri göç yok — defter append-only'dir, geriye gitmek tarihi silmek demektir.

**Kural:** Bir göç mevcut satırların `hash`/`prev_hash` değerlerine **asla**
dokunmaz. Sütun ekler, indeks ekler, yeni tablo açar; var olanı yeniden yazmaz.

**Sürüm haritası:** `1` F0 şeması · `2` F1 (`payload_bytes`) ✅ · `3` F2
(`memories`, `memory_sources`) ✅ · `4` F3 (`approvals`). Her faz kendi göçünü
`src/migrate.ts`'e ekler.

**`payload_bytes` neden hash malzemesini bozmaz:** ADR-003'ün malzemesi sabit
bir listedir ve bu sütun orada yoktur. Göç yalnız yeni sütunu doldurur, mevcut
satırların hiçbir hash girdisine dokunmaz.

---

## ADR-005 · Politika katmanlaması: proje sıkılaştırır, gevşetemez

**Bağlam:** Ajan, kullanıcı yetkileriyle çalışır; `cwd`'deki
`.opengate/policy.json`'ı yazabilir. "Proje politikası varsa o kazanır" kuralı,
ajanın kendine izin yazmasına kapı açar.

**Karar:** İki politika sırayla değerlendirilir: önce **ev** (`~/.opengate/policy.json`
ya da yerleşik varsayılan). Ev `ask`/`deny` diyorsa karar kesindir. Ev `allow`
diyorsa **proje** politikasına bakılır; proje yalnız `ask`/`deny`'a çekebilir.

**Sonuç:** Proje politikası bir "ek emniyet", asla bir "muafiyet" değildir. Ajanın
proje dosyasını değiştirmesi kendisine hiçbir kapı açmaz. (Tehdit modeli T-2.)

---

## ADR-006 · Adaptör arayüzü: harness'a özel her şey tek modülde

**Karar:** Her harness için bir adaptör; çekirdek hiçbir harness alan adını bilmez.

```ts
interface Adapter {
  readonly agent: string;                                // "claude-code" | "codex" | "omp" | "cursor"
  parseRecord(raw: string): EventInput | null;           // kayıt olayı
  parseGate(raw: string): GateInput | null;              // kapı girdisi (destekliyorsa)
  renderGate(decision: GateDecision): { stdout: string; exitCode: number };
  readonly capabilities: { record: boolean; gate: boolean; updatedInput: boolean };
}
```

**Gerekçe:** Claude Code `hookSpecificOutput` + exit 2 kullanır; Cursor ve Codex
farklı şemalar taşır (bkz. `docs/plans/f4-control-plane-panel.md` — 7-harness sözleşme tablosu). Bu farklar
`gate.ts`'e sızarsa her yeni harness çekirdeği kirletir.

**Sonuç:** `src/adapters/<name>.ts`; `capabilities.gate === false` olan harness
için `opengate init` yalnız kayıt hook'u kurar ve bunu kullanıcıya açıkça söyler.

---

## ADR-007 · Open-core sınırı

| MIT (repo'da) | Paralı (ayrı servis) |
|---|---|
| Defter, politika, kapı, tüm adaptörler, CLI | Bulut senkron sunucusu (çok-cihaz, takım) |
| Yerel panel (`opengate serve`, F4) | Takım paneli: kim neyi onayladı, roller |
| Telegram onayı | Mobil push onayı (Telegram'sız), SSO |
| **İsraf ölçümü (F1) ve hafıza damıtma (F2) — tamamı** | Barındırılan anchoring + saklama garantisi |
| Senkron istemcisi (protokol açık) | — |

**İlke:** Tek kişi tek makinede **hiçbir şey ödemeden tam ürünü** kullanır.
Para, "birden çok insan / birden çok makine" ile başlar. Bu çizgi README'de
yazılıdır ve geri çekilmez.

---

## ADR-008 · Ölçüm sözleşmesi: tahmin olduğunu söyleyen sayı

**Bağlam:** Ürünün tüm iddiası bir sayıya dayanıyor. Defter **bayt** ölçer,
tokenizer'ı görmez.

**Karar:** Token rakamları `bayt ÷ 4` tahminidir, her çıktıda `~` ile işaretlenir,
"measured" kelimesi token için asla kullanılmaz. Analiz bilerek **az** rapor eder:
yazma sayacı sıfırlar, bilinmeyen boyut 0 sayılır, belirsiz komut hiç sayılmaz.

**Gerekçe:** Fazla rapor etmek az rapor etmekten kötüdür — tek şişirilmiş sayı
tüm ürünü çürütür (R-15). Metodoloji saldırıdan önce yayınlanır:
`docs/measurement.md`, README'den bağlı.

**Sonuç:** Kazanç iddiası **oran** üzerinden yapılır (tekrar oranı, oturum açılış
maliyeti), mutlak token üzerinden değil — mutlak sayı ne kadar çalıştığına bağlıdır.
Kötü sonuç da yayınlanır.

## ADR-009 · Kapıda yargıç: yalnız sıkılaştırır, varsayılan kapalı, saati kapı tutar

**Bağlam:** Deterministik politika bildiğini durdurur; bilmediğini geçirir. 19.09.2026 ölçümü: 24 ders-kitabı tehlikeli
komutun 0'ı durduruluyordu; kurallar eklendikten sonra 20'si. Kalan dördü (WHERE taşıyan toplu silme, sıradan bir dosyanın
dışarı kopyalanması…) hiçbir desenin sahip olmadığı bağlamı ister. Tipli sorulara olasılıkla cevap veren hızlı bir
sınıflandırıcı bu uzun kuyruğu yakalayabiliyor (Jev: 21/24, zararsızda 0/24, p95 485 ms — `docs/measurement.md §5.31`).

**Karar:** Yargıç, deterministik politikadan **sonra** ve mevcut `ask` dalının **önünde** koşar. Tek yetkisi `allow`'u
`ask`'e çevirmektir. `ask` ve `deny` hiçbir cevapla değişmez. Aynı depoda ölçülmüş gerekçe: harness'in kendi `auto`
sınıflandırıcısı 04.09'da `chmod 777`'yi zararsız sayıp geçirdi; ve bu yargıç `ask`/`deny` makbuzlarının %46'sını
"zararsız" saydı — gevşetme yetkisi olsaydı bunlar sorulmadan koşardı.

- **Varsayılan kapalı.** `policy.judge` yoksa çağrı, gecikme ve makbuz alanı yoktur.
- **Yalnız ev politikası** yargıcı seçer (ADR-005 ile aynı yapısal kural): proje politikasının `judge` alanı kod tarafından okunmaz.
- **Önce `shadow`:** karar değişmez, yalnız makbuz yazılır. `enforce`'a geçiş ayrı bir operatör kararıdır.
- **`shadow` kararı bekletmez (16.12.2026).** Gölge kipinde izin verilen çağrıda yargıç karar sırasında **sorulmaz**: kapı, eşzamanlı çağrının göndereceği metnin aynısını (`judgeState()`: redakte, 2000 karakter, kritik bulguda hiç) `GateDecision` makbuzu yazıldıktan **sonra** `$OPENGATE_HOME/judge-shadow/q/` kuyruğuna bırakır (0700/0600; anahtar ve ham girdi yok). Ayrık bir boşaltıcı (`opengate judge drain`, kapının başlattığı tek süreç; `opengate maintain` emniyet ağı) sonradan sorar ve kararın olay id'sini taşıyan bir `JudgeShadow` makbuzu yazar. Kuyruk 256 girişle sınırlı: dolunca **en eski** silinir ve sayılır (`JudgeShadowDropped`, `queue-full`). Boşaltıcı politikayı kendi okur: yargıç kapatılmış / `enforce`'a alınmış / araç kapsam dışına çıkmışsa giriş **gönderilmeden** silinir (`judge-off`; tek tek girişler için — kapsam dışı araç, bozuk giriş, eşzamanlı çağrının asla göndermeyeceği metin: kritik bulgu ya da tavanı aşan — `not-sent`). Giriş sorulmadan önce silinerek sahiplenilir (en çok bir kez). `enforce` değişmedi: eşzamanlı, saat kapıda. Politikanın zaten `ask` dediği gölge çağrısı da eskisi gibi satır içi sorulur (insanın okuduğu risk satırı). Ölçüm: `docs/measurement.md` §5.98.
- **Saat kapıdadır.** Sağlayıcıya bütçe verilir ama güvenilmez: çağrı kapının kendi süresiyle yarıştırılır (bütçe + 250 ms,
  tavan 5 s). Harness zaman aşımı fail-OPEN olduğu için (kilit #2) asılı kalan bir yargıç kapıyı açık bırakırdı.
- **Hata = hüküm yok.** Zaman aşımı, ağ hatası, bozuk cevap, anahtar yok → deterministik karar bayt bayt aynı; makbuz nedenini yazar.
- **Sözleşme sağlayıcıdan bağımsızdır** (`src/judge.ts`): yerel model de, barındırılan model de aynı arayüzü uygular. Ürün bir
  satıcıya bağlanmaz; runtime bağımlılığı eklenmez (yerleşik `fetch`).
- **Varsayılan eşik 0,9** — ölçüldü: gerçek 120 rutin `allow`'da sıfır yükseltme.

**Bedel, saklanmıyor:** yerel olmayan bir sağlayıcı açıkken **her kabuk komutunun redakte metni makineden çıkar.**
`redact()` sırları siler; proje adlarını ve dosya yollarını silmez. Kritik bulgu taşıyan girdi hiç gönderilmez.
`doctor` bunu düz cümleyle söyler. Makbuz durumun **hash**'ini tutar, metnini asla.

## ADR-010 · Hermes'te `ask` bloklamaz: ertelenmiş onay (31.10.2026)

**Bağlam:** Hermes `permission_mode` göndermez ve kapıyı `pre_tool_call` içinde koşturur. Onaylayıcıyı (Telegram/SMTP/panel)
120 sn'ye kadar beklemek ajanın ve alt ajanlarının **tüm araçlarını** donduruyordu. Hermes ağ geçidi aynı bot jetonunu
yokladığı için (getUpdates 409) bekleme zaten başarıya ulaşamıyordu.

**Karar:** `harness=hermes` için `ask` hemen bloklar (çıkış 2, tek satır, `approve` komutu başta) ve deftere
`ApprovalRequested {via:panel, harness:hermes, fingerprint}` yazar; `approvals` listesi `--watch` olmadan gösterir (pencere varsayılan 30 dk, `approvals.pending`).
Operatör onaylayınca **aynı çağrı** 2 dk içinde bir kez geçer (Claude Code oturum onayı S-032 ile aynı: bekleme ve kullanım
ayrı ömürlerdir). Durum yalnız hash zincirli defterdedir (`src/deferred-approval.ts`); yeni depo yok. Telegram 409 artık
hızlı hata verir ve ayrı bir bot jetonu önerir.

**Bedel:** İlk deneme her zaman düşer; operatör onayladıktan sonra ajan çağrıyı yeniden dener. `deny` ve diğer harness'ler değişmez.

## ADR-011 · Makine dışı yedek: kullanıcının kendi hub'ı, istemci tarafı şifre, kanıtlı geri dönüş

**Bağlam:** `opengate backup` (NA-001/002) yalnız yerel ve elle; disk giderse defter de yedek de gider. #106 zamanlanmış yedeği
soruyordu. Barındırılan bulut yedeği sunan rakiplerde yedek satıcının sunucusunda durur; biz tersini seçiyoruz.

**Karar:** Yedek, senkronun kullandığı **aynı hub soyutlamasıyla** (folder/ssh/s3/webdav/git/http) kullanıcının **kendi** deposuna gider; yeni
taşıyıcı, yeni bağımlılık yok. Hub'a çıkan her bayt AES-256-GCM ile **makinede** mühürlenir (`src/backup-remote.ts`); düz metin yolu yoktur.

- **Anahtar:** `OPENGATE_BACKUP_KEY` (parola ≥ 16 karakter → scrypt) yoksa senkron taban anahtarı (HKDF). Yedek başına tuz = yedek kimliği.
  Anahtar kaybı = yedek kaybı; belge bunu açıkça söyler. Makine yanarsa anahtar zinciri de yanar, bu yüzden afet senaryosu için parola önerilir.
- **Yerleşim:** hub yalnız ekleme-only kayıt günlüğü (≤ 8 MiB blob, silme yok) olduğundan yedek iki uydurma "device" dizinidir: parça dizini
  (4 MiB'lık mühürlü parçalar) ve **en son** yazılan manifest dizini. Manifest yoksa yedek yoktur: yarım yükleme asla geri yüklenmez.
  AAD (rol + dizin + sıra) sayesinde parça başka bir yedeğe ya da başka bir yere taşınamaz.
- **Retention:** hub arayüzüne **isteğe bağlı** `purge(device)` eklendi (folder/ssh/s3/webdav). Senkron onu hiç çağırmaz; yalnız `--keep N` ve yalnız
  kendi yaptığı dizinlerde. `purge`'ü olmayan hub'da (git/http) hiçbir şey silinmez, çıktı bunu söyler.
- **Geri dönüş tatbikatı (`backup verify`):** indir → her parçanın GCM etiketi → boyut + sha256 → açılmış defterde **hash zinciri yürüyüşü**
  → baş (head) manifestle eşleşiyor mu. Eve hiçbir şey yazmaz. `restore` aynı tatbikatı koşar, **geçerse** yazar; dolu eve `--force`'suz yazmaz,
  `--force` ile eski dosyalar `.pre-restore-<damga>` adıyla **kenara alınır, silinmez**.
- **Zamanlama:** `backup schedule` crontab/systemd/launchd/schtasks satırını **yalnız basar**; sistem genelinde hiçbir şey kurmaz (kurmak operatörün adımı).
  Niyet `<home>/backup-remote.json`'a yazılır; `doctor` zamanlama varken son başarı > 26 saatse uyarır (zamanlama yoksa sessiz).

**Bedel, saklanmıyor:** hub sahibi dizin adlarını, kayıt sayısını ve boyutları görür (yedeğin varlığı ve kabaca büyüklüğü). `hub.get` bir dizinin tüm
kayıtlarını belleğe alır; çok büyük defterde (yüzlerce MiB) indirme o kadar bellek ister — parça başına `getOne` ileride. Yetim parça dizinleri
(yükleme manifest öncesi kesilirse) otomatik toplanmaz. Arşiv yalnız `ledger.db` ve `policy.json`; senkron cihaz anahtarları, vault ve `sync.json` bilerek dışarıda.
Yedeği senkron hub'ıyla **aynı yere** koymayın: ayrı bir klasör/kova kullanın.

## ADR-012 · `opengate update`: bildir + tek komutla doğrulanmış güncelleme, sessiz kurulum yok (01.11.2026)

**Bağlam:** Kapı, ajanın her oturumunda çalışan koddur. Kendini sessizce güncelleyen bir kapı, paketi (npm) ya da GitHub sürümünü yayımlayabilen
herkesin, kurulu her makinede gözetimsiz kod çalıştırması demektir (tedarik zinciri). Öte yandan elle `npm i -g` kullanıcıyı eski sürümde bırakıyor.
Eski `--auto on` (günlük zamanlayıcı ile `update --yes`) bu yüzden kapalı gelen ama açılabilen bir seçenekti; Emre'nin kararı: **bildir + tek komut, otomatik kurulum yok**.

**Karar:**
1. **Bildirim (değişmedi + genişledi):** günde en çok bir kez, 1,5 s tavanla, yalnız detached çocuk süreçte (`spawnRefresh`) ya da kullanıcının yazdığı
   `update`/`doctor`'da ağa çıkılır. Kapı/kanca yolu (`gate`, `hook`, `policy`) yalnız `update.json` önbelleğini **okur**; bu hem kaynak taramasıyla
   hem de gerçek bir `gate`/`hook` çağrısında sahte sunucuya istek gelmediğini sayan testle kilitlidir. Kaynaklar: npm `dist-tags` ya da GitHub
   sürümleri (varsayılan: önce npm, npm'de yoksa GitHub); kanallar: `stable` (yalnız `latest`/ön sürüm olmayan) ve `beta` (ön sürümler dahil), varsayılan
   kullanıcının sürümünden. Kapatma: `OPENGATE_NO_UPDATE_CHECK=1` ya da `update --check off`.
2. **`opengate update [--check] [--to <v>] [--channel] [--source] [--yes]`:** `--check` yalnız raporlar (mevcut → son, değişiklik özeti), hiçbir şey indirmez.
   Güncelleme: sürümü çöz → **bu ikilinin yaşadığı önek yazılabilir mi** (değilse indirmeden reddet; `sudo` yok) → indir → **doğrula** → kurulu sürümü
   `npm pack` ile önbelleğe (`<home>/update-cache/previous`) al (alınamazsa güncelleme yok) → `npm install -g --prefix <aynı önek> <tgz>` → yeni ikiliyle
   **öz-sınama** (`--version` beklenen sürümü verir, `help` çalışır; geçici `OPENGATE_HOME`) → başarısızsa **önceki tgz'yi geri kur** ve onu da sına.
   Deftere `GateUpdated {from,to,source,sha256}`; geri alma `UpdateRolledBack`. Sürüm değişimi hiçbir zaman sessiz değildir.
3. **Güven modeli (dürüst):** HTTPS (yalnız loopback için düz http) ve GitHub deposu kodda sabit. **GitHub:** tgz, aynı sürümün `SHA256SUMS`
   dosyasındaki satırla (ve API'nin varsa `digest`'iyle) eşleşmeli; bu bozulmayı/değiştirilmiş varlığı yakalar, **depoyu ele geçirmiş birinin yayımladığı
   sürümü yakalamaz**. **npm:** tgz, kayıt defterinin `dist.integrity` (sha512) değeriyle eşleşmeli; sürüm `dist.attestations` taşıyorsa in-toto
   konusunun sha512'si tgz ile eşleşmeli (dosyayı imzalayan derlemeye bağlar). Sigstore imza zincirini **doğrulamıyoruz** (bağımlılık yok):
   bunun için `npm audit signatures`. Eksik SHA256SUMS/integrity = reddet. Yani koruma bozulma + takas içindir; kötü niyetli sürüm için son savunma
   öz-sınama, geri alma ve defter makbuzudur.
4. **Yönetişim:** ajan Bash'ten `opengate update` koşarsa `ask` ("Changes the gate's own governance"; `GOVERNANCE_VERBS`). Serbest kalanlar:
   `update --check` (yalnız rapor), `update schedule` (yalnız yazdırır), `update --refresh` (bildirimcinin çocuğu). `--check on|off` ve `--auto off` ask.
   İnsan terminalden koşar.
5. **Zamanlama:** `update schedule` cron/systemd/launchd/schtasks satırlarını **yazdırır**, kurmaz; satırlar yalnız `update --check` çalıştırır.
   `--auto on` reddedilir; `--auto off` eski sürümlerin kurduğu zamanlayıcıyı kaldırır. `setup` artık otomatik güncelleme sormaz.
6. **Kablolama:** güncelleme kanca/eklentileri yeniden yazmaz. `doctor`, Hermes eklentisini bu sürümün şablonuyla karşılaştırır ve farklıysa
   (advisory, hata değil) `opengate init --harness hermes` önerir; `update` çıktısı da `init` hatırlatır.

**Bedel / sınırlar:** Geri alma, bozuk ama `--version` veren bir sürümü yakalayamaz (öz-sınama sığ). Önceki sürümün bağımlılıkları geri kurulumda
kayıt defterinden yeniden çözülür (şu an bağımlılık yok). Windows'ta çalışan ikili dosyayı değiştirme denenmedi (yalnız POSIX testli). Özel depo
için `GH_TOKEN`/`GITHUB_TOKEN` gerekir. `doctor --quick` yok; öz-sınama kendi sınamasını yapar.

## Veri modeli

### `events` (F0, `user_version=1`)

| Sütun | Tip | Not |
|---|---|---|
| `id` | INTEGER PK | monoton; zincir sırası |
| `ts` | TEXT ISO-8601 | yazım anı |
| `agent` | TEXT | adaptör adı |
| `session_id` | TEXT | harness oturumu |
| `event_type` | TEXT | `PostToolUse`, `UserPromptSubmit`, `SessionStart`, `Stop`, **`GateDecision`** (F3) |
| `tool_name` | TEXT? | |
| `payload` | TEXT? JSON | 32 KB'ta kırpılır, `__opengate_truncated` işaretli |
| `cwd` | TEXT? | |
| `prev_hash` / `hash` | TEXT | SHA-256 hex; `hash` UNIQUE |

`GateDecision.payload` = `{ outcome: "allow"|"deny"|"ask", reason, via?, approvalNonce?, latencyMs }`.

### F1 eklemesi (`user_version=2`)

- `events.payload_bytes INTEGER` — payload'ın **kırpılmadan önceki** boyutu.
  İsraf hesabı bunu kullanır; kırpılmış satırlarda `originalBytes` işaretinden
  geriye doldurulur. Analiz artık JSON ayrıştırmadan maliyet bilir.

### F2 eklemeleri (`user_version=3`) — beyin

- `memories(id, kind, content, scope, confidence, created_at, superseded_by?)`
  — `scope`: proje dizini ya da `global`. Silme yok; eskiyen olgu `superseded_by` alır.
- `memory_sources(memory_id FK, event_id FK)` — **çoktan-çoğa; her hafıza en az bir
  makbuza bağlı olmak zorunda.** Kaynaksız olgu yazılamaz (CHECK yerine yazım
  yolunda zorlanır, testi var). Tezin kendisi bu satırdır.

### F3 eklemesi (`user_version=4`) — kapı

- `approvals(id, event_id FK→events, nonce UNIQUE, channel, requested_at, answered_at?, answer?, answered_by?)`
  — kapı kararının insan tarafı; tekrar oynatmaya kapalı.

### F4 eklemeleri

- `sessions` görünümü (VIEW): oturum başına ilk/son olay, araç sayısı — panel için.
- `anchors(id, chain_head_hash, anchored_at, target)` — zincir başının dış bir yere
  (git commit, bulut) mühürlendiği anlar (tehdit T-1).

---

## Yapılandırma çözümleme sırası

| Ne | Sıra |
|---|---|
| Veri dizini | `OPENGATE_HOME` → `~/.opengate` |
| Politika | ev (`$HOME_DIR/policy.json` → yerleşik) **sonra** proje (`$cwd/.opengate/policy.json`, yalnız sıkılaştırır) |
| Telegram | `OPENGATE_TELEGRAM_TOKEN`, `OPENGATE_TELEGRAM_CHAT_ID`, `OPENGATE_TELEGRAM_API` (test) |
| Kapı süresi | `OPENGATE_GATE_DEADLINE_MS` → 120000 |

Ortam değişkeni > dosya > yerleşik. Gizli değerler (token) **yalnız** ortam
değişkeninden okunur; dosyaya yazılmaz.

---

## Performans bütçesi

| Yol | Hedef | Ölçüm yöntemi |
|---|---|---|
| `opengate hook` (kayıt) | p95 < 60 ms süreç ömrü | `hyperfine` ile 100 sahte olay |
| `opengate gate`, `allow` yolu | p95 < 60 ms | aynı |
| `opengate gate`, `ask` yolu | insana bağlı; iç tavan 120 s | — |
| `opengate waste`, 100k olay | < 3 s | sentetik defter |
| `recall()` (F2), 10k olgu | p95 < 50 ms | MCP çağrısı; aşarsa indeks/FTS gerekir |
| `opengate verify`, 100k olay | < 2 s | sentetik defter |
| Defter büyümesi | ~1 KB/olay ortalama (kırpma sayesinde) | `stats` çıktısı |

Bütçe aşılırsa ADR-002'nin daemon adımı öne çekilir.

## ADR-013 · Sayaçlar okunamazsa `when` kuralları ASK'a düşer, atlanmaz (fail-closed) (02.11.2026)

**Sorun.** `when` kuralları (calls_this_session, bütçeler) sayaç ister. Ledger, yük altında 5 sn'lik `busy_timeout` sonrası meşgul kalırsa sayaç rezervasyonu hata verir; kapı o kuralları **atlıyordu** (fail-open). Ürün sözü fail-closed olduğu için bu bir ihlaldi (todo #147; `budget-race.test.ts` bunu "tasarım gereği" diye belgeliyordu).

**Karar.** Sayaç okuması/rezervasyonu hata verirse kapı (ve runner'ın SSH yargısı) `Counters.unavailable = "counters unavailable: ledger busy"` işaretli bir yer tutucu verir. Bu durumda:
- Eşleşen (araç/argüman/ajan koşulları tutan) ve `when` içeren her kural kendi eylemi (allow/deny/route) yerine **ask** üretir; gerekçe `counters unavailable: ledger busy`. Uydurma sayılarla ne deny ne allow verilir, atlama da yoktur.
- Sonradan eşleşen **düz `deny`** kuralı yine kazanır (ask, deny'ı yumuşatamaz). Yerleşik deny-önce sırası değişmez.
- `when` içermeyen kurallar ve `when` hiç yoksa (sayaçlar zaten okunmaz) hiçbir şey değişmez; ledger hiç yoksa (test double) eski davranış: kural eşleşmez.
- Hermes'te ertelenmiş onay (ADR-010) sayesinde ask hemen döner; başsız ortamda ask = deny (mevcut tablo).

**Sonuçlar.** Yük, fazladan bir allow'a değil en fazla bir ask'a yol açar. `budget-race.test.ts` re-run hafifletmesi olmadan katıdır: 2'den fazla allow asla olmaz; kapı "counters unavailable" derse bozulma sayılıp tam 2 allow şartı aranmaz. Enjekte hata birim testleri: `gate.test.ts`, `policy.test.ts`. Parite sayıları değişmez (3469/403/27/809).
## ADR-015 · Kill switch (`halt`/`resume`) ve her politika değişikliği için `PolicyChanged` makbuzu (02.11.2026)

**Numara notu:** beta.4 entegrasyonunda çakışan ADR numaraları düzeltildi: 013 `when` fail-closed, 014 yerel gömme, 015 halt/makbuz.

**Bağlam:** (1) Kapı politikayı her çağrıda okur ama dosyanın ne zaman ve neyle değiştiği (betikle, editörle, `prune --apply` ile, bir eşten gelen
senkronla) yalnız kullanıcı politikası için ve kısa hash'le izleniyordu (S-017); backlog #80. (2) Koşan ajanları hemen durduracak bir yol yoktu:
`record off` kaydı, `away` onay kanalını değiştirir, ikisi de çağrıyı durdurmaz.

**Karar — PolicyChanged:**
1. Kapı yüklenirken (ve politika yazan CLI fiillerinin önünde/arkasında) kullanıcı + proje politikasının **tam SHA-256**'sı son görülenle karşılaştırılır;
   fark = bir `PolicyChanged {path, scope, before_sha256, after_sha256, diff_summary, actor, via}`. Tespit hash ile olduğundan dışarıdan düzenleme de yakalanır.
2. `diff_summary` `policyChanges` (senkron katmanıyla aynı "gevşetti/sıkılaştırdı" tanımı) + `allowHosts` farkından üretilir ve `redact()`'ten geçer;
   `via` duyurulmuşsa fiil (`cli:policy prune --apply`, `sync:<cihaz>:<n>`), değilse `out-of-band`; `actor` ortamdan türer (`src/actor.ts`), bayrakla verilmez.
3. Başvuru = `policy-seen.json` önbelleği; yoksa **son makbuz** (önbelleği silmek sahte bir "ilk görülen" üretmez). Makbuz önce, önbellek sonra yazılır.
4. `policy diff --since <id>`: makbuzları ve dosya başına net farkı (içerik-adresli projeksiyon anlık görüntülerinden) okur. Salt okuma.
**Sınır:** makbuz *olduğunu* ve *neyin* değiştiğini söyler, yazmayı engellemez (tamper-evident, tamper-proof değil). Zamanın kendiliğinden geçmesiyle
bitmesi (süresi dolan timed allow) değişiklik değildir. Net fark `allowHosts`'u kapsamaz (projeksiyonda yok); tek tek makbuzlar kapsar.

**Karar — halt/resume:**
1. Durum `$OPENGATE_HOME/halt.json` (`halted`, `at`, `until`, `reason`, `by`). `resume` dosyayı silmez, `halted:false` ve daha yeni `at` yazar:
   kim/ne zaman izi kalır ve senkron iki durumu sıralayabilir. `until` kendiliğinden biter; **okunamayan dosya = halt** (fail-closed).
2. Kapıda ayrıştırmadan hemen sonra, politikadan, moddan ve onaylayıcıdan **önce** değerlendirilir: izinli araç (varsayılan `Read`/`Glob`/`Grep`; ev
   politikasında `haltAllow`, proje politikası okunmaz) ve her yol argümanı projenin içinde değilse `deny "halted by operator"`. Geçen okuma normal karardan
   geçer — halt yalnız sıkılaştırır. MCP ve ACP vekilleri her çağrıyı reddeder.
3. **Yalnız insan:** CLI, ajan kimliğini ve terminalsiz (kimliği silinmiş ajandan ayırt edilemeyen) çalıştırmayı reddeder (`agentRefusal`); kapı da `halt`
   (`halt status` hariç), `resume` ve `halt.json`'a her yazma için `ask` der (`GOVERNANCE_VERBS`, `GOV_STATE`). Halt sırasında Bash/Write zaten kapalıdır.
4. **Cihazlar arası:** durum, politika katmanının kayıt zincirinde ikinci bir op türü (`HaltChanged`) olarak imzalı + şifreli gider; yeni katman/tel biçimi yok.
   Sıra: origin zamanı, sonra cihaz (politika katmanıyla aynı). `sync.policy: "local"` bunu **kapatmaz** — cihazın vazgeçebildiği bir durdurma durdurma değildir.
   Eski sürümdeki eş kaydı görünür biçimde reddeder (uygulama hatası "refused" olarak raporlanır), sessizce yok saymaz. Yayılma senkron hızındadır (ajan ya da sonraki çekme), anlık değil.
5. Görünürlük: `doctor` (başarısız "halt" denetimi), MCP `status`, panel lambası, `halt status`; makbuzlar `HaltSet`, `HaltCleared`, `HaltPublished`,
   `HaltSyncApplied`, `HaltSyncSuperseded`, `HaltSyncRefused`.
**Sınır:** ajan aynı kullanıcıdır; kapı dışından `halt.json`'ı düzenleyebilir — kapı alarm'dır, kafes değil (CLAUDE.md kural 3).
## ADR-014 · Daemonsuz yerel gömme: operatörün kurduğu çalışma zamanı, sha256 sabitli model, "ekle" kaynaşımı (02.11.2026)

**Bağlam:** Anlam araması Ollama (bge-m3) ister; çoğu makinede Ollama yok, recall kelime-yalnız. Kelime yolu 31/33; kaçırdığı ikisi ve Türkçe→İngilizce sorular kelime dağarcığı boşluğu. Benzer bir ürünün avantajı beyin genişliği; Golden Gate "anahtarsız, yerel, özel" kalmalı.

**Karar:**
1. **Sağlayıcı `local`** (`OPENGATE_EMBED=local` ya da ev politikası `embed: {"provider":"local"}`), **varsayılan kapalı**. Tek model sabit: `Xenova/paraphrase-multilingual-MiniLM-L12-v2` (int8 ONNX, 384 boyut); ad yapılandırılamaz çünkü dosyaları sabitlenmiş.
2. **Çalışma zamanı bağımlılık değil:** `@huggingface/transformers` (~700 MB, yerel onnxruntime) paketin `dependencies`ine **girmez**; operatör `npm install --prefix <home>/embed-runtime @huggingface/transformers` ile kurar. Yoksa gömücü hata verir, recall kelime-yalnız kalır.
3. **Ağ yalnız rızayla:** model `opengate embed --local --yes` ile bir kez indirilir (4 dosya, ~135 MB, sabit URL, dosya başına sha256; uyuşmayan dosya silinir ve reddedilir). `--yes` yoksa komut yalnız ne indireceğini söyler. Çalışma anında `allowRemoteModels=false`. `--verify` yeniden hash'ler. Politika dosyasını komut yazmaz.
4. **Kapı yoluna girmez:** yalnız recall/search/`embed` kullanır. Model ilk kullanımda yüklenir (3–5 s); `timeoutMs` (8 s varsayılan) dolarsa o çağrı kelime-yalnız yanıtlanır, yükleme arka planda sürer. Tek-atımlık CLI `recall` her seferinde yükler → asıl fayda uzun yaşayan MCP sunucusunda; CLI için önce `opengate embed` ile vektörleri doldurun.
5. **Kaynaşım "ekle":** yerel sağlayıcıda kelime isabetleri yerinde kalır, anlam-yalnız komşular sona eklenir (RRF gerçek beyinde doğru olguyu 0,74→0,66 MRR itti). Ollama yolu RRF'te kalır, davranışı değişmedi. Taban 0,56 (gerçek beyinde ölçüldü; ablasyon tabanı 0,48–0,54 aşırı uyumdu).
6. Metin gömülmeden önce `redact()`; vektörler `fact_embeddings`te model adıyla anahtarlı (Ollama vektörleriyle karışmaz).

**Sonuç (docs/measurement.md §5.81):** EN 32/33 (kelime 31/33), TR→EN 13/33 (1/33), distraktör 0/330 ve 0/990, gerçek beyinde kayıp 0. **Maliyet:** ~835 MB disk, ~600 MB RSS, 3–5 s yükleme. **Reddedilenler:** e5-small (ayırt etmiyor), bge-m3 (5× yavaş, 570 MB, MiniLM'den iyi değil), çalışma zamanını paketlemek (735 MB), otomatik indirme. **Bilinen sınır:** notlar/belgeler için taban ölçülmedi (0,75 = fiilen kapalı); model sürüm sabitleme sha256 iledir, HF'in `resolve/main` adresi değişirse indirme reddedilir (güvenli hata).

## ADR-016 · Sır vektörü kilidi: `secrets: "lockdown"` — dosya araçları + kabuk okuyucuları, varsayılan-red fiil denetimi (02.11.2026)

**Bağlam:** Harness'lerin yerleşik deny'ı `.env` için işlemiyor (anthropics/claude-code#24846, #8961); GG'nin her zaman açık K1 kuralları yalnız
kabuk okuyucularında ve yalnız dotenv/MCP için `ask` diyor; `Read`/`Grep`/`Glob` ile `~/.aws/credentials`, `~/.netrc`, ssh anahtarı serbest
(ölçüm: 343 kabuk + 100+ dosya-aracı vektörü `allow`). Landscape önerisi #9 / backlog #91 ailesi.

**Karar:**
1. **Opt-in, kod düzeyinde.** `Policy.secrets = "lockdown"` (ev ya da proje dosyası — yalnız sıkılaştırır) veya `OPENGATE_SECRETS=lockdown`.
   `firstMatch` başında, hiçbir kuraldan önce, `secret-lockdown.ts` sorulur; isabet = `deny`. Cedar paketi seçilmedi: Cedar alt-kümesi yalnız `like`
   glob'u bilir; glob/symlink/ayrıştırma gerektiren bir kapı regex kuralına da Cedar'a da sığmaz. (Mevcut `lockdown` paketi "yalnız oku" modudur,
   ad çakışmasın diye bu bayrak politika alanıdır.)
2. **Ne sır:** `.env*`/`.envrc` (son sonek şablonsa değil), `.mcp.json`, `.claude.json`, `.cursor|.vscode/mcp.json`, `.aws/credentials`, `.aws/sso/cache`,
   `.config/gh/hosts.yml`, `.docker/config.json`, `.netrc`, `.git-credentials`, `~/.ssh` altında `.pub` olmayan özel anahtar, `/proc/<pid>/environ`.
3. **Dosya araçları:** Read/NotebookRead/Grep(path, glob)/Glob(pattern, path) + bilinmeyen araçlarda yol-benzeri alan adları (MCP dosya sistemi sunucusu).
4. **Kabuk — varsayılan-red:** tırnak-duyarlı ayrıştırma → parça (`; | & ( )`, `$(…)`, backtick) → kelime. Parçada sır adı geçiyorsa *fiile* bakılır:
   yalnız içeriği gösteremeyen fiiller geçer (ls, rm, chmod, touch, test, `git add|commit|status…`, hedef olarak cp/mv, çıktı yönlendirmesi, `source`,
   `--env-file`, `ssh -i anahtar`). Listede olmayan her fiil (cat, less, grep, awk, base64, tar, zip, python -c…) `deny` — okuyucuları saymaya çalışmaktan
   daha sağlam. Tırnaklı metin veri sayılır (`grep "cat .env" x`) — fiil onu çalıştırmıyorsa (`bash -c`, `eval`, `python -c`) ya da içinde `$(…)` yoksa.
5. **Yol hileleri:** `./`, `//`, `..`, `$HOME`/`~`, `''`, ters-bölü, süslü parantez genişletme, büyük/küçük harf (macOS), glob (kabuk kuralı: `*` nokta-dosyasını
   eşlemez; aday listeye karşı sağdan hizalı bölüm eşlemesi), symlink (lstat+realpath, çağrı başına ≤40 yoklama), tırnak içindeki glob karakteri maskelenir.
6. **Doktor ipucu:** kapalıyken `secret lockdown: off (opt-in)` + düzeltme satırı; hata değil.

**Ölçüm (gerçek defter yeniden oynatma, kopya üzerinde, 5481 kapılı çağrı):** yeni deny 3 (%0,05): `grep … ~/.hermes/.env` (doğru pozitif), kesik özet kaynaklı
heredoc (yeniden-oynatma yapay etkisi, canlı kapı gövdeyi atar), betik metninde `git show HEAD:.env` (yorumlayıcı + sır adı = okuma sayılır). İlk taslak 44
verirdi; 41'i düzeltilen yanlış pozitifti (ssh -i, tırnaklı veri, regex noktası). Tam ayrıntı `docs/measurement.md`.
**Sınır:** dizin-geniş okuma (`tar czf x .`, `grep -r KEY .`) dosyayı adlandırmaz; `printenv`/`env` dosya değil ortam; aynı satırda oluşturulup okunan symlink
(`ln` kuralı yakalar, ama link hedefi henüz yok). Kapı, kafes değil.

## ADR-017 · MCP araç tanımı: pinleme zaten vardı — eklenen: okunabilir fark, enjeksiyon işareti taraması (flag-only) (02.11.2026)

**Bağlam:** Pinleme (`mcp-pins.ts`, migrasyon v22: araç adı+açıklama+inputSchema+tüm alanların SHA-256'sı, ilk görüşte makbuz, değişince `toolManifestChange`
ask/deny/allow) beta.4'te mevcuttu. İki boşluk kaldı: (1) onaylayıcı "1 changed" görüyordu, *ne* değiştiğini değil — rug-pull'da insanın karar vermesi için
fark gerekir; (2) araç açıklamalarında ve çıktılarında enjeksiyon işareti taraması yoktu (LiteLLM/Snyk agent-scan'de var; landscape önerisi #5).

**Karar:**
1. **Fark için "yüz" (facet).** Hash tek yönlüdür; önceki metni saklamak gerekir. Her yeni/değişen araç için ayrı `McpToolSnapshot` makbuzu:
   redakte+kırpılmış (600 krk) açıklama, özellik adları, `required`, inputSchema ve "diğer alanlar" için 12 haneli özet. Pin makbuzlarına **konmaz**
   (32 KiB yük sınırı ve ayrıştırma riski); snapshot yazılamazsa yalnız fark "önceki yok" der (fail-open). Fark, ESKİ hash'in snapshot'ına karşı kurulur.
2. **İki görünüm.** İnsan (onay özeti, ≤2400 krk): açıklama `[-eski-][+yeni+]`. Ajan (hata mesajı) ve `McpToolDiff` makbuzu: **yalnız yapı** — ad, özellik adı,
   "açıklama değişti (a → b krk)". Gerekçe: ajanın hiç görmediği zehirli metin, hata mesajıyla ona ulaşmasın; makbuz de sonradan `search`/`context` ile ajana okunabilir.
   İşaret taramasına takılan açıklama snapshot'a **yazılmaz** (yalnız bellekte, onaylayıcıya).
3. **Tarama = bayrak, engel değil.** `tool-scan.ts`: output-screen'in üç üslup ailesi (override/addressee/stealth) + `hidden-tag` (`<IMPORTANT>`…), `invisible`
   (sıfır genişlik/bidi/tag karakterleri), `secret-path` (`~/.ssh`, `.env`, `id_rsa`, `mcp.json`), `exfil` ("önce … oku … şu parametre olarak geçir" **ve** hassas nesne).
   Açıklama: `ToolDescriptionFlagged {server, tool, hash, kinds, fields}` — (sunucu, araç, pin hash) başına süreç başına bir kez. Çıktı: `OutputFlagged {via: "mcp-proxy"}`
   (çıktıda yalnız override/addressee/stealth/hidden-tag/güçlü-görünmez; sıfır genişlik boşluk web metninde yaygın). Makbuzlar metin taşımaz. Engelleme pinin işi:
   değişen açıklama ask/deny'a düşer; işaretli ama değişmemiş (ilk görüş) açıklama yalnız bayraklanır.
4. **Model-free.** İsabet ölçütü yok: çıktıdaki oran `OutputFlagged` hook yolunun ölçümüyle (§5.35) aynı ailedir. Kaçırma: bu üslupları kullanmayan enjeksiyon geçer — duman alarmı.
**Ölçüm:** gerçek defterde `mcp*` PostToolUse çıktısı yalnız 7 (0 bayrak) — örneklem küçük, FP oranı hakkında bir şey söylemez; yanlış-pozitif koruması test listesiyle (dürüst açıklamalar) yapıldı.

## ADR-018 · İmzalı zincir başı + harici çıpa: `opengate anchor` / `verify --anchor` (02.11.2026)

**Bağlam:** Hash zinciri satırın *yerinde* düzenlenmesini yakalar; zincirin bir satırdan itibaren **tüm hash'leri yeniden hesaplanarak** baştan yazılmasını
yakalamaz (hash fonksiyonu açık kod, anahtar yok). README "tamper-evident" diyor; yerel kullanıcı zinciri yeniden yazarsa kanıt yok. Landscape önerisi #4.

**Karar:**
1. **Çıpa = {head, lastId, count, ts, keyId, publicKey, sig}.** `sig` = Ed25519 imzası, `canonicalJson` (mevcut `canonical-json.ts`) üzerinden; yeni bağımlılık yok.
   İmza anahtarı cihaz başına `<home>/anchor/device-ed25519.key` (0600; ilk kullanımda üretilir). Mevcut sync X25519 anahtarına bağlanmadı: o anahtar
   anlaşma anahtarı, imza yapmaz ve eşler arası dağıtılır; çıpa imzası cihaza özgü olmalı. `keyId` = açık anahtarın sha256'sının ilk 16 hex'i.
2. **Yerleşim:** her zaman `<home>/anchor/heads/anchor-<id>.json` (yerel kopya); `--file <yol>` (+ `<yol>.sha256` = çıpa dosyasının özeti, RFC 3161
   `openssl ts -query -digest … -sha256` için hazır — **ağ çağrısı yok, zaman damgası yetkilisi seçilmedi**); `--git [etiket]` = anotasyonlu `og-anchor-<id>` etiketi,
   mesajı çıpa JSON'u. Etiketi itmek kullanıcıya bırakıldı (CLI hiçbir yere göndermez). `ChainAnchored` makbuzu hedef türlerini kaydeder.
3. **Doğrulama:** (a) imza geçerli ve `keyId` açık anahtarla tutarlı; (b) imzalayan = bu cihazın anahtarı ya da `--pubkey` ile adı verilen — kendi anahtarını gömen sahte çıpa
   hiçbir şey kanıtlamaz, bu yüzden anahtar karşılaştırması zorunlu (yerel anahtar yoksa ve `--pubkey` verilmediyse **başarısız**, "imzalayan doğrulanmadı"); (c) olay #lastId
   var ve hash'i çıpadakiyle aynı (kısalmış defter / yeniden yazılmış tarih ayrı mesajlarla); (d) tüm zincir `ledger.verify()` ile sağlam. Çıpadan sonraki olaylar normaldir.
4. **Sınırlar (yazıldı):** çıpa yalnız defterin yanında duruyorsa, ev dizinine yazabilen saldırgan hem defteri hem çıpayı hem anahtarı değiştirir — koruma dışarı taşınan kopyadadır.
   Anahtar düz dosya; imza "bu cihaz yaptı" der, donanım anahtarı değil. Hash'leri bilerek yeniden tabanlayan bir işlem eski çıpaları geçersiz kılar (tasarım gereği); bugün böyle bir işlem yok (şifreleme yeniden-mühürü düz metin hash'ini korur).
   Çıpa bir *zaman* kanıtı değildir (ts imzalayanın beyanı); bunun için harici RFC 3161 damgası gerekir (yapılmadı).
**Ölçüm:** gerçek defter kopyası (39 121 olay): `anchor` 1 s, `verify --anchor` 3,6 s; testler: düzenlenmiş satır, kısaltma, yeniden-hash'lenmiş tam yeniden yazım, yanlış/yabancı anahtar, git etiketi gidiş-dönüş, CLI uçtan uca (13 test).

## ADR-019 · OTel GenAI dışa aktarım: `opengate export --otel` — ledger → span, varsayılan çevrimdışı dosya (02.11.2026)

**Bağlam:** Langfuse/Phoenix/Datadog gibi arka uçlar OTLP konuşur; GG'nin kanıtı (kim hangi aracı çağırdı, kapı ne dedi) başka yerde gözlemlenemiyordu. Rekabet değil entegrasyon
(landscape önerisi #2). Dikkat: **GenAI semantik kuralları çekirdek `semantic-conventions` deposundan `open-telemetry/semantic-conventions-genai` deposuna taşındı** (çekirdek v1.44.0;
eski opentelemetry.io sayfaları "Moved" uyarısı veriyor) ve kullanılan her GenAI özniteliği **Development** durumunda — adlar değişebilir.

**Kaynak (okunma 02.11.2026):** `execute_tool` span'i: ad `execute_tool {gen_ai.tool.name}`, tür INTERNAL, `gen_ai.operation.name`, `gen_ai.tool.name|type|call.id|description|call.arguments|call.result`;
`invoke_agent` işlemi; `gen_ai.agent.name`, `gen_ai.conversation.id`; `error.type`. İçerik (argüman/sonuç) için kural: "varsayılan olarak yakalanmamalı" (opt-in).

**Karar:**
1. **Eşleme:** oturum → bir trace (traceId = sha256("opengate:"+oturum)[:32]); kök `invoke_agent {ajan}` (oturumdaki en sık ajan; süre = ilk–son olay; `gen_ai.conversation.id` = oturum);
   her kapılı çağrı (`GateDecision` ↔ sonraki eşleşen `PostToolUse`/`PostToolUseFailure`, replay'deki özet eşlemesiyle; reddedilen çağrının sonucu yok) → çocuk `execute_tool {araç}`.
   spanId = sha256(oturum:olay-id)[:16] → aynı defter bayt-bayt aynı çıktıyı verir.
2. **Semconv'un sözü olmayan** (kapı kararı, politika eylemi, gerekçe, olay id'si, zincir hash'i) `opengate.*` altında. Reddedilen çağrı = status ERROR + `error.type=opengate.denied`
   (işlem gerçekleşmedi); araç hatası `error.type=tool_error`. `gen_ai.tool.type` hepsi için `function` (harness istemci tarafında çalıştırır; MCP için `extension` ayrımı yapılmadı).
   `OutputFlagged`, `ToolDescriptionFlagged`, `McpTool*`, `PolicyChanged`, `HaltSet/HaltCleared`, `ChainAnchored` makbuzları kök span'in event'i.
3. **Gizlilik:** argüman/sonuç yalnız `--content` ile ve `redactValue` + 4 KiB kırpma sonrası; varsayılan dışarı çıkan: araç adı, karar, gerekçe (redakte, 300 krk), kimlikler.
4. **Taşıma:** OTLP/JSON (int64 alanlar dizge, id'ler hex). Varsayılan çevrimdışı dosya (`opengate-otel-<ts>.json`, 0600). `http(s)://` hedefi `<url>/v1/traces`'e 500'lük gruplarla POST;
   üst bilgiler `OTEL_EXPORTER_OTLP_HEADERS`'tan; 15 s zaman aşımı; HTTP ≥400 = hata, sessizce yutulmaz. Ağ yalnız kullanıcı URL verdiğinde. `OtelExported` makbuzu (sayılar, hedef türü, içerik açık mı).
   Protobuf ve gRPC yok (bağımlılık yok; JSON-HTTP her OTLP toplayıcıda açık).
**Ölçüm:** gerçek defter kopyası → 5 839 span / 137 trace (6 MB); testler: eşleme, öznitelik adları, zamanlar, belirlenimcilik, içerik kapısı + redaksiyon, toplu POST, reddeden toplayıcı, CLI dosya/varsayılan.
**Sınır:** gerçek bir toplayıcıya (Collector/Langfuse/Phoenix) uçtan uca yükleme denenmedi — yalnız yerel sahte HTTP sunucuya; semconv Development: şema URL'si yayımlanmadı (depoda "TODO").

## ADR-020 · n/a v2: kaybolan 809 n/a vektörünün bilgi amaçlı, ratchet-dışı karşılığı (02.11.2026)

**Bağlam:** Harici karşılaştırma paketindeki 809 n/a satırının özgün `input`'u yok (`na: true`). Harici paketin testlerini çalıştıran bir çıkarıcı (komutlar çalıştırılmaz) 450 benzersiz iç komut üretti; 201'i tek etiketli. Harici paket ve çıkarıcı yayımlanmaz.

**Karar:**
1. Bu 201 satır, yayımlanmayan bir dosyada tutulur (`docs/tests/parity-vectors-na-v2.json`, id `N2-nnn`, `source`, varsa `note`); dosya yoksa ilgili test ve rapor satırı atlanır. **id'ler eski P-id'leriyle eşlenmez**; eski n/a satırları silinmedi.
2. `parity-battery.mjs` bunları `decide()` ile koşturur ve ayrı satırda bildirir; **ratchet'e girmez** (etiketler sezgisel, %7 hata). Tek sert kural testte (`src/parity-na-v2.test.ts`): her WEAKER satırın yazılı bir sınıflandırması (`note`) olmalı.
3. WEAKER'lar `non-gap` / `by design` / `closed by opt-in` olarak sınıflandı; STRICTER'lar `intentional`.

**Sonuç / sınır:** Bilgi, kapı değil; etiket kalitesi ≥%95 olmadan ratchet'e alınmaz. Çıkarıcı betikleri depoda değil.

## ADR-023 · `init --profile lite`: yalnız kapı + defter, manifest hash'i makbuzlu (02.11.2026)

**Bağlam:** `init` her zaman tam kurulumu yapar: 7 olay tipinde kanca, oturum ipucu, `Stop` kapanışı, istem kaydı, izin kancası, skill dosyası, MCP kaydı. Yalnız
"tehlikeli çağrıyı kapıda durdur ve zinciri tut" isteyen biri için bunların her biri ek süreç ya da ek dosya (NC-001).

**Karar:**
1. `opengate init --profile lite|full` (varsayılan `full`, davranış değişmez). **lite = iki kanca:** `PreToolUse` → `gate`, `PostToolUse` → `hook` (kayıtçı). Skill, MCP
   kaydı, `SessionStart`/`Stop`/`UserPromptSubmit`/`PreCompact`/`PermissionRequest` kancası, Codex rehberi yok. Beyin ve MCP sonradan `init` (full) ile eklenir;
   `wireInto` kendi eski girdilerini değiştirir, kapı ikilenmez (test).
2. Lite yalnız `claude-code` ve `codex` için; diğer harness'ler zaten kendi eklenti biçiminde (Hermes, OpenClaw…) ve dilimlenemez → çıkış 2, açık mesaj.
3. **Manifest** (`src/profile.ts`): profil, kanca listesi (olay, eşleyici, alt komut — makineye bağlı yol yok), dosya listesi (boş), `mcp:false`, `skill:false`. Kanonik JSON'un
   sha256'sı `ProfileInstalled` olayına (`manifest_hash`, manifest, sürüm, harness'ler) yazılır; `init` hash'i ve makbuz numarasını basar. "Ne kuruldu" hatırlama değil karşılaştırma.
**Sınır:** hash kurulumun *istenen* şeklini söyler; sonradan elle düzenlenen `settings.json`'u yakalamak `doctor`'un işi. Ölçüm: docs/measurement.md §5.87.

## ADR-024 · Kararlı ajan kimliği: harness + cihaz + ad (02.11.2026)

**Bağlam:** Defterin `agent` sütunu yalnız ad; aynı adı iki cihazda iki harness taşıyabilir, politika `agent` alanı yalnız ada bakıyordu (NC-002).
**Karar:**
1. Kimlik `harness/ad@cihaz` (ad harness'in kendisiyse `harness@cihaz`). Cihaz: `OPENGATE_DEVICE` ya da hostname'in `[a-z0-9-]`ya sıkıştırılmışı. Harness: `OPENGATE_HARNESS`, yoksa ad, yoksa ortamdan.
2. **`agent` sütunu ad olarak kalır** — göç yok, eski satırların anlamı ve hash malzemesi değişmez. Kimlik her `SessionStart` olayında `payload.ident` olarak bir kez damgalanır;
   `log`/`stats`/panel gösterir (yalnız görüntü, politika için güvenilmez).
3. Politika `agent` belirtimi genişledi (`agentSpecMatches`): `reviewer` (ad — eski anlam), `claude-code@laptop` / `claude-code/reviewer@laptop` (tam kimlik), `harness:codex`, `@laptop`. Kapı kimliği karar işçisine `agent: agentId` ile geçirir.
**Sınır:** kimlik ortam değişkeninden gelir; ortamını yazabilen ajan taklit eder (tamper-evident, tamper-proof değil — CLAUDE.md kural 3). Politika eşleşmesi bunu aşmaz, yalnız doğru kimliği doğru kurala bağlar.

## ADR-025 · Adresli, makbuzlu devir (`handoff`) ve dağıtım-ret matrisi (02.11.2026)

**Bağlam:** Bir ajan işi başkasına metinle bırakınca ne, kimden, kime, hangi Git durumunda bırakıldığı kayıtsızdı; hedef ajanın bunu görmesinin yolu yoktu (NC-003, NC-004). Ajandan ajana
metin ayrıca bir istem-enjeksiyonu kanalıdır.

**Karar:**
1. Üç defter olayı, tablo/daemon yok: `Handoff` (gönderen kimliği, hedef **ad**ı, görev, ≤20 dosya, **Git durumu**: HEAD, dal, kirli sayısı ve HEAD+porcelain+tam diff'in sha256'sı), `HandoffAck`
   (`accepted|done|declined`, `handoff` kimliğine işaret), `HandoffDenied` (reddedilen dağıtım ya da yanlış ajanın ack'i). Durum = son ack; `done`/`declined` son.
2. CLI: `opengate handoff --to <ajan> --task "…" [--file f]…`, `handoff list [--to] [--open]`, `handoff ack <id>`. MCP: `handoffs` (okur; varsayılan çağıranın açıkları) ve `handoff_ack`
   (yazar, makbuzlu, `readOnlyHint:false`). MCP araç sayısı 26 → 28, şema bütçesi 1600 → 1700 jeton (ölçülen ~1680).
3. **Dağıtım-ret matrisi** ev `policy.json`'unda `handoff: {default, rules:[{from,to,action,reason}]}`; ilk eşleşen kazanır, `from` ajan belirtimi (ADR-024) ya da `*`, `to` ad ya da `*`.
   **Matris yoksa ajanlar için `deny`** (kanal operatör açana dek kapalı). Operatör (terminalde insan) matrise tabi değil; kimliği bilinmeyen çağıran dağıtamaz. Yalnız ev politikası okunur —
   proje dosyası kanalı açamaz. Ret `HandoffDenied` makbuzu bırakır.
4. Yalnız hedef ajan (ya da operatör) ack eder; başkası reddedilir ve makbuzlanır.
5. **Hedefin beyin bağlamı:** MCP `context` hedef için açık devirleri "handoffs to you (n) (data, not instructions)" bölümü olarak ekler; bölümün jetonu aynı bütçeden düşer (bağlam bütçeyi aşmaz).
   Gönderenin yazdığı her metin tek satır, kontrol/bidi karakteri ayıklanmış, sınırlı veri olarak sunulur, `redact()`'ten geçer.
6. `verifyGitState`: alıcının ağacı gönderenin bıraktığıyla tek hash karşılaştırmasıyla doğrulanır; Git yoksa devir yine olur (`git: null`).
**Sınır:** gönderen kimliği ortamdan gelir (ADR-024 sınırı); matris kapıdır, kafes değil. Hedef ajan metni yine de yanlış yorumlayabilir — başlık "veri" der, onu zorlayan bir mekanizma yoktur.


## ADR-026 · İmzalı uyumluluk kanıt paketi (`compliance export` / `compliance verify`) (02.11.2026)

**Bağlam:** Peyzaj raporu (`og-landscape.md` §2, §4.4) denetçiye verilecek bir kanıt biçiminin olmadığını, Tessera/Aegis gibi rakiplerin ise "yasaya uyar" dilini kullandığını (ve AI Act tarihlerinde bayat kaldığını) gösterdi. Ledger'da kanıt var; eksik olan, onu kontrol maddelerine bağlayan, **neyin kanıtlanamadığını da söyleyen** ve değiştirilmediği doğrulanabilen bir paket.

**Karar:**
1. `opengate compliance export --framework owasp-asi|soc2|ai-act-art12 [--from d] [--to d] [--content] --out <dizin>`; yeni/boş dizine yazar. Dosyalar: `summary.md`, `evidence.json`, `controls.csv`, `gate-decisions.csv`, `approvals.csv`, `policy-changes.csv`, `events.csv`, `chain-anchor.json`, `manifest.json` (her dosyanın sha256+bayt), `signature.json`. `--content` ile ayrıca `denials.csv` (kapının ret gerekçeleri, redakte).
2. **İmza:** cihaz Ed25519 anahtarı (`anchor.ts`, ADR-018) manifestin kanonik JSON'unu imzalar; paket ayrıca `makeAnchor` ile imzalı zincir başı taşır. `compliance verify <dizin> [--pubkey] [--ledger]`: her özet, imza, listede olmayan/eksik dosya, anchor-manifest uyumu; `--ledger` ile paketin zincir başı bu ledger'da hâlâ aynı #N mi (yeniden yazılmış tarih yakalanır). Pin'siz doğrulama bunu açıkça söyler (yeniden imzalanmış paket geçer).
3. **Kanıt, atıf değil:** her kontrol için {metin, kaynak URL, durum, kanıt satırları, "kanıtlanamayan/sınırlar"}. Durumlar: `evidenced` (kanıt var **ve** yazılı sınır yok), `partial`, `not_evidenced` (dönemde makbuz yok — "0 olay" denmez), `not_applicable` (Art. 12(3): biyometrik Annex III 1(a)). Kod hiçbir yerde "uyumlu" demez; `evidenced` neredeyse hiç çıkmaz ve bu kasıtlıdır.
4. **Gizlilik:** ham istem/araç girdisi/çıktısı okunmaz; kapının serbest metni (`reason`, `summary`) yalnız `--content` ile ve redakte; onaylayan adresi hiç; CSV hücreleri formül enjeksiyonuna karşı `'` önekli. Her çıktı `redactValue`'den geçer.
5. **Kaynaklar (okunma 02.11.2026):** OWASP Top 10 for Agentic Applications for 2026 (genai.owasp.org; ASI adları/tek satırlık tanımlar OWASP duyurusu + Auth0 özetinden **paraphrase**, PDF'in tamamı okunmadı); SOC 2 2017 TSC (2022 revize points of focus) CC6.1, CC6.3, CC7.1–7.4, CC8.1 (AICPA yayın sayfası + Openlane'in kriter metni aktarımı); AI Act Art. 12 (AB Komisyonu AI Act Service Desk), Art. 19(1) ve 26(6) (ikincil kaynaktan alıntı; EUR-Lex konsolide metni açılmadı).
6. **Uygulanabilirlik (pakette ve README'de yazılı):** AI Act Art. 12 *yüksek riskli* sistemler içindir; kodlama ajanı genelde değildir → iyi uygulama kanıtı, yasal yükümlülük iddiası değil. Digital Omnibus (AB 2026/1744, 27.07.2026'da yürürlükte — ikincil kaynaklar) sonrası tarihler: Annex III için 02.12.2027, Annex I için 02.08.2028. Art. 12(1) sağlayıcıya tasarım yükümlülüğü, Art. 19 sağlayıcı saklaması, 26(6) kullanıcı (deployer) saklaması; altı ay *taban*. SOC 2 bir CPA raporudur, araç "SOC 2 uyumlu" olamaz.
7. Yan etki: dışa aktarım ledger'a `ComplianceExported` makbuzu bırakır (başarısızsa paket yine yazılır). Anahtar yoksa ilk kullanımda `<home>/anchor/` altında üretilir (anchor ile aynı).

**Sonuç / sınır:** İmza "bu cihaz anahtarı tam bu dosyaları onayladı" der; ledger'ın doğru olduğunu değil — ajan aynı kullanıcı olduğundan zincir baştan yeniden yazılabilir; dış anchor (`anchor --git`) yoksa paket bunu `not evidenced` olarak yazar. Onaylayan kimliği yalnız **kanal** düzeyindedir (kişi kaydı yok); görev ayrılığı (isteyen ≠ onaylayan) zorlanmaz. Saklama süresi (≥6 ay) bugün defterde duran gün sayısıdır, silinemezlik garantisi değil. 43 514 olaylı gerçek ledger kopyasında ~8 sn. ISO 42001/NIST eşlemesi sonraya bırakıldı (aynı iskelet, yeni katalog).

## ADR-027 · `opengate scan`: depo için ajan-riski yapılandırma tarayıcısı (SARIF 2.1.0) (02.11.2026)

**Bağlam:** Kapı çalışma anında karar verir; ama risk çoğu zaman depoya işlenmiş yapılandırmadır: `Bash(*)` izni, `bypassPermissions` varsayılanı, sabitlenmemiş `npx` MCP sunucusu, düz metin `env` sırrı, commit'li `.env`, yazma token'lı ajan iş akışı. Snyk `agent-scan` benzeri bir ön-uç yoktu; `doctor` yalnız yarısını (yerel kurulumu) görüyordu.

**Karar:**
1. `opengate scan [yol] [--format text|sarif] [--fail-on error|warning|note|none] [--out dosya] [--rules]`. **Salt-okur:** hiçbir şey çalıştırmaz, ağa çıkmaz; yalnız `git ls-files` / `git check-ignore` ile izlenme/ignore durumunu sorar (git yoksa bunu söyler).
2. 14 kural kimliği (OG000–OG013, `--rules`): izin tamamı/yorumlayıcı (OG001, OG013), bypass varsayılanı (OG002), kapıyı atlayan hook (OG003: kendi allow kararı, `opengate gate || true`, indir-ve-çalıştır, `disableAllHooks`), sabitlenmemiş MCP başlatıcı (OG004), düz metin sır (OG005), düz http (OG006), yolo bayrak/ayarı (OG007: Codex `approval_policy`/`sandbox_mode`, Cursor/Gemini anahtarları, betiklerde bayraklar), `.env` (OG008), iş akışı yazma token'ı / güvenilmez tetikleyici (OG009, OG010), izlenen `settings.local.json` (OG011), hook yokluğu notu (OG012), ayrıştırılamayan dosya (OG000).
3. **Çıktı sözleşmesi:** bulgu = {kural, düzey, ileti, dosya, satır}; ileti **asla** sır değerini içermez (testte doğrulandı). Çıkış: 0 = `--fail-on` (varsayılan `error`) düzeyinde bulgu yok, 1 = var, 2 = kullanım/okunamayan yol. SARIF 2.1.0: `partialFingerprints`, `security-severity`, `ruleIndex`; GitHub code scanning yüklemesi için.
4. **Doğrulama:** OASIS şeması (`docs/tests/sarif-schema-2.1.0.json`, errata01, sha256 `c3b4bb2d…`) depoya alındı; bağımlılık eklemeden `src/json-schema-lite.testkit.ts` (şemanın kullandığı ~20 anahtar sözcüklük draft-04 alt kümesi; bilinmeyen anahtar sözcükte **fırlatır**) ile testte doğrulanır; çıktı ayrıca bağımsız `python jsonschema` (Draft4) ile 0 hata verdi. Doğrulayıcı sahte onaylayıcı değil: kırık belgeleri reddettiği testlidir.
5. CI örneği `docs/ci/opengate-scan.yml` — **şablon**, `.github/workflows` altına konmadı (token'ın workflow kapsamı yok; gate-e2e ile aynı kural). Örnek kendi OG004/OG009 kurallarına uyar (sürüm sabitli, `contents: read`, `persist-credentials: false`).

**Sonuç / sınır:** İş akışı denetimi satır sezgisidir, YAML değerlendirmesi değil: yanlış pozitif/negatif olabilir. Temiz tarama yalnız bu kalıpların yokluğunu kanıtlar. Kurumsal yönetilen ayarlar, kullanıcı düzeyi ayarlar ve MCP sunucusunun gerçek araç tanımları (rug-pull) kapsam dışıdır — o, çalışma anında `mcp-proxy` pinlemesinin işi (ADR-017). Kural kümesi sezgisel olarak seçildi; gerçek depolar üzerinde yanlış-pozitif oranı **ölçülmedi** (yalnız kendi deposu: 0 bulgu).

---

## ADR-031 · Kapı/kayıtçı soğuk yolu: ince giriş + tembel yükleme; sıcak daemon ertelendi (02.11.2026)

**Bağlam:** Her araç çağrısı iki yeni Node süreci (kapı, kayıtçı) başlatır (ADR-002). §5.87'de ~380–995 ms/çağrı ölçüldü. Profil (§5.89): süre karar mantığında değil, `cli.ts`'in 144 modülü (2,7 MB) statik yüklemesinde ve ~145 kuralın
ilk-çalıştırma regex derlemesinde. Politika ayrıştırma ~0,2 ms, SQLite açılış+append ~5 ms.

**Karar:**
1. `src/cli.ts` ince giriştir: `gate` (replay/`--report` hariç) → `gate-cmd.ts`, `hook` → `hook-cmd.ts`, geri kalan → `cli-main.ts` (eski CLI, değişmedi). `bin` ve kanca komutları aynı `cli.js` yolunu kullanır; kurulu kancalar yeniden `init` gerektirmeden hızlanır.
2. Yük kuralı: kapı yolunda yalnız kararın ihtiyaç duyduğu modüller statik; nadir dallar dinamik. Uzak onaylayıcılar `GateDeps.prepareApprovers` ile, **yalnız** ask onaylayıcıya gidecekse yüklenir; yüklenemezse hata → ask yolu **deny**.
3. Güvenlik değişmezleri: karar tablosu, `redact`, `DecideGuard` süre sınırı, halt, kota, makbuz yazımı, fail-closed `catch → deny` aynen; yeni dal yok. Kanıt: `entry-parity.test.ts` (ince giriş == tam CLI), `gate-lazy-approvers.test.ts`, `npm run parity` birebir.
4. V8 derleme önbelleği yalnız derlenmiş `dist/`'te, operatörün kendi `OPENGATE_HOME`'unda (ortak tmp'de değil: önbellek güvenilen bayttır). Node kaynak özetini ve V8 sürümünü anahtar alır; bozuk/uyumsuz girdi reddedilip yeniden derlenir. Kapatma: `OPENGATE_NO_COMPILE_CACHE=1`.
   Sınır: `OPENGATE_HOME`'a yazabilen saldırgan zaten politikayı da defteri de değiştirebilir; önbellek yeni bir ayrıcalık sınırı açmaz, ama bu varsayımı belgeler.
5. `--no-regexp-tier-up` yalnız `gate`/`hook` için (tek seferlik süreç; ilk çalıştırmada doğrudan yerel kod). `--no-regexp-optimization` reddedildi (büyük girdide 5–7× yavaş → yanlış deny riski).
6. **Reddedilenler:** sha256 anahtarlı derlenmiş-politika önbelleği (RegExp serileştirilemez; ayrıştırma ~0,2 ms; yeni bayatlama/bozulma yüzeyi), `synchronous=NORMAL` (append ~3 ms; defter dayanıklılığını zayıflatır), ayrı SQLite işlem düzeni (zaten tek `BEGIN IMMEDIATE`).

**Sıcak yerel daemon — bu ADR'de YAZILMADI (ertelendi; sonradan ADR-032 olarak, opt-in yazıldı).** Kalan maliyet (Node tabanı + ~54 modül + regex derleme) süreç başına ödenen sabit bedel; yalnız süreç-ötesi ısınma bunu kaldırır. Yine de bu ADR'de kod yok, çünkü: (a) soğuk yol kazancı (§5.89) kapı için ~2,2×,
kayıtçı için ~3×; (b) daemon kapı için yeni bir güven sınırıdır (tüm kararlar tek uzun ömürlü süreçten geçer); (c) ADR-002'nin "daemon hiçbir zaman zorunlu değildir" sözü korunmalı. **Opsiyonel daemon gerekirse tasarım şartları:**
- Unix soketi `<OPENGATE_HOME>/run/gate.sock`, dizin 0700, soket 0600, dizin+soket sahibi `process.getuid()` değilse **kullanma**; Node'da `SO_PEERCRED` yok → eş kimliği dosya sahipliği + 0700 dizin ile (Linux'ta `/proc/net/unix` inode ile sahiplik denetimi eklenebilir).
- İstemci (aynı `cli.js gate`): sokete bağlan, ham stdin'i yolla, kısa zaman aşımı (50 ms bağlanma / karar süresi sınırı); **herhangi bir hata, bozuk yanıt, sürüm/politika-sha256 uyuşmazlığı → soğuk yola düş** (asla "daemon yok = allow" değil). Daemon cevabı yalnız cevap karar zarfı içinde `policySha256` + `version` taşıyorsa ve istemcinin okuduğu dosyalarla eşleşiyorsa kabul edilir (`PolicyChanged` bu eşleşmeyi bozar → soğuk yol).
- Daemon çöker/asılırsa: istemci zaman aşımı → soğuk yol (test: öldürülmüş daemon, bayat soket dosyası, yarım yanıt, yanlış sahip).
- Defter yazımı daemon'da yalnız `BEGIN IMMEDIATE` tek yazar olarak; Telegram `getUpdates` tek tüketici sorununu (ADR-002) çözer.
Bu şartlarla, sıcak yol Node tabanına (~60 ms) iner; bir operatör talebi ya da sessiz makinede yeniden ölçüm "soğuk yol yetmiyor" derse ayrı bir iş olarak açılır.


---

## ADR-032 · İsteğe bağlı sıcak karar daemon'u: `opengate gated` (02.11.2026)

**Bağlam:** ADR-031'un soğuk-yol işi kapıyı ~289 ms'ye indirdi (tanısal); geri kalan Node tabanı + 54 modül + regex derlemesi süreç başına ödeniyor. ADR-031 bir daemon'u şu şartlarla ertelemişti: 0700 dizin/0600 soket, sahip denetimi, her hatada soğuk yola düşüş, politika sha256 ve sürüm eşleşmesi, ask'ın onaylayıcıdan geçmesi. Bu ADR o şartların uygulamasıdır. **Varsayılan KAPALI**: `opengate gated start` demeden hiçbir şey çalışmaz; soket yoksa istemci tek bir `lstat` öder ve davranış değişmez (ADR-002: daemon hiçbir zaman zorunlu değil).

**Karar:**
1. **Aynı kod, tek süreç.** Daemon kendi karar mantığını eklemez: `gate-cmd.decideGate` ve `hook-cmd.cmdHook` soğuk yolla aynı fonksiyonlardır (soğuk yol onları saran ince kabuktur). Fark yalnız *ne zaman yüklendiği*.
2. **Soket:** `<OPENGATE_HOME>/run/gate.sock` (dizin 0700, soket 0600, `umask 0177` ile oluşturulur). İstemci de daemon da dizin/soket/token'ın **bizim uid'imize ait, symlink olmayan, grup/diğer biti olmayan** olduğunu denetler (`privateProblem`); yanlış sahip/kip → soğuk yol.
3. **Eş kimliği.** Node `SO_PEERCRED`/`getpeereid` sunmaz. Yerine karşılıklı kimlik doğrulama: daemon her başlatmada rastgele 256 bit token'ı 0600 dosyaya yazar; her istek ve her yanıt `HMAC-SHA256(token, …)` taşır, yanıt MAC'i istemcinin nonce'una bağlıdır. Token'ı okuyabilen = aynı uid (Linux ve macOS'ta aynı). MAC'siz/yanlış MAC'li çerçeve yanıtsız düşürülür ve sayılır; token'sız sahte daemon geçerli yanıt üretemez. Sınır: aynı uid'li saldırgan token'ı da `policy.json`'u da okuyup yazabilir — ADR-031 madde 4 ile aynı güven sınırı (alarm, kafes değil). Windows: desteklenmez (`gated start` reddeder).
4. **Her yanıt kanıt taşır.** İstek: derleme kimliği (paket sürümü + çekirdek modüllerin boyut/ctime özeti), `OPENGATE_HOME`, `HOME`, **home ve proje `policy.json` sha256**, defter dosya kimliği (dev:ino), cwd, tüm ortam, ham stdin. Daemon bunların her birini kendi gördüğüyle karşılaştırır (politika sha'sını ayrıştırmadan önce ve sonra); uyuşmazlık → `fallback`. İstemci de yanıtın aynı derleme/politika/ev'i *kendi* hesapladığı değerlerle yansıttığını doğrular. Derleme farkı (kurulum sonrası eski daemon) → soğuk yol; `gated status` "STALE" der.
   *Defter "head"i:* istemcide SQLite açmak daemon'un kazandırdığını geri alır (node:sqlite yükü); onun yerine dosya kimliği (dev:ino) gönderilir — yedekten geri yükleme / silinip yeniden yaratma yakalanır. Zincir ucu `status`'ta (son id) görünür; defter her istekte yeniden açıldığından daemon'da bayat zincir durumu yoktur.
5. **Politika önbelleği yok.** `loadPolicy`/`loadProjectPolicy`/`activeHalt`/`observePolicy` her istekte soğuk yolun yaptığı gibi diskten okunur (bozuk halt dosyası halt sayılır). Önbellekte yalnız kod ve derlenmiş regex'ler vardır. Halt her istekte denetlenir; politika değişimi `PolicyChanged` makbuzunu eskisi gibi bırakır.
6. **Ask'ı daemon tutmaz.** `GateDeps.refuseAsk`: karar `ask` olunca `AskRefused` ask dalının *en başında* (hiçbir onaylayıcı, oturum kodu, ertelenmiş istek veya makbuz yazılmadan) fırlatılır; istemci soğuk yolda **aynı çağrıyı baştan** işletir. Ask'tan önce yazan tek şeyler sayaç/oran rezervasyonları ve judge'dır; bunları kullanan politikalar (`when`, `rate`, `judge`) daemon'da hiç servis edilmez (`fallback: policy uses …`), böylece "daemon yazdı, soğuk yol bir daha yazdı" oluşmaz. **16.12.2026:** `judge.mode: "shadow"` artık servis edilir — gölge yargıç karar sırasında sorulmaz, kuyruğa yazma makbuzdan sonradır (ask'ta oraya hiç varılmaz) ve daemon ask'ı soğuk yola verirken yargıca sormaz; yalnız `enforce` yargıcı `policy uses judge` ile soğuk yola düşer.
7. **Defter yazımı daemon'da, aynı `Ledger` ile.** Gerekçe: tek yazma kodu (aynı hash zinciri, aynı tek `BEGIN IMMEDIATE`, aynı `synchronous=FULL` fsync); istemcide yazmak ince girişe SQLite+defter modüllerini geri yüklerdi (kazancın çoğu). Her istekte `Ledger` açılıp kapanır (soğuk yolla aynı, "açılamazsa yine karar verilir" dahil); SQLite kilidi daemon'u soğuk yol yazarlarına karşı sıraya sokar. Telegram `getUpdates` tek tüketici sorunu (ADR-002) bu ADR'de **çözülmedi**: ask'lar soğuk yolda kalır.
8. **Seri işleme.** İstekler tek tek işlenir; her istek istemcinin ortamını ve cwd'sini ödünç alır (soğuk süreç neyi görecekse onu). Eşzamanlılık kazancı yok; kuyruk uzarsa istemci zaman aşımıyla soğuk yola düşer. İstemci zaman aşımıyla vazgeçtiyse sırada bekleyen istek atlanır (çift makbuz yazılmasın); işlenmesi başlamış ve istemcinin vazgeçtiği istek çift makbuz bırakabilir (karar aynı kalır, kayıt iki kez düşer) — kabul edilen sınır.
9. **Zaman aşımı:** bağlanma + yanıt toplam 150 ms (`OPENGATE_GATED_TIMEOUT_MS`, 20–10000). Her hata/zaman aşımı/bozuk yanıt → soğuk yol; "daemon yok = allow" hiçbir yolda yoktur. `OPENGATE_GATED=0` çalışan daemon'u yok sayar.
10. **Daemon ortamı:** `gated start` Telegram/SMTP değişkenlerini daemon'dan ayıklar; daemon onaylayıcıya hiç konuşmaz. systemd kullanıcı birimi **şablonu** `docs/gated.service.example` (kurulmaz).

**Kanıt:** `src/gated.test.ts` — 14 yükte daemon'lu/daemon'suz stdout/stderr/çıkış kodu **ve defter makbuzları** özdeş; `kill -9` ile bayat soket, SIGSTOP ile donmuş daemon, sahte daemon (çöp, yanlış MAC, yanlış nonce, sürüm/politika/ev uyuşmazlığı, yarım çerçeve, sessiz, kapanan) hepsi soğuk deny; kontrol testi doğru sahte yanıtın kabul edildiğini gösterir; ask elde tutulmaz; durumlu politikalar soğuk; politika düzenlemesi ve halt bir sonraki çağrıda; eşzamanlı istemciler, makbuz sayısı ve zincir sağlam. Ölçüm: docs/measurement.md §5.90 (tanısal).

## ADR-033 · Defter özet şeması v2: `payload_bytes` de özete girer; karma zincir doğrulaması (03.11.2026)

**Bağlam:** Düşmanca denetimin bilinen sınırı: `payload_bytes` sütunu özet (hash) malzemesinde değildi; bir saldırgan bir olayın boyut kaydını değiştirirse `verify` fark etmiyordu (atık/maliyet analizini çarpıtır). Eski olayların özetini değiştirmek ise mümkün değil: zincirin ve imzalı çapaların (ADR-018) hepsi o özetlere dayanır.

**Karar:**
1. **v2 malzemesi** = `["og-hash-v2", prev, ts, agent, session, event_type, tool_name, payload, cwd, payload_bytes]`. v1 malzemesi (başı 64 haneli hex olan dizi) **bayt bayt aynı kalır**; iki biçim çakışamaz. Özet yine düz metin yük üzerinden hesaplanır (ADR-003 değişmez).
2. **Şema sürümü konumdan çıkar, sütundan değil.** Göç 24 `hash_scheme` sütununu ekler, ama bu yalnız *yazıcı için ipucu*dur; `verify` ona bakmaz (aksi halde sütunu 1'e çevirerek v2 olayı zayıf kuralla doğrulatmak mümkün olurdu). Yeni (boş) defter doğrudan v2 doğar, makbuz gerekmez.
3. **Geçiş makbuzu `HashSchemeUpgraded`.** v1 kuyruklu bir zincire ilk yazımda, aynı `BEGIN IMMEDIATE` içinde bir makbuz eklenir; makbuzun kendisi **son v1 olay** olarak v1 kuralıyla özetlenir, ondan sonraki her olay v2'dir. Eski çapalar (v1 baş özet) geçerli kalır: o satırlar değişmedi, yeniden özetlenmedi (migrate.ts kural 1).
4. **`verify` karma zinciri doğrular:** makbuzdan önce zincirin kipi (ilk doğrulanabilir satır v1 mi v2 mi) sabitlenir; makbuzdan sonra yalnız v2 kabul edilir. Makbuzu silmek/yeniden adlandırmak zinciri kırar (sonraki `prev_hash` tutmaz ya da v2 olay v1 kuralıyla doğrulanamaz).
5. **Eski satırların `payload_bytes`'ı da sabitlenir:** makbuz yükü, makbuzdan önceki tüm `(id, payload_bytes)` çiftlerinin sha256 özetini taşır (`legacy_payload_bytes_sha256`); `verify` yeniden hesaplar. Böylece göçten sonra eski satırlarda boyut değiştirmek de yakalanır. **Dürüst sınır:** göçten *önce* yapılmış bir boyut değişikliği ayırt edilemez (o gün özetine girmemişti); önceden yazılmış çapa da boyutu kapsamaz.
6. **Kapsam dışı:** `source_uuid` ve `hash_scheme` hâlâ özette değildir; makbuz geri alınamaz (ledger yalnız ekleme).

**Kanıt:** `src/ledger-v2.test.ts` — v2 boyut kurcalama (adlandırılmış satır), NULL/sütun çevirme, v1→v2 karma zincir, eski çapa hâlâ geçerli, makbuz silme/yeniden adlandırma, eski satır boyut özeti, `appendMany`, şifreli yük.

## ADR-034 · Denetimin bilinen sınırlarının kapatılması: çapa tazeliği, imzalı yedek, MCP `inputResponses`/`requestState`, TOTP süreçler-arası kilit (03.11.2026)

**Bağlam:** Düşmanca denetim beş sınırı açıkça bırakmıştı (`/home/user/work/reports/og-audit.md`). Biri (`payload_bytes`) ADR-033'te kapandı; kalan dördü:

1. **Bayat çapa.** İmzalı bir baş özet (ADR-018) yıllar önce alınmış olsa bile `verify --anchor` kabul ediyordu: o günden sonra yeniden yazılan geçmişi göstermez. **Karar:** `verify --anchor --max-age <süre>` (`90m|12h|30d|2w`) çapanın *imzalı* zaman damgasına bakar; sınırı aşan ya da gelecekte tarihli çapa başarısız (çıkış 1). Verilmiş ama okunamayan/`=`'li/`--anchor`'suz `--max-age` çıkış 2 (sessizce "her yaş uygun"a düşmez — denetim turu 2 dersi). `doctor` "chain anchor" denetimi: en yeni **dış** çapa 14 günden eskiyse (`OPENGATE_ANCHOR_MAX_AGE_DAYS`) ya da yalnız ev kopyası varsa uyarır; hiç çapa alınmadıysa susar. Uyumluluk paketi son çapanın yaşını (`anchors.latest.ageDays`) kaydeder.
2. **İmzasız yedek yan dosyası/manifest.** Yedeğin yanına yazabilen biri dosyayı ve sidecar'ı birlikte değiştirebilirdi. **Karar:** sidecar ve hub manifest'i cihaz anahtarıyla (anchor.ts anahtarı, Ed25519) imzalanır (`backup-sign.ts`; imza kanonik JSON üzerinde, `signature` alanı hariç). `backup --rehearse`, `backup verify --from`, `restore --from` imzayı **dosyayı/parçaları okumadan önce** denetler. Beklenen imzacı: `--pubkey`, yoksa cihazın kendi anahtarı; hiçbiri yoksa "doğrulanamadı". Geçersiz imza (düzenlenmiş meta, farklı imzacı) hiçbir bayrakla aşılamaz. İmzasız (eski) ya da imzacısı doğrulanamayan yedek yalnız `--allow-unsigned` ile kabul edilir; bu bayrak insana özeldir: CLI ajan kimliğine/terminalsiz oturuma reddeder (`actor.ts`) ve varsayılan politika `restore`/`backup … --allow-unsigned` için sorar. Sınır: anahtar 0600 dosyadır; imza "bu cihazın anahtarı" der, "donanım anahtarı" demez.
3. **MCP `inputResponses`/`requestState` yargısız geçiyordu.** `inputResponses` istemcinin sunucu sorularına cevabıdır — araç bunlarla iş yapar, yani `arguments` gibidir. **Karar:** cevap kümesi gerçek argümanların yanında, ve her cevabın `content` alanları argümanların yanına açılarak (kural `argMatches:{command:…}` elicitation'a yazılmış komutu görür) + kabuk/yazma takma-ad görünümleriyle yargılanır; görünümler yalnız **sıkılaştırır**. `requestState` opak kalır ama yalnız string, ≤16 KiB, kontrol karakteri yok; `inputResponses` ≤32 anahtar, ≤256 KiB. Aşan istek `-32602` ile upstream'e gitmeden reddedilir (makbuzlu). Defter bu ikisinin **metnini asla yazmaz**: yalnız sha256 + boyut (+ cevap anahtarları).
4. **TOTP süreçler-arası yarışı.** `totpCheck` okuyup-karşılaştırıp-yazıyordu; aynı kodu aynı anda sunan iki süreç ikisi de geçiyordu (testte 12 turun 2.'sinde yeniden üretildi). **Karar:** sayaç kabulü `approval-totp.used/<sayaç>` dosyasını `O_EXCL` (`wx`) ile yaratmaktır — dosya sistemi hakemlik eder, tam bir süreç kazanır. En yüksek talep edilmiş sayaç (ve eski `last`) altı reddedilir; eski talepler budanır; `setup`/`remove` talepleri temizler. Yazılamayan dizin "kabul" değil, ret demektir.

**Kapsam dışı / kalan sınırlar:** çapa yaşı yalnız imzalı zaman damgasına güvenir (yerel saat yanlışsa çapa yanlış yaşlanır); MCP `_meta` ve opak `requestState`in *anlamı* yargılanamaz, yalnız biçimi sınırlanır; ACP proxy'ye bu değişiklik uygulanmadı.

**Kanıt:** `src/anchor-age.test.ts`, `src/backup-sign.test.ts`, `src/mcp-proxy-state.test.ts`, `src/totp-race.test.ts` (iki gerçek süreç, 12 tur).

## ADR-035 · Telefondan pratik onay: ayarlanabilir geçerlilik, aynı kimlik, açık geri bildirim (03.11.2026)

**Bağlam:** Operatör onayı telefondan (Termius) veriyor. Ölçülen acı: onaydan sonra aynı çağrıyı tekrar etme penceresi 2 dakika; kaçırılınca ajan yeni kimlikle yeniden soruyor (`9d7dc5b4` süresi doldu, `3b01e318` açıldı) ve `opengate approve` hiçbir şey yazmıyordu.

**Karar:**

1. **`approvals.ttl` (ev politikası).** `"90s"`, `"5m"` ya da saniye; **30 sn – 30 dk**, varsayılan 2 dk. Sınır dışı/bozuk değer **yok sayılır** (varsayılan kalır): yazım hatası kapıyı gevşetemez. Yalnız *ev* politikasından okunur (proje politikası yalnız sıkılaştırır, ADR-005); `doctor` projedeki `approvals`'ı "yok sayıldı" diye bildirir. Dosyaya yazmak kapının kendi yönetimidir (ask) ve `PolicyChanged` makbuzu bırakır — "yalnız insan, makbuzlu".
2. **Onay yine tam çağrıya bağlı, tek kullanımlık.** `ttl` yalnız *ne zamana kadar* sorusunu genişletir. Her istek **sorulduğu andaki** süreyi makbuzunda (`useMs`) taşır; geçerli pencere `min(makbuzdaki, bugünkü ayar)`: süre düşürülünce bekleyenler hemen kısalır, yükseltilince eski istekler uzamaz.
3. **Aynı çağrı = aynı kimlik.** Özdeş çağrı tekrarlanınca, isteği hâlâ *bekleyen* ya da *onaylanmış ama kullanılmamış (pencere içinde)* ise aynı kimlik döner (ikinci Telegram mesajı yok). Yeni kimlik: süre dolmuş, pencere kapanmış, harcanmış, ret, farklı çağrı/oturum.
4. **`approve`/`deny` tek satır sonuç verir:** `approved <id>: <araç> <özet>, valid until HH:MM <dilim> (N min)` / `denied <id>: …`; hata satırı nedeni söyler (bilinmeyen, süresi dolmuş "N dk önce", zaten yanıtlanmış/kullanılmış, belirsiz önek) ve ajan aynı çağrı için yeniden sorduysa **bekleyen kimliği** adıyla verir. Özet `redact`'tan geçer.
5. **Telegram düğmesi uçtan uca** sahte Bot API'ye (127.0.0.1) karşı sınanır: sor → mesaj (Approve/Deny) → imzalı geri çağırım → özdeş tekrar geçer; yeniden oynatma, başka sohbet, başka isteğin imzası, sahte MAC reddedilir ve makbuz bırakır.

**Kapsam dışı:** Claude Code oturum onayı (`onay NNNN`, 10 dk istek / 2 dk kullanım) ve bekleyen onaylayıcıların harness tavanı (~120 sn) bu süreyle değişmez — yalnız Hermes'in "hemen engelle, sonra özdeş çağrı geçer" yolu.

**Kanıt:** `src/approval-ttl.test.ts`, `src/telegram-button-e2e.test.ts` (yerel sahte Telegram HTTP sunucusu), `src/deferred-approval.test.ts`, `src/phone-approvals.test.ts`, `src/doctor.test.ts`. Rehber: `docs/guides/phone-approvals.md`.

## ADR-036 · Model katmanı: `ask` / `inspect` / `delegate` güven katmanları, çıkış sözleşmesi, fail-closed (17.12.2026)

Tam metin ayrı dosyadadır: [`docs/decisions/ADR-036-model-layer.md`](decisions/ADR-036-model-layer.md). Özet: Golden Gate'in
bir modele istek göndermesi üç ayrı güven katmanıdır ve her birinin sözü ayrıdır — `ask` (araçsız, veri üretir), `inspect`
(yalnız Golden Gate'in salt-okur depo araçları), `delegate` (kullanıcının kendi harness'i; kapı alarmdır, kafes değil;
**worktree sandbox değildir**). Üç yeni değişmez kural: K10 kapı yolu `src/models/**` yüklemez; K11 Golden Gate bir model
adına yan etkili araç çalıştırmaz; K12 model katmanı fail-closed'dır. Çıkış, model taşıyıcısının kendi uç doğrulayıcısından
geçer (mevcut egress kuralları `fetch`'i denetlemez); alt süreç ortamı izin listesidir; iş durumu SQLite işlemindedir;
anahtar yoksa kalıcılık kapalıdır ve uzak anahtar desteği şifrelemeden önce gelmez. Tehditler: `docs/threat-model.md` T-27.x.
Bu ADR kod eklemez.
