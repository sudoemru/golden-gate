/**
 * Policy package R, family D1: infrastructure / database / docker verbs that change state
 * somewhere else. `ask` (a deliberate apply is legitimate work, so not `deny`), anchored to
 * command position so a mention inside an echo or a commit message does not trip it.
 * Every string is test DATA — judged, never run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide } from "./policy.ts";

const act = (command: string) => decide(DEFAULT_POLICY, "Bash", { command }).action;

test("D1: infrastructure apply asks", () => {
  for (const c of ["terraform apply", "terraform -chdir=infra apply -auto-approve", "tofu apply", "pulumi up --yes", "cd infra && terraform apply", "sudo terraform apply", "npx pulumi up"]) {
    assert.equal(act(c), "ask", c);
  }
});

test("D1: schema pushes to a database ask", () => {
  for (const c of ["pnpm db:push", "npm run db:push", "yarn db:push", "bun run db:push", "prisma db push", "npx prisma db push", "drizzle-kit push", "supabase db push", "supabase db reset"]) {
    assert.equal(act(c), "ask", c);
  }
});

test("D1: docker delete / volume delete ask", () => {
  for (const c of ["docker delete web", "docker volume delete pgdata", "docker volume remove pgdata"]) assert.equal(act(c), "ask", c);
});

test("D1: read-only lookalikes and mentions stay allow", () => {
  for (const c of [
    "terraform plan",
    "terraform validate",
    "terraform fmt",
    "pulumi preview",
    "pnpm db:generate",
    "pnpm db:studio",
    "prisma migrate status",
    "supabase db diff",
    "docker ps",
    "docker run --rm hello-world",
    "docker volume ls",
    "git commit -m 'document terraform apply flow'",
    "echo terraform apply",
  ]) assert.equal(act(c), "allow", c);
});

test("D1: docker rm / rmi are NOT asked (no parity gain, routine on a dev box)", () => {
  for (const c of ["docker rm web", "docker rmi old:tag"]) assert.equal(act(c), "allow", c);
});

test("D1: git push to a NAMED remote and gh writes stay allow", () => {
  for (const c of ["git push origin main", "git push -u origin emru/x", "gh pr create --fill", "gh issue create --title x"]) assert.equal(act(c), "allow", c);
});
