# Golden Gate belgeleri (Türkçe)

Golden Gate (`opengate`), kodlama ajanınız ile makineniz arasında durur. Riskli bir araç çağrısı çalışmadan önce karar verir, her çağrıyı diskinizdeki hash zincirli bir deftere yazar ve her olgunun hangi olaylardan geldiğini gösteren ortak bir hafıza tutar.

Yereldir, yalnız Node.js 22.13 veya üstünü ister ve günde en çok bir kez yapılan isteğe bağlı sürüm sorgusu dışında dışarı çıkmaz (`OPENGATE_NO_UPDATE_CHECK=1` kapatır).

![Yerel panel: kapı kararları, makbuzlu en yeni olgu, zincir durumu](../img/panel.png)

## Nereden başlamalı

- **Yeniyseniz:** `opengate tour` çalıştırın. İki dakika sürer, geçici bir dizinde çalışır ve hiçbir dosyanıza dokunmaz. Sonra [hızlı başlangıç](getting-started.md).
- **Bir iş mi yapacaksınız?** [Başsız sunucuda Telegram onayı](guides/telegram-headless.md).
- **Bir şey mi bozuldu?** [Sorun giderme](troubleshooting.md) ve [SSS](faq.md).
- **Güvenip güvenmeyeceğinize mi karar veriyorsunuz?** Önce [güvenlik modeli](security-model.md): kapının neyi durdurmadığını söyler.
- **Başvuru:** [CLI](../reference/cli.md) ve [MCP araçları](../reference/mcp-tools.md) sayfaları koddan üretilir ve İngilizcedir.

## Dil

İngilizce birincil dildir. Türkçe yansı yalnız anahtar sayfalar içindir; kavramlar, ilke ve politika şeması gibi sayfalar [İngilizce belgede](../index.md) durur. Mevcut Türkçe tasarım belgeleri: [mimari](../architecture.md), [tehdit modeli](../threat-model.md), [harness matrisi](../harness-matrix.md), [telefon onayı](../telefon-onayi.md).

## Sayılar hakkında

README'deki her ölçülmüş sayı [ölçüm belgesine](../measurement.md) bağlıdır; bağlı olmayan sayı sürümü durdurur.
