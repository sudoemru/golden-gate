/**
 * Is a Telegram chat loop (telegram-chat.ts) listening right now?
 *
 * Kept apart from the chat module so the gate process — which asks this on a
 * Telegram approval — never loads the digest, recall and search code the chat
 * needs. The loop stamps the file on every long-poll pass; a stale stamp or a
 * dead pid means nobody is listening and the approver polls for itself.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { opengateHome } from "./ledger.ts";

/** Longer than one long-poll pass (25 s), so a live loop never looks absent. */
export const INBOX_PRESENCE_MS = 60_000;

const presencePath = (home = opengateHome()) => join(home, "telegram-inbox.json");

export function markInbox(home?: string, now = Date.now()): void {
  try {
    const path = presencePath(home);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify({ pid: process.pid, seenAt: now }), { mode: 0o600 });
  } catch { /* without presence the approver simply polls for itself */ }
}

export function inboxLive(home?: string, now = Date.now()): boolean {
  try {
    const p = JSON.parse(readFileSync(presencePath(home), "utf8")) as { pid?: number; seenAt?: number };
    if (typeof p.seenAt !== "number" || now - p.seenAt > INBOX_PRESENCE_MS) return false;
    if (typeof p.pid === "number") process.kill(p.pid, 0);
    return true;
  } catch {
    return false;
  }
}
