# npm'e yayın — Emre için adım adım

Durum (02.11.2026): `open-gate` npm'de **404** (kimse almamış), ama npm benzer isimleri engeller ve `opengate`
(tire yok, başkasının: `stefanodecillis`, 0.2.12, bir OpenClaw eklentisi) zaten var — bkz. Adım 3. Hesap yok, bu yüzden
bu belge sıfırdan başlar. **Ajan hiçbir şey yayınlamadı**; `npm publish` ve release senin elinde.

## 0. Önce bil

- **Provenance (kaynak kanıtı) yalnız public GitHub deposundan çalışır.** `sudoemru/opengate` PRIVATE iken
  `npm publish --provenance` şu hatayla durur: *Unsupported GitHub Actions source repository visibility: private*.
  Yani ya `opengate` public olur ya da workflow'u public aynada (`sudoemru/golden-gate`, `package.json` repository onu
  gösteriyor) çalıştırırsın. `package.json` → `repository.url` **workflow'un çalıştığı depoyla birebir aynı** olmalı.
- Kendi bilgisayarından `npm publish` çalışmaz (bilerek): `package.json` → `publishConfig.provenance: true`.
  Yayın yalnız GitHub Actions'tan çıkar.
- Ajanın token'ı `.github/workflows` yazamaz → workflow dosyasını sen kopyalarsın (Adım 5).

## 1. npm hesabı + 2FA

1. https://www.npmjs.com/signup → kullanıcı adı al (örn. `sudoemru`; **kapsam (scope) adın bu olur**, bkz. Adım 3).
2. E-postayı doğrula.
3. Profil → **Two-Factor Authentication → Enable → "Authorization and publishing"** (yalnız "login" yetmez).
   Authenticator uygulaması kullan; recovery kodlarını parola yöneticisine koy. Kodları sohbete/dosyaya yazma.

## 2. İsim kontrolü (yayın günü tekrar)

```sh
npm view open-gate      # E404 = boş (02.11'de böyleydi)
npm view opengate name version   # var: başkasının, 0.2.12
```

## 3. İsim kararı: `open-gate` mi, kapsamlı mı?

> **Karar (0.9.0-beta.31):** npm `open-gate` adını "too similar to existing package opengate" diye reddetti; paket artık **`@sudoemru/open-gate`** (komut `opengate`, tarball `sudoemru-open-gate-<sürüm>.tgz`). Aşağıdaki tablo tarihsel. Kod tarafında tek kaynak: `src/pkg-name.ts`.

| Seçenek | Artı | Eksi |
|---|---|---|
| **`open-gate`** (şimdiki) | Hiçbir kod değişmez; `npm i -g open-gate@beta` | npm "çok benzer isim" kuralı `opengate` ile çarpışabilir (noktalama farkı). Bunu yayın denemeden **doğrulayamayız**; ilk publish `403 … too similar to existing package opengate` verirse Seçenek B. |
| **B: `@sudoemru/opengate`** (kullanıcı kapsamı) | Çarpışma imkânsız, kapsam ücretsiz | İsim 6+ yerde değişir (aşağıda), tarball adı `sudoemru-opengate-X.tgz` olur → release asset adları ve `tarballName()` değişir |

B seçilirse değişecekler: `package.json` `name`; `scripts/install.sh` `PKG`; `scripts/install.ps1` `$package`;
`src/update-check.ts` `DEFAULT_REGISTRY` (`.../@sudoemru%2fopengate`); `src/self-update.ts` `tarballName()` ve yol kontrolü
(`parts[i+1] !== "open-gate"` → `@sudoemru/opengate` iki parça); `src/update-cmd.ts` metinleri; Homebrew/Scoop `url`'leri;
`docs/ci/release.yml` içindeki `open-gate-${VERSION}.tgz`. İstersen ajana "kapsamlı isme geç" de, testlerle yapsın.

Kullanıcı komutu (`opengate`) iki durumda da aynı kalır.

## 4. Yayın yöntemi: token mı, Trusted Publishing mi?

**Önerilen: Trusted Publishing (OIDC) — saklanan sır yok.** Paket npm'de var olduktan sonra kurulur, bu yüzden:

1. **İlk yayın (bir kez) token ile:** npmjs.com → Access Tokens → *Generate New Token → Granular*:
   Packages and scopes: *Read and write* (yeni paket için "All packages" gerekir), süre 7 gün, "Bypass 2FA" **açık değil**
   ise CI 2FA isteyeceği için çalışmaz → CI için **Automation** nitelikli/2FA-bypass'lı granular token gerekir.
   Değeri **yalnız** GitHub → repo → Settings → Secrets and variables → Actions → `NPM_TOKEN` olarak yapıştır.
2. İlk yayından sonra: npmjs.com → paket → Settings → **Trusted Publisher → GitHub Actions**: owner `sudoemru`,
   repo (yayını yapan depo), workflow `release.yml`. Sonra `NPM_TOKEN` secret'ını sil, token'ı npm'de iptal et
   (workflow'un `id-token: write` izni zaten var). Ayrıntılar npm belgelerinde değişebilir:
   https://docs.npmjs.com/trusted-publishers — kurarken oradan doğrula.

## 5. Tek seferlik repo kurulumu

```sh
cp docs/ci/release.yml .github/workflows/release.yml
cp docs/ci/gate-e2e.yml .github/workflows/gate-e2e.yml   # isteğe bağlı
git add .github && git commit -m "ci: release workflow" && git push
```

Workflow: `v*` tag'inde `npm ci → tsc → build → test → release:check (pack-check dahil) → pack → SHA256SUMS →
installer smoke → GitHub release → (NPM_TOKEN varsa) npm publish --tag beta --provenance`.
Trusted Publishing'e geçince `if [ -z NODE_AUTH_TOKEN ]` atlamasını kaldır ve `NODE_AUTH_TOKEN` env satırını sil.

## 6. Yayın günü

1. master yeşil: `npm test`, `npm run release:check` (içinde `scripts/pack-check.mjs`: boyut bütçesi 1.6 MB paket / 5 MB açık,
   test/kaynak/sır sızıntısı yok, install-script yok, bağımlılık yok, engines = install.sh).
   Bugün: **1.07 MB paket, 3.5 MB açık, 411 dosya**.
2. `package.json` sürümü + `CHANGELOG.md` + `docs/release-notes/<sürüm>.md`.
3. `git tag v<sürüm> && git push origin v<sürüm>` → Actions izle.
4. Doğrula (temiz klasörde):
   ```sh
   npm view <paket> dist-tags         # beta: <sürüm>
   npm i -g <paket>@beta --prefix /tmp/og2 && /tmp/og2/bin/opengate --version
   npm audit signatures               # provenance imzası
   ```
   Paket sayfasında "Provenance" rozeti görünmeli.

## 7. Dist-tag

- Önsürümler (`-beta.N`) `--tag beta` ile gider; `npm i -g open-gate` (latest) **başarısız olur**, `@beta` çalışır — bilerek.
- npm ilk yayında `latest` etiketini otomatik koyabilir; istemiyorsan: `npm dist-tag rm <paket> latest`.
- Kararlı sürüme (0.9.0/1.0.0) geçince: `npm dist-tag add <paket>@<sürüm> latest`.

## 8. Geri alma

- `npm deprecate <paket>@<sürüm> "neden"` (önerilen). `npm unpublish` yalnız ilk 72 saatte ve bağımlı yoksa; önerilmez.
- GitHub release'i draft'a çek.

## 9. Node 22 uyarısı (yayından ÖNCE)

0.9.0-beta.5 asset'i Node 22'de 2 yerleşik kuralı **sessizce atlıyor** (aynı isimli regex grubu; Node 22'nin V8'i reddediyor,
Node 24 kabul ediyor). Bu dalda düzeltildi (`src/egress-rules.ts`, test `src/policy-portable-regex.test.ts`).
npm'e giden ilk sürüm bu düzeltmeyi içermeli → **beta.6 kes**; beta.5'i npm'e koyma.

## 10. Brew / Scoop

`docs/dist/homebrew/opengate.rb`, `docs/dist/scoop/opengate.json` — şablon, test edilmedi (Mac/Windows yok). İkisi de
**giriş yapmadan indirilebilen** URL ister: depo private iken çalışmaz. Public olunca: tap deposu `homebrew-opengate`
(Formula/opengate.rb), Scoop için bucket deposu (bucket/opengate.json); her sürümde `url` + `sha256` güncelle
(SHA256SUMS'tan). `src/dist-templates.test.ts` iki şablonun birbirini tutmasını denetler.

## Public mirror (golden-gate)

`sudoemru/opengate` stays PRIVATE (full history, planning notes). The public repo is `sudoemru/golden-gate`, which gets
**one orphan commit** per publication — never the private history. `package.json` (`repository`, `homepage`, `bugs`)
already points at `golden-gate`, so npm provenance matches the repo the workflow runs in.

1. **Snapshot.** From a clean `master`:
   `scripts/public-snapshot.sh /tmp/gg-snapshot-$(date +%s)` — `git archive HEAD` minus the excluded paths
   (`.github/workflows`, `docs/plans`, `backlog.md`, `CLAUDE.md`/`AGENTS.md`, `docs/risks.md`, `docs/launch.md`,
   `docs/prior-art.md`, `docs/yayin-kontrol-listesi.md`, `scripts/sync-public.*`, the snapshot script and its test,
   `*.tgz`, `og-askdeny`). It then runs the **deny-list check** over the exported tree (private project names, server
   IPs, home paths, secret shapes) and exits non-zero with `file:line` on any hit. Secret-shaped strings are allowed
   only in files listed in `scripts/public-deny-allow.txt` that carry a FAKE marker (test fixtures).
2. **Verify on its own.** In the snapshot: `npm ci && npm run build && npm test` — it must pass without the excluded files.
3. **One orphan commit.** `cd <snapshot> && git init -b main && git add -A && git commit -m "Golden Gate <version>"`;
   `git remote add origin git@github.com:sudoemru/golden-gate.git`. For later releases clone golden-gate, replace the
   working tree with the new snapshot and commit on top (one commit per release), or force-push a fresh orphan.
4. **Push to `golden-gate` main** (the owner pushes; agents do not). Then make the repo public.
5. **Add the workflow by hand.** The agent token has no `workflow` scope, so the owner adds
   `.github/workflows/release.yml` (permissions `id-token: write`, `npm publish --provenance`) in the GitHub UI or from
   a token with that scope, and sets the repository secret `NPM_TOKEN` (Settings → Secrets → Actions).
6. **Tag → publish.** `git tag v<version> && git push origin v<version>` triggers the workflow; provenance now works
   because `golden-gate` is public and is the repo named in `package.json`.

If the deny-list check fails, fix the source in the private repo (neutral names, RFC 5737 addresses such as
`192.0.2.10`, `/home/user`) and re-run — do not edit the snapshot by hand.
