# Başsız Linux sunucuda Telegram onayı

Sunucunun başında kimse yokken bir `ask` telefonunuza ulaşsın istiyorsunuz. Genelde iki şey yolu keser: Telegram `409 Conflict` ve anahtarlığı olmayan sunucu. Bu sayfa ikisini de ele alır. Daha uzun operatör kılavuzu: [telefon onayı](../../telefon-onayi.md).

## 1. Kendi botunuzu kullanın

Başka bir programın botunu (örneğin Hermes gateway'in) **kullanmayın**. Telegram bir token için tek `getUpdates` tüketicisine izin verir; ikincisi `409 Conflict` alır ve düğme basışları kapıya ulaşmaz.

1. @BotFather'a `/newbot` yazın, token'ı saklayın.
2. Yeni bota kendi hesabınızdan `/start` yazın, sohbet kimliğinizi öğrenin.

## 2. Gizlileri sürece verin: ortam değişkenleri (önerilen)

```sh
export OPENGATE_TG_TOKEN='<BOT_TOKEN>'
export OPENGATE_TG_CHAT='<SOHBET_ID>'
export OPENGATE_TG_USERS='<KULLANICI_ID>'    # isteğe bağlı: grup sohbetinde yalnız bu id'ler basabilir
```

Kapı ve sohbet döngüsü bu değişkenleri **kendi ortamında** görmelidir. systemd biriminde `Environment=` veya `EnvironmentFile=` (0600); Hermes için Hermes'in başlatıldığı ortam. Etkileşimli kabuğunuza `export` etmek yetmez. Bu yolda `opengate telegram setup` gerekmez.

## 3. Token'ı ortamda tutmak istemiyorsanız

Sunucuda `opengate telegram setup` ve `opengate secret set` "no keychain available" der. İki alternatif:

- **libsecret:** `libsecret-tools`, `gnome-keyring`, `dbus-user-session` kurun; kapı dahil her `opengate` çağrısı aynı D-Bus oturumunda (`dbus-run-session`) çalışmalı. Sunucuda zahmetlidir, ortam değişkeni tercih edilir.
- **Şifreli dosya kasası (opt-in):** `OPENGATE_VAULT_PASSPHRASE` (en az 12 karakter) varken sırlar `~/.opengate/vault/*.enc` içinde scrypt + AES-256-GCM ile durur. Parola yine ortamda olduğundan ortamdan güçlü değildir; yalnız yedeğe düz metin sır girmesini önler. Parolayı kaybederseniz sırlar okunamaz, yeniden `set` edin. Gerçek bir keychain varsa o kullanılır.

## 4. Kontrol

```sh
opengate telegram check     # tüketmeyen tek yoklama: bu token'ı başka biri dinliyor mu?
opengate doctor             # approval:telegram satırına bakın
```

Çakışma varsa `doctor` kırmızı olur ve çözümü yazar.

## 5. Düğmelerin çalışması

Bir süreç `getUpdates` dinlemeli: ön planda `opengate telegram chat`, ya da macOS'ta `opengate telegram service install`. Linux'ta `opengate telegram service install` hazır bir systemd kullanıcı birimi yazdırır (`EnvironmentFile=` dahil; dosyayı siz kaydedersiniz). Journal'da `Ignoring invalid environment assignment` görürseniz `.env` satırında telefon klavyesinin akıllı tırnağı vardır: `opengate doctor` (`telegram env`) bulur, `opengate telegram fix-env --apply` onarır. Dinleyici yoksa mesaj yine gelir (metinde `opengate approve <id>` vardır), yalnız düğmeler yanıtlanmaz; tek kullanımlık web bağlantısı bu durumda da çalışır.

## 6. Ya da Telegram'sız: tek kullanımlık web bağlantısı

```sh
opengate approve-web url https://kapi.tailnet-adiniz.ts.net   # telefonun eriştiği adres (yalnız insan)
opengate approve-web totp setup                                # isteğe bağlı ikinci faktör
opengate approve-web serve                                     # 127.0.0.1:8787, yalnız /a/<jeton> sunulur
```

Bağlantı komutu, nedeni ve kalan süreyi gösterir; **Approve once / Deny**. TOTP açıksa onay 6 haneli kod ister, ret istemez. Bağlantı bir kez çalışır ve süre bitince ölür; 5 yanlış denemede kilitlenir. LAN erişimi (`--host 0.0.0.0 --lan`) TOTP olmadan reddedilir.

## Dürüst sınırlar

Telefonunuzu veya Telegram hesabınızı ele geçiren düğmeye basabilir; TOTP yalnız web yolunu korur. Daha sıkı isterseniz düğme döngüsünü çalıştırmayın, yalnız web bağlantısı + TOTP kullanın. Testler yerel sahte Bot API kullanır; canlı kullanım yalnız tek makinede, işletmeci tarafından doğrulandı (beta.8'den beri günlük onaylar).
