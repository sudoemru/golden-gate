# Telefondan onay — operatör kılavuzu

Karar kaydı: ADR-021, ADR-022 (bakımcıların geliştirme notlarında; bu depoda yok); geçerlilik süresi ve geri bildirim: ADR-035. Günlük kullanım için kısa rehber: [`guides/phone-approvals.md`](guides/phone-approvals.md).

## 1. Hangi yol ne zaman?

| Yol | Ne gerekir | Güvenlik |
|---|---|---|
| Terminal: `opengate approve <id>` | hiçbir şey | en güçlü (insan, terminal) |
| Telegram imzalı düğme | özel bot + `opengate telegram chat` (veya `service install`) çalışıyor | sohbet kimliği + isteğe bağlı kullanıcı listesi + HMAC |
| Tek kullanımlık web bağlantısı | `opengate approve-web serve` + tünel/Tailscale/LAN | 128-bit jeton, tek kullanım, isteğe bağlı TOTP |

Hiçbiri açık değilse bir ask terminalde beklenir; sessizlik her zaman **ret**.

## 2. Özel Telegram botu (409 çakışmasını önler)

Hermes gateway'in botunu **kullanmayın**: Telegram bir token için tek `getUpdates` tüketicisine izin verir; ikincisi `409 Conflict` alır ve
düğme basışları kapıya ulaşmaz.

1. @BotFather ile `/newbot` yapın, token'ı alın. Bota kendi hesabınızdan `/start` yazın; sohbet kimliğinizi öğrenin.
2. Sunucuda (anahtarlık yok) ortam değişkeni olarak verin — **önerilen**:
   ```sh
   export OPENGATE_TG_TOKEN='<BOT_TOKEN>'
   export OPENGATE_TG_CHAT='<SOHBET_ID>'
   export OPENGATE_TG_USERS='<KULLANICI_ID>'   # normal onaylarda isteğe bağlı (grup sohbetinde yalnız bu id'ler basabilir); TAKIM onaylarında (docs/team.md §5) ZORUNLU
   ```
   Kapı ve sohbet döngüsü bu değişkenleri **kendi ortamında** görmeli (systemd birimi `Environment=`/`EnvironmentFile=`; Hermes hook'u için
   Hermes'in başlatıldığı ortam).
3. Kontrol: `opengate telegram check` (tüketmeyen tek yoklama) ve `opengate doctor` (`approval:telegram`). Çakışma varsa doctor **kırmızı** olur.
4. Düğmelerin çalışması için bir süreç `getUpdates` dinlemeli: `opengate telegram chat` (ön plan) ya da `opengate telegram service install`.
   Dinleyici yoksa mesaj yine gider (metinde `opengate approve <id>` var), yalnız düğme yanıtlanmaz — web bağlantısı bu durumda da çalışır.

## 3. Anahtarlık yok (başsız Linux)

`opengate telegram setup` / `secret set` "no keychain available" derse üç yol:

- **(b) Ortam değişkeni (önerilen):** yukarıdaki gibi; `setup` gerekmez.
- **(a) libsecret:** `libsecret-tools`, `gnome-keyring` ve `dbus-user-session` paketlerini kurun; kapı dahil her `opengate` çağrısı aynı
  D-Bus oturumunda (`dbus-run-session`) çalışmalı. Sunucuda zahmetlidir, bu yüzden (b) önerilir.
- **(c) Şifreli dosya (opt-in, ADR-022):** ortamda `OPENGATE_VAULT_PASSPHRASE` (en az 12 karakter) varken `opengate telegram setup` /
  `opengate secret set` çalışır; sırlar `~/.opengate/vault/*.enc` içinde scrypt + AES-256-GCM ile durur. Parola yine ortamda durduğundan
  ortam değişkeninden **güçlü değildir** (yedekte düz metin sır olmaması dışında). Parolayı kaybederseniz sırlar okunamaz; yeniden `set` edin.
  Gerçek bir keychain varsa her zaman o kullanılır.

## 4. Derin pencere ayarları (Hermes)

| Değişken | Varsayılan | Sınır | Anlamı |
|---|---|---|---|
| `OPENGATE_DEFERRED_PENDING_S` | 600 | 30–3600 | isteğin yanıtlanabilir kalma süresi |
| `OPENGATE_DEFERRED_USE_S` | 120 | 30–1800 | onaydan sonra **aynı** çağrının geçebileceği süre (politikadaki `approvals.ttl` bunu geçer) |
| `OPENGATE_DEFERRED_WAIT_S` | 0 | en çok 60 | kapı hook içinde telefonu bu kadar bekler (0 = hemen reddet, sonra tekrar dene) |

Saçma/sınır dışı değer varsayılana döner. Hook süre sınırı olan harness'larda `WAIT_S`'ı düşük tutun.

## 5. Tek kullanımlık web bağlantısı

```sh
opengate approve-web url https://kapi.tailnet-adiniz.ts.net     # telefonun eriştiği taban adres (yalnız insan)
opengate approve-web totp setup                                  # isteğe bağlı ikinci faktör; çıkan gizliyi authenticator'a ekleyin
opengate approve-web serve                                       # 127.0.0.1:8787; yalnız /a/<jeton> sunulur
opengate approve-web status                                      # kanal sağlığı
```

- Tünel/Tailscale `127.0.0.1:8787`'ye yönlendirir (ek koşul yok). Aynı LAN'dan erişim için `--host 0.0.0.0 --lan` gerekir ve **TOTP olmadan
  reddedilir**.
- Mesajdaki "Open to approve" düğmesi `…/a/<32 hex>` açar: komut, neden ve süre görünür; **Approve once / Deny**. TOTP açıksa onay için 6 haneli
  kod ister (ret kod istemez). Bağlantı bir kez çalışır, süre bitince ölür; 5 yanlış denemede kilitlenir.
- Sunucu çalışmıyorsa mesaja bağlantı eklenmez.
- TOTP'yi kaldırmak: `opengate approve-web totp remove`. Bu fiiller ajan kimliğinden ve terminalsiz kabuktan reddedilir.

## 6. Durum ve sorun giderme

- `opengate approvals --channels` veya `opengate approve-web status`: terminal / panel / telegram / web / smtp, her biri canlı ve sağlıklı mı.
- `opengate doctor`: `approval:telegram` kırmızı + çözüm; hiçbir telefon kanalı canlı değilse `approval:phone` bilgi satırı.
- `409`: başka süreç aynı bot token'ını dinliyor (Hermes gateway?) → özel bot. `webhook`: botta webhook var, silin ya da özel bot kullanın.
  `unauthorized`: token reddedildi, `opengate telegram setup`.
- Defterde: `ApprovalNotified`, `ApprovalMessageClosed`, `ApprovalCallbackRefused {reason}`, `ApprovalWebRefused`.

## 7. Dürüst sınırlar

- Telefonunuzu/Telegram hesabınızı ele geçiren düğmeye basabilir; TOTP yalnız web yolunu korur. Daha sıkı için düğme döngüsünü çalıştırmayın,
  yalnız web bağlantısı + TOTP kullanın.
- `approval-secret` ve `approval-totp.json` aynı kullanıcının dosyalarıdır; aynı kullanıcıyla çalışan bir ajan okuyabilir (engel değil, makbuz sınıfı).
- Testler yerel sahte Bot API sunucusu kullanır; canlı Telegram kullanımı yalnız tek makinede, işletmeci tarafından doğrulandı (beta.8'den beri günlük onaylar; `/secret` girişi 10.11.2026'da bir kez canlı kullanıldı). Bağımsız veya çok makineli doğrulama değildir.

## 8. Sır isteme (aynı sunucu)

Aynı `approve-web serve` süreci ayrıca `/s/<32 hex>` sunar: ajanın `opengate secret request <ad>` ile istediği, tek kullanımlık maskeli parola/anahtar sayfası. Telegram mesajı yalnız etiket + bağlantı taşır; değer anahtarlığa gider, ajana ve deftere girmez. Akış, sınırlar ve tehdit notları: [secret-intake.md](secret-intake.md) ("Ajan için sır isteme"). Aynı TOTP ve aynı tünel/URL (`approve-web url`) kullanılır; TOTP açıksa sayfa kod ister.
