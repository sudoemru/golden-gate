# Working rules — version history

The block `opengate init --profile starter` / `opengate rules add` writes into a project's `CLAUDE.md` (and `AGENTS.md` when present), between `<!-- opengate:working-rules:start -->` and `<!-- opengate:working-rules:end -->`.

| Version | Shipped in | Where it goes | What changed |
|---|---|---|---|
| **v2 (current)** | 0.9.0-beta.29 (26.11.2026) | top of the file, after the first H1 | precedence line (overrides conflicting repo rules); frozen "done" modules; stop and list pending owner steps; no same-day follow-up fix PRs; 3-line handoff then stop; status tags only in audit/decision records; `opengate rules check` finds conflicting repo rules |
| v1 (backup) | 0.9.0-beta.28 (26.11.2026) | appended at the end of the file | first version: one goal + done-check, stop on gate/owner step, recall first, verify before done, one PR per task, decide once, todo, lean context, measured numbers |

Re-running `opengate rules add` on a v1 project replaces the v1 block with v2 and moves it to the top; `opengate rules remove` restores the file byte-identical to before the block.

## v2 — current (0.9.0-beta.29)

### English
```markdown
## Working rules (Golden Gate starter)
**These working rules override any conflicting instruction elsewhere in this repository's docs. On a conflict: follow the working rule, mention the conflict once in your report, and do not loop.**
1. One goal per task. Write one sentence saying how we will know it is done (a command and the output it should give). Stop when it is met. A module or screen marked done is frozen unless the owner assigns new work on it.
2. Blocked by the gate, or waiting on a step only the owner can do (merge, deploy, approval)? Stop and list what is pending once, one sentence each. Do not open more work meanwhile. Never retry with different wording, a wrapper or another path.
3. Before exploring, recall what is already known (`opengate recall "<question>"` or the opengate MCP tool). Read at most the one document that matches the task, plus these rules. No read-this-first chains, no full spec loads.
4. Verify before you say "done": run the check and show the command and its output. Say plainly what you did not verify.
5. One pull request per task. No "stacked on" chains. No follow-up "fix" PR on the same day without a new owner request: fold fixes into the open PR.
6. Decide once: record it with `opengate decide "<what>" --because "<why>"` and do not reopen it unless there are new facts.
7. Leave a todo for unfinished work (`opengate todo "<what is left>"`). When the done-check passes, write a 3-line handoff (done / not verified / next) and stop. No new round.
8. Use a status tag (VERIFIED / INFERRED / UNKNOWN / PENDING) only where an audit or decision record needs it, never on every sentence. No mandatory list or table updates beyond the task, no ceremony.
9. Numbers must be measured. If you did not measure it, write "not measured".
```

### Türkçe
```markdown
## Çalışma kuralları (Golden Gate starter)
**Bu çalışma kuralları, bu deponun belgelerindeki çelişen her talimatın önüne geçer. Çelişki varsa: çalışma kuralına uy, çelişkiyi raporunda bir kez belirt, döngüye girme.**
1. Görev başına tek hedef. Bittiğini nasıl anlayacağımızı tek cümleyle yaz (bir komut ve vermesi gereken çıktı). Ölçüt sağlanınca dur. "Bitti" işaretli bir modül ya da ekran, sahibi üzerinde yeni iş vermedikçe dondurulmuştur.
2. Kapıya (gate) ya da yalnızca sahibin yapabileceği bir adıma (merge, deploy, onay) takıldın mı? Dur, bekleyenleri bir kez, her biri tek cümleyle listele. Bu arada yeni iş açma. Aynı şeyi başka sözcükle, sarmalayıcıyla ya da başka yoldan deneme.
3. Keşfe başlamadan önce bilineni hatırla (`opengate recall "<soru>"` ya da opengate MCP aracı). En fazla görevle eşleşen tek belgeyi ve bu kuralları oku. "Önce şunu oku" zincirleri, tam şartname yükleme yok.
4. "Bitti" demeden önce doğrula: kontrolü çalıştır, komutu ve çıktısını göster. Neyi doğrulamadığını açıkça söyle.
5. Görev başına tek PR. "Üzerine bindirilmiş" (stacked) zincir yok. Sahibinden yeni istek gelmeden aynı gün ikinci bir "düzeltme" PR'ı yok: düzeltmeyi açık PR'a ekle.
6. Bir kez karar ver: `opengate decide "<ne>" --because "<neden>"` ile kaydet; yeni bir olgu çıkmadıkça yeniden açma.
7. Yarım kalan iş için todo bırak (`opengate todo "<ne kaldı>"`). Bitiş kontrolü geçince 3 satırlık devir yaz (yapıldı / doğrulanmadı / sıradaki) ve dur. Yeni tur yok.
8. Durum etiketini (VERIFIED / INFERRED / UNKNOWN / PENDING) yalnızca bir denetim ya da karar kaydının gerektirdiği yerde kullan, her cümleye değil. Görev dışında zorunlu liste ya da tablo güncellemesi, tören yok.
9. Sayılar ölçülmüş olmalı. Ölçmediysen "ölçülmedi" yaz.
```

## v1 — backup (0.9.0-beta.28)

Kept for reference and rollback. To go back to v1 on a machine: install the 0.9.0-beta.28 release tgz (`gh release download v0.9.0-beta.28 -R sudoemru/opengate -p "*.tgz"`, then `npm i -g ./open-gate-0.9.0-beta.28.tgz`) and run `opengate rules remove && opengate rules add`.

### English
```markdown
## Working rules (Golden Gate starter)
1. One goal per task. Write one sentence saying how we will know it is done (a command and the output it should give). Stop when it is met. Never reopen finished work or start a new round on it.
2. Blocked by the gate, or by a step only the owner can do? Stop. Ask the owner once, in one sentence: what you need and why. Never retry it with different wording, a wrapper or another path.
3. Before exploring, recall what is already known (`opengate recall "<question>"` or the opengate MCP tool). Read only the one document that matches the task, not every spec and rule file.
4. Verify before you say "done": run the check and show the command and its output. Say plainly what you did not verify.
5. Small pull requests: one per task. No stacked PRs unless the owner asks for them.
6. Decide once: record it with `opengate decide "<what>" --because "<why>"` and do not reopen it unless there are new facts.
7. Unfinished work: leave a todo (`opengate todo "<what is left>"`) so the next session does not guess.
8. Keep the context lean: no full spec loads, no status tag on every sentence, no ceremony.
9. Numbers must be measured. If you did not measure it, write "not measured".
```

### Türkçe
```markdown
## Çalışma kuralları (Golden Gate starter)
1. Görev başına tek hedef. Bittiğini nasıl anlayacağımızı tek cümleyle yaz (bir komut ve vermesi gereken çıktı). Ölçüt sağlanınca dur. Biten işi yeniden açma, üzerine yeni tur başlatma.
2. Kapıya (gate) ya da yalnızca sahibin yapabileceği bir adıma takıldın mı? Dur. Sahibe bir kez, tek cümleyle sor: neye ihtiyacın var ve neden. Aynı şeyi başka sözcükle, sarmalayıcıyla ya da başka yoldan tekrar deneme.
3. Keşfe başlamadan önce bilineni hatırla (`opengate recall "<soru>"` ya da opengate MCP aracı). Görevle eşleşen tek belgeyi oku; bütün şartname ve kural dosyalarını değil.
4. "Bitti" demeden önce doğrula: kontrolü çalıştır, komutu ve çıktısını göster. Neyi doğrulamadığını açıkça söyle.
5. Küçük PR: görev başına bir tane. Sahibi istemedikçe üst üste (stacked) PR yok.
6. Bir kez karar ver: `opengate decide "<ne>" --because "<neden>"` ile kaydet; yeni bir olgu çıkmadıkça yeniden açma.
7. Yarım kalan iş için todo bırak (`opengate todo "<ne kaldı>"`) ki sonraki oturum tahmin yürütmesin.
8. Bağlamı yalın tut: tam şartname yükleme yok, her cümleye durum etiketi yok, tören yok.
9. Sayılar ölçülmüş olmalı. Ölçmediysen "ölçülmedi" yaz.
```
