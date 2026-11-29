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
