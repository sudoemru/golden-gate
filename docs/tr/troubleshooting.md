# Sorun giderme

Önce `opengate doctor`. Hook'ları çalıştırır, yani yeşil satır "dosya var" demez, "işe yaradı" der. `opengate diagnostics` bir issue'ya ekleyebileceğiniz yerel, maskelenmiş tek bir destek dosyası yazar.

## Ajan "çağrı engellendi, `opengate approve <id>` çalıştırın" diyor

Diyalogda yanıtlayacak kimsenin olmadığı bir `ask`'tır: ev sahibi `auto` ya da `bypassPermissions` kipindedir ya da ajan Hermes'tir. Sonrasını iki kural belirler:

- **Aynı çağrı kuralı.** Onay, bir kez, **aynı** çağrıya izin verir. Ajan komutu harfi harfine yeniden denemelidir. Başka bir bayrak, başka bir yol ya da yeniden biçimlenmiş komut yeni bir ask'tır.
- **İki dakikalık pencere.** Yeniden deneme onaydan yaklaşık iki dakika içinde gelmelidir. Sonrasında onay bitmiştir, çağrı yine sorar.

Claude Code'un `auto`/`bypassPermissions` kipinde engel mesajı dört haneli kod taşır: aynı oturumda `onay <kod>` yazın, bir kez, aynı çağrı için izin verilir. Terminalden `opengate approve <id>` ya da `opengate approvals --watch`. Kimse yanıtlamazsa çağrı reddedilmiş kalır; tasarım budur.

Güvendiğiniz bir sunucu için sorulmasın istiyorsanız: [Bir sunucuya izin ver](../guides/allow-hosts.md) (İngilizce).

## Kapı zaman aşımları

Üç farklı zaman aşımı karıştırılır:

- **Bir kural kalıbı kaçtı.** Başkasının yazdığı kalıplar 8 saniyelik bir süre sınırıyla ayrı bir işçide değerlendirilir. Aşan kalıp öldürülür, çağrı reddedilir ve makbuz bunu yazar. Kalıbı `opengate policy` ile bulun, regex'i düzeltin. `OPENGATE_DECIDE_DEADLINE_MS` süreyi kısaltabilir, uzatamaz.
- **Ev sahibinin hook zaman aşımı.** Claude Code'da PreToolUse zaman aşımı (600 sn) **açık** biter. Bu yüzden kapının kendi sert süresi 120 saniyedir; süre dolunca **biz** reddederiz. Yavaş bir keychain ya da disk süreyi yiyorsa `opengate latency` her hook'un maliyetini gösterir.
- **Kimsenin yanıtlamadığı onay.** Pencere bitince ask ret olur. Hangi kanalın canlı olduğunu `opengate approvals --channels` gösterir.

Zaman aşımına uğrayan kapı reddeder; izne düşmez.

## Telegram 409 çakışması

`opengate telegram check` ya da `doctor` `409` derse başka bir süreç aynı bot token'ını dinliyordur: çoğunlukla Hermes gateway ya da ikinci bir `opengate telegram chat`. Telegram bir token için tek `getUpdates` tüketicisine izin verir. Yalnız Golden Gate'e ait bir bot açın (@BotFather, `/newbot`), token'ı `OPENGATE_TG_TOKEN`'a koyun. Mesajlar yine gelir, düğme basışları gelmez. Botta webhook varsa aynı belirti çıkar: silin ya da ayrı bot kullanın. `unauthorized` token'ın reddedildiği demektir; yeniden verin. Tam kurulum: [Telegram kılavuzu](guides/telegram-headless.md).

## "no keychain available"

Anahtarlığı olmayan sunucuda `opengate secret set` / `opengate telegram setup` reddeder. İyiden başlayarak:

1. Değerleri kapının ve sohbet döngüsünün ortamına verin (`OPENGATE_TG_TOKEN`, `OPENGATE_TG_CHAT`). `setup` gerekmez.
2. Şifreli dosya kasası için `OPENGATE_VAULT_PASSPHRASE` (12+ karakter).
3. libsecret, gnome-keyring, `dbus-user-session` kurup her şeyi aynı D-Bus oturumunda çalıştırın.

## Testler `require is not defined` ile düşüyor (ESM/CJS ve TMPDIR)

Golden Gate'in kendisinde çalışıyorsanız: test takımı geçici dizine küçük sahte ajan betikleri yazar. Node, uzantısız ya da `.js` bir dosyanın ESM mi CommonJS mi olduğunu üstündeki en yakın `package.json`'dan anlar. `TMPDIR` `"type": "module"` bir projenin içindeyse betikler ESM sayılıyor ve `require` tanımsız kalıyordu. `fakeBin` artık her sahte betiğin yanına `{"type":"commonjs"}` içeren bir `package.json` yazar; `TMPDIR` nerede olursa olsun testler geçer. Başka bir testte görürseniz aynı sabitlemeyi o testin betik oluşturduğu yere ekleyin ya da `TMPDIR`'ı proje dışına verin.

## `doctor` defteri yok diyor, her şey boş

Hiç ajan çalışmamış bir makinede `import` "No transcripts" der, `doctor` defteri yok ve MCP'yi kayıtsız bulur, `recall`/`search`/`waste`/`coach` söyleyecek bir şey bulamaz. Normaldir. Ajanı birkaç dakika kullanıp `doctor`'ı yeniden çalıştırın.

## Zincir kırık deniyor

`opengate verify` hash'i uymayan ilk olayı söyler. Bir çapayla (`opengate verify --anchor`) ya da yedek tatbikatıyla (`opengate backup verify`) karşılaştırın. Kırık, dosyanın düzenlendiği, kesildiği ya da bozulduğu demektir; hangisi olduğunu söylemez.

## Her şey reddediliyor

`opengate halt status` bakın. Halt, `opengate resume` olana kadar proje okumaları dışındaki her çağrıyı reddeder. Kapının okuyamadığı bir `halt.json` da halt sayılır.
