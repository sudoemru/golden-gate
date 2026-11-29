# Güvenlik modeli

Neyi durdurduğunu abartan bir kapı, hiç kapı olmamasından tehlikelidir; yanlış güven üretir. Bu sayfa Golden Gate'in neyi yaptığını ve neyi yapmadığını söyler. Tam tehdit tablosu [tehdit modelindedir](../threat-model.md).

## Her şeyin dayandığı gerçek

Ajanınız ve Golden Gate **aynı kullanıcı hesabında** çalışır. Ajanın bir dosyaya yapabildiği her şeyi deftere, politikaya ve hook kaydına da yapabilir. Bu yüzden Golden Gate **alarm ve kayıttır, kafes değil**. Kazaları ve gözetimsiz taşmaları durdurmak, kasıtlı kurcalamayı ise görünür kılmak için yapılmıştır.

## Ne yapar

| Tehdit | Karşılık | Kalan risk |
|---|---|---|
| Ajan defteri düzenler/siler | Hash zinciri kırılır, `opengate verify` gösterir. Çapa, imzalı zincir başını makine dışına kopyalar. | Aynı kullanıcı düzenleyebilir; önlenmez, tespit edilir. |
| Ajan politikayı gevşetir | Politika dosyalarına yazma varsayılan olarak `ask`; proje politikası yalnız sıkılaştırır; her değişiklik `PolicyChanged` makbuzu. | Aynı kullanıcı dosyayı yine yazabilir. |
| Ajan hook'larını söker | Ayar yazımı varsayılan `ask`; `doctor` hook'ların yerinde olduğunu doğrular. | Aynı kullanıcı. |
| Yıkıcı komut kalıbı atlatır | Varsayılan kurallar bilinen biçimleri kapsar. Politika emniyet kemeridir, kafes değil. | Gizlenmiş ya da yeni komutlar geçebilir. |
| Kapı çöker, takılır, süre aşar | Kapalı başarısız: çağrı reddedilir, makbuz yazılır. Sert 120 saniyelik süre, ev sahibinin açık biten tavanının çok altındadır. | opengate süreci doğrudan öldürülürse ev sahibinin kendi varsayılanı geçerli olur. |
| Kaçak regex | Süre sınırlı işçide değerlendirilir; öldürülür, reddedilir. | Süre sınırının maliyeti dışında bilinen yok. |
| Onay mesajıyla sır sızar | `redact()` her bildirimden önce çalışır; kritik bulgu hiç gönderilmez. | Tanınabilir biçimi olmayan sırlar geçebilir. |
| Sahte ya da tekrarlanan onay | Düğmeler HMAC imzalı, isteğe, komut hash'ine ve süreye bağlı; web bağlantısı tek kullanımlık. | Telefonunuzu/Telegram hesabınızı ele geçiren düğmeye basar. |
| Hafıza zehirlenmesi | Her olgu kaynak olaylarını göstermek zorunda; `why` gösterir. | Gerçek kaynaklı ama yanlış olgu mümkün. Makbuz kökeni gösterir, doğruluğu değil. |
| Hatırlanan olguya ya da nota gömülü istem | Başkasının yazdığı metin veridir: tek satıra kesilir, kontrol ve çift yönlü karakterlerden arındırılır, sınırlanır ve etiketlenir. | Model okuduğu metne yine de uyabilir; bu bizim elimizde değil. |
| Senkron sunucusu ele geçer | Kayıtlar cihazda şifrelenir ve imzalanır; hub düz metin görmez. | Anahtarı kaybetmek veriyi kaybetmektir. |

## Güvenebileceğiniz varsayılanlar

- Kapıdaki her arızada kapalı başarısız.
- Sessizlik onay değildir.
- Ajan onaylayamaz, reddedemez, halt/resume yapamaz; MCP yüzeyinde yönetim aracı yoktur.
- `opengate init` dışında kabuk profilinize ya da ajan ayarlarınıza bir şey yazılmaz; init neyi değiştireceğini gösterir.
- Hiçbir şey `sudo` ile kurulmaz.
- Varsayılan yerel. İzinsiz tek dış çağrı günlük sürüm sorgusudur.

## Neyi görmez

- Bir çağrıya izin verildikten sonra betiğin ne yaptığını.
- MCP sunucularının yerleşik davranışını; `opengate mcp-proxy` ile geçirmedikçe. Proxy yalnız MCP araçlarını görür, Bash/Edit gibi harness araçlarını değil; onlar için hook gerekir.
- Dosya adını anmayan dizin çapında okumaları (kilitleme açıkken bile) ve `printenv`.
- Canlı doğrulanmamış harness'larda hiçbir şeyi. Yalnız Claude Code ve Codex canlı doğrulandı; Hermes kısmen.
- Ajanın hook'ların dışında, sizin kullanıcınızla yaptığı her şeyi.

## Bildirim

`opengate diagnostics` issue için maskelenmiş yerel bir dosya üretir. Defter içeriğini yapıştırmayın; hiçbir kalıbın tanımadığı kimlik bilgileri içerebilir.
