/**
 * Secret masking for anything that leaves this machine — or outlives the moment.
 *
 * Two paths need it. Distillation ships event payloads to a model and stores
 * the derived text permanently, so an unmasked key becomes a secret sitting in
 * the brain forever (and, with a remote model, a secret that left the box). The
 * approval gate later shows tool arguments on a phone, over a third party.
 *
 * CONSERVATIVE ON PURPOSE, IN BOTH DIRECTIONS. A missed secret is a leak. But
 * an over-eager mask that hides `rm -rf build/` makes the text it is protecting
 * useless — the operator stops reading and starts approving blindly, and a
 * distilled fact stops being a fact. These patterns aim at high-confidence
 * secret shapes and leave prose alone.
 *
 * This is CODE, never a prompt. A model is never told what to hide, because a
 * redaction list handed to a model announces what exists — see
 * docs/threat-model.md.
 */

/**
 * Provider-prefixed keys: sk-…, ghp_…, xoxb-…, AIza…, AWS key ids, Stripe
 * restricted/webhook, Supabase, Hugging Face, npm, Resend, Turnstile secret.
 *
 * Every alternative is anchored on a FIXED PREFIX plus a body long enough to be
 * random. The left edge is "not preceded by a letter or digit", not `\b`: an
 * underscore is a word character, so `OPENAI_sk-…` has no `\b` before `sk-`
 * and used to escape. `task-…` and `disk-…` still cannot start a match.
 * Publishable keys (`pk_…`, `sb_publishable_…`) are public by design and are
 * deliberately absent.
 *
 * Resend (`re_`) is the one prefix that is also a common word start: Python
 * names like `re_compile_all` are everywhere. So its body is the exact measured
 * shape (todo #125, 17.10: both real keys on the operator's ledger, 8 + `_` +
 * 24 base62) and must hold an upper case letter, a lower case letter and a
 * digit; an identifier is one case.
 *
 * A Cloudflare Turnstile SECRET key (todo #126) shares its prefix `0x4AAAA`
 * with the widget's site key, which is public: it ships in every page. Length
 * tells them apart. Cloudflare's dummy keys are 24 (site) and 35 (secret)
 * characters and its API caps a site key at 32; on the operator's ledger
 * (17.10) every value with the prefix is the prefix alone (a list of
 * prefixes), a `0x4AAAAAAA...` placeholder, one site key (24, 17 events) or
 * one secret key (35, 1 event). So exactly 35, base64url, a lower case letter
 * in the body (a placeholder or upper-case hex has none), and nothing of the
 * same alphabet after it, nor a host name's `.x`: a 42-character checksummed
 * address is not one. A body may end in `-`, which the shared trailing `\b`
 * would refuse, so this alternative carries its own right edge.
 * Critical, like every key here: it is a server-side credential (Cloudflare:
 * keep it in a secret store), and prefix plus exact length leave the public
 * site key and Cloudflare's documented dummy keys (`1x…`) outside it.
 */
const PROVIDER_KEY = /(?<![A-Za-z0-9])(?:(sk-[A-Za-z0-9_-]{16,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA)(?![A-Z0-9]{9}EXAMPLE)[A-Z0-9]{16}|sbp_[A-Za-z0-9]{20,}|sb_secret_[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{30,}|re_(?=[A-Za-z0-9_]{0,32}[A-Z])(?=[A-Za-z0-9_]{0,32}[a-z])(?=[A-Za-z0-9_]{0,32}[0-9])[A-Za-z0-9]{8}_[A-Za-z0-9]{24})\b|0x4AAAA(?=[A-Za-z0-9_-]{0,27}[a-z])[A-Za-z0-9_-]{28}(?![A-Za-z0-9_-]|\.[A-Za-z0-9]))/g;

/**
 * A 32-byte hex wallet key, only when a word says what it is. A bare 0x + 64 hex
 * is also a transaction hash or a bytes32, which are public.
 */
const WALLET_KEY = /(?<=\b(?:wallet|private[ _-]?key|priv[ _-]?key|seed)[\s:="']{1,4})0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/gi;

/**
 * A JSON Web Token (3 segments) or Encrypted Token (5): a base64url JSON header
 * (`eyJ` is `{"`), then dot-separated base64url segments. An empty segment is
 * legal (`alg: none` has an empty signature, a JWE may have an empty key), so a
 * dot followed by a dot counts. Up to 7 segments are taken so a malformed extra
 * one does not stay behind. Two segments (`eyJ….json`) are a file name, not a
 * token; a lone `eyJ…` header, base64 JSON without dots and `a.b.c` without the
 * header all stay.
 */
const JWT = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{3,}(?:(?:\.[A-Za-z0-9_-]+|\.(?=\.)){2,6}|\.[A-Za-z0-9_-]+\.(?![A-Za-z0-9_.-]))/g;

/**
 * A PEM private key, armor to armor. With no footer (a truncated paste) the
 * header and the contiguous base64 body lines go, and nothing after a blank
 * line or a prose line. Public keys and certificates are not private keys.
 */
const PEM_NAME = String.raw`(?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?`;
const PRIVATE_KEY_BLOCK = new RegExp(
  String.raw`-----BEGIN ${PEM_NAME}-----(?:(?:(?!-----BEGIN )[\s\S]){0,16384}?-----END ${PEM_NAME}-----|(?:\r?\n(?:[A-Za-z0-9+/=_.-]+|(?:Proc-Type|DEK-Info): [^\r\n]+))*)`,
  "g",
);

/*
 * Telegram bot credentials look like a bot id of 8-10 digits, a colon, then 35
 * url-safe characters. Measured 29.09: one pasted at a terminal sat in plain
 * text in the redacted mirror. There is no word boundary in the API URL form,
 * where the letters of "bot" touch the digits, so lookarounds bound it instead.
 */
const TELEGRAM_BOT_CREDENTIAL = /(?<![0-9])[0-9]{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g;

/** `Authorization: Bearer <token>` — the scheme stays so the line still reads. */
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi;

/** KEY=value / "token": "value", for names and values that both look secret. */
// A secret word must be its own identifier segment. Underscores and a lowercase
// to uppercase transition introduce a segment; a following letter continues
// one. Thus API_TOKEN and authToken match, while tokenize, tokens and
// outputTokens do not. Case is spelt out because the policy consumes this same
// regex source and camel-case boundaries disappear under an `i` flag.
const ci = (w: string): string => [...w].map((c) => (/[a-z]/i.test(c) ? `[${c.toUpperCase()}${c.toLowerCase()}]` : c)).join("");
// Words that say "this is a credential" (everything but the bare word token).
const STRONG_WORDS = ["secret", "password", "passwd", "passphrase", "sslpassword", "private_key", "master_key", "wrapping_key", "service_role_key", "service_key", "signing_key", "encryption_key"].map(ci);
const API_KEY_WORDS = [String.raw`[Aa][Pp][Ii]_?[Kk][Ee][Yy]`, String.raw`[Aa][Cc][Cc][Ee][Ss][Ss]_[Kk][Ee][Yy]`];
const SECRET_WORD = String.raw`(?:${[ci("token"), ...STRONG_WORDS, ...API_KEY_WORDS, ci("kek"), ci("dek")].join("|")})`;
const CAMEL_SECRET_WORD = String.raw`(?:T[Oo][Kk][Ee][Nn]|S[Ee][Cc][Rr][Ee][Tt]|P[Aa][Ss][Ss][Ww][Oo][Rr][Dd]|P[Aa][Ss][Ss][Ww][Dd]|P[Aa][Ss][Ss][Pp][Hh][Rr][Aa][Ss][Ee]|A[Pp][Ii][Kk][Ee][Yy]|A[Cc][Cc][Ee][Ss][Ss]K[Ee][Yy]|P[Rr][Ii][Vv][Aa][Tt][Ee]K[Ee][Yy]|M[Aa][Ss][Tt][Ee][Rr]K[Ee][Yy]|W[Rr][Aa][Pp][Pp][Ii][Nn][Gg]K[Ee][Yy]|S[Ee][Rr][Vv][Ii][Cc][Ee]R[Oo][Ll][Ee]K[Ee][Yy]|S[Ee][Rr][Vv][Ii][Cc][Ee]K[Ee][Yy]|S[Ii][Gg][Nn][Ii][Nn][Gg]K[Ee][Yy]|E[Nn][Cc][Rr][Yy][Pp][Tt][Ii][Oo][Nn]K[Ee][Yy]|K[Ee][Kk]|D[Ee][Kk])`;
const SECRET_NAME = String.raw`(?:${SECRET_WORD}(?=[^A-Za-z]|$)|[A-Za-z0-9_]*_${SECRET_WORD}(?=[^A-Za-z]|$)|[A-Za-z0-9_]*[a-z0-9]${CAMEL_SECRET_WORD}(?=[^A-Za-z]|$))[A-Za-z0-9_]*`;

// Identifier paths, type expressions, calls, environment lookups, template
// expressions and angle-bracket placeholders are code, not credentials. For
// everything else, eight characters plus a digit is enough; without a digit,
// require at least sixteen characters containing both lower and upper case.
// The value class excludes backslashes so JSON escapes cannot glue prose into
// a finding. The mask itself also fails the value-shape requirement, preserving
// findings(redact(x)) === [] and idempotence.
const VALUE_CHAR = String.raw`[^"'\s,}\\]`;
const VALUE_END = String.raw`(?=["'\s,}\\]|$)`;
// How far a value check may look into a value. A check that has to see the whole value
// (does it hold a digit? does it end where a password ends?) is re-run from every name in it,
// so `api_key=api_key=…` cost quadratic time and stalled the synchronous gate (#99). Up to this
// many characters every check is exact; a longer value counts as having the property asked
// for. That only ever masks more and asks more, never less.
const RUN_CAP = 256;
// The value has a character of `range` (a character-class body such as `0-9`), looking at most
// RUN_CAP characters in. `(?=VC{8})` is the same test as the old `(?=VC{8,}VALUE_END)`:
// a run of 8 or more value characters is exactly what the greedy form checked.
const runHas = (range: string): string => String.raw`(?=[^${range}"'\s,}\\]{0,${RUN_CAP}}[${range}]|${VALUE_CHAR}{${RUN_CAP + 1}})`;
// A declaration ends a value at `;` too (`password: string;`), and `)` closes a
// parameter list. Used only where a value is judged to be CODE, so a secret that
// merely contains one of these is still taken whole by VALUE_CHAR.
const CODE_END = String.raw`(?=[;)"'\s,}\\]|$)`;
const TYPED_ARRAY = String.raw`(?:Big)?U?[Ii]nt(?:8|16|32|64)(?:Clamped)?Array|Float(?:32|64)Array`;
const IDENTIFIER = String.raw`[A-Za-z_$][A-Za-z0-9_$]*`;
// A placeholder longer than RUN_CAP is not taken for code (every use is a negative lookahead,
// so a shorter limit only lets more values through to the secret checks).
const STRUCTURED_CODE_VALUE = String.raw`(?:${IDENTIFIER}(?:\.${IDENTIFIER})+(?:\[\])?|${IDENTIFIER}\[\]|<[^>]{1,${RUN_CAP}}>)`;
const CODE_VALUE = String.raw`(?:${TYPED_ARRAY}|[A-Za-z_$]+|${STRUCTURED_CODE_VALUE})`;
const CODE_PREFIX = String.raw`(?:${IDENTIFIER}(?:\.${IDENTIFIER})*\(|\$\{)`;
// A generated id, not a credential: lowercase words, then an epoch-sized
// number (`smoke-docs-retry-1781203417-1100`).
const ID_SLUG = String.raw`[a-z]{2,}(?:-[a-z]{2,})+(?:-[0-9]+)*-[0-9]{9,}(?:-[0-9]+)*`;
const SECRET_VALUE_SHAPE = String.raw`(?:(?=${VALUE_CHAR}{8})${runHas("0-9")}|(?=${VALUE_CHAR}{16})${runHas("a-z")}${runHas("A-Z")})${VALUE_CHAR}+`;
// For a NAME that itself says credential (not the bare word token) a short
// value with a digit is enough: hunter2.
const SHORT_VALUE_SHAPE = String.raw`(?!vault:)(?=${VALUE_CHAR}{4})${runHas("0-9")}${VALUE_CHAR}+`;
// A quote that the JSON/escaping layer put in front of a quote.
const Q = String.raw`\\*`;
const NOT_CODE = (q: string): string => String.raw`(?!${CODE_PREFIX})(?!${STRUCTURED_CODE_VALUE}${Q}${q})(?!${TYPED_ARRAY}${Q}${q})(?!${ID_SLUG}${VALUE_END})(?!${PLACEHOLDER_TEMPLATE}${Q}${q})`;
// A doc/template placeholder, not a credential: `<name>` pieces, each with at most 12 plain characters in front of it and
// at most 12 after the last (`ogw1.<base64url claims>.<hex>`, `<your-key>`). Every literal part is too short to be a usable
// value and the placeholders stay in it, so the text cannot be used as a credential as written. Needs the whole value to
// have this shape (a boundary follows), so a long literal with an `<a>` inside is still read as a value.
const PLACEHOLDER_TEMPLATE = String.raw`(?:[A-Za-z0-9_.-]{0,12}<[A-Za-z][A-Za-z0-9_ -]{0,60}>)+[A-Za-z0-9_.-]{0,12}`;
const REGEX_LITERAL = String.raw`/[\^\[(\\]`;
const valueAlternatives = (shape: string): string =>
  String.raw`(?:${Q}"${NOT_CODE('"')}${shape}${Q}"|${Q}'${NOT_CODE("'")}${shape}${Q}'|(?:["']{1,2})?(?!${REGEX_LITERAL})(?!${CODE_PREFIX})(?!${CODE_VALUE}${CODE_END})(?!${ID_SLUG}${VALUE_END})(?!\x60?${PLACEHOLDER_TEMPLATE}\x60?[.;:)]?${VALUE_END})${shape})`;

// Names ending in one of these say credential outright; the value only has to
// be non-code. Tokens are left out on purpose: `token: 1781203417` is an id.
const STRONG_TAIL = String.raw`(?<=(?:${[...STRONG_WORDS, ...API_KEY_WORDS, ci("kek"), ci("dek")].join("|")})(?:${Q}["'])?\s*[:=]\s*)`;
const PASSWORD_TAIL = String.raw`(?<=(?:${["password", "passwd", "passphrase", "sslpassword"].map(ci).join("|")})(?:${Q}["'])?\s*[:=]\s*)`;
// A password value of any length ("abc", "x") — but only when the key is not
// itself a quoted JSON/i18n key, and only when the value ends the thing it is in
// (so `password: the user chose it` is prose). Type names, booleans and
// placeholders are not passwords, and a bare identifier ending in `;` is a
// declaration (`password: Buffer;`). Such a value is MASKED, never critical: a
// fixture like `password: "p"` must not stop a write (see MASKED_PASSWORD). Only
// a value of 4+ characters with a digit under a strong name is critical.
const NOT_A_PASSWORD = ["string", "number", "bool", "boolean", "int", "integer", "float", "any", "unknown", "null", "undefined", "none", "nil", "true", "false", "yes", "no", "on", "off", "required", "optional", "hidden", "secret", "password", "passwd", "input", "prompt", "ask", "env", "empty", "value", "changeme", "example", "placeholder", "redacted", "masked", "text", "str", "self"].map(ci).join("|");
const PASSWORD_OK = String.raw`(?!vault:)(?![{\[(<*=~\x60])(?!${CODE_PREFIX})(?!${STRUCTURED_CODE_VALUE}(?:${VALUE_END}|\[))(?!(?:${NOT_A_PASSWORD})${CODE_END})(?!(?:${TYPED_ARRAY})${CODE_END})(?!${IDENTIFIER}<)(?!${IDENTIFIER}(?:\[\])?;)(?![xX*•.#-]{3,}${VALUE_END})(?!${ID_SLUG}${VALUE_END})`;
const PASSWORD_VALUE = String.raw`(?<=[A-Za-z0-9_]\s*[:=]\s*)(?:${Q}"${PASSWORD_OK}${VALUE_CHAR}+${Q}"|${Q}'${PASSWORD_OK}${VALUE_CHAR}+${Q}'|${Q}"${PASSWORD_OK}[^"\n\\]{2,80}${Q}"|${Q}'${PASSWORD_OK}[^'\n\\]{2,80}${Q}'|(?:["']{1,2})?${PASSWORD_OK}(?:${VALUE_CHAR}{1,${RUN_CAP}}(?:"[^"\n]{0,80}"|'[^'\n]{0,80}')*(?=[ \t]*(?:\r?\n|$|[,}"'\\]))|${VALUE_CHAR}{${RUN_CAP + 1}}${VALUE_CHAR}*))`;
// A literal handed to a secret variable through a substitution that only prints it, `DB_PASSWORD=$(printf hunter2)`:
// the whole substitution goes (the gate's LITERAL_PRINTER reads the same shape). A printer that forwards a
// variable (`$(printf %s "$X")`) holds no literal and is left alone.
const PRINTED_SECRET = new RegExp(String.raw`\b(${SECRET_NAME})=["']?(?:\$\(\(?|\x60)[^\n]{0,60}?(?:printf|echo)\b(?![^)\x60\n]*\$)[^)\x60\n]*(?:\)\)*|\x60)["']?`, "g");

// A bare number under a bare `token` name is an id, not a credential.
const SECRET_VALUE = String.raw`(?:(?:${STRONG_TAIL}|(?!${Q}["']?[0-9]+${Q}["']?${VALUE_END}))${valueAlternatives(SECRET_VALUE_SHAPE)}|${STRONG_TAIL}${valueAlternatives(SHORT_VALUE_SHAPE)})`;
// The same assignment without the short-value alternative: a value that is already long and
// random-shaped (8+ with a digit, 16+ mixed case), the one a Bash gate may interrupt anywhere.
const SECRET_VALUE_LONG = String.raw`(?:${STRONG_TAIL}|(?!${Q}["']?[0-9]+${Q}["']?${VALUE_END}))${valueAlternatives(SECRET_VALUE_SHAPE)}`;
const SECRET_ASSIGNMENT_LONG = new RegExp(String.raw`\b(${SECRET_NAME})(?:${Q}["'])?\s*[:=]\s*(?!\[redacted\])${SECRET_VALUE_LONG}`);

// Spellings the value patterns above do not read (parity families X1/W1/R8, 31.10). Each is a literal that sits
// under a credential name but does not look like a bare token: a word list joined by dots, a call-shaped
// password, a fallback default, a literal in an array or on the next line. They are deliberately narrow:
//   LINE forms   start a line (column 0) and have no space around `=` — a config/dotenv line, not code;
//   FREE forms   need the literal itself to be shaped like a password (4+ characters with a digit) AND to sit in a
//                position code does not put a reference (a default of an env lookup, a continuation after an
//                operator, an array element), so `api_key = os.getenv("API_KEY_V2")` and `password = cfg.password` stay quiet.
const EOL = String.raw`(?=[ \t]*(?:\r?\n|$))`;
const LIT = String.raw`(?=[^"'\s]*[0-9])[^"'\s]{4,}`;
const QLIT = String.raw`["']${LIT}["']`;
const NEWLINE_OP = String.raw`(?:\|\||\?\?|\+|or\b|\.or\()`;
// Words that make a dotted lower-case value a reference (`config.password`, `args.pw`), not a passphrase.
const REF_SEGMENT = ["config", "conf", "cfg", "settings", "setting", "env", "environ", "environment", "self", "this", "args", "arg", "opts", "opt", "options", "params", "param", "props", "process", "os", "sys", "secrets", "vault", "ctx", "context", "request", "req", "res", "response", "data", "user", "users", "db", "file", "path", "json", "yaml", "form", "query", "body", "headers", "cookies", "session", "store", "state", "cli", "flags", "vars", "node", "npm", "window", "document", "global", "module", "exports", "vars", "input", "inputs", "credentials", "creds", "auth", "keyring", "kwargs", "options", "default", "defaults", "cache", "client", "server", "service"].join("|");
const PASSPHRASE_DOTS = String.raw`(?:(?!(?:[a-z0-9]+\.)*(?:${REF_SEGMENT})(?![a-z0-9]))[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*){1,3}|[A-Za-z]*[0-9][A-Za-z0-9]{3,}(?:\.[A-Za-z0-9]+)+)`;
const GLUED = String.raw`(?<=[A-Za-z0-9_"']=)`;
const EXTRA_LINE = String.raw`(?<![^\n])(${SECRET_NAME})(?:${Q}["'])?\s*[:=]\s*(?!\[redacted\])(?:${GLUED}${PASSWORD_TAIL}(?:${PASSPHRASE_DOTS}|[A-Za-z0-9]{1,40}[(\[](?=[^\s)\]])\S{1,40}|[^\x00-\x7F]{4,})${EOL}|${STRONG_TAIL}(?=[A-Za-z_]{20,}${EOL})(?=[A-Za-z_]*[a-z])(?=[A-Za-z_]*[A-Z])[A-Za-z_]+)`;
const EXTRA_FREE = String.raw`\b(${SECRET_NAME})(?:${Q}["'])?\s*[:=]\s*(?!\[redacted\])(?:[\w.]*(?:getenv|environ\.get|env\.get)\([^()\n]*,\s*${QLIT}\)|[\w.]+(?:\([^()\n]{0,30}\)|\[[^\]\n]{0,30}\])?[ \t]*(?:\r?\n[ \t]*${NEWLINE_OP}\s*|[\r\u2028][ \t]*(?:${NEWLINE_OP}\s*)?)${QLIT}|[\[(]\s*${QLIT}|[A-Za-z_]\w*\s*=\s*${QLIT}|\\\r?\n\s*(?=[^\s"']{4,})(?=\S*[0-9])\S+|f["'][^"'\n]*\}(?=[A-Za-z0-9]*[0-9])[A-Za-z0-9]{4,}["'])`;
const SECRETS_DICT = String.raw`\b([A-Za-z0-9_]*[Ss]ecrets?)\s*=\s*\{\s*["'][^"'\n]{1,40}["']\s*:\s*${QLIT}`;
const SECRET_ASSIGNMENT_BASE = String.raw`\b(${SECRET_NAME})(?:${Q}["'])?\s*[:=]\s*(?!\[redacted\])${SECRET_VALUE}`;
const SECRET_ASSIGNMENT = new RegExp(String.raw`(?:${SECRET_ASSIGNMENT_BASE}|${EXTRA_LINE}|${EXTRA_FREE}|${SECRETS_DICT})`, "g");
const assignedName = (...g: Array<string | undefined>): string => g.find((x) => x !== undefined) ?? "";

// Any-length password value under a password-ish name: masked in every output,
// reported as its own non-critical kind (a test fixture is not a leak).
const MASKED_PASSWORD = new RegExp(
  String.raw`\b(${SECRET_NAME})(?:${Q}["'])?\s*[:=]\s*(?!\[redacted\])${PASSWORD_TAIL}${PASSWORD_VALUE}`,
  "g",
);

/**
 * A query parameter carrying a credential.
 *
 * The named ones (`?token=`, `?api_key=`) are already caught by SECRET_KEY. The
 * gap is the OPAQUE ones: this project's own panel prints `?t=<48 hex>` and the
 * panel then showed that token back to me out of a gate decision, where it had
 * been recorded verbatim. A short meaningless name with a long random value is
 * a token; nothing else is shaped like that.
 *
 * Deliberately narrow. `?page=2`, `?sort=name` and `?commit=<sha>` all survive,
 * because a name a human chose to be readable is not hiding anything — and
 * over-redacting a report costs information every time, while under-redacting
 * costs a credential once.
 */
const OPAQUE_QUERY_SECRET = /([?&](?:[a-z]{1,3}|sig|auth|key|tok|access|session|sid)=)([A-Za-z0-9_-]{24,})/gi;

/**
 * A long random token under a SHORT shell variable: `K="…"`, `export RK=…`.
 *
 * The same argument as the opaque query parameter, for the shell. Measured 17.10
 * (todo #125) on the operator's ledger, 146,492 payloads: a key held in `K="…"`
 * for an ssh one-liner sat in plain text — no secret word in the name, no prefix
 * in the value. The rule is the narrowest variant measured:
 *   - the name is 1–3 characters, upper case first. Lower case brings in DKIM
 *     public keys (`k=rsa; p=MIG…` in a TXT record): 11 of 14 lowercase hits;
 *   - it is a shell assignment: nothing around `=`, at a command position (start,
 *     whitespace, `; & | ( \` ' "`, or a JSON-escaped `\n`). `ID: …`, `"id": …`,
 *     `S= "…"` and `const X = "…"` are not;
 *   - the value is 32+ base62/base64url characters with an upper case letter, a
 *     lower case letter and a digit (a hex digest or UUID is one case), and it
 *     does not go on as base64 (`+ / =`) or as a host name (`.x`).
 * On the ledger it matched 6 distinct values: 3 provider keys already masked, the
 * `K=` key and a Resend key that were not, and 1 credential-shaped test fixture.
 * Any longer or lower case name was at least 60 % look-alikes (object ids, OAuth
 * state, site-verification tokens, CSS classes).
 *
 * MASKED, NOT CRITICAL, and not a written-content source: a fixture like
 * `B=<fake value>` must not stop a write or a document, and a masked copy costs
 * its reader nothing. A name of 4+ characters is a name someone chose to read.
 * The gate reads it in ONE place (todo #127): a Bash command, heredoc bodies
 * removed, ASKS on it (`SECRET_SOURCES.opaqueAssignment`). Replayed before the
 * rule on 39,423 gated Bash calls: 0 would have asked; over every Bash command
 * on the ledger, gated or not, it adds one value (2 calls), a real API key.
 * (The constant's name avoids the secret words: the gate reads this file too.)
 */
const OPAQUE_ASSIGNMENT = /(?<=^|[\s;&|(`'"]|\\[nrt])([A-Z][A-Z0-9_]{0,2}=\\*["']?)(?=[A-Za-z0-9_-]{0,255}[A-Z])(?=[A-Za-z0-9_-]{0,255}[a-z])(?=[A-Za-z0-9_-]{0,255}[0-9])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_+/=-]|\.[A-Za-z0-9])/g;

/**
 * A password handed to a command line or a URL.
 *
 * Found on the first day `search` ran over the real ledger: a curl `--user`
 * pair sat in a snippet unmasked, and findings() had said 0 — no rule knew
 * the shape. The user name stays so the line still reads; the password goes.
 *
 *   curl --user alice:hunter2      → curl --user alice:[redacted]
 *   mysql -u root -pS3cret db      → mysql -u root -p[redacted] db
 *   postgres://app:pw@db.host/x    → postgres://app:[redacted]@db.host/x
 *
 * `-p` only counts with the password attached (`-p` alone prompts), so
 * `--port` and `mysql -p mydb` survive; `-u` needs a colon, so
 * `git push -u origin` and `pip install --user` survive.
 */
const CLI_USERPASS = /((?:--user|-u)[ =]+["']?[A-Za-z0-9._@-]+:)(?!\[redacted\])([^\s"'\\]+)/g;
const CLI_MYSQL_PASS = /(\b(?:mysql|mariadb|mysqldump|mysqladmin)\b[^\n|;&]*?\s-p)(?!\[redacted\])([^\s"'\\-][^\s"'\\]*)/g;
const URL_USERINFO = /(\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/:@"']+:)(?!\[redacted\])([^\s/@"'\\]+)@/gi;

/**
 * Secrets that travel in a URL query. Two classes:
 *   - a PASSWORD-ish parameter (`password`, `passwd`, `secret`, `sslpassword`,
 *     `client_secret`, `apiKey`…), percent-encoded names included
 *     (`pass%77ord`): a credential, any non-trivial value;
 *   - a presigned-URL signature (`X-Amz-Signature`, `X-Goog-Signature`,
 *     `X-Amz-Security-Token`, `Signature`): short-lived, so masked but not a
 *     critical finding — the same class as the opaque `?t=` parameter.
 * `?password_reset=1` and `?page=2` are neither: the name must END in the word.
 */
const QUERY_PARAM = /([?&;])([A-Za-z0-9_.%~-]{1,80})=(?!\[redacted\])([^&\s"'#<>]+)/g;
const QUERY_CRED_NAME = /(?:^|_|ssl)(?:password|passwd|passphrase|secret|api_?key|access_?key|private_?key)$/;
const QUERY_SIGNATURE_NAME = /^(?:x_amz_signature|x_amz_security_token|x_goog_signature|signature)$/;
const QUERY_PLACEHOLDER = /^(?:[{<$]|%[sd]\b|%7b|(?:true|false|yes|no|on|off|null|none|undefined|[01])$)/i;

function queryHit(name: string, value: string): "cli-credential" | "opaque-query" | null {
  let decoded = name;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    /* keep the raw name */
  }
  const norm = decoded.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().replace(/-/g, "_");
  if (QUERY_PLACEHOLDER.test(value)) return null;
  if (QUERY_CRED_NAME.test(norm)) return "cli-credential";
  if (QUERY_SIGNATURE_NAME.test(norm) && value.length >= 8) return "opaque-query";
  return null;
}

/**
 * A libpq key/value connection string: `host=… user=… password=…`. The
 * password may be quoted with spaces, which no other pattern can know — the
 * structural signal is the connection keywords in front of it.
 */
const LIBPQ_PASSWORD = /\b((?:host|hostaddr|dbname|user|port|sslmode|application_name|connect_timeout)\s*=\s*(?:'(?:[^'\\]|\\.)*'|[^\s']+)(?:\s+[A-Za-z_]{1,40}\s*=\s*(?:'(?:[^'\\]|\\.)*'|[^\s']+)){0,12}?\s+(?:ssl)?password\s*=\s*)(?!\[redacted\])('(?:[^'\\]|\\.)*'|[^\s']+)/g;

const NEVER = /(?!)/g;
const HAS_PASSWORD_ASSIGN = /password\s*=/;

/** Mask every credential shape in `text` with `[redacted]` — the marker receipts, mirrors and every reader rely on. */
export function redact(text: string): string {
  return redactWith(text, false);
}

/**
 * S-046: the same masking, naming the class it hid — `[redacted:provider-key]`, `[redacted:jwt]`, … — for
 * text a person reads to decide something (a key means rotate it; a session token means audit). A separate
 * function, not an option: `.map(redact)` passes an index as the second argument.
 */
export function redactNamed(text: string): string {
  return redactWith(text, true);
}

function redactWith(text: string, named: boolean): string {
  if (!text) return text;
  const m = named ? (kind: string) => `[redacted:${kind}]` : () => "[redacted]";
  // The libpq pattern anchors on every connection keyword; skip it unless a
  // password assignment exists at all (a log full of `host=…` is otherwise slow).
  const libpq = HAS_PASSWORD_ASSIGN.test(text);
  return text
    .replace(PRIVATE_KEY_BLOCK, m("private-key"))
    .replace(URL_USERINFO, `$1${m("url-password")}@`)
    .replace(libpq ? LIBPQ_PASSWORD : NEVER, `$1${m("cli-credential")}`)
    .replace(QUERY_PARAM, (all, pre: string, name: string, value: string) => (queryHit(name, value) ? `${pre}${name}=${m("query-secret")}` : all))
    .replace(CLI_USERPASS, `$1${m("cli-credential")}`)
    .replace(CLI_MYSQL_PASS, `$1${m("cli-credential")}`)
    .replace(JWT, m("jwt"))
    .replace(PROVIDER_KEY, m("provider-key"))
    .replace(WALLET_KEY, m("wallet-key"))
    .replace(TELEGRAM_BOT_CREDENTIAL, m("bot-token"))
    .replace(AUTH_SCHEME, (_all, scheme: string) => `${scheme} ${m("auth-scheme")}`)
    .replace(PRINTED_SECRET, (_all, name: string) => `${name}=${m("secret-assignment")}`)
    .replace(SECRET_ASSIGNMENT, (_all, a?: string, b?: string, c?: string, d?: string) => `${assignedName(a, b, c, d)}=${m("secret-assignment")}`)
    .replace(MASKED_PASSWORD, (_all, name: string) => `${name}=${m("password")}`)
    .replace(OPAQUE_ASSIGNMENT, `$1${m("opaque-assignment")}`)
    .replace(OPAQUE_QUERY_SECRET, `$1${m("signed-url")}`);
}

/** A field name that announces its own contents. */
const SECRET_KEY = /(?:^|_|\b)(token|secret|password|passwd|passphrase|sslpassword|apikey|api_key|access_key|private_key|master_key|wrapping_key|service_role_key|signing_key|encryption_key|kek|dek|authorization|credential)s?(?:$|_|\b)/i;
/** The same words as a camelCase tail: hubToken, clientSecret, masterKey. Not `outputTokens`. */
const CAMEL_SECRET_KEY = /(?:^(?:master|wrapping|serviceRole|signing|encryption|private|access)Key(?:$|[^a-z])|[a-z0-9](?:Token|Secret|Password|Passwd|Passphrase|ApiKey|AccessKey|PrivateKey|MasterKey|WrappingKey|ServiceRoleKey|SigningKey|EncryptionKey|Kek|Dek|Credential)(?:$|[^a-z]))/;

/** Below this a "token" is more likely a placeholder than a credential. */
const MIN_SECRET_LENGTH = 8;



/**
 * Mask every string inside a value, leaving its shape intact.
 *
 * THE KEY IS PART OF THE EVIDENCE. `{"token": "abcdef1234567890"}` carries no
 * `token=` for a text pattern to find — the name lives in the JSON key, and
 * that is exactly the shape tool payloads have. So a string sitting under a
 * secret-sounding key is masked on the strength of the key alone.
 *
 * Numbers pass through untouched, which is what keeps a truncation marker's
 * `originalBytes` usable for cost estimates while its `head` — arbitrary text —
 * still gets masked.
 */
/**
 * Nesting past this depth is not walked (todo #109): the recursion overflowed the stack at a 5,000-deep array
 * and a 20,000-deep object, and the ACP proxy runs this on an agent's rawInput before forwarding the message.
 * Payloads are a record, not a decision, and the ledger truncates them at 32 KB anyway.
 */
export const MAX_REDACT_DEPTH = 200;

/** Redact every string inside a value; keys named like a secret mask their value outright. */
export function redactValue(value: unknown, key?: string): unknown {
  return redactValueAt(value, key, 0);
}

function redactValueAt(value: unknown, key: string | undefined, depth: number): unknown {
  if (typeof value === "string") {
    if (key && (SECRET_KEY.test(key) || CAMEL_SECRET_KEY.test(key)) && value.length >= MIN_SECRET_LENGTH) return "[redacted]";
    return redact(value);
  }
  if (value && typeof value === "object" && depth >= MAX_REDACT_DEPTH) return `[nested deeper than ${MAX_REDACT_DEPTH} levels: not recorded]`;
  if (Array.isArray(value)) return value.map((v) => redactValueAt(v, key, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    // Defined, not assigned: a parsed "__proto__" key is data, and assigning it
    // would swap the output's prototype and drop the subtree from the copy.
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      Object.defineProperty(out, k, { value: redactValueAt(v, k, depth + 1), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return value;
}

// ── findings: what redact would mask, named ─────────────────────────────────

export type Finding = {
  kind: "provider-key" | "auth-scheme" | "secret-assignment" | "opaque-query" | "opaque-assignment" | "cli-credential" | "jwt" | "private-key" | "masked-password";
  n: number;
};

const TEXT_PATTERNS: Array<[Finding["kind"], RegExp]> = [
  ["provider-key", PROVIDER_KEY],
  ["provider-key", TELEGRAM_BOT_CREDENTIAL],
  ["provider-key", WALLET_KEY],
  ["jwt", JWT],
  ["private-key", PRIVATE_KEY_BLOCK],
  ["auth-scheme", AUTH_SCHEME],
  ["secret-assignment", SECRET_ASSIGNMENT],
  ["masked-password", MASKED_PASSWORD],
  ["opaque-query", OPAQUE_QUERY_SECRET],
  ["opaque-assignment", OPAQUE_ASSIGNMENT],
  ["cli-credential", CLI_USERPASS],
  ["cli-credential", CLI_MYSQL_PASS],
  ["cli-credential", URL_USERINFO],
  ["cli-credential", LIBPQ_PASSWORD],
];

/**
 * What redact() would mask in this text, by kind and count.
 *
 * A gate rule on publishing needs a yes/no rather than a masked string: is
 * there a key in this? Counting is done with String.prototype.match, which
 * ignores a global regex's lastIndex, so the shared patterns stay reusable.
 */
export function findings(text: string): Finding[] {
  const out: Finding[] = [];
  for (const m of text.matchAll(QUERY_PARAM)) {
    const kind = queryHit(m[2]!, m[3]!);
    if (!kind) continue;
    const seen = out.find((f) => f.kind === kind);
    if (seen) seen.n += 1;
    else out.push({ kind, n: 1 });
  }
  const libpq = HAS_PASSWORD_ASSIGN.test(text);
  for (const [kind, re] of TEXT_PATTERNS) {
    if (re === LIBPQ_PASSWORD && !libpq) continue;
    const n = text.match(re)?.length ?? 0;
    if (!n) continue;
    const seen = out.find((f) => f.kind === kind);
    if (seen) seen.n += n;
    else out.push({ kind, n });
  }
  return out;
}

/** A credential, as opposed to an opaque value that is merely masked to be safe. */
export const critical = (f: Finding[]): boolean =>
  f.some(
    (x) =>
      x.kind === "provider-key" ||
      x.kind === "auth-scheme" ||
      x.kind === "secret-assignment" ||
      x.kind === "cli-credential" ||
      x.kind === "jwt" ||
      x.kind === "private-key",
  );

/**
 * A JWT a person would not paste into prose: two `eyJ` segments (header AND payload are JSON)
 * and a signature of 20+ characters. Narrower than JWT on purpose, for the WRITE gate: docs carry
 * `eyJ...` placeholders, `alg: none` tokens have an empty signature, and the one sample every
 * JWT tutorial prints (its signature is public) is excluded by name. The masking path keeps
 * the wide JWT; this source only decides whether a rule may interrupt a write.
 */
const JWT_SIGNED = /(?<![A-Za-z0-9_-])(?!eyJhbGciOiJub25l)eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.(?!SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c(?![A-Za-z0-9_-]))[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/;

/**
 * A PEM private key with a real-looking body: armor, optional RFC 1421 headers, then a base64
 * line of 40+ characters. The bare armor line is prose (a grep pattern, a format description,
 * a fixture built by concatenation) and is still masked by PRIVATE_KEY_BLOCK; this source is
 * what the WRITE gate and the Bash gate deny/ask on.
 */
const PRIVATE_KEY_WITH_BODY = new RegExp(String.raw`-----BEGIN ${PEM_NAME}-----\s*(?:(?:Proc-Type|DEK-Info): [^\r\n]+\s*)*[A-Za-z0-9+/=]{40,}`);

/** The text patterns, as regex source, for a policy rule that must speak them. */
export const SECRET_SOURCES = {
  providerKey: PROVIDER_KEY.source,
  authScheme: AUTH_SCHEME.source,
  secretAssignment: SECRET_ASSIGNMENT.source,
  secretAssignmentLong: SECRET_ASSIGNMENT_LONG.source,
  jwt: JWT.source,
  privateKey: PRIVATE_KEY_BLOCK.source,
  jwtSigned: JWT_SIGNED.source,
  privateKeyBody: PRIVATE_KEY_WITH_BODY.source,
  // A Bash `ask` only (policy.ts SECRET_IN_COMMAND_RULES, todo #127) — never a written-content source.
  opaqueAssignment: OPAQUE_ASSIGNMENT.source,
} as const;

// ── placeholder credentials (S-041) ─────────────────────────────────────────

const KEY_PREFIX = /^(?:sk-|(?:sk|rk)_(?:live|test)_|whsec_|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA|sbp_|sb_secret_|hf_|npm_)/;

/**
 * A provider key whose body carries no entropy: one repeated character, the word EXAMPLE
 * (any number of times, any case) and `-`/`_` separators, nothing else. Provable from the
 * text alone; a key with ANY other character in its body is not one.
 */
function placeholderKey(key: string): boolean {
  const m = KEY_PREFIX.exec(key);
  if (!m) return false;
  const body = key.slice(m[0].length).replace(/example/gi, "").replace(/[-_]/g, "");
  if (body === "") return true;
  for (let i = 1; i < body.length; i++) if (body[i] !== body[0]) return false;
  return true;
}

/**
 * True when every credential the WRITE gate would deny on is a provably placeholder provider
 * key: no auth scheme, no secret assignment, no private-key body, and each provider key is
 * `placeholderKey`. Linear: one pass per pattern, one linear check per match.
 */
export function placeholderCredentialsOnly(text: string): boolean {
  if (text.search(AUTH_SCHEME) !== -1 || text.search(SECRET_ASSIGNMENT) !== -1 || text.search(PRIVATE_KEY_WITH_BODY) !== -1) return false;
  for (const m of text.matchAll(PROVIDER_KEY)) if (!placeholderKey(m[1]!)) return false;
  return true;
}

// ── synthetic credentials (beta.19) ─────────────────────────────────────────

const SYNTHETIC_MARKERS = new Set(["fake", "faked", "test", "tests", "testing", "dummy", "example", "examples", "sample", "mock", "stub", "placeholder", "demo", "fixture", "invalid", "notreal", "redacted", "changeme"]);
const SYNTHETIC_FILLER = new Set([
  "token", "tokens", "access", "refresh", "id", "secret", "key", "keys", "value", "bearer", "basic", "auth", "password", "pass", "pw", "my", "your", "here", "the", "not", "real",
  "expired", "bad", "wrong", "good", "valid", "new", "old", "one", "two", "three", "foo", "bar", "baz", "live", "ya", "sk", "pk", "rk", "whsec", "ghp", "client", "api", "oauth", "jwt", "session", "user", "abc", "xyz",
]);

/**
 * A value whose alphanumeric body is ONE character repeated (`0000…`, `aaaa…`, at least 12 long): the all-zero dummy token of
 * a fixture or a prompt. No issued credential has that shape (entropy zero), so it is provable from the text alone.
 */
function repeatedCharValue(value: string): boolean {
  // A value in a URL query ends at the next parameter (`api_key=0000…&q=1`).
  const body = value.split(/&(?=[\w.-]+=)/)[0]!.replace(/[^A-Za-z0-9]/g, "");
  if (body.length < 12) return false;
  for (let i = 1; i < body.length; i++) if (body[i] !== body[0]) return false;
  return true;
}

/**
 * A credential-shaped value that is provably made up: every word of it is a marker (FAKE, TEST, DUMMY, EXAMPLE, …), plain
 * filler (TOKEN, ACCESS, SECRET, …), a short number or a run of x, and at least one word is a marker. A marker followed by
 * random characters does not pass, and a NAME that merely contains "test" is never looked at (the test is on the VALUE,
 * after the provider prefix). Linear in the value.
 */
function syntheticValue(value: string): boolean {
  if (repeatedCharValue(value)) return true;
  const pieces = value.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+/g);
  if (!pieces || pieces.length > 40) return false;
  let marker = false;
  for (const piece of pieces) {
    const w = piece.toLowerCase();
    if (/^[0-9]+$/.test(w)) { if (w.length > 8) return false; continue; }
    if (/^x{3,}$/.test(w)) { marker = true; continue; }
    if (SYNTHETIC_MARKERS.has(w)) { marker = true; continue; }
    if (SYNTHETIC_FILLER.has(w)) continue;
    return false;
  }
  return marker;
}

/**
 * True when EVERY credential shape the WRITE gate denies on (provider key, bearer/basic token, secret assignment) carries a
 * `syntheticValue`, and there is no PEM body. Such text holds no credential, so no rule needs to stop it.
 */
export function syntheticCredentialsOnly(text: string): boolean {
  if (text.search(PRIVATE_KEY_WITH_BODY) !== -1) return false;
  // A well-formed provider key stays with the S-041 rule (placeholderCredentialsOnly, fixture paths only): a marker word in the
  // body of a key that has the provider's exact shape is not proof enough. Short look-alikes never match PROVIDER_KEY.
  if (text.search(PROVIDER_KEY) !== -1) return false;
  for (const m of text.matchAll(AUTH_SCHEME)) if (!syntheticValue(m[0].replace(/^\w+\s+/, ""))) return false;
  for (const m of text.matchAll(SECRET_ASSIGNMENT)) {
    const at = m[0].search(/[:=]/);
    if (at < 0 || !syntheticValue(m[0].slice(at + 1))) return false;
  }
  return true;
}

const SECRET_ASSIGNMENT_LONG_G = new RegExp(SECRET_ASSIGNMENT_LONG.source, "g");

/**
 * The same proof for a SHELL COMMAND (dummy token in a curl URL or header): `syntheticCredentialsOnly` plus the command-only
 * shapes — the long assignment (every match synthetic), the short-variable opaque token and a signed JWT (any match = not
 * synthetic). Read by the "raw credential in a shell command" asks only; anything unproven stays asked.
 */
export function syntheticCommandCredentialsOnly(text: string): boolean {
  // Narrower than the write proof on purpose: in a COMMAND only a value that is one repeated character counts (`0000…`). Marker
  // words (FAKE_TEST_…) stay asked in a command — the X1 tests pin that — because a command lands in history and the transcript.
  if (text.search(PRIVATE_KEY_WITH_BODY) !== -1 || text.search(PROVIDER_KEY) !== -1) return false;
  if (text.search(OPAQUE_ASSIGNMENT) !== -1 || text.search(JWT_SIGNED) !== -1) return false;
  const repeated = (m: RegExpMatchArray, from: RegExp): boolean => {
    const at = m[0].search(from);
    return at >= 0 && repeatedCharValue(m[0].slice(at + 1));
  };
  for (const m of text.matchAll(AUTH_SCHEME)) if (!repeatedCharValue(m[0].replace(/^\w+\s+/, ""))) return false;
  for (const m of text.matchAll(SECRET_ASSIGNMENT)) if (!repeated(m, /[:=]/)) return false;
  for (const m of text.matchAll(SECRET_ASSIGNMENT_LONG_G)) if (!repeated(m, /[:=]/)) return false;
  return true;
}
