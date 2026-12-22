# Telefondan onay — pratik kılavuz (Termius + Telegram)

Bu kılavuz, onayı **telefondan** veren operatör içindir: ajan bir çağrıda durur, siz Termius'tan ya da Telegram düğmesinden onaylarsınız,
ajan **aynı çağrıyı** tekrar dener ve geçer. Kurulum ayrıntıları (özel bot, web bağlantısı, TOTP, başsız Linux) için
[`docs/telefon-onayi.md`](../telefon-onayi.md); karar kayıtları: ADR-021/022 (kanallar) ve ADR-035 (geçerlilik süresi, aynı kimlik, geri bildirim) — `docs/architecture.md`.

## 1. Neyin değiştiği (beta.8)

| Sorun (telefonda ölçüldü) | Artık |
|---|---|
| Onaydan sonra ajanın aynı çağrıyı tekrar etmesi için ~2 dakika vardı; telefonla yetişmek zor | `policy.json` içinde `approvals.ttl` ile **30 sn – 30 dk** (varsayılan 2 dk) |
| Ajan yeniden denedikçe her seferinde yeni kimlik (`9d7dc5b4` süresi doldu, `3b01e318` açıldı) | **Aynı çağrı** için, bekleyen ya da onaylanıp henüz kullanılmamış istek varken **aynı kimlik** döner; telefona ikinci mesaj gitmez |
| `opengate approve` sessizdi | Tek satır sonuç: `approved <id>: <araç> <özet>, valid until HH:MM`; bilinmeyen/süresi dolmuş kimlikte açık hata |
| Telegram düğmesi | İmzalı **Approve / Deny** düğmesi uçtan uca test edildi (sahte Bot API'ye karşı); yeniden oynatma, başka sohbet, başka isteğin düğmesi reddedilir |

**Sınır değişmedi:** onay yine **tam o çağrıya** (araç + girdi + oturum + dizin parmak izi) bağlıdır ve **bir kez** harcanır. `ttl` yalnız
"ne zamana kadar" sorusunu genişletir, "neyi" değil. Bir karakter farklı komut, başka oturum, ret → hâlâ engel.

## 2. Geçerlilik süresini ayarlamak (`approvals.ttl`)

`~/.opengate/policy.json` içine (**yalnız ev politikası**; proje politikası yalnız sıkılaştırır, `approvals` orada yok sayılır ve `doctor` uyarır):

```json
{ "approvals": { "ttl": "10m" } }
```

- Biçim: `"90s"`, `"5m"`, `"30m"` ya da saniye olarak sayı. **Sınır 30 sn – 30 dk.** Sınır dışı/yazım hatalı değer **yok sayılır** (varsayılan 2 dk) — hata hiçbir zaman kapıyı gevşetmez; `opengate doctor` nedenini yazar.
- Bu dosyayı ajan değiştiremez: politika dosyasına yazmak kapının kendi yönetimidir (ask), değişiklik `PolicyChanged` makbuzu bırakır; tek yetkili sizsiniz.
- Her istek, **sorulduğu andaki** süreyi taşır. `ttl`'yi düşürmek bekleyen istekleri hemen kısaltır; yükseltmek yalnız yeni isteklere işler.
- `opengate policy` çıktısı etkin değeri gösterir (`approvals.ttl: 10m`); `doctor` "approval validity" satırı verir.
- Ortam değişkeni `OPENGATE_DEFERRED_USE_S` (30–1800) eskisi gibi çalışır; ikisi de varsa **politika kazanır**.
- İsteğin kendisi (onay bekleme süresi) ayrı bir saattir: varsayılan **30 dk** (0.9.0-beta.34'e kadar 10 dk idi). `approvals.ttl` bunu **uzatmaz**; cevaplanmayan istek süre sonunda dolmuş olur. Süresi dolan mesajda tek düğme kalır: **Yeniden iste** — aynı çağrıyı (aynı parmak izi, aynı redakte özet; mühürlü komut yeni kimliğe taşınır) yeni bir kimlikle yeniden sorar, hiçbir şeyi onaylamaz; yanıtsız dolan istek için, bir kez, dolduktan sonraki 1 saat içinde. Kabuk komutlarında kartta **Onayla ve çalıştır** da çıkar: onaylar ve mühürlenmiş komutun aynısını bu makinede bir kez çalıştırır (çıktı makinede kalır; ayrıntı: [sealed-resume](sealed-resume.md)). İki düğme de Telegram sohbet döngüsü çalışırken vardır. 0.9.0-beta.13'ten beri `policy.json` içinde `"approvals": { "ttl": "30m", "pending": "30m" }` (30 sn – 60 dk) ya da `OPENGATE_DEFERRED_PENDING_S` ile ayarlanır; politika kazanır.

## 3. Termius'tan onay

```
$ opengate approvals
9d7dc5b4  Bash  git push origin emru/beta8-integration  (412s left)
$ opengate approve 9d7dc5b4
approved 9d7dc5b4: Bash: git push origin emru/beta8-integration, valid until 14:32 UTC (10 min) — the agent's identical retry passes once
```

Saat, sunucunun saat dilimindedir ve dilim yazılır (`UTC`, `UTC+3`); yanındaki "(10 min)" göreli süredir. Ajana şunu söyleyin: **"aynı çağrıyı birebir tekrar et"**.

Hata durumları (çıkış kodu 1, kimlik tahmin gerekmez):

| Mesaj | Anlamı |
|---|---|
| `no request with id … in the last 24 h` | kimlik yanlış ya da çok eski |
| `… expired 3 min ago (asked 14:02 UTC: …). Ask the agent to retry the identical call; it gets a fresh id.` | süre doldu; ajan aynı çağrıyı tekrarlayınca yeni kimlik alır |
| `… The agent has asked again for the same call: answer 3b01e318 instead.` | ajan yeniden sordu; bekleyen kimlik bu |
| `… was already approved at 14:05 UTC (cli) and already used.` | zaten yanıtlandı/harcandı |
| `… matches more than one waiting request` | kimliğin daha çok hanesini yazın |

## 4. Telegram düğmesi

Düğmenin çalışması için: özel bot (Hermes gateway'in botunu **kullanmayın**, 409 olur), `OPENGATE_TG_TOKEN` / `OPENGATE_TG_CHAT` kapının ortamında, ve `opengate telegram chat` (ya da `telegram service install`) çalışıyor. Ayrıntı: `docs/telefon-onayi.md` §2.

Akış: ajan çağrıda durur → telefona **bir** mesaj gelir (komut, neden, `opengate approve <id>` yedek komutu, **Approve / Deny**) → düğmeye basarsınız → mesaj "✅ Approved" olur, düğmeler kalkar → ajan aynı çağrıyı tekrarlar → geçer (bir kez).

- Ajan mesaj gelmeden tekrar dener: **aynı kimlik**, ikinci mesaj yok.
- Reddedilenler (defterde `ApprovalCallbackRefused {reason}`): başka sohbetten basış, bozuk/sahte imza, başka isteğin imzasının taşınması, yanıtlanmış ya da süresi dolmuş isteğin düğmesi (yeniden oynatma).
- Düğme yalnız basıldığı isteğe bağlıdır; A'yı onaylamak B'yi açmaz.

## 5. Akıl yürütme: ajan için kısa not

1. Engel mesajındaki kimliği olduğu gibi operatöre verin; çağrıyı **değiştirmeyin** (bir boşluk = yeni kimlik).
2. Operatör "tamam" deyince çağrıyı **birebir** tekrarlayın. `ttl` doluysa yeni kimlik gelir; eski kimliği onaylatmaya çalışmayın.
3. Zincirleme komut kullanmayın (`push && tag && release`): onay tek çağrıya bağlıdır.

## 5b. Kalıcı onay: Bir kez · 1 gün · 7 gün · Reddet

Aynı komutu her gün onaylamak yerine, **o birebir çağrı** için süre verebilirsiniz. Telegram mesajında dört düğme çıkar:

```
[ Bir kez ] [ 1 gün ] [ 7 gün ] [ Reddet ]
```

Terminalden: `opengate approve <id> --for 1d` (ya da `7d`, `12h`, `90m`; varsayılan **bir kez**). Canlı panelde (`opengate live`) de "Approve 1 day / 7 days" düğmeleri vardır (aynı ikinci faktörle).

**Neye uyar?** Yalnız **aynı ajan + aynı araç + bayt bayt aynı girdi + aynı dizin**. Bir boşluk, bir bayrak, başka dizin ya da başka ajan = yeni soru (yeni kimlik, yeni düğmeler). Oturum **aranmaz**: aynı ajanın yarın açılan oturumu ya da alt-ajanı da eşleşir — "7 gün" ancak böyle işe yarar. Onayı yalnız siz verirsiniz (Telegram imzalı düğme, kendi terminaliniz, panel); ajan ne onaylayabilir ne iptal edebilir.

**Kritik sınıflar da seçilebilir** (üretim veritabanı yazımı, silme, dağıtım/yayın, kapının kendi yönetimi, sınıfı belirsiz kurallar). Bu durumda mesajda şu satır çıkar: `⚠ kritik (<sınıf>): 7 gün boyunca bu birebir komut sormadan çalışır`. Sınıf makbuza da yazılır.

```
$ opengate grants
a3f1c0de  claude-code  Bash: make deploy  cwd /work/p  ⚠ custom  expires 2026-12-15 09:30 UTC (in 6d 23h)  uses 2
$ opengate revoke a3f1c0de        # ya da: opengate revoke --all
```

- Her kullanım deftere `StandingGrantUsed {grant, use}` yazar; kararın kendisi `GateDecision` içinde `approver.via: "standing-grant"` ve `standing_grant` taşır. Süre dolunca grant kendiliğinden biter.
- Girdinin kendisi saklanmaz: yalnız parmak izi ve onay metnindeki gibi **redakte** özet.
- `~/.opengate/policy.json` (yalnız ev politikası): `{ "approvals": { "standing": false } }` özelliği tamamen kapatır (var olan grantlar da hemen eşleşmeyi bırakır); `{ "approvals": { "standingMax": "3d" } }` üst süreyi sınırlar (varsayılan **7d**, 1m–30d). Sınırdan uzun istek reddedilir ve **bir kez** onay olarak kalır; sınırı sonradan düşürmek mevcut grantları da kısaltır. Hatalı değer yok sayılır (sınır yükselmez).
- `opengate doctor` "standing approvals: N active grants …" satırını gösterir.
- Kapsam dışı: enjeksiyon/yargıç kaynaklı sorular, takım onayı gerektiren sorular, web bağlantısı/e-posta/Slack/Discord yanıtları (bunlar hep bir kez). Bir `deny` hiçbir zaman grant ile açılmaz.
- Dürüst risk: grant süresince **aynı ajanı çalıştıran herhangi bir süreç** o komutu o dizinde sormadan çalıştırabilir. En kısa yeterli süreyi seçin; şüphede `opengate revoke --all`.

## 5c. Genel onay: bir ajanın tüm soruları, bir süre

Tek bir komut yerine "bu hafta bu ajanın sorduğu her şeye evet" demek isterseniz **genel onay** verirsiniz. Telegram mesajında dört düğmenin altında beşincisi çıkar:

```
[ Bir kez ] [ 1 gün ] [ 7 gün ] [ Reddet ]
[ Genel 7 gün ]
```

**İki dokunuş.** "Genel 7 gün" tek başına hiçbir şeyi onaylamaz; düğmeleri şu iki düğmeyle değiştirir: `Emin misin? Tüm sorular 7 gün sormadan geçer` ve `Vazgeç`. Yalnız onay düğmesi (imzalı, soru hâlâ beklerken geçerli) bu çağrıyı bir kez onaylar **ve** genel onayı başlatır. `Vazgeç` eski düğmeleri geri koyar. Cevaplanmış bir sorunun düğmesine tekrar basmak hiçbir şey yapmaz (reddedilir, makbuz düşer).

Terminalden (yalnız kendi terminalinizde, ajan oturumundan olmaz):

```
$ opengate approve --all --agent hermes --for 7d     # --for verilmezse 7d ya da politika sınırı
BLANKET approval 4ed7013b: every ask of hermes passes without asking until 2026-12-18 11:40 UTC (7d) — except: governance, destructive, database, deploy; denies still deny. …
$ opengate grants                                    # BLANKET satırı: ajan, istisnalar, bitiş, kullanım sayısı
$ opengate revoke 4ed7013b                           # ya da: opengate revoke --all
```

- **Ajan başına:** yalnız o ajanın soruları (`hermes` ≠ `codex`); araç, girdi, dizin ve oturum fark etmez.
- **Hâlâ sorulanlar:** `deny` kararları (yasaklar yasak kalır), enjeksiyon/yargıç kaynaklı sorular, takım onayı gerektiren sorular ve varsayılan istisna sınıfları: **`governance`** (kapının kendi politikası, paketi, kancaları, defteri; kapıyı kapatmak/duraklatmak), **`destructive`** (özyinelemeli silme, zorla push gibi yıkıcı işlemler), **`database`** (DROP/TRUNCATE, WHERE'siz UPDATE/DELETE, şema push) ve **`deploy`** (altyapı uygulama/yıkma, paket yayınlama). Bu sınıflarda mesajda "Genel" düğmesi de çıkmaz; tek komutluk `1 gün` / `7 gün` onayı etkilenmez.
- **Politika (yalnız ev politikası):** `{ "approvals": { "blanket": false } }` özelliği kapatır (var olan genel onay hemen eşleşmeyi bırakır); `{ "approvals": { "blanketExclude": ["governance", "deploy"] } }` istisna sınıflarını değiştirir (varsayılan `["governance", "destructive", "database", "deploy"]` — 0.9.0-beta.34'e kadar yalnız `["governance"]` idi; eski kapsamı isteyen `["governance"]` yazar; **boş liste = sorunun her türü geçer**; `opengate doctor` etkin listeyi "standing approvals" satırında gösterir; `destructive`, `database`, `deploy`, `custom`, `elevated`, `routine` de adlandırılabilir; geçersiz değer yok sayılır). Süre `approvals.standingMax` ile sınırlıdır (varsayılan 7d); sınırı sonradan düşürmek var olan genel onayı da kısaltır.
- **Makbuz:** her geçiş `StandingGrantUsed {kind: "blanket"}` yazar; karar `GateDecision` içinde `approver.via: "blanket-grant"` taşır. Yaratma `StandingGrantCreated {kind: "blanket"}`, bitirme `StandingGrantRevoked`.
- **`opengate doctor`** etkin bir genel onayı `!! blanket approval  WARN …` olarak gösterir.
- Dürüst risk: süre boyunca **o ajanı çalıştıran herhangi bir süreç**, istisna sınıflar dışında kapının yalnız soracağı her şeyi sormadan yapabilir. En kısa süreyi seçin, iş bitince `opengate revoke --all`.

## 5d. Her şeye onay: bütün ajanlar, seçtiğin süre

Bota `güven` (ya da `/trust`, `her şeye onay`) yaz; imzalı bir kart gelir:

```
[ 1 saat ] [ 1 gün ] [ 1 hafta ]
[ Kritikler dahil ]
[ Vazgeç ]
```

- **Süre düğmesi kipi açar.** O andan sürenin sonuna kadar kapının bütün soruları (hangi ajan olursa olsun) sorulmadan geçer. Kart 10 dakika geçerlidir ve ilk açılış ya da `Vazgeç` ile harcanır; aynı düğmeye yeniden basmak hiçbir şey açmaz.
- **`Kritikler dahil` tek başına hiçbir şey açmaz.** Kartı kırmızı karta çevirir: metinde `🔴 UYARI — KRİTİKLER DAHİL` satırı, düğmelerde `🔴`. Kırmızı karttaki süre düğmesi kipi **silme / yıkıcı, veritabanı yazımı ve dağıtım dahil** açar. `Kritikler hariç` geri döndürür. Kritikler dahil değilse bu üç sınıf sormaya devam eder.
- **Hiçbir zaman kapsanmaz (ayarlanamaz):** kapının kendi yönetimi (politika, paket, kancalar, defter; bu kipi açmak dahil) ve yasaklar (`deny`). Enjeksiyon/yargıç kaynaklı sorular ve takım onayı isteyen sorular da kapsanmaz.
- **Yalnız insan açar.** Kart yalnız ana sohbette (ve `OPENGATE_TG_USERS` varsa yalnız listedeki kullanıcıyla) çalışır; terminalde `opengate trust all --for 1h|1d|1w [--critical]` yalnız operatörün kendi terminalinde çalışır, ajan oturumunda reddedilir.
- **Görünürlük.** Bir şey geçen her saatin sonunda özet (araç ve ajan sayıları; komut metni asla), bitişten 10 dakika önce uyarı, bitince kapanış özeti gelir. `güven durum` anlık durumu söyler; terminalde `opengate trust status`, `opengate statusline`, `opengate doctor`.
- **Tek dokunuşla kapatma.** Açılan mesajın, her özetin ve uyarının altındaki `Kapat` düğmesi; `güven kapat`; terminalde `opengate trust off`. Olay kipi (`opengate halt`) de kapatır ve `resume` geri getirmez. Kapandıktan sonraki ilk çağrı yeniden sorar.
- Özet, uyarı ve kapanış mesajları yalnız Telegram sohbet döngüsü çalışırken gider (`opengate telegram chat` / servis); kipin kendisi ve makbuzlar ondan bağımsızdır.

## 6. Dürüst sınırlar

- `ttl` ne kadar uzunsa, onay verilmiş ama kullanılmamış bir çağrının çalınabileceği pencere o kadar uzundur; yine de yalnız **aynı oturum + aynı dizin + aynı girdi** için, bir kez. Telefon kullanımı için 5–10 dk makuldür; 30 dk üst sınırdır, öneri değil.
- Ajan terminal harici ortam değişkeniyle kimliğini gizlerse `approve`/`deny` onu zaten reddeder (ajan kimliği ya da terminalsiz kabuk).
- Testler yerel sahte Bot API sunucusu (127.0.0.1) kullanır. Canlı kullanım yalnız tek makinede, işletmeci tarafından doğrulandı (beta.8'den beri günlük onaylar); kendi kurulumunuzda ilk gerçek denemeyi sizin yapmanız gerekir.
- Hook'u olmayan harness'lerde (bekleyen onaylayıcı) kapı süresi harness tavanına bağlıdır (~120 sn); `ttl` yalnız Hermes'in "hemen engelle, sonra aynı çağrı geçer" yolunu etkiler.
