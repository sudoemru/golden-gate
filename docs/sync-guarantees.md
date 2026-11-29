# Senkron: ne garanti edilir, ne edilmez

Bu bölüm `src/sync-hardening.test.ts` ve `src/sync-cli-pair.test.ts` ile test edilen davranışı anlatır. Tasarım değişikliği yoktur, bu yüzden yeni ADR açılmadı.

## Hub yazımı (atomiklik)
- Kayıt önce `N.ogr.tmp-<pid>-<uuid>` olarak yazılır, sonra hard link ile `N.ogr` adına yayımlanır (`publishNew`). Okuyan ya tam kaydı görür ya hiçbir şey; yarım dosya `N.ogr` adıyla görünmez.
- Aynı `(cihaz, seq)` için yarışan yazarlardan **yalnızca biri** kazanır, diğerleri `already exists` alır; saklanan bayt tek bir yazarın tam baytıdır; geride temp dosya kalmaz.
- `*.tmp-*` dosyaları ne `heads()` ne `get()` ne `list()` içinde sayılır.
- Kesilmiş (bozuk) bir `N.ogr` `invalid` olarak raporlanır; o cihazın zinciri orada durur, **diğer cihazlar uygulanmaya devam eder**.
- Ölü/erişilemez klasör hub'ı (`folder:/proc/no-such/hub`): `devices pair` çıkış kodu 1 ve `hub folder … is not usable: ENOENT …` mesajıyla biter, `sync.json` yazılmaz. Kök neden: Node'un `mkdir({recursive:true})` çağrısı, her oluşturmayı ENOENT ile reddeden bir üst dizinde (örn. `/proc`) hiç dönmüyordu; CLI zaman aşımıyla öldürülünce çıkış `null` oluyordu. `FolderHub` artık dizinleri kendi sınırlı döngüsüyle açar.

## Saat kayması
- Sıralama **zaman damgasına değil** `(cihaz, seq, prev-hash)` zincirine dayanır; olaylardaki `ts` 1970 ya da 2099 olsa da yakınsama değişmez (test edilir).
- Yerel kilit (`sync/lock`) yalnızca bu makinede anlamlıdır: 10 dakikadan eski, ölü pid'li, okunamayan **veya 10 dakikadan fazla gelecekte damgalı** (saat geri alındı) kilit bayat sayılır ve devralınır. Önceden gelecekte damgalı kilit pid yaşadığı sürece sonsuza dek `busy` kalıyordu (düzeltildi).

## Yinelenen / sırasız kayıtlar
- Bir hub'a kayıtlar ters sırayla kopyalansa bile çekme `seq` sırasıyla uygular; aynı kayıt birden çok hub'da ya da iki kez çekilse bir kez uygulanır (`applied: 0`).
- Aynı yuvada farklı baytlar `conflict` (kuyrukta), başka bir cihaza ait sahte kopya `forged` olarak raporlanır ve gerçek kopyayı engellemez.

## Anahtar yenileme ve çıkarma yarışı
Kapsam `sync-members.test.ts`, `sync-remove.test.ts` içindedir: eş zamanlı rotasyonlarda `(author, seq)` küçük olan kazanır; çıkarılan cihaz kendi çıkarıcısını geri çıkaramaz; çıkarılan cihazın kesim noktasından sonraki kayıtları uygulanmaz ve `revoked` olarak raporlanır.

## Büyük defterler — bilinen sınır
- Çekme, bir cihazın uygulanmamış kuyruğunu hub başına **tek seferde belleğe** alır (`hub.get(device, after)`; HTTP hub sayfalar ama sonucu birleştirir). Üyelik ön taraması aynı kuyruğu yeniden kullanır (iki kez okunmaz). Ölçüm: 300 küçük kayıt ≈ 4,4 sn, süreç RSS ≈ 154 MB.
- Üst sınır: kayıt başına 8 MiB (`MAX_BLOB_BYTES`); en kötü durumda bellek ≈ bekleyen kayıt baytları toplamı. Çok büyük ilk eşitlemelerde `deadline` ile çalıştırın; `get`'e sayfalama (limit) eklenmedi çünkü üyelik taraması zinciri baştan sona yürüyor — ayrı bir tasarım işi.
