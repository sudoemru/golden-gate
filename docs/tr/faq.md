# SSS

## Verimi bir yere gönderiyor mu?

Hayır, tek bir istisnayla. Günde en çok bir kez npm kayıt defterine (npm'de yoksa projenin GitHub sürümlerine) en yeni sürümün hangisi olduğunu sorar; makinenizden hiçbir şey göndermez. `OPENGATE_NO_UPDATE_CHECK=1` ya da `opengate update --check off` kapatır. Defter diskinizden yalnız cihaz/ekip senkronuna katılırsanız çıkar, o da yalnız şifreli. Barındırılan yargıç ve gömmeler varsayılan olarak kapalıdır; birini açmak metni makineden çıkaracaksa `doctor` bunu açıkça söyler.

## Bana zarar vermeye çalışan bir ajanı durdurur mu?

Güvenilir biçimde hayır. Ajanınız sizin kullanıcınızla çalışır; Golden Gate alarm ve kayıttır, kafes değil. Kazaları ve gözetimsiz taşmaları iyi durdurur: force push, bilinmeyen sunucuya `curl`, `.env` okuma. Kurcalamayı sonradan görünür kılar. Sizin yetkilerinizle çalışan kararlı bir süreci durdurmaz. [Güvenlik modeline](security-model.md) bakın.

## Para kazandırır mı?

Söz vermez. Bulduğu tekrar işten daha fazla model çağrısına mal olabilir. Verdiği şey süreklilik (ajan her oturumda kör başlamaz) ve kayıttır. Ortak hafızanın işi iyileştirip iyileştirmediği ölçülmedi; bkz. [ölçüm](../measurement.md).

## Hangi ajanlarla çalışır?

Claude Code ve Codex canlı doğrulandı. Hermes kısmen. Cursor, OpenClaw, Gemini CLI, Copilot CLI, Antigravity ve ACP editörleri (Zed, JetBrains) için adaptörler sözleşme testlerini geçer ama gerçek aracın içinde çalıştırılmadı. Bkz. [harness matrisi](../harness-matrix.md).

## Beklemediğim bir şeyi neden reddetti?

`opengate log --tool Bash` kararı, `opengate gate --report` hangi kuralın tetiklendiğini gösterir. İnsanın yanıtlayamadığı yerde (`auto` ve `bypassPermissions` kipleri, gözetimsiz Hermes) yerleşik bir `ask` ret olur. Bkz. [Sorun giderme](troubleshooting.md).

## Daha az sormasını nasıl sağlarım?

Güvendiğiniz sunucuları `allowHosts`'a ekleyin ya da kısa ömürlü `opengate policy allow "<kalıp>" --for 2h` kullanın. Kural değişikliğinin gerçek geçmişinizdeki etkisini önce `opengate gate replay --policy <dosya>` ile görün. Ayrıntı için [İngilizce kılavuz](../guides/allow-hosts.md).

## Ajan kendi ask'ını onaylayabilir mi?

Hayır. `approve`, `deny`, `halt`, `resume` ve onay-web kurulumu ajan kimliğine ve terminalsiz kabuğa kapalıdır; MCP yüzeyinde hiç yönetim aracı yoktur. Sizin kullanıcınızla çalışan bir ajan yine de kapının görmediği yerde dosya düzenleyebilir; defter bunu görünür kılar, engellemez.

## "Makbuzlu olgu" ne demek?

Her olgu geldiği defter olay kimliklerini saklar ve kaynaksız yazma reddedilir. `opengate why "<olgu>"` o olayları basar. Olgunun doğru olduğu demek değildir; yalnız neden inanıldığını görebilirsiniz demektir.

## Verim nerede?

`~/.opengate` (veya `OPENGATE_HOME`). Defter `ledger.db`'dir; `opengate path` konumunu yazar. `opengate backup` ile yedekleyin.

## Ücretsiz mi?

Motor MIT'tir ve öyle kalır. Barındırılan bulut senkronu, ekip paneli ve mobil onay ücretli katman olarak planlanıyor. Tek makinedeki tek kişi hiçbir zaman ödemez.

## npm paketi ya da barındırılan sürüm var mı?

Henüz yok. Paket, sürüm tarball'ından kurulan özel bir ön sürümdür. Bkz. [hızlı başlangıç](getting-started.md).

## Hata buldum, ne ekleyeyim?

`opengate diagnostics` doctor sonuçlarını, politika özetini ve defter sayılarını içeren yerel, maskelenmiş bir destek dosyası yazar. Hiçbir yere gönderilmez; siz eklersiniz.
