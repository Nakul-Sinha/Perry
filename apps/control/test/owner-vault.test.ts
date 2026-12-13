import assert from "node:assert/strict";
import {test} from "node:test";
import {OwnerVault, OwnerVaultError, type OwnerVaultContext, type OwnerVaultKeyring} from "../src/owner-vault.ts";

const scope = {appId: "11", installationId: "22", repoId: "33"};
const pending: OwnerVaultContext = {...scope, purpose: "pending-login", stateDigest: "a".repeat(64)};
const session: OwnerVaultContext = {...scope, purpose: "owner-session", sessionDigest: "a".repeat(64), userId: "44"};
const payload = Buffer.from("synthetic-owner-access-value");
const makeVault = () => new OwnerVault({activeKeyId: "active-1", keys: new Map([["active-1", Buffer.alloc(32, 1)]])});
function rejected(run: () => unknown) {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof OwnerVaultError);
    assert.equal(error.message, "Owner credential vault operation failed.");
    assert.equal(error.name, "OwnerVaultError");
    assert.equal(Object.hasOwn(error, "cause"), false);
    assert.deepEqual(Object.keys(error), ["name"]);
    return true;
  });
}
const change = (envelope: string, fields: Record<string, unknown>) => JSON.stringify({...JSON.parse(envelope), ...fields});
function flip(encoded: string) {
  const bytes = Buffer.from(encoded, "base64url");
  bytes[0] = bytes[0]! ^ 1;
  return bytes.toString("base64url");
}

test("owner vault round-trips pending login and owner session bytes", () => {
  const vault = makeVault();
  for (const context of [pending, session]) {
    const plaintext = Buffer.from([0, 255, 128, 1, 10, 34]);
    const sealed = vault.seal(plaintext, context), fields = JSON.parse(sealed);
    assert.deepEqual(vault.open(sealed, context), plaintext);
    assert.deepEqual(Object.keys(fields), ["version", "algorithm", "keyId", "nonce", "tag", "ciphertext"]);
    assert.equal(fields.version, 1); assert.equal(fields.algorithm, "aes-256-gcm"); assert.equal(fields.keyId, "active-1");
    assert.equal(Buffer.from(fields.nonce, "base64url").length, 12);
    assert.equal(Buffer.from(fields.tag, "base64url").length, 16);
    assert.equal(sealed.includes(plaintext.toString("base64url")), false);
  }
});

test("owner vault seals repeated plaintext with independent random nonces", () => {
  const vault = makeVault(), nonces = new Set<string>(), ciphertexts = new Set<string>();
  for (let index = 0; index < 32; index++) {
    const sealed = vault.seal(payload, session), fields = JSON.parse(sealed);
    nonces.add(fields.nonce); ciphertexts.add(fields.ciphertext);
    assert.deepEqual(vault.open(sealed, session), payload);
  }
  assert.equal(nonces.size, 32); assert.equal(ciphertexts.size, 32);
});

test("owner vault rejects nonce, tag and ciphertext tampering without returning plaintext", () => {
  const vault = makeVault(), sealed = vault.seal(payload, session), fields = JSON.parse(sealed);
  for (const key of ["nonce", "tag", "ciphertext"]) rejected(() => vault.open(change(sealed, {[key]: flip(fields[key])}), session));
});

test("owner vault binds App, installation, repository, purpose, user and record identity", () => {
  const vault = makeVault(), sealed = vault.seal(payload, session);
  const mismatches: OwnerVaultContext[] = [
    {...session, appId: "12"}, {...session, installationId: "23"}, {...session, repoId: "34"},
    {...session, userId: "45"}, {...session, sessionDigest: "b".repeat(64)}, pending,
  ];
  for (const context of mismatches) rejected(() => vault.open(sealed, context));
  const pendingSealed = vault.seal(payload, pending);
  rejected(() => vault.open(pendingSealed, session));
  rejected(() => vault.open(pendingSealed, {...pending, stateDigest: "b".repeat(64)}));
  assert.deepEqual(vault.open(sealed, session), payload);
});

test("owner vault rejects wrong and unknown keys and binds the key identifier", () => {
  const vault = makeVault(), sealed = vault.seal(payload, session);
  const wrong = new OwnerVault({activeKeyId: "active-1", keys: new Map([["active-1", Buffer.alloc(32, 2)]])});
  rejected(() => wrong.open(sealed, session));
  rejected(() => vault.open(change(sealed, {keyId: "unknown"}), session));
  const aliased = new OwnerVault({activeKeyId: "active-1", keys: new Map([
    ["active-1", Buffer.alloc(32, 1)], ["same-key", Buffer.alloc(32, 1)],
  ])});
  rejected(() => aliased.open(change(sealed, {keyId: "same-key"}), session));
});

test("owner vault rotation reads explicit old keys, writes active and honors retirement", () => {
  const oldKey = Buffer.alloc(32, 3), newKey = Buffer.alloc(32, 4);
  const old = new OwnerVault({activeKeyId: "old", keys: new Map([["old", oldKey]])});
  const before = old.seal(payload, session);
  const rotated = new OwnerVault({activeKeyId: "new", keys: new Map([["old", oldKey], ["new", newKey]])});
  assert.deepEqual(rotated.open(before, session), payload);
  const after = rotated.seal(payload, session);
  assert.equal(JSON.parse(after).keyId, "new");
  rejected(() => old.open(after, session));
  const retired = new OwnerVault({activeKeyId: "new", keys: new Map([["new", newKey]])});
  rejected(() => retired.open(before, session));
  assert.deepEqual(retired.open(after, session), payload);
});

test("owner vault copies caller key bytes, keyring entries and active selection", () => {
  const key = new Uint8Array(32).fill(5), keys = new Map([["original", key]]), ring = {activeKeyId: "original", keys};
  const vault = new OwnerVault(ring), sealed = vault.seal(payload, session);
  key.fill(6); keys.clear(); keys.set("replacement", new Uint8Array(32).fill(7)); ring.activeKeyId = "replacement";
  assert.deepEqual(vault.open(sealed, session), payload);
  const after = vault.seal(payload, session);
  assert.equal(JSON.parse(after).keyId, "original");
  const original = new OwnerVault({activeKeyId: "original", keys: new Map([["original", Buffer.alloc(32, 5)]])});
  assert.deepEqual(original.open(after, session), payload);
  assert.equal(JSON.stringify(vault), "{}");
});

test("owner vault enforces plaintext byte bounds and preserves the accepted boundary", () => {
  const vault = makeVault();
  for (const plaintext of [new Uint8Array(0), new Uint8Array(8193), "synthetic" as unknown as Uint8Array]) {
    rejected(() => vault.seal(plaintext, session));
  }
  for (const length of [1, 8192]) {
    const plaintext = Buffer.alloc(length, 255), sealed = vault.seal(plaintext, session);
    assert.ok(sealed.length < 12 * 1024);
    assert.deepEqual(vault.open(sealed, session), plaintext);
  }
});

test("owner vault rejects malformed, noncanonical and oversized envelopes", () => {
  const vault = makeVault(), sealed = vault.seal(payload, session), fields = JSON.parse(sealed);
  const malformed = [
    "", "{", "null", "[]", "{}", " ".repeat(12 * 1024 + 1), "\u20ac".repeat(5000), " " + sealed,
    JSON.stringify({...fields, extra: "synthetic-rejected-value"}), sealed.replace('"version":1', '"version":1,"version":1'),
    change(sealed, {version: 2}), change(sealed, {algorithm: "aes-256-cbc"}), change(sealed, {keyId: ""}),
    change(sealed, {nonce: "A".repeat(15)}), change(sealed, {nonce: "A".repeat(17)}),
    change(sealed, {tag: "B".repeat(22)}), change(sealed, {tag: "A".repeat(21)}),
    change(sealed, {tag: fields.tag + "="}), change(sealed, {nonce: fields.nonce.replace(/^./, "+")}),
    change(sealed, {ciphertext: ""}), change(sealed, {ciphertext: "A".repeat(10924)}),
    change(sealed, {ciphertext: null}), change(sealed, {nonce: [fields.nonce]}),
    sealed.replace('"keyId":"active-1"', '"keyId":"\\u0061ctive-1"'),
    JSON.stringify({ciphertext: fields.ciphertext, ...fields}),
  ];
  for (const envelope of malformed) rejected(() => vault.open(envelope, session));
});

test("owner vault rejects invalid context fields and unexpected identity data", () => {
  const vault = makeVault(), sealed = vault.seal(payload, session);
  for (const context of [
    {...session, appId: "01"}, {...session, repoId: "0"}, {...session, userId: "4".repeat(21)},
    {...session, sessionDigest: "A".repeat(64)}, {...session, sessionDigest: "a".repeat(63)},
    {...session, stateDigest: "a".repeat(64)}, {...pending, userId: "44"}, {...session, purpose: "other"},
    null, [], Object.create(session),
    Object.defineProperty({...session}, "userId", {get() {throw new Error("synthetic-rejected-context");}}),
  ]) {
    rejected(() => vault.seal(payload, context as OwnerVaultContext));
    rejected(() => vault.open(sealed, context as OwnerVaultContext));
  }
});

test("owner vault keyrings require bounded explicit 32-byte keys and an active member", () => {
  for (const keyring of [
    {activeKeyId: "missing", keys: new Map()},
    {activeKeyId: "missing", keys: new Map([["present", Buffer.alloc(32)]])},
    {activeKeyId: "bad id", keys: new Map([["bad id", Buffer.alloc(32)]])},
    {activeKeyId: "active", keys: new Map([["active", Buffer.alloc(32)], ["bad id", Buffer.alloc(32)]])},
    {activeKeyId: "k".repeat(65), keys: new Map([["k".repeat(65), Buffer.alloc(32)]])},
    ...[0, 31, 33].map(length => ({activeKeyId: "active", keys: new Map([["active", Buffer.alloc(length)]])})),
    {activeKeyId: "active", keys: new Map([["active", "synthetic-key-text"]])},
    {activeKeyId: "key0", keys: new Map(Array.from({length: 9}, (_, index) => ["key" + index, Buffer.alloc(32)]))},
    null,
  ]) rejected(() => new OwnerVault(keyring as OwnerVaultKeyring));
  const maxKeys = new OwnerVault({activeKeyId: "key7", keys: new Map(Array.from({length: 8}, (_, index) => ["key" + index, Buffer.alloc(32, index)]))});
  assert.deepEqual(maxKeys.open(maxKeys.seal(payload, session), session), payload);
});

test("owner vault errors omit rejected input, plaintext and underlying failure details", () => {
  const vault = makeVault(), marker = "synthetic-rejected-private-value";
  const cases = [
    () => vault.open(marker, session),
    () => vault.seal(Buffer.from(marker), {...session, userId: marker}),
    () => new OwnerVault({activeKeyId: marker + "!", keys: new Map([[marker, Buffer.from(marker)]])}),
    () => vault.open(vault.seal(Buffer.from(marker), session), {...session, userId: "99"}),
  ];
  for (const run of cases) {
    assert.throws(run, (error: unknown) => {
      assert.ok(error instanceof OwnerVaultError);
      assert.doesNotMatch(String(error) + error.stack + JSON.stringify(error), /synthetic-rejected-private-value|JSON|authenticate|bad decrypt|Invalid key/);
      assert.equal(Object.hasOwn(error, "cause"), false);
      return true;
    });
  }
});
