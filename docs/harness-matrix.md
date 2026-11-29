# Harness matrisi — sözleşme testleri ve "canlı doğrulandı" farkı

Son güncelleme: 2026-11-02. Testler: `src/harness-contract.test.ts`, fixture'lar: `scripts/fixtures/harness-contract.json`
(her harness için vendor URL'si + okuma tarihi + alıntılanan iddia orada).

## Bu testler neyi kanıtlar, neyi kanıtlamaz

- **Kanıtlar:** vendor belgesinin tarif ettiği biçimde bir payload'ı **gerçek giriş noktasından** (`opengate gate|hook --harness X`, `opengate acp-proxy`)
  geçirdiğimizde BİZİM tarafımızın doğru ayrıştırdığını, vendorun beklediği çıktıyı (şekil + çıkış kodu) verdiğini,
  ledger'a doğru harness adıyla yazdığını ve çökme/zaman aşımında **kapalı başarısız** (fail-closed) olduğunu.
- **Kanıtlamaz:** vendorun gerçekten bizi çağırdığını. Bu, "canlı doğrulandı" (live) sütunudur ve yalnızca o harness'in
  gerçek binary'si bu makinede çalıştırılıp ölçüldüyse işaretlenir. Belgeler vendor tarafında değişebilir; fixture'daki tarih,
  belgenin ne zaman okunduğunu söyler.
- Her test geçici `OPENGATE_HOME` ve hermetik ortam (`hermeticEnv`: miras `OPENGATE_*` değişkenleri atılır, onaycı zincirine
  sızıntı yok) ile çalışır. Gerçek `~/.opengate` hiç açılmaz. Tehlikeli dizeler yalnızca fixture JSON'unda durur.

## Matris

| Harness | Belge (okunma 2026-11-02) | Test edilen yol | allow | ask | deny | çökme / zaman aşımı | Canlı doğrulandı |
|---|---|---|---|---|---|---|---|
| Claude Code | code.claude.com/docs/en/hooks | `gate`, `hook` | `permissionDecision: allow` | `ask` | `deny` + çıkış 2 | gate reddeder, kayıtçı açık kalır | evet |
| Codex | developers.openai.com/codex/hooks | `gate`, `hook` | sessiz, çıkış 0 | deny'a çevrilir (diyalog yok) | `deny` JSON + stderr, çıkış 2 | reddeder | evet (0.155.1) |
| Hermes | hermes-agent.nousresearch.com/docs/user-guide/features/hooks | `gate` + **üretilen Python eklentisi gerçek python3'te** | sessiz | deny'a çevrilir | tek satır + çıkış 2 → `{action:"block"}` | eksik/çöken/öldürülen binary → block | kısmen |
| Cursor | cursor.com/docs/hooks | `gate` (`preToolUse` + `beforeShellExecution`) | `{permission:allow}` | `{permission:ask}` | `{permission:deny}` + çıkış 2 | reddeder | hayır |
| OpenClaw | docs.openclaw.ai/plugins/hooks | `gate` + **üretilen eklenti modülü gerçek import ile** | `undefined` | deny'a çevrilir | `{block:true, blockReason}` | eksik/çöken (çıkış 1)/öldürülen binary → block | hayır |
| Gemini CLI | geminicli.com/docs/hooks/reference | `gate`, çıkış 2 + stderr + `{decision:deny}` | sessiz | deny'a çevrilir | çıkış 2 | reddeder | hayır |
| Copilot CLI | docs.github.com/en/copilot/concepts/agents/hooks | `gate` (`toolArgs` JSON-string) | sessiz | deny'a çevrilir | `{permissionDecision:deny}` + çıkış 2 | reddeder | hayır |
| Antigravity | antigravity.google/docs/hooks | `gate`, `hook` | `{decision:allow}` | `{decision:ask}` | `{decision:deny}` + çıkış 2 | reddeder | hayır |
| ACP (Zed/JetBrains) | agentclientprotocol.com/protocol/tool-calls | `acp-proxy` **gerçek alt süreç**, editör rolünü test oynar | editöre olduğu gibi iletilir | editöre iletilir (editörün cevabı son söz) | ajana reject seçeneği, editör görmez | ajan çökerse JSON-RPC hatası + çıkış 1 | hayır |

Her harness için ortak senaryolar: allow, deny (ledger'da doğru `agent`), ask, unicode (çok baytlı komut), 400 KB şişirilmiş girdi,
bozuk girdiler (boş, JSON olmayan, dizi, araç adı yok → vendorun deny şekli, asla allow), kaçak regex ile zaman aşımı
(`OPENGATE_DECIDE_DEADLINE_MS`), açılamayan ev dizini, bozuk `policy.json`, kayıtçı (`hook`) bozuk girdide oturumu bozmaz.

## Testlerin bulduğu ve düzelttiği hatalar

1. **Cursor / Gemini / Copilot / Antigravity / OpenClaw'da kabuk komutu hiç denetlenmiyordu.** Kuralların hepsi Claude Code'un araç
   adlarıyla (`Bash`, `Write`) yazılı; bu harness'ler kendi adlarını gönderiyor (`Shell`, `run_shell_command`, `bash`, `run_command`, `exec`)
   ve hiçbir kural eşleşmediği için sızdırma komutu **allow** alıyordu. Düzeltme: `gate-io.ts` içinde `canonicalTool` (vendor adı → kanonik ad;
   Antigravity'de `CommandLine` → `command`). Gemini'de `write_file`/`replace` da `Write`/`Edit`'e eşlenir.
2. **OpenClaw eklentisi: gate çökünce (çıkış 1) çağrı geçiyordu** (yalnızca çıkış 2 engelliyordu). Artık çıkış 0 dışındaki her sonuç engeller.
3. **OpenClaw kayıtçısı `--harness openclaw` olmadan çağrılıyordu**; olaylar `claude-code` adına yazılıyordu. Düzeltildi.
4. **Hermes `write_file` / `patch` araçları** `path` alanı gönderir, dosya kuralları `file_path` okur → `~/.ssh/authorized_keys` yazımı geçiyordu.
   Eklenti artık `write_file→Write`, `patch→Edit` eşler ve `file_path` ekler.
5. **Antigravity oturum/cwd:** belgelerdeki `conversationId` ve `workspacePaths` okunmuyordu (tüm oturumlar "unknown"). Gate ve kayıtçıda düzeltildi.
6. **`acp-proxy`: ajan çökünce süreç bitmiyordu** (editörün stdin'i açık kaldığı için olay döngüsü yaşıyordu; editör hata alıyor ama proxy asılı).
   Bu, önceki koşunun "6 dakika çıktı yok" takılmasının da kök nedeniydi: test hep çökme senaryosunu bekliyordu. `stdin.destroy()` eklendi.

## Bilinen boşluklar (dürüstçe)

- Cursor/Copilot/OpenClaw/Antigravity'nin **dosya yazma araçlarının** gerçek arg adları belgelerden doğrulanmadı; yalnızca kabuk araçları eşlendi.
  Gemini'nin `write_file`/`replace` eşlemesi belgelerdeki araç adlarına dayanır.
- Cursor için `failClosed` bayrağı ve Gemini/Copilot'un hook çökmesinde fail-open/closed davranışı belgelerde belirsiz; biz kendi tarafımızda reddederiz,
  vendorun çökme politikasını test edemeyiz.
- ACP: editör sessiz kalırsa 120 sn sonra `cancelled` (birim testte enjekte edilen kısa süreyle kapsanır; sözleşme testinde 120 sn beklenmez).
- Hiçbir vendor binary'si çalıştırılmadı; "canlı doğrulandı" sütunu bu çalışmada değişmedi.

## Çalıştırma

```
npm run build                                   # dist/cli.js varsa test onu kullanır (≈2x hızlı), yoksa src/cli.ts
node --test --test-timeout=60000 --test-reporter=spec src/harness-contract.test.ts
```
Tek harness: `--test-name-pattern="^cursor gate"`. Süre: harness başına ~30–60 sn (çocuk süreç başına 1–3 sn).
