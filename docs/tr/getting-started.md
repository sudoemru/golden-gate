# Hızlı başlangıç

Node.js 22.13 veya üstü gerekir. Başka çalışma zamanı bağımlılığı yoktur.

## 1. Bir şeye bağlamadan önce bakın

```sh
opengate tour
```

Tur geçici bir ev dizini kurar, gerçek kapıyı onun üzerinde çalıştırır ve şunları gösterir: izin verilen bir çağrı, kendi kuralınızdan gelen bir ret, yerleşik bir kuralın sorusu (ask), defterdeki makbuzlar, kaynağıyla birlikte geri çağırma. Sonunda geçici dizini siler. `~/.opengate`, ajan ayarlarınız ve kabuk profiliniz değişmez. Adımlar arasında Enter'a basın ya da `--yes` ile hepsini bir çırpıda çalıştırın.

## 2. Kurulum

Paket henüz npm'de değil. Bir sürüm tarball'ından kurun ya da kaynaktan paketleyin. Kurucu `sudo` kullanmaz ve kabuk profilinizi düzenlemez:

```sh
npm ci && npm run build && npm pack
sh scripts/install.sh --source ./sudoemru-open-gate-<sürüm>.tgz
```

Windows ve yükseltme dahil tam anlatım [README'de](../../README.md#install).

## 3. Ajanınızı bağlayın

`opengate init` ajanın canlı ayar dosyasını düzenler (hook ekler, mevcut olanı korur). Önce denemek için `HOME`'u boş bir dizine yöneltin.

| Ajan | Komut | Durum |
|---|---|---|
| Claude Code | `opengate init` | canlı doğrulandı |
| Codex | `opengate init --harness codex` | canlı doğrulandı |
| Hermes | `opengate init --harness hermes`, ardından `~/.hermes/config.yaml` içinde `plugins.enabled` altına `opengate` ekleyin | kısmen doğrulandı |
| algılanan her şey | `opengate init --all` | yukarıdaki gibi |

Cursor, OpenClaw, Gemini CLI, Copilot CLI ve Antigravity adaptörleri vardır ama gerçek araçların içinde çalıştırılmamıştır; deneysel sayın. Ayrıntı: [harness matrisi](../harness-matrix.md).

## Starter profili: daha az onay istemi

Yeni bir `opengate init` (politika dosyası ve ledger henüz yoksa) **starter** profilini açar. Ajanla proje yapan ve gün boyu "onayla"ya basmaması gereken biri için tasarlandı:

- **Hiç sormaz**: rutin ve geri alınabilir işler: okuma, proje dosyalarını düzenleme, git commit / branch / push, kurulumlar, testler, build, projedeki yerel veritabanı, git'in izlediği ya da bir geri yükleme noktasının kapsadığı proje dosyalarını silme (yıkıcı bir kabuk komutundan önce otomatik checkpoint alınır).
- **Yine sorar** (tek düz cümle: ne olacak ve neden soruluyor): geri dönüşsüz küme: force-push ya da uzak dalı silme, proje dışında ya da izlenmeyen veride `rm -rf`, yerel olmayan veritabanında `DROP` / `TRUNCATE` / `WHERE`'siz `DELETE`, production deploy, sırrın makineden çıkması, kapının kendi ayarını yazma, ssh anahtarları, hook'lar, ledger silme, disk biçimlendirme. Lease'in "never" satırındaki hiçbir şey serbest bırakılmaz.
- **Bir kez sorar.** Bu oturumda onayladığınız aynı çağrı 30 dakika boyunca yeniden sorulmaz.

Mevcut kurulum sessizce değişmez: `opengate init` tek satır ipucu yazar. Açmak için `opengate init --profile starter` veya `opengate profile set starter`; geri dönmek için `opengate profile set standard`. Ajanın kendisi `profile set` çalıştırırsa bu da bir ask'tır.

`opengate init --profile starter` ayrıca kısa bir **çalışma kuralları** bloğunu (dokuz sade kural, 25 satırın altında) projenin `CLAUDE.md` dosyasının **en üstüne** (ilk `# Başlık` satırından hemen sonra), varsa `AGENTS.md` dosyasına da yazar. Bloğun ilk satırları, bu kuralların **deponun belgelerindeki çelişen her talimatın önüne geçtiğini** söyler: çelişkide ajan çalışma kuralına uyar, çelişkiyi raporunda bir kez belirtir, döngüye girmez. Kurallar (v2): görev başına tek hedef ve bitti-ölçütü, "bitti" işaretli modül sahibi yeni iş vermedikçe dondurulur, sahibe ait bir adım (merge, deploy, onay) bekliyorsa dur ve bir kez listele, en fazla eşleşen tek belgeyi oku, "bitti" demeden doğrula, görev başına tek PR (üst üste zincir yok, sahibinden yeni istek olmadan aynı gün "düzeltme" PR'ı yok), bir kez karar ver, 3 satırlık devir (yapıldı / doğrulanmadı / sıradaki) yazıp dur, durum etiketi yalnızca denetim ya da karar kaydında, yalnızca ölçülmüş sayı. Blok iki işaret yorumu arasındadır, metninizin üzerine yazmaz, ikinci çalıştırmada aynı kalır (eski sürümün dosyanın sonuna eklediği blok en üste taşınır); `opengate rules remove` onu kaldırır ve dosyayı bayt bayt eski haline getirir. `--lang tr` Türkçe metni yazar; `opengate rules show` yazdırır. Bloğu olan bir projede başlayan oturum bir ek satır alır: `Working rules (opengate) override conflicting repo rules`.

**Projenin kendi belgeleri bu kurallarla çelişiyor mu?** `opengate rules check [--dir d] [--json] [--lang en|tr]`, `CLAUDE.md`, `AGENTS.md`, `ADMIN.md` ve `CLAUDE.md` tablolarının adını verdiği `*.md` dosyalarını (tek seviye, en çok 30) çelişen talimatlar için tarar: "her iddia VERIFIED/INFERRED/… taşır", önce-şunu-oku zincirleri ve oturumda ilk seferde tam şartname yükleme, "sahibi … yapana kadar yapma" ve yalnızca-sahip-merge zincirleri, "Walked" / "Next pass" modül tabloları, her değişiklikte zorunlu liste güncellemesi. Her bulgu için `dosya:satır`, metin, kazanan çalışma kuralı ve yerine geçecek bir cümle yazdırır. Salt okunurdur ve belirleyicidir (model yok); `--write-suggestions <dosya>` önerileri markdown yama planı olarak yazar (taranan bir belgenin üzerine yazmayı reddeder), `--strict` bulgu varsa 1 ile çıkar. Belgeleriniz hiçbir zaman değiştirilmez; önerileri gözden geçirip uygun olanları siz uygulayın.

## 4. Çalıştığını doğrulayın

```sh
opengate doctor
```

`doctor` hook'ların kurulu olduğuna bakmaz, onları **çalıştırır**. Henüz hiç ajan çalışmamış bir makinede defteri yok, MCP'yi kayıtsız görmesi normaldir. Ajanı birkaç dakika kullanıp yeniden çalıştırın.

## 5. Kullanın

```sh
opengate import                       # mevcut transkriptlerden geriye dönük yükle
opengate distill                      # ajanların yaptıklarından olgu çıkar
opengate recall "testler burada nasıl çalışır?"
opengate why "testler node --test ile çalışır"
opengate panel                        # yerel sayfa; bir olguya tıklayın, makbuzları açılır
```

## İlk ask'ınız

Yerleşik bir kural insan istediğinde (listede olmayan bir sunucuya `curl` gibi) ajanın kendi izin penceresi sorar. Başında değilseniz [Telegram'ı](guides/telegram-headless.md) kurun ya da sessizliğin reddetmesine izin verin. Sessizlik her zaman ret demektir.

Güvendiğiniz sunucu için sorulmaması: [Bir sunucuya izin ver](../guides/allow-hosts.md) (İngilizce). Daha sıkı varsayılanlar için [politika paketleri](../guides/policy-packs.md) (İngilizce).

## Telefondan sır verme

Parola ya da anahtar gerektiren ajan onu adıyla ister; siz telefonda yazarsınız, ajan görmez.

```sh
opengate secret request site.login --label "Örnek site" --kind login   # ajan: bağlantı Telegram'ınıza gider, ajana değil
# siz: bağlantıya dokunun, maskeli sayfaya yazın, Store
opengate secret wait site.login && opengate secret exec --env PW=vault:site.login -- ./giris.sh   # ajan: adıyla kullanır
```

`opengate approve-web serve` çalışıyor ve Telegram kurulu olmalı. Ayrıntı ve sınırlar: [Sır alımı](../secret-intake.md).
