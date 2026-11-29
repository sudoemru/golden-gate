# Secret intake / Sır alımı

## Türkçe

Telefondan, Golden Gate Telegram botu üzerinden bir sırrı (ör. başka bir proje için bot token'ı) makineye **senin onayınla** ve **yapay zekâ ajanının sohbetine/bağlamına/loglarına hiç girmeden** vermek için. Ajan `~/.hermes/.env` dosyasını yine okuyamaz/yazamaz; yazan bot servisidir (`opengate-telegram`).

**Varsayılan KAPALI.** Açmak sahip politikası değişikliğidir (`~/.opengate/policy.json`, yalnız ev politikası; proje politikası açamaz):

```json
{ "secretIntake": { "enabled": true, "envFile": "~/.hermes/.env", "namePattern": "^(CLIPPER|KK|GB)_[A-Z0-9_]{2,60}$" } }
```

`envFile` ve `namePattern` isteğe bağlı (yukarıdakiler varsayılan). `OPENGATE_*`, `KAPI_*`, `PATH`, `LD_*` gibi kapı/kendini-koruma adları desen ne derse desin reddedilir.

Akış (yalnız sahip sohbeti; başka sohbet cevap bile almaz):

1. `/secret CLIPPER_BOT_TOKEN` → bot Onayla/Reddet düğmesi gönderir (5 dk). TOTP kuruluysa (`approve-web totp setup`) düğme yerine 6 haneli kodu da yazabilirsin; kod mesajı da silinir.
2. Onaydan sonra değeri **bir sonraki mesaj** olarak gönder. Bot o mesajı hemen Telegram'dan siler (`deleteMessage`), kendi istem mesajlarını da siler.
3. Değer env dosyasına atomik yazılır (aynı dizinde tmp 0600 → rename), dosya `chmod 600`, diğer satırlara dokunulmaz, önceki dosyanın yedeği `.env.bak-<zaman>` (0600). Aynı isim zaten varsa **ikinci bir onay** (yalnız düğme) sorulur, sonra değiştirilir.
4. Defter yalnız şunu tutar: ad, eylem, değerin sha256 ilk 8 hanesi, uzunluk, zaman (`SecretIntake`). Bot cevabında ad + son 4 karakter görünür (12 karakterden kısa değerde hiç göstermez).
5. Sınırlar: saatte 5 deneme; satır sonu içeren veya 4096 karakterden uzun değer reddedilir (silinir, yazılmaz). Süre dolarsa gelen mesaj silinir, yazılmaz. `/secret cancel` iptal eder.

Not: bir intake açıkken gelen her mesaj yalnız bu akışa gider (`recall`/sohbet cevabına gitmez). Telegram mesajı sunucuda kısa süre de olsa Telegram'dan geçer; silmek istemci kopyalarını garanti etmez. Silinemezse bot uyarır.

### Ajan için sır isteme: telefondan maskeli giriş (beta.30)

Ajan bir parola ya da API anahtarı gerektiriyor ama sohbet sır taşımamalı, Telegram girdiyi maskeleyemez, Termius'ta yazmak zor. Çözüm: ajan sırrı **adıyla** ister, sen telefonda tek kullanımlık maskeli bir sayfaya yazarsın, değer doğrudan işletim sistemi anahtarlığına gider.

```sh
opengate secret request ig.example --label "Instagram örnek-hesap" --kind login --username ornek-hesap --origin https://www.example.com --ttl 10m
opengate secret wait ig.example --timeout 10m        # yalnız: stored | expired | cancelled | pending
opengate secret exec --env PW=vault:ig.example -- ./giris.sh        # değer env'e girer, çıktıdaki kopyası maskelenir
opengate secret fill --login ig.example                              # {"name","username","origin","label"} — parola yok
opengate secret fill --login ig.example --to-stdin-of -- ./giris.sh  # parolayı komutun stdin'ine verir, ajan görmez
```

**Önkoşul:** onay sayfası çalışıyor olmalı (`opengate approve-web url https://…` bir kez, sonra `opengate approve-web serve`; bkz. [telefon-onayi.md](telefon-onayi.md)) ve Telegram kurulu olmalı. Çalışmıyorsa istek **oluşturulmaz**, komut nasıl başlatılacağını yazar ve çıkış kodu 3 olur.

- Telegram mesajı yalnız **etiketi ve bağlantıyı** taşır (`/s/<32 hex>`; önizleme kapalı). Bağlantı ajana, stdout'a ve deftere **hiç** verilmez; diskte yalnız sha256'sı durur.
- Sayfa: maskeli alan + tekrar alanı (`kind=login` ise kullanıcı adı; TOTP açıksa kod). POST tek kullanımlık, CSRF alanı bağlantıya bağlı, `Origin`/`Sec-Fetch-Site` aynı-köken olmalı. Kullanılmış, süresi dolmuş, başkasının ya da hiç var olmamış bağlantı hep aynı **410**. 5 yanlış denemede bağlantı kilitlenir (429, sonra 410). Aynı ada yeni istek eskisini iptal eder. Saatte en çok 10 istek.
- Değer yalnız anahtarlığa yazılır (`secret set` ile aynı yer). Kullanıcı adı/origin/etiket sır olmayan `vault-meta.json` dizinindedir. Anahtarlık yazamazsa bağlantı geri verilir ve sayfa değeri yankılamadan "yazılmadı" der. Kaydedilince Telegram mesajı "stored — link spent" olarak düzenlenir.
- Defter: `SecretRequested`, `SecretRequestStored|Expired|Cancelled|Failed`, `SecretUsed` — yalnız ad, etiket, tür, sonuç (kullanımda ayrıca komutun program adı ile çıkış kodu). Değer, uzunluğu ya da özeti **yok** (eski `/secret` akışındaki ilk-8 sha256 bu akışta kullanılmaz).
- `opengate*` / `kapi*` adları istenemez (kapının kendi kimlik bilgileri); etiket en çok 80 karakter, bağlantı içeremez.
- Kapı: ajan `secret exec`, `secret fill --to-stdin-of`, `secret get --reveal` çalıştırırsa **sorulur** (`get --reveal` ayrıca CLI'da ajan kimliğine tamamen kapalı). `request`, `wait`, `status`, `cancel`, `list`, `fill --login` serbest.
- MCP: `secret_request` (ad, etiket, tür…) ve `secret_status` (ad). Cevap yalnız durum kelimesi/ad/etiket; bağlantı ve değer dönmez. `secret_request` yalnız stdio MCP'de çalışır (mesaj gönderir).

**Dürüst sınırlar.** Redaktör değeri ve yaygın kodlamalarını (JSON, URL, hex, base64 üç hizada, base64url) maskeler; komutu ajan yazıyorsa değeri tersine çevirip/bölüp yazdırabilir — bunu hiçbir maskeleme engelleyemez, bu yüzden `exec` ajan için *sorulur* (komutu sen görürsün). Etiket ajanın metnidir (yanıltıcı olabilir); sayfa adı, isteyeni ve "mevcut değeri değiştirir" uyarısını da gösterir. Bağlantıyı Telegram hesabınıza erişen biri açabilir; TOTP ek koruma verir. Telefonda yazdığınız değer yalnız telefon ile sayfa arasındaki yol (tünel/Tailscale/HTTPS) kadar gizlidir: düz `http://` kullanmayın. Anahtarlık: macOS/Linux/Windows yolları ile `OPENGATE_VAULT_PASSPHRASE` dosya kasası; testler sahte anahtarlık ve sahte Bot API ile çalışır, canlı Telegram/telefonla doğrulanmadı.

**Bilinen sınırlar (denetim turu 1).** Redaktör şunları *maskelemez* (bilerek uygulanmadı: çıktıyı bozma riski, ve ajan komutu yazıyorsa zaten aşabilir): (a) çok kısa değerler (5 bayt ve altı) yalnız düz metin olarak maskelenir, kodlanmış biçimleri (base64 vb.) maskelenmez; 1–3 karakterlik bir değer ise çıktıdaki her o karakteri maskeler, çıktıyı bozar; (b) küçük harfli yüzde kodlaması (`%c3%a4`), `\uXXXX` kaçışları (Python `ensure_ascii`), `\/` (PHP JSON), çift URL kodlaması ve tersine çevrilmiş değer. Kısa değerleri `secret exec` ile kullanmayın. `secret exec` çocuk sürecinin ortamından `OPENGATE_TG_TOKEN`, `OPENGATE_TG_CHAT` ve adı `OPENGATE`/`KAPI` ile başlayıp TOKEN, SECRET, KEY ya da PASS içeren değişkenler çıkarılır; ama `HOME`, `GIT_SSH_COMMAND`, `GIT_ASKPASS`, `NODE_PATH`, `PYTHONHOME`, `HTTPS_PROXY`, `TMPDIR`, `XDG_CONFIG_HOME` gibi yükleyici/davranış değişkenleri `--env` ile hâlâ sır taşıyabilir (değer sır olduğu için ve komutu onayladığınız için bilgi amaçlı sınır). Sarılmış base64 (76/64 sütun, LF/CRLF) maskelenir.

**Bilinen sınırlar (denetim turu 2).** Değiştirilmedi, bilerek: (a) form, `Origin` olmadan yalnız `Sec-Fetch-Site: same-origin` başlığını kabul eder; bu başlığı bir betik de gönderebilir, yani yalnızca başlıksız betiği durdurur — bağlantı ve CSRF belirteci yine gerekir. (b) `Origin`'in şeması ve kullanıcı bilgisi karşılaştırılmaz (yalnız ana makine ve port). (c) Redaktör sarılı base64'ü yalnız 76 ve 64 sütunda açar; başka genişlikler, girintili veya önekli satırlar, boşluk/sekme/CR ayraçları, JSON'da kaçışlı `\n` ve urlsafe alfabe maskelenmez; değeri içeren blok bütün olarak `[vault:ad]` ile değişir.

## English

Hand a secret (e.g. a Telegram bot token for another project) to the machine from your phone, **with your explicit approval**, and without it ever passing through an AI agent's chat, context or logs. Agents still cannot read or write the env file; the `opengate-telegram` service writes it.

**OFF by default.** Enabling is an owner policy change (home policy only; a project policy cannot enable it):

```json
{ "secretIntake": { "enabled": true, "envFile": "~/.hermes/.env", "namePattern": "^(CLIPPER|KK|GB)_[A-Z0-9_]{2,60}$" } }
```

`envFile` and `namePattern` are optional (values shown are the defaults). Gate and self-protection names (`OPENGATE_*`, `KAPI_*`, `PATH`, `LD_*`, …) are refused whatever the pattern says.

Flow (owner chat only; any other chat gets no reply):

1. `/secret CLIPPER_BOT_TOKEN` → the bot sends Approve/Deny buttons (5 min). If TOTP is set up (`approve-web totp setup`) you may type the 6-digit code instead; that message is deleted too.
2. After approval send the value as the **next message**. The bot deletes it from the chat at once (`deleteMessage`) and deletes its own prompts.
3. Written atomically (0600 tmp file in the same directory → rename), file `chmod 600`, other lines untouched, previous file backed up as `.env.bak-<ts>` (0600). If the name already exists, a **second confirmation** (button only) is required before replacing.
4. The ledger records only: name, action, sha256 prefix (8), length, time (`SecretIntake`). The bot's reply shows the name and the last 4 characters (none for values shorter than 12).
5. Limits: 5 attempts per hour; a value with a newline or over 4096 characters is refused (deleted, not stored). After expiry the incoming message is deleted, not stored. `/secret cancel` aborts.

While an intake is open every message goes only to this flow (never to recall or the chat answer). The message does transit Telegram's servers; deletion does not guarantee removal of copies on other clients. If deletion fails the bot warns you.

### Asking for a secret from the phone: masked intake (beta.30)

An agent needs a password or an API key, but chat must never carry a secret, Telegram cannot mask input and typing in Termius is awkward. The agent asks for the secret **by name**, you type it on a one-time masked page on your phone, and the value goes straight into the OS keychain.

```sh
opengate secret request ig.example --label "Instagram example-account" --kind login --username example-account --origin https://www.example.com --ttl 10m
opengate secret wait ig.example --timeout 10m        # prints only: stored | expired | cancelled | pending
opengate secret exec --env PW=vault:ig.example -- ./login.sh        # value goes into the env; echoes in the output are masked
opengate secret fill --login ig.example                              # {"name","username","origin","label"} — no password
opengate secret fill --login ig.example --to-stdin-of -- ./login.sh  # pipes the password into the command's stdin, unseen
```

**Prerequisite:** the approval page is running (`opengate approve-web url https://…` once, then `opengate approve-web serve`; see [telefon-onayi.md](telefon-onayi.md)) and Telegram is set up. If not, no request is created, the command says how to start it and exits 3.

- The Telegram message carries only the **label and the link** (`/s/<32 hex>`, link preview off). The link is never given to the agent, printed or written to the ledger; only its sha256 is on disk.
- The page: a masked field plus a repeat field (a username for `kind=login`; the code when TOTP is on). The POST is single-use, the CSRF field is bound to the link, and `Origin` / `Sec-Fetch-Site` must be same-origin. A used, expired, foreign or never-existing link is always the same **410**. Five wrong tries lock the link (429, then 410). A new request for a name cancels the older one. At most 10 requests per hour.
- The value is written only to the keychain (the same place as `secret set`). Username/origin/label sit in the non-secret `vault-meta.json`. If the keychain refuses, the claim is handed back and the page says "not stored" without echoing anything. When stored, the Telegram message is edited to "stored — link spent".
- Ledger: `SecretRequested`, `SecretRequestStored|Expired|Cancelled|Failed`, `SecretUsed` — name, label, kind, outcome only (and for a use, the program's basename and exit code). No value, no length, no hash (the first-8 sha256 of the older `/secret` flow is not used here).
- Names starting `opengate` / `kapi` cannot be requested (the gate's own credentials); a label is at most 80 characters and cannot contain a link.
- Gate: an agent running `secret exec`, `secret fill --to-stdin-of` or `secret get --reveal` is **asked** (and `get --reveal` is also refused outright for an agent identity in the CLI). `request`, `wait`, `status`, `cancel`, `list` and `fill --login` are free.
- MCP: `secret_request` (name, label, kind…) and `secret_status` (name). Replies are a state word, name and label; never the link or a value. `secret_request` works on the stdio MCP server only (it sends a message).

**Honest limits.** The redactor masks the value and its common encodings (JSON, URL, hex, base64 at three alignments, base64url); if the agent writes the command it can reverse or split the value before printing, which no masking can stop — that is why `exec` is an *ask* for an agent (you see the command). The label is the agent's own text (it can mislead); the page also shows the name, the requester and a "replaces the stored value" notice. Whoever controls your Telegram account can open the link; TOTP adds a second factor. What you type is only as private as the path from phone to page (tunnel/Tailscale/HTTPS) — do not use plain `http://`. Keychain paths cover macOS/Linux/Windows plus the `OPENGATE_VAULT_PASSPHRASE` file vault; tests use a fake keychain and a fake Bot API, nothing here was verified with a live Telegram or phone.

**Known limits (audit round 1).** The redactor does *not* mask the following, on purpose (masking them risks mangling output, and an agent that writes the command can get around it anyway): (a) very short values — a value of 5 bytes or fewer is masked only as plain text, not in its base64 form; a 1–3 character value masks every occurrence of that character in the output and garbles it; (b) lowercase percent-encoding (`%c3%a4`), `\uXXXX` escapes (Python `ensure_ascii`), `\/` (PHP JSON), double URL-encoding and a reversed value. Do not use very short values with `secret exec`. Base64 wrapped at 76 or 64 columns (LF or CRLF) *is* masked. The child of `secret exec` / `fill --to-stdin-of` does not inherit `OPENGATE_TG_TOKEN`, `OPENGATE_TG_CHAT` or any `OPENGATE*`/`KAPI*` variable whose name contains TOKEN, SECRET, KEY or PASS; loader/behaviour variables such as `HOME`, `GIT_SSH_COMMAND`, `GIT_ASKPASS`, `NODE_PATH`, `PYTHONHOME`, `HTTPS_PROXY`, `TMPDIR` and `XDG_CONFIG_HOME` can still be the target of `--env` (informational: the value is the secret and you approved the command). `exec`/`fill` refuse the same `opengate*`/`kapi*` names `request` refuses. The gate also reads a command as plain shell words (quotes and escapes removed, backslash-newline joined, simple `NAME=value` substituted) before asking, so `secret 'exec'` or `S=secret; opengate $S exec` ask too; it only adds asks. The secret form refuses a POST that carries neither `Origin` nor `Sec-Fetch-Site: same-origin`, and checks the typed value before it spends a TOTP code.

**Known limits (audit round 2).** Not changed, on purpose: (a) the form accepts `Sec-Fetch-Site: same-origin` alone when there is no `Origin` header; a script can set that header, so it only stops a bare, headerless script — the link and the CSRF token are still required. (b) The scheme and userinfo of `Origin` are not compared (host and port are). (c) The redactor unwraps wrapped base64 at 76 and 64 columns only; other widths, indented or prefixed lines, space/tab/CR separators, JSON-escaped `\n` and the urlsafe alphabet are not masked, and a block that holds the secret is replaced whole by `[vault:name]`.

