import { test } from "node:test";
import assert from "node:assert/strict";
import { chainApprover, denyApprover, lazyApprover, matchApproverScope, noApprover, scopedApprover, type Approver, type ScopedApproverBuilders } from "./approver.ts";
import type { ApproverScope } from "./policy.ts";

const fake = (available: boolean, name: string): Approver => ({
  available: () => available,
  ask: async () => ({ approved: true, via: name, detail: "ok" }),
});

test("both configured: Telegram wins by default", async () => {
  const telegram = fake(true, "telegram");
  const smtp = fake(true, "smtp");
  const chain = chainApprover({ telegram, smtp });
  assert.equal(chain.available(), true);
  const r = await chain.ask({ toolName: "Bash", summary: "s", reason: "r" });
  assert.equal(r.via, "telegram");
});

test("only SMTP configured: SMTP is used", async () => {
  const chain = chainApprover({ telegram: fake(false, "telegram"), smtp: fake(true, "smtp") });
  assert.equal(chain.available(), true);
  const r = await chain.ask({ toolName: "Bash", summary: "s", reason: "r" });
  assert.equal(r.via, "smtp");
});

test("neither configured: unavailable, same as noApprover", async () => {
  const chain = chainApprover({ telegram: fake(false, "telegram"), smtp: fake(false, "smtp") });
  assert.equal(chain.available(), false);
  const r = await chain.ask({ toolName: "Bash", summary: "s", reason: "r" });
  assert.deepEqual(r, await noApprover.ask({ toolName: "Bash", summary: "s", reason: "r" }));
});

test("forced:'smtp' skips Telegram even when it is configured", async () => {
  const chain = chainApprover({ telegram: fake(true, "telegram"), smtp: fake(true, "smtp"), forced: "smtp" });
  const r = await chain.ask({ toolName: "Bash", summary: "s", reason: "r" });
  assert.equal(r.via, "smtp");
});

test("forced:'smtp' with SMTP not configured is unavailable — no fallback to Telegram", () => {
  const chain = chainApprover({ telegram: fake(true, "telegram"), smtp: fake(false, "smtp"), forced: "smtp" });
  assert.equal(chain.available(), false);
});

// ── per-scope approver (2.43) ────────────────────────────────────────────────

test("matchApproverScope: the longer of two nested prefixes wins", () => {
  const scopes: ApproverScope[] = [
    { scope: "/p", via: "smtp", to: "OPENGATE_SMTP_TO_DEFAULT" },
    { scope: "/p/work/prod", via: "telegram", to: "OPENGATE_TG_CHAT_PROD" },
  ];
  const m = matchApproverScope(scopes, "/p/work/prod/deploy");
  assert.equal(m!.scope, "/p/work/prod");
});

test("matchApproverScope: no configured scope matches the cwd", () => {
  const scopes: ApproverScope[] = [{ scope: "/other", via: "none" }];
  assert.equal(matchApproverScope(scopes, "/p"), null);
});

test("matchApproverScope: a null cwd or empty scope list is 'no override'", () => {
  assert.equal(matchApproverScope([{ scope: "/p", via: "none" }], null), null);
  assert.equal(matchApproverScope(undefined, "/p"), null);
  assert.equal(matchApproverScope([], "/p"), null);
});

test("matchApproverScope: a trailing slash on the configured scope does not matter", () => {
  const scopes: ApproverScope[] = [{ scope: "/p/work/", via: "none" }];
  assert.equal(matchApproverScope(scopes, "/p/work/sub")!.scope, "/p/work/");
});

test("matchApproverScope: an exact match (no trailing segment) still matches", () => {
  const scopes: ApproverScope[] = [{ scope: "/p/work", via: "none" }];
  assert.equal(matchApproverScope(scopes, "/p/work")!.scope, "/p/work");
});

test("matchApproverScope: '/p/workshop' is not a false-positive prefix match on '/p/work'", () => {
  const scopes: ApproverScope[] = [{ scope: "/p/work", via: "none" }];
  assert.equal(matchApproverScope(scopes, "/p/workshop"), null);
});

const boomBuilders: ScopedApproverBuilders = {
  telegramFor: () => { throw new Error("must not be called"); },
  smtpFor: () => { throw new Error("must not be called"); },
};

test("scopedApprover: via:'none' is always denyApprover, and never touches the builders", async () => {
  const a = scopedApprover({ scope: "/p", via: "none" }, boomBuilders);
  assert.equal(a, denyApprover);
  assert.equal(a.available(), true);
  const r = await a.ask({ toolName: "Bash", summary: "s", reason: "r" });
  assert.equal(r.approved, false);
  assert.equal(r.via, "none");
});

test("scopedApprover: a channel named with no `to` is a misconfiguration — denyApprover, not a crash", () => {
  assert.equal(scopedApprover({ scope: "/p", via: "telegram" }, boomBuilders), denyApprover);
  assert.equal(scopedApprover({ scope: "/p", via: "smtp" }, boomBuilders), denyApprover);
});

test("scopedApprover: without builders at all, telegram/smtp scopes deny rather than throw", () => {
  assert.equal(scopedApprover({ scope: "/p", via: "telegram", to: "X" }), denyApprover);
  assert.equal(scopedApprover({ scope: "/p", via: "smtp", to: "Y" }), denyApprover);
});

test("scopedApprover: telegram/smtp scopes hand the builder the env var NAME, not a value", () => {
  let seenTelegram = "";
  let seenSmtp = "";
  const builders: ScopedApproverBuilders = {
    telegramFor: (name) => { seenTelegram = name; return fake(true, "telegram"); },
    smtpFor: (name) => { seenSmtp = name; return fake(true, "smtp"); },
  };
  const t = scopedApprover({ scope: "/p", via: "telegram", to: "OPENGATE_TG_CHAT_WORK" }, builders);
  const s = scopedApprover({ scope: "/p", via: "smtp", to: "OPENGATE_SMTP_TO_OPS" }, builders);
  assert.equal(seenTelegram, "OPENGATE_TG_CHAT_WORK");
  assert.equal(seenSmtp, "OPENGATE_SMTP_TO_OPS");
  assert.equal(t.available(), true);
  assert.equal(s.available(), true);
});

test("lazyApprover builds its approver on first use, once — its secrets can cost a keychain process, and most calls never ask", async () => {
  let built = 0;
  const a = lazyApprover(() => { built++; return { available: () => true, ask: async () => ({ approved: true, via: "telegram", detail: "yes" }) }; });
  assert.equal(built, 0);
  assert.equal(a.available(), true);
  assert.deepEqual(await a.ask({ toolName: "Bash", summary: "rm x", reason: "r" }), { approved: true, via: "telegram", detail: "yes" });
  assert.equal(built, 1);
});
