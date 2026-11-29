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
- İsteğin kendisi (onay bekleme süresi) ayrı bir saattir: varsayılan 10 dk. `approvals.ttl: "30m"` bunu **uzatmaz**; cevaplanmayan istek 10 dk sonra süresi dolmuş olur ve ajan yeniden sorar. 0.9.0-beta.13'ten beri `policy.json` içinde `"approvals": { "ttl": "30m", "pending": "30m" }` (30 sn – 60 dk) ya da `OPENGATE_DEFERRED_PENDING_S` ile ayarlanır; politika kazanır.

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

## 6. Dürüst sınırlar

- `ttl` ne kadar uzunsa, onay verilmiş ama kullanılmamış bir çağrının çalınabileceği pencere o kadar uzundur; yine de yalnız **aynı oturum + aynı dizin + aynı girdi** için, bir kez. Telefon kullanımı için 5–10 dk makuldür; 30 dk üst sınırdır, öneri değil.
- Ajan terminal harici ortam değişkeniyle kimliğini gizlerse `approve`/`deny` onu zaten reddeder (ajan kimliği ya da terminalsiz kabuk).
- Testler yerel sahte Bot API sunucusu (127.0.0.1) kullanır. Canlı kullanım yalnız tek makinede, işletmeci tarafından doğrulandı (beta.8'den beri günlük onaylar); kendi kurulumunuzda ilk gerçek denemeyi sizin yapmanız gerekir.
- Hook'u olmayan harness'lerde (bekleyen onaylayıcı) kapı süresi harness tavanına bağlıdır (~120 sn); `ttl` yalnız Hermes'in "hemen engelle, sonra aynı çağrı geçer" yolunu etkiler.
