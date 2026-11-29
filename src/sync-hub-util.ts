import { MAX_BLOB_BYTES } from "./sync-hub.ts";

/** Reads a response body but never buffers more than `max` bytes: a hostile store must not make us hold arbitrary bytes. */
export async function readCapped(res: Response, max: number = MAX_BLOB_BYTES): Promise<Buffer | null> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) { await res.body?.cancel().catch(() => undefined); return null; }
  if (!res.body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) { await reader.cancel().catch(() => undefined); return null; }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

export function xmlUnescape(text: string): string {
  return text.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-fA-F]+);/g, (_m, e: string) => {
    if (e === "lt") return "<";
    if (e === "gt") return ">";
    if (e === "quot") return '"';
    if (e === "apos") return "'";
    if (e === "amp") return "&";
    const code = e.startsWith("#x") ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isSafeInteger(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : "";
  });
}

export const RECORD_FILE = /^(\d+)\.ogr$/;
export const FP8 = /^[a-f0-9]{8}$/;

export function seqOf(file: string): number | null {
  const m = RECORD_FILE.exec(file);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** `ssh`-style hubs call this on a failed request: the message carries the verb and status, never headers, bodies or URLs with userinfo. */
export const TIMEOUT_MS = 30_000;
