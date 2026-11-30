import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyServicePlan, planHubService, runHubInstall, type HubServiceInput } from "./sync-hub-service.ts";
import { rmTree } from "./fs.testkit.ts";

const base: Omit<HubServiceInput, "platform"> = {
  userHome: "/home/alice",
  ogHome: "/home/alice/.opengate",
  node: "/usr/bin/node",
  script: "/usr/lib/node_modules/@sudoemru/open-gate/dist/cli.js",
  dir: "/srv/opengate hub",
  host: "0.0.0.0",
  port: 4713,
  uid: 501,
  user: "alice",
};

test("macOS: a KeepAlive LaunchAgent that runs hub serve with the resolved node", () => {
  const plan = planHubService({ ...base, platform: "darwin", userHome: "/Users/alice", ogHome: "/Users/alice/.opengate" });
  assert.equal(plan.files[0]!.path, "/Users/alice/Library/LaunchAgents/com.opengate.hub.plist");
  const plist = plan.files[0]!.content;
  for (const arg of ["/usr/bin/node", base.script, "hub", "serve", "--dir", "/srv/opengate hub", "--host", "0.0.0.0", "--port", "4713"]) assert.ok(plist.includes(`<string>${arg}</string>`), arg);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /\/Users\/alice\/\.opengate\/logs\/hub\.err\.log/);
  assert.deepEqual(plan.commands.map((c) => [c.argv.join(" "), c.optional === true]), [
    ["launchctl bootout gui/501 /Users/alice/Library/LaunchAgents/com.opengate.hub.plist", true],
    ["launchctl bootstrap gui/501 /Users/alice/Library/LaunchAgents/com.opengate.hub.plist", false],
  ]);
});

test("Linux: a systemd user unit with quoted, escaped arguments and lingering", () => {
  const plan = planHubService({ ...base, platform: "linux", dir: "/srv/100% $HOME \"hub\"" });
  assert.equal(plan.files[0]!.path, "/home/alice/.config/systemd/user/opengate-hub.service");
  const unit = plan.files[0]!.content;
  assert.match(unit, /^ExecStart="\/usr\/bin\/node" "\/usr\/lib\/node_modules\/@sudoemru\/open-gate\/dist\/cli\.js" "hub" "serve" "--dir" "\/srv\/100%% \$\$HOME \\"hub\\"" "--host" "0\.0\.0\.0" "--port" "4713"$/m);
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
  assert.deepEqual(plan.commands.map((c) => [c.argv.join(" "), c.optional === true]), [
    ["systemctl --user daemon-reload", false],
    ["systemctl --user enable --now opengate-hub.service", false],
    ["loginctl enable-linger alice", true],
  ]);
});

test("Windows: a restarting .cmd wrapper started by Task Scheduler at logon", () => {
  const plan = planHubService({ ...base, platform: "win32", userHome: "C:\\Users\\alice", ogHome: "C:\\Users\\alice\\.opengate", node: "C:\\Program Files\\nodejs\\node.exe", script: "C:\\npm\\open-gate\\dist\\cli.js", dir: "D:\\og-hub" });
  const wrapper = plan.files[0]!;
  assert.equal(wrapper.path, "C:\\Users\\alice\\.opengate\\bin\\opengate-hub.cmd");
  assert.ok(wrapper.content.includes("\r\n"), "CRLF line endings for cmd.exe");
  assert.ok(wrapper.content.includes('"C:\\Program Files\\nodejs\\node.exe" "C:\\npm\\open-gate\\dist\\cli.js" "hub" "serve" "--dir" "D:\\og-hub"'));
  assert.match(wrapper.content, /goto loop/);
  assert.deepEqual(plan.commands.map((c) => c.argv), [
    ["schtasks", "/Create", "/F", "/TN", "opengate-hub", "/SC", "ONLOGON", "/TR", "\"C:\\Users\\alice\\.opengate\\bin\\opengate-hub.cmd\""],
    ["schtasks", "/Run", "/TN", "opengate-hub"],
  ]);
  assert.throws(() => planHubService({ ...base, platform: "win32", dir: "D:\\100%" }), /cannot contain/);
  assert.throws(() => planHubService({ ...base, platform: "linux", dir: "/srv/a\nExecStartPre=/bin/false" }), /line breaks/);
});

test("hub install is a dry run unless --apply: nothing is written, nothing is run", () => {
  const lines: string[] = [];
  const io = { log: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
  const touched: string[] = [];
  const code = runHubInstall({ dir: "/srv/og", host: "127.0.0.1", port: 4713, apply: false }, io, {
    platform: "linux", userHome: "/home/alice", ogHome: "/home/alice/.opengate", node: "/usr/bin/node", script: "/x/cli.js", user: "alice",
    exec: (argv) => { touched.push(argv.join(" ")); },
    write: (path) => { touched.push(path); },
    mkdir: (path) => { touched.push(path); },
  });
  assert.equal(code, 0);
  assert.deepEqual(touched, []);
  const out = lines.join("\n");
  assert.match(out, /# \/home\/alice\/\.config\/systemd\/user\/opengate-hub\.service/);
  assert.match(out, /systemctl --user enable --now opengate-hub\.service/);
  assert.match(out, /Dry run: nothing was written/);
});

test("hub install --apply writes the file and runs the commands through the executor", (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-hub-service-"));
  t.after(() => rmTree(root));
  const ran: string[] = [];
  const lines: string[] = [];
  const code = runHubInstall({ dir: "/srv/og", host: "127.0.0.1", port: 4713, apply: true }, { log: (l) => lines.push(l), err: (l) => lines.push(l) }, {
    platform: "linux", userHome: root, ogHome: join(root, ".opengate"), node: "/usr/bin/node", script: "/x/cli.js", user: "alice",
    exec: (argv) => {
      ran.push(argv.join(" "));
      if (argv[0] === "loginctl") throw new Error("Access denied");
    },
  });
  assert.equal(code, 0);
  assert.match(readFileSync(join(root, ".config", "systemd", "user", "opengate-hub.service"), "utf8"), /ExecStart="\/usr\/bin\/node" "\/x\/cli\.js" "hub" "serve" "--dir" "\/srv\/og"/);
  assert.deepEqual(ran, ["systemctl --user daemon-reload", "systemctl --user enable --now opengate-hub.service", "loginctl enable-linger alice"]);
  assert.ok(lines.some((l) => /warning: loginctl enable-linger alice failed: Access denied/.test(l)), "an optional step that fails is a warning");

  const plan = planHubService({ ...base, platform: "linux", userHome: root });
  assert.throws(() => applyServicePlan(plan, { exec: (argv) => { if (argv[0] === "systemctl") throw new Error("no user bus"); } }), /systemctl --user daemon-reload failed: no user bus/);
});
