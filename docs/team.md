# Takım hub'ı — kurulum kılavuzu

Karar kaydı ve tehdit modeli: ADR-028, ADR-029 (maintainers' development notes, not in this repository).
Bu özellik 2–10 kişilik ekipler içindir. **Sunucu yok, hesap yok:** ekibin zaten kullandığı bir klasör, ssh, git, S3 ya da WebDAV hub'ı yeter.
Hub yalnızca şifreli bayt ve açık anahtar görür; ask özeti, politika, onay ve istatistik düz metin olarak hubda **bulunmaz**.
(Eski `opengate team init/add/push/pull` imzalı paket akışı değişmedi; bu ondan ayrı, `opengate team hub …` komutlarıdır.)

## 1. Sahip takımı kurar
```sh
opengate team hub create --hub folder:/mnt/paylasim/gg-takim --name olga      # veya ssh:, git:, s3:, webdav: adresi
opengate team hub invite --role admin        # tek kullanımlık kod, 48 saat. Güvenli bir kanaldan gönder
opengate team hub invite --role member       # veya --role viewer (yalnız okur)
```
Hub klasörü **yalnız bu takım için** ayrılmış olmalı (senkron hub'ıyla karıştırma).

## 2. Üye katılır
```sh
opengate team hub join ogt1.… --name ali [--device laptop]
# sahip bir sonraki "sync"te seni kabul eder; sonra:
opengate team hub sync
```
Aynı kişinin ikinci makinesi ayrı bir davetle, aynı `--name` ve farklı `--device` ile katılır.

## 3. Günlük kullanım
| Komut | Ne yapar |
|---|---|
| `team hub sync [--stats]` | Hub'ı çeker, doğrular, çözer; sahipte katılımcıları kabul eder; politikayı uygular (`PolicyChanged` makbuzu); `--stats` 7 günlük özet sayıları yayımlar |
| `team hub status [--json]` | Üyeler, cihazlar, son görülme, politika sürümü, bekleyenler, onay gecikmesi |
| `team hub revoke <ad\|parmak-izi> [--device d]` | Üyeyi çıkarır, yeni anahtar epoch'unu yalnız kalanlara sarar (sahip) |
| `team hub role <ad> admin\|member\|viewer` | Rol değiştirir (sahip imzalı op + `TeamRoleSet` makbuzu) |

## 4. Takım politikası (sahip imzalı)
```sh
opengate team hub policy publish politika.json --quorum prod-deploy=2 [--quorum-default 1]
```
Her üye `sync`te alır ve uygular; ledger'a `PolicyChanged` (`via: team-hub`) düşer. Takım politikası, yerel politika dosyasının ve proje dosyasının
**üstünde** bir tabandır: yerel dosya yalnız sıkılaştırabilir. Sahibin gevşeten bir sürümü makbuzda "loosened" olarak adıyla görünür. Geri sarma reddedilir.
Kurcalanmış `team-hub/policy.signed.json` açık kalmaz, `ask` olur; `sync` onarır.

## 4b. Takım kuralları: sahip imzalı CLAUDE.md / AGENTS.md (beta.31)
Sahip, her üyenin makinesine Claude'un çalışma talimatlarını politika gibi imzalı gönderebilir:
```sh
opengate team hub rules publish kurallar.md [--target user|project] [--precedence below-repo|above-repo] [--lang tr|en]
opengate team hub rules show                 # imzalı metin + sürüm + imzalayan
opengate team hub rules status [--json]      # dosya başına: uygulanan sürüm, sha, senkron mu
opengate team hub rules remove               # sahip: kuralları geri çeker; üyelerde blok sync'te kalkar
opengate team hub rules owner-apply on|off|status   # sahip cihazı varsayılan olarak kendi takım kurallarını ATLAR (#366); kendi dosyalarına da yazılsın istersen `on`. Eski sürümde uygulanmış blok bir sonraki sync'te geri alınır
opengate team hub rules skip on|off|status   # bu cihaz takım kurallarını dosyalarına yazmaz (kendi terminalin; sahip kendi ~/.claude/CLAUDE.md'sini korumak için de kullanır)
opengate team hub sync [--dir <depo>]        # üye: doğrular ve uygular (--dir yalnız project hedefi için)
```
- **Kim yayımlar:** yalnız sahip (rol tablosunda `publish-policy` yetkisi yalnız sahipte; admin yayımlayamaz). Metin sahibin anahtarıyla imzalanır ve takım anahtarıyla **şifrelenir**; hub'da düz metin yoktur. En çok **32 KB** (bayt); fazlası reddedilir. Metin `opengate:team-rules:` / `opengate:working-rules:` işaretçisi içeremez. Her yayın sürümü 1 artırır; makbuz: `RulesPublished` (sürüm, sha256, boyut).
- **Nereye yazılır:** `--target user` (varsayılan): `~/.claude/CLAUDE.md` (HOME'a saygılı; yoksa oluşturulur) ve **varsa** `~/.codex/AGENTS.md`. `--target project`: `sync --dir <depo>` verilen depodaki `CLAUDE.md` (yoksa oluşturulur) ve varsa `AGENTS.md`; depo hatırlanır, sonraki `sync`ler `--dir`siz de günceller. `--dir` verilmezse proje kuralı hiçbir yere yazılmaz (rastgele bir dizine yazmamak için).
- **Blok:** `<!-- opengate:team-rules:start v=N hub=<takım-id> pre=… post=… -->` … `<!-- opengate:team-rules:end -->`. İşaretçiler "çalışma kuralları" (`opengate rules add`) bloğundan farklıdır; ikisi birlikte durur ve biri ötekine dokunmaz. Bloğun dışındaki hiçbir bayta dokunulmaz; aynı sürümü yeniden uygulamak dosyayı bayt bayt aynı bırakır (yazmaz bile). Makbuz: `RulesApplied` (sürüm + sha256 + dosya).
- **Öncelik:** bloğun ilk cümlesi. Varsayılan `below-repo`: blok dosyanın **sonuna** eklenir ve "Çelişki olursa deponun kendi CLAUDE.md/AGENTS.md dosyası ve her güvenlik/onay kapısı geçerlidir; çelişkiyi bir kez belirt." der. `above-repo` yalnız sahip açıkça verirse: blok **başa** (varsa H1'den sonra) konur ve takım kuralları depo dosyasının önüne geçer; güvenlik/onay kapısı yine de aşılmaz. Gerekçe: müşteri depolarındaki sıkı sahip-kapısı kuralları sessizce ezilmemeli.
- **Kurcalama / geri sarma:** imzası geçersiz, imzasız ya da eski sürümlü bir kural nesnesi **uygulanmaz** (`refused records: {"bad-rules":…}` uyarısı + `RulesRefused` makbuzu). Hub'ın bayt çevirdiği kayıt zaten imza kontrolünde düşer. Cihazın daha önce uyguladığı sürümden eskisini gösteren hub reddedilir (`RulesRefused`, `reason: rollback`), dosyalar değişmez. Yerelde düzenlenen blok bir sonraki `sync`te geri yazılır; makbuz dosyayı adıyla söyler: `RulesRestored` (`reason: local-edit`).
- **Kaldırma:** `rules remove` imzalı, boş bir "geri çekildi" nesnesi yayımlar. Üyeler `sync`te bloğu çıkarır (`RulesRemoved`); dosya, blok ilk eklenmeden önceki haline **bayt bayt** döner, bizim oluşturduğumuz ve yeniden boşalan dosya silinir.
- **Kapı:** ajanın çalıştırdığı `team hub rules publish|remove` kapıda "gate'in kendi yönetimi" gibi `ask` olur (ajanın kendi talimat kümesini değiştirmesi gibi); üyelerin `sync` sırasındaki pasif uygulaması sormaz.
- **Eski sürümler (ölçüldü):** kural nesnesi `policy` türlü kayıtta taşınır. beta.31 öncesi bir istemci onu "bad-policy" diye reddeder ama çökmez ve sahip günlüğünü okumaya devam eder. Doğrulama: v0.9.0-beta.32'den derlenmiş bir kurulum, kural kaydı taşıyan bir hub'a `team hub join` + `sync` yaptı: çıkış kodu 0, `refused records: {"bad-policy":1}` uyarısı (kural uygulanmaz), sahibin kural kaydından **sonra** yayımladığı politika v2 yine de uygulandı (`policy v2 applied`), `team hub status` v2'yi gösterdi. Yani eski üyede yalnızca bu tek satırlık gürültü olur; güncelleyene kadar o cihaza takım kuralı ulaşmaz.

## 5. Ekip onayı
**Kapıya bağlı (otomatik).** Sahip, hangi `ask`'ların ekibe gideceğini politikayla imzalar:
```sh
opengate team hub policy publish policy.json --quorum-default 2 \
  --route-rule "Deploys need a second pair of eyes" --route-tool Bash   # --route-all, --route-local, --on-unreachable deny|local
```
- Yönlendirilmiş `ask` → ajanın makinesindeki kapı şifreli+imzalı bir ekip ask'ı açar ve kota dolana kadar bekler. Varsayılan **yalnız ekip** ve **hub'a ulaşılamazsa reddet** (fail-closed). `--route-local`: yerel onaylayıcı (Telegram/SMTP/panel) da cevap verebilir, ilk onay ya da gerçek ret kazanır. `--on-unreachable local`: hub düşünce olağan yerel yol.
- Hermes gibi bekleyemeyen ajanlar: çağrı engellenir, ekip ask'ı da açılır; `team hub sync|watch` ekibin kararını o çağrının kararı yapar, aynı çağrıyı tekrar denersin.
- Onaylayıcı tarafı: `opengate team hub watch` (veya `sync`) ekip ask'larını **yerel onaylarına** yansıtır → panelde kart (Onayla/Reddet), Telegram'da imzalı düğmeler (sohbet döngüsü çalışıyorsa), `opengate approve <id>`. Kararın hub'a gitmesi sonraki `sync/watch` turunda olur (varsayılan 5 sn).
- **Telegram düğmesi (beta.10).** Düğme, kendi cihazının üyesi olarak cevap verir: basan kişi `OPENGATE_TG_USERS` ile **açıkça** izinli bir Telegram kullanıcısı olmalıdır (yalnız sohbet eşleşmesi yetmez; liste yoksa takım ask'ı reddedilir), cihazın üyesi `approver` ya da `owner` olmalıdır (son `sync`'teki rol; hub imza anında rolü yine doğrular) ve `opengate telegram chat` çalışıyor olmalıdır. Basış `og2` imzalıdır (nonce + komut özeti + süre), tek kullanımlıktır (ikinci basış, sonradan gelen ret, başka anahtarla imzalı düğme reddedilir ve `ApprovalCallbackRefused` olur) ve karar basışın kendisiyle hub'a gider; ayrı `watch` döngüsü gerekmez, gitmezse sonraki `sync/watch` turu iletir. Karar kaydı Telegram kullanıcı kimliğini ve üye adını taşır.
- **Panel düğmesi**: Team kartındaki Onayla/Reddet (`team.decide`) aynı jeton + Origin + JSON korumalarıyla çalışır; karar `sync/watch` turunda hub'a gider.
- **Her `ask` yönlendirilebilir**: bir kuralın değil politika varsayılanının ya da kapının kodlu `ask`'ının (ör. aşırı büyük girdi) arkasındaki ask da `--route-all` ile takıma gider; ekip yalnız özeti (boyut) görür, gövdeyi görmez.

Elle de olur:
```sh
opengate team hub ask --tool Bash --summary "deploy-prod" --rule prod-deploy --wait 300
opengate team hub pending
opengate team hub approve <requestId>      # veya: deny
```
`--rule`/`--quorum <ruleId>=N` ile kota (iki **farklı kişi**); bir ret hepsini geçer; kendi ask'ını onaylayamazsın; yeterli onaylayıcı yoksa `unsatisfiable`.

## 5b. Sahip devri
```sh
opengate team hub transfer accept          # halef: kabul kodu üretir (ogx1.…), sahibe ver
opengate team hub transfer give <kod>      # sahip: devreder, kendisi approver olur (--demote-to member)
```
Her cihaz bir sonraki `sync`te yeni sahibi benimser. Devirden sonra eski sahibin `op/policy` kayıtları reddedilir. Yeni sahip kendi `invites.json`'unu üretir (eskisi devredilmez).

## 5c. Hub hile yapıyor mu? (günlük deliği)
`sync` sahip günlüğünü iki yolla denetler: cihazın kendi yüksek-su işareti ve üyelerin imzalı makbuzları. Hub eskiden görülen kayıtları saklarsa `WARNING:` ve `TeamOwnerLogGap` makbuzu çıkar; o sürece ekip onayı kabul edilmez (kapı reddeder).

## 6. Panel
`opengate panel` → **Team** sekmesi: üyeler, cihazlar, son görülme, politika sürümü, **Team approvals** (Onayla/Reddet düğmeleri), onay gecikmesi, takım istatistikleri. Bekleyen ekip ask'ı ayrıca sayfanın üstündeki onay kartında da çıkar.
Panel hub'a **bağlanmaz**; son `sync`in yerelde çözdüğü `team-hub/view.json`'u okur (`/api/team-hub`).

## Bilmen gerekenler
- Gerçek zamanlı değil: yoklama (`watch` 5 sn). Düğmeye basınca karar bir sonraki turda hub'a gider.
- Hermes'te "yalnız ekip" zorlanamaz (yerel `opengate approve` de çalışır); bekleyen kancalarda (Claude Code auto/bypass, Cursor …) zorlanır.
- Yerel onaylayıcı kazanırsa açılmış ekip ask'ı hub'da ttl bitene kadar kalır (append-only, geri çekilemez).
- Meta veri açıktır: kim ne zaman kaç kayıt yazdı, katılma isteklerindeki ad ve açık anahtarlar.
- İptal edilen, eski epoch'ta gördüğünü zaten görmüştür; yeni üye geçmişi okuyabilir.
- Sahip anahtarını *kaybedersen* devir yapamazsın, takımı yeniden kurarsın; sağken `transfer` kullan.
- Yedekle: `team-hub/keys.json` (epoch anahtarları, 0600) ve sahipte `team-hub/invites.json`.
- Doğrulama: klasör hub'ı; ssh (yerelde `sh` çalıştıran sahte taşıyıcı), git (yerel çıplak depo) ve S3 (süreç içi SigV4'lü sahte S3) ile tam akış. Canlı ssh sunucusu / gerçek MinIO'da denenmedi.
- Takım istatistiği "senkron ledger" değil, her üyenin yayımladığı şifreli 7 günlük sayım özetidir.

## 8. Roller ve Owner API

| Rol | Yapabilir |
|---|---|
| `owner` | üye/politika yönetimi, onay, Owner API |
| `admin` (eski adı `approver`, aynı anlam) | ask açar, ask'ı **yanıtlar** (kota sayılır), rosteri/politikayı/onayları okur |
| `member` | ask açar, roster/politikayı okur |
| `viewer` | yalnız okur: ask açamaz, onay veremez, kotaya sayılmaz |

Roller sahibin imzalı, yalnız-ekleme op günlüğündedir; her cihaz aynı günlüğü yeniden oynatır. Başka biri rol iddia ederse (ör. üye kendini admin yapan sahte op) reddedilir ve `refused` sayacına girer. Bir viewer'ın sahte `ask` kaydı da `role-cannot-ask` olarak reddedilir.

**Owner API** (salt okunur, yalnız sahibin cihazı, yalnız loopback):
```sh
opengate team hub api token            # keychain'e 'opengate-owner-api' olarak yazar; değeri bir kez gösterir (kendi terminalin)
opengate team hub api serve [--port 4715]
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4715/v1/members     # /v1/policies  /v1/approvals?state=pending  /v1/roles
```
GET dışı her şey 405; yazan hiçbir uç yok (rol/iptal/politika CLI'da, sahibin anahtarıyla kalır). Token URL'de kabul edilmez, sabit zamanlı karşılaştırılır, dakikada 20 yanlış denemeden sonra 429. Host başlığı loopback değilse 403 (DNS rebinding). CORS başlığı gönderilmez. Ledger'a yalnız `OwnerApiStarted/Stopped/AuthFailed` düşer; token ya da yanıt gövdesi asla.

## 9. Müşteri başına bir hub (tek makineden çoklu hub)
Her müşteri şirketi **kendi hub'ında** olmalı: hub üyeleri o hub'ın içeriğini çözebilir, bu yüzden iki müşteri aynı hub'ı asla paylaşmaz. Sahip (sen) hepsini tek `OPENGATE_HOME`'dan yönetirsin; her hub **adla** seçilir, her `team hub` fiiline `--hub-name <ad>` eklenir:
```sh
opengate team hub create --hub folder:/srv/hubs/himex --name olga --hub-name himex
opengate team hub invite --role admin --hub-name himex
opengate team hub sync --hub-name himex
opengate team hub policy publish himex-policy.json --hub-name himex
```
- **Ad verilmezse** eski tek-hub düzeni (`team-hub/`, `team/`, `sync/`) olduğu gibi çalışır: örtük **varsayılan hub**. Mevcut kurulumlar hiçbir şey yapmadan aynı kalır; taşıma yok.
- **Adlı hub** `$OPENGATE_HOME/hubs/<ad>/` altında kendi dizinlerini taşır: kendi sahip kimliği (ed25519), kendi cihaz X25519 anahtarı, epoch anahtarları, davetler, imzalı politika, imleç/senkron durumu, köprü ve `view.json`. Hub'lar arasında ortak olan tek şey yerel ledger'dır (makbuzlar takım kimliğini taşır). Adlı hub kimliği bellek-güven rosterine (`team init`) **eklenmez**.
- **Yalıtım:** A hub'ının üyesi B hub'ının kayıtlarını çözemez (farklı epoch anahtarı, farklı takım kimliği); A için imzalanmış bir op B'de kabul edilmez (takım kimliği ve sahip anahtarı uyuşmaz). Testle kanıtlı: `src/team-hubs.test.ts`.

### Kapı hangi hub'ın politikasını uygular?
```sh
opengate team hub map ~/clients/himex --hub-name himex     # bu dizin ve altı himex politikasına da tabi
opengate team hub unmap ~/clients/himex
```
- **Eşlenmemiş dizin = yalnız varsayılan hub** (bugünkü davranış). Varsayılan hub'ın politikası her yerde zemin olarak kalır.
- **Eşlenmiş dizin** (en uzun eşleşen önek kazanır) = varsayılan hub **artı** eşlendiği hub'ın imzalı politikası; ikisi de zemindir, yalnız **sıkılaştırır** (allow → ask/deny; hiçbir katman gevşetemez). Karar nedeni `team policy (hub himex): …` diye görünür.
- Eşleme dosyası okunamazsa ya da eşlenmiş hub'ın politikası bozulmuşsa (imza doğrulanmaz) kapı o dizinde **sorar** (fail-closed).
- Bir hub'ın politikası kendi müşteri projelerine uygulanır, diğer müşterilerin projelerine uygulanmaz. Normalde müşteri makinesi tek hub'a üyedir; eşleme yalnız **sahibin kendi makinesi** içindir.
- **Onay yönlendirme adlı hub'da da çalışır:** eşlenmiş bir dizindeki `ask`, o hub'ın imzalı politikasındaki `route`/`quorum` ile **o hub'a** yayımlanır ve **o hub'ın onaycıları** çözer; başka müşterinin hub'ı hiçbir şey görmez. Eşlenmiş dizinde önce eşlenen hub'ın `route`'u, eşleşmezse varsayılan hub'ın `route`'u geçerlidir (eski davranış). Eşlenmemiş dizin: yalnız varsayılan hub, öncekiyle bayt bayt aynı.
- **Telefon ve panel her hub'ı gösterir:** operatörün üyesi olduğu her hub'ın onaylayabileceği ask'lar yerel onay defterine yansır; adlı hub'ın ask'ı gerekçede `[hub himex]` ve panelde `hub himex` etiketiyle görünür (varsayılan hub'ın ask'ı etiketsizdir). Telegram düğmesi cevabı **ask'ın geldiği hub'a** imzalar (rol de o hub'dan kontrol edilir). Hepsini bir turda çekmek için: `opengate team hub sync --all-hubs` / `watch --all-hubs`. Panelin Team kartında her adlı hub kendi başlığı ve Onayla/Reddet düğmeleriyle listelenir.
- **Sınır (dürüst):** web paneli v2'nin (`panel web`) `/team` sayfası **her hub'ı** (varsayılan + adlı; ad, üyeler, bekleyen ask'lar) son `sync`in önbelleğinden gösterir; cevap yine `opengate approve <id>` ile (ya da panel/Telegram ile) verilir. Aynı kullanıcı dizinine (`~/.claude/CLAUDE.md`) iki hub'ın `--target user` kuralı yayımlarsa ikisi tek bloğu paylaşır; müşteri başına kuralı `--target project` ile yayımla. Eşleme dizin adına bakar (gerçek yol); çalışma dizini `process.cwd()`'dir, proje politikası (`.opengate/policy.json`) ile aynı kural.

### Tek ekranda: `team hubs`
```sh
opengate team hubs list                       # hub başına bir satır
opengate team hubs status [--json]            # + son görülme, onay gecikmesi, hata
opengate team hubs status --refresh --json    # her hub'a bir kez bağlanır (salt okunur); ulaşılamayan hub hatasıyla görünür, diğerleri raporlanır
opengate team hubs status --summary           # Telegram'a uygun tek satır Türkçe özet
```
Alanlar: ad, hub türü (folder/ssh/git/s3/webdav/http — adres ya da kimlik bilgisi **asla** yazılmaz), rolüm, üye ve cihaz sayısı, en eski "son görülme", politika sürümü, bekleyen ekip ask'ı, onay gecikmesi (p50/p90 ve en eski bekleyen), son senkron zamanı ve son senkron başarısızsa hata, eşlenmiş dizinler. Normal çıktı son `sync`in yazdığı yerel önbellekten okunur (ağ yok, onay yok); `team hub sync/watch` her hub için sonucu `team-hubs-sync.json`'a yazar. **Kaybolan klasör hub'ı** `--refresh` olmadan da hata olarak görünür (hub kökü tek `stat` ile kontrol edilir: `hub folder is not reachable`); önbellekteki görünüm yine gösterilir. JSON'da her hub için `rules` alanı vardır: `{version, hubVersion, appliedVersion, inSync, withdrawn, files}` (`team hub rules status`ten, ağsız; `hubVersion` yalnız `--refresh` ile bilinir, yoksa `null`). Governance fiili değildir: `hubs list/status` her zaman serbest; hub **oluşturma/katılma/devretme** ve dizin **eşleme** governance fiilidir (ajan çalıştırırsa kapı sorar).

## 10. Hub'ı kendi sunucundan sunmak
Müşterilerin hub'ları **senin ajan sunucundan** servis edilebilir: tek süreç (`opengate hub serve`), müşteri başına ayrı hub (`himex`, `acme`, …). Müşteri tarafında **yalnız https adresi + davet kodu** gerekir; sunucuya shell erişimi gerekmez. Ağ trafiği ve sunucudaki kayıtlar yine yalnız şifreli metindir (sunucu düz metin görmez).

**Dizin düzeni (karar: hub başına ayrı dizin).** `--dir` altında her hub kendi dizinindedir: `<dir>/hubs/himex/`, `<dir>/hubs/acme/`. Her dizinin kendi kayıtları, kendi `.hub/authorized.json` yetkili cihaz listesi ve kendi eşleşme kutuları vardır; bir hub'ın yetkili anahtarı başka hub'da **hiçbir şey** ifade etmez ve bir hub'ın dosyaları başka hub'ın adıyla erişilemez. Adlı hub'ın cihaz anahtarı da hub'a özeldir (`hubs/<ad>/` altındaki kimlik), yani A'da yetkili parmak izi B'de zaten tanınmaz. Adres `https://hub.example.com/himex` biçimindedir: `/v1`'den önceki **son yol parçası** hub adıdır. Diskte olmayan ad 404 verir ve hiçbir şey oluşturmaz.

**1. Sunucuda (127.0.0.1, önünde HTTPS ters vekil)**
```sh
# hub dizinini ve sahibin cihazını yetkilendir (parmak izini 2. adımdaki ret mesajı verir)
opengate hub authorize <parmak-izi> --hub himex --dir /srv/og-hub --name olga-himex
opengate hub serve --dir /srv/og-hub --host 127.0.0.1 --port 4713     # servis olarak çalıştır; yalnız loopback
```
Ters vekil (örnek Caddy; yolu **değiştirmeden** ilet, uzun bekleme için tamponlama kapalı olmalı):
```
hub.example.com {
    reverse_proxy 127.0.0.1:4713 { flush_interval -1 }
}
```
**Düz `http://`'yi hiçbir zaman genel (public) arayüzde açma:** `--host 0.0.0.0` verme; yalnız `127.0.0.1` ve önünde TLS. (Kayıtlar uçtan uca şifreli olsa da istek imzaları, adresler ve üyelik meta verisi şifresiz akmamalı.) `opengate hub install` (sistem servisi) ayrı bir karardır; bu bölüm onu çalıştırmaz.

**2. Sahip (kendi makinen): her müşteri için**
```sh
opengate team hub create --hub https://hub.example.com/himex --name olga --hub-name himex
```
Sunucu sahibin cihazını henüz tanımıyorsa komut şunu söyleyerek durur (ve geride yarım takım bırakmaz): `… on the hub host run: opengate hub authorize <parmak-izi> --hub himex`. Sunucuda o satırı çalıştır, `create`i tekrarla. Sonra:
```sh
opengate team hub policy publish himex-policy.json --hub-name himex
opengate team hub rules publish himex-rules.md --hub-name himex
opengate team hub invite --role admin --hub-name himex     # davet kodu; sunucuya davetin tek kullanımlık anahtarını da tanıtır
opengate team hub sync --hub-name himex                    # katılan üyeyi kabul eder
```
**3. Müşteri (shell erişimi yok)**
```sh
opengate team hub join <davet-kodu> --name ali             # adres kodun içinde; başka bir şey gerekmez
opengate team hub sync
```
Davetin anahtarı sunucuda **tek bir cihaz** kabul eder (ikincisi `403 this invite key has already admitted a device`); davet süresi dolunca ya da kullanılınca sunucuda `opengate hub deauthorize <parmak-izi> --hub himex` ile anahtarı silebilirsin (`opengate hub keys --hub himex` listeler; davet anahtarları `invite-…` adıyla görünür). Üye iptali için `team hub revoke` yeni epoch açar; sunucu erişimini kesmek için ayrıca `hub deauthorize`.

**Yalıtım (testle kanıtlı, `src/team-hubs-http.test.ts`):** himex üyesi acme'ye bağlanırsa `403`; yabancı cihaz `403`; imzasız istek `401`; bilinmeyen hub adı `404`; iki hub'ın kayıtları ve yetkili anahtarları ayrı dosyalardadır ve sunucuda düz metin işaretçisi bulunmaz. Adressiz tek hub'lı eski kurulum (`--hub` ve yol öneki olmadan, `--dir` doğrudan hub) aynen çalışır.
