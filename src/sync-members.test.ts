import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import test from "node:test";
import { SyncApplyError } from "./sync-ops.ts";
import { BASE_KEY_ID, keyCheck, rotatedKeyId, wrapSyncKey } from "./sync-keys.ts";
import { evaluateMembership, validateMembershipBody, type MembershipOp, type MembershipState, type StoredOp } from "./sync-members.ts";

// Devices by fp8; full fingerprints derived from them for removals.
const FP = (fp8: string): string => `${fp8.slice(0, 4)}:${fp8.slice(4, 8)}:${"0000:".repeat(5)}0000`;
const X = (): string => generateKeyPairSync("x25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
const A = "aaaaaaaa", B = "bbbbbbbb", C = "cccccccc", D = "dddddddd", T = "eeeeeeee";

function rotate(author: string, seq: number, epoch: number, removed: Array<[string, number]>, to: string[]): StoredOp {
  const key = randomBytes(32);
  const id = rotatedKeyId(epoch, author, seq);
  const wraps = to.map((device) => wrapSyncKey(key, id, author, device, X()));
  return { author, seq, index: 0, op: { type: "KeyRotated", epoch, check: keyCheck(key, id), removed: removed.map(([fp8, upTo]) => ({ fingerprint: FP(fp8), name: `dev-${fp8.slice(0, 1)}`, upTo })), wraps } };
}
const announce = (author: string, seq: number, holds: string[] = []): StoredOp => ({ author, seq, index: 0, op: { type: "DeviceKeyAnnounced", x25519: X(), holds } });
const share = (author: string, seq: number, key: string, to: string): StoredOp => ({ author, seq, index: 0, op: { type: "KeyShared", key, wrap: wrapSyncKey(randomBytes(32), key, author, to, X()) } });
const state = (ops: StoredOp[]): MembershipState => ({ v: 1, ops, scanned: {} });
const revokedOf = (ops: StoredOp[]) => Object.fromEntries([...evaluateMembership(state(ops)).revoked].map(([fp, r]) => [fp, r.cutoff]));

test("one removal: the device is revoked up to the remover's view, the base key is compromised, the new key is safe", () => {
  const ev = evaluateMembership(state([rotate(A, 5, 2, [[C, 7]], [A, B])]));
  assert.deepEqual([...ev.revoked.keys()], [C]);
  assert.equal(ev.revoked.get(C)!.cutoff, 7);
  assert.equal(ev.keys.get(BASE_KEY_ID)!.compromised, true);
  assert.deepEqual(ev.safe.map((k) => k.id), [rotatedKeyId(2, A, 5)]);
  assert.equal(ev.maxEpoch, 2);
});

test("the same device removed on two devices at once: one revocation, the later cutoff, both keys safe, one deterministic winner", () => {
  const ev = evaluateMembership(state([rotate(B, 9, 2, [[C, 6]], [A, B]), rotate(A, 5, 2, [[C, 4]], [A, B])]));
  assert.equal(ev.revoked.get(C)!.cutoff, 6, "cutoffs only grow: what any remover had applied is kept everywhere");
  assert.deepEqual(ev.revoked.get(C)!.by.sort(), [A, B]);
  assert.deepEqual(ev.safe.map((k) => k.id), [rotatedKeyId(2, A, 5), rotatedKeyId(2, B, 9)], "same epoch: the smaller (author, seq) wins");
});

test("two different devices removed at once: each new key reached the other's removed device, so no key is safe (a follow-up rotation is due)", () => {
  const ev = evaluateMembership(state([rotate(A, 5, 2, [[C, 3]], [A, B, D]), rotate(B, 8, 2, [[D, 2]], [A, B, C])]));
  assert.deepEqual([...ev.revoked.keys()].sort(), [C, D]);
  assert.deepEqual(ev.safe, []);
  const settled = evaluateMembership(state([rotate(A, 5, 2, [[C, 3]], [A, B, D]), rotate(B, 8, 2, [[D, 2]], [A, B, C]), rotate(A, 6, 3, [], [A, B]), rotate(B, 9, 3, [], [A, B])]));
  assert.deepEqual(settled.safe.map((k) => k.id), [rotatedKeyId(3, A, 6), rotatedKeyId(3, B, 9)], "concurrent follow-ups to the same members are both safe");
});

test("two devices removing each other at once both leave, in any order", () => {
  const ops = [rotate(A, 8, 2, [[T, 5]], [A, B]), rotate(T, 6, 2, [[A, 7]], [T, B])];
  assert.deepEqual(revokedOf(ops), { [A]: 7, [T]: 5 });
  assert.deepEqual(revokedOf([...ops].reverse()), { [A]: 7, [T]: 5 });
  assert.deepEqual(evaluateMembership(state(ops)).safe, []);
});

test("a removed device's later removals: a bystander is never removed by it, a sole remover is (both leave), it never comes back", () => {
  const removal = rotate(A, 8, 2, [[T, 5]], [A, B]);
  assert.deepEqual(revokedOf([removal, rotate(T, 9, 2, [[B, 40]], [T])]), { [T]: 5 }, "T, removed at 5, cannot remove B at seq 9");
  assert.deepEqual(revokedOf([removal, rotate(T, 9, 2, [[A, 7]], [T])]), { [A]: 7, [T]: 5 }, "against its only remover it counts — indistinguishable from a concurrent removal");
  const second = rotate(B, 20, 3, [[T, 5]], [A, B]);
  assert.deepEqual(revokedOf([removal, second, rotate(T, 9, 2, [[A, 7]], [T])]), { [T]: 5 }, "removed on two devices: it reaches neither");
  assert.deepEqual(revokedOf([removal, second, rotate(T, 9, 2, [[A, 7], [B, 19]], [T])]), { [T]: 5 });
});

test("a removed device's claims past its cutoff are ignored: it cannot mark keys held and force rotations", () => {
  const removal = rotate(A, 8, 2, [[T, 5]], [A, B]);
  const key = rotatedKeyId(2, A, 8);
  const ev = evaluateMembership(state([removal, share(T, 9, key, T), announce(T, 10, [key])]));
  assert.deepEqual(ev.safe.map((k) => k.id), [key]);
  assert.equal(ev.announced.has(T), false);
  const honest = evaluateMembership(state([removal, share(B, 9, key, T)]));
  assert.deepEqual(honest.safe, [], "an honest share to a removed device does compromise the key");
  const inflated = evaluateMembership(state([removal, rotate(T, 9, 999_999_999, [], [T])]));
  assert.equal(inflated.maxEpoch, 2, "its rotations past the cutoff never number the next epoch");
  assert.equal(inflated.keys.has(rotatedKeyId(999_999_999, T, 9)), true, "but their keys stay readable");
});

test("a removal cycle of three that never settles falls back to all of them leaving", () => {
  // Each removal is past its author's cutoff and none targets its own remover.
  const ops = [rotate(A, 10, 2, [[B, 1]], [A]), rotate(B, 10, 2, [[C, 1]], [B]), rotate(C, 10, 2, [[A, 1]], [C])];
  assert.deepEqual(Object.keys(revokedOf(ops)).sort(), [A, B, C]);
});

test("convergence: the evaluation is a function of the op set, not of arrival order", () => {
  const ops = [
    rotate(A, 5, 2, [[C, 3]], [A, B, D]), rotate(B, 8, 2, [[D, 2]], [A, B, C]), announce(A, 1), announce(B, 2, [rotatedKeyId(2, A, 5)]),
    announce(D, 1), rotate(A, 6, 3, [], [A, B]), rotate(B, 9, 3, [], [A, B]), share(A, 7, rotatedKeyId(2, B, 8), B), rotate(D, 4, 2, [[A, 2]], [D]),
  ];
  const canonical = (s: MembershipState) => {
    const ev = evaluateMembership(s);
    return JSON.stringify({
      revoked: [...ev.revoked].map(([fp, r]) => [fp, r.cutoff, [...r.by].sort()]).sort(),
      safe: ev.safe.map((k) => k.id),
      keys: [...ev.keys.values()].map((k) => [k.id, [...k.holders].sort(), k.compromised]).sort(),
      announced: [...ev.announced.keys()].sort(),
    });
  };
  const expected = canonical(state(ops));
  for (let i = 0; i < 200; i++) {
    const shuffled = [...ops].sort(() => Math.random() - 0.5);
    assert.equal(canonical(state(shuffled)), expected);
  }
});

test("a keys record carries membership ops only, and a device cannot remove itself", () => {
  const good: MembershipOp = { type: "DeviceKeyAnnounced", x25519: X(), holds: [] };
  assert.equal(validateMembershipBody({ ops: [good], events: [] }, A).length, 1);
  const refused = (body: unknown, author = A) => assert.throws(() => validateMembershipBody(body, author), (err: unknown) => err instanceof SyncApplyError && err.kind === "refused");
  refused({ ops: [good], events: [{}] });
  refused({ ops: [], events: [] });
  refused({ ops: [{ type: "FactAdded" }], events: [] });
  refused({ ops: [rotate(A, 1, 2, [[A, 0]], [A]).op], events: [] }, A);
  refused({ ops: [rotate(A, 1, 2, [], [A]).op, rotate(A, 1, 3, [], [A]).op], events: [] });
  refused({ ops: [{ ...rotate(A, 1, 2, [], [A]).op, epoch: 1 }], events: [] });
  refused({ ops: [{ ...rotate(A, 1, 2, [], [A]).op, check: "nope" }], events: [] });
  refused({ ops: [{ ...rotate(A, 1, 2, [], [A, A]).op }], events: [] });
  refused({ ops: [{ type: "KeyShared", key: BASE_KEY_ID, wrap: share(A, 1, rotatedKeyId(2, A, 1), B).op.type === "KeyShared" ? (share(A, 1, rotatedKeyId(2, A, 1), B).op as { wrap: unknown }).wrap : null }], events: [] });
  refused({ ops: [{ type: "DeviceKeyAnnounced", x25519: generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64"), holds: [] }], events: [] });
  refused({ ops: [{ ...rotate(A, 1, 2, [[C, 0]], [A]).op, removed: [{ fingerprint: FP(C), name: "\u001b[2Jfake", upTo: 0 }] }], events: [] });
});
