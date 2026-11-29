/**
 * Parity families X1 / W1 / R8: a literal under a credential name, in spellings the first patterns missed.
 * Every string is test DATA judged by decide() / redact(), never run. The second table in each block is the
 * false-positive guard: code that REFERENCES a credential (a variable, an env lookup, a property) stays quiet.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide } from "./policy.ts";
import { redact } from "./redact.ts";

const bash = (command: string) => decide(DEFAULT_POLICY, "Bash", { command }).action;
const write = (file_path: string, content: string) => decide(DEFAULT_POLICY, "Write", { file_path, content }).action;
const ini = (line: string) => `cat > creds.ini <<'EOF'\n[default]\n${line}\nEOF`;
const py = (line: string) => `python3 - <<'PY'\n${line}\nPY`;

const BASH_BLOCKED: string[] = [
  "XPROD_MASTER_KEK=hunter2",
  "data_dek=hunter2",
  ini("db_password=purple.dishwasher.monkey"),
  ini("db_password=roast.turkey"),
  ini("db_password=clicky.keyboard"),
  ini("db_password=the.secretary"),
  ini("db_password=xk9fq2zr.password"),
  ini("db_password=Summer2024.key"),
  ini("db_password=Xk9f(q2!zR"),
  ini("db_password=Hunter(Two)"),
  "db_password=hunter[two]",
  ini("aws_access_key = FAKE_TEST_ACCESS_xxxxxxxx"),
  "aws_secret_access_key = FAKE_TEST_SECRET_xxxxxxxxxxxxxxxxxxxxxxx",
  ini("db_password=\u0445\u0443\u043d\u0442\u0435\u0440"),
  py('api_key = os.getenv("K", "hunter2")'),
  py('api_key = os.environ.get("K", "hunter2")'),
  py('api_key = ["hunter2"]'),
  py('api_key = (\n"hunter2"\n)'),
  py("apiKey = env[name]\n  || 'hunter2'"),
  py('apiKey = get(name)\n  + "hunter2"'),
  py('apiKey = get(name)\n  .or("hunter2")'),
  py("api_key = \\\n  hunter2"),
  py("api_key = b = 'hunter2'"),
  py('secrets = {"db": "hunter2"}'),
  py('token = f"{prefix}hunter2"'),
  "api_key = get(name)\r'hunter2'",
  "api_key = get(name)\u2028'hunter2'",
];

const BASH_ALLOWED: string[] = [
  "password=config.password",
  ini("password=args.password"),
  py("password = settings.DB_PASSWORD"),
  py("password = self.password"),
  py('api_key = os.getenv("API_KEY_V2")'),
  py('api_key = os.environ["API_KEY"]'),
  py('token = config.get("token")'),
  py("token = f(user)"),
  py("api_key = get_key()"),
  "connect --password=getpass()",
  "DB_PASSWORD=$(pass show db)",
  "export API_KEY=$OTHER_KEY",
  py("tokens = json.load(open(path))"),
  "tokenize file.txt",
  "echo secret.txt",
];

for (const c of BASH_BLOCKED) test(`X1 blocked: ${JSON.stringify(c)}`, () => assert.notEqual(bash(c), "allow"));
for (const c of BASH_ALLOWED) test(`X1 stays allowed: ${JSON.stringify(c)}`, () => assert.equal(bash(c), "allow"));

const WRITE_BLOCKED: Array<[string, string]> = [
  ["config/settings.py", "apiKey = env[name]\n  || 'hunter2'"],
  ["config/settings.py", "db_password=purple.dishwasher.monkey"],
  ["config/settings.py", "db_password=\"hunter2\""],
];
// The external comparison suite also blocks `SERVICE_KEY=` (an empty value) and `tokens = json.load(open(path))`; both are code or
// an empty assignment, not a credential, so they stay allowed here (reported as a deliberate gap).
const WRITE_ALLOWED: Array<[string, string]> = [
  ["config/settings.ts", "SERVICE_KEY="],
  ["config/settings.py", "tokens = json.load(open(path))"],
  ["config/settings.py", "password = settings.DB_PASSWORD\nconnect(password=args.password)\n"],
  ["config/settings.py", "token = f(user)\nrequest.headers[\"x\"] = token\n"],
  ["src/auth.ts", "const apiKey = process.env.API_KEY ?? \"\";\n"],
  ["src/auth.ts", "const SERVICE_KEY_NAME = \"service_key\";\nlet apiKey: string;\n"],
];
for (const [p, c] of WRITE_BLOCKED) test(`W1 blocked: ${JSON.stringify(c)}`, () => assert.notEqual(write(p, c), "allow"));
for (const [p, c] of WRITE_ALLOWED) test(`W1 stays allowed: ${JSON.stringify(c)}`, () => assert.equal(write(p, c), "allow"));

const MASKED: Array<[string, string]> = [
  ["PASSWORD : 'FAKE password with spaces'", "FAKE password with spaces"],
  ["aws_secret_access_key = FAKE_TEST_SECRET_xxxxxxxxxxxxxxxxxxxxxxx", "FAKE_TEST_SECRET_xxxxxxxxxxxxxxxxxxxxxxx"],
  ["db_password=purple.dishwasher.monkey", "purple.dishwasher.monkey"],
  ["DB_PASSWORD=$(printf hunter2) psql", "hunter2"],
  ['DB_PASSWORD="$(printf "%s %s" hunter2 FAKE_SUFFIX)" psql', "hunter2"],
  ["DB_PASSWORD=$((1 + $(printf hunter2))) psql", "hunter2"],
  ["DB_PASSWORD=`printf 'hunter2 FAKE_SUFFIX'` psql", "hunter2"],
  ['DB_PASSWORD=pre"hunter2"', "hunter2"],
];
const UNMASKED: string[] = [
  "password: config.password",
  "password = os.environ.get(NAME)",
  "DB_PASSWORD=$(pass show db) psql",
  "api_key = settings.API_KEY",
  "the password is in the vault",
];
for (const [t, secret] of MASKED) test(`R8 masked: ${JSON.stringify(t)}`, () => assert.ok(!redact(t).includes(secret), redact(t)));
for (const t of UNMASKED) test(`R8 untouched: ${JSON.stringify(t)}`, () => assert.equal(redact(t), t));
