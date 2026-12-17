import {createCipheriv, createDecipheriv, randomBytes} from "node:crypto";

interface OwnerVaultScope {appId: string; installationId: string; repoId: string}
export type OwnerVaultContext = OwnerVaultScope & (
  {purpose: "pending-login"; stateDigest: string}
  | {purpose: "owner-session"; sessionDigest: string; userId: string}
);
export interface OwnerVaultKeyring {activeKeyId: string; keys: ReadonlyMap<string, Uint8Array>}

export class OwnerVaultError extends Error {
  constructor() {super("Owner credential vault operation failed."); this.name = "OwnerVaultError";}
}

const algorithm = "aes-256-gcm", version = 1, maxPlaintext = 8 * 1024, maxEnvelope = 12 * 1024;
const keyIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const idPattern = /^[1-9][0-9]{0,19}$/, digestPattern = /^[a-f0-9]{64}$/;
const fail = (): never => {throw new OwnerVaultError();};

function record(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return fail();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const names = Reflect.ownKeys(descriptors);
  if (names.length !== keys.length || names.some(name => typeof name !== "string" || !keys.includes(name))) return fail();
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const descriptor = descriptors[key];
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return fail();
    result[key] = descriptor.value;
  }
  return result;
}

function associatedData(context: OwnerVaultContext, keyId: string): Buffer {
  const purpose = Object.getOwnPropertyDescriptor(context, "purpose")?.value;
  if (purpose !== "pending-login" && purpose !== "owner-session") return fail();
  const value = record(context, ["purpose", "appId", "installationId", "repoId",
    ...(purpose === "pending-login" ? ["stateDigest"] : ["sessionDigest", "userId"])]);
  const scope = [value.appId, value.installationId, value.repoId];
  if (scope.some(id => typeof id !== "string" || !idPattern.test(id))) return fail();
  const digest = purpose === "pending-login" ? value.stateDigest : value.sessionDigest;
  if (typeof digest !== "string" || !digestPattern.test(digest)
    || purpose === "owner-session" && (typeof value.userId !== "string" || !idPattern.test(value.userId))) return fail();
  return Buffer.from(JSON.stringify(["perry-owner-vault", version, algorithm, keyId, purpose, ...scope, digest,
    purpose === "owner-session" ? value.userId : null]), "utf8");
}

function decode(value: unknown, minBytes: number, maxBytes: number): Buffer {
  if (typeof value !== "string" || value.length > Math.ceil(maxBytes * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(value)) return fail();
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length < minBytes || bytes.length > maxBytes || bytes.toString("base64url") !== value) return fail();
  return bytes;
}

/** Trusted runtime code supplies keys. This module does not load configuration
 * or authorize a login; callers validate payload schemas and session lifetime. */
export class OwnerVault {
  #activeKeyId!: string;
  #keys = new Map<string, Buffer>();

  constructor(keyring: OwnerVaultKeyring) {
    try {
      const {activeKeyId, keys} = keyring;
      if (typeof activeKeyId !== "string" || !keyIdPattern.test(activeKeyId) || !(keys instanceof Map)
        || keys.size < 1 || keys.size > 8) return fail();
      for (const [keyId, key] of keys) {
        if (typeof keyId !== "string" || !keyIdPattern.test(keyId) || !(key instanceof Uint8Array) || key.byteLength !== 32) return fail();
        this.#keys.set(keyId, Buffer.from(key));
      }
      if (!this.#keys.has(activeKeyId)) return fail();
      this.#activeKeyId = activeKeyId;
    } catch {throw new OwnerVaultError();}
  }

  seal(plaintext: Uint8Array, context: OwnerVaultContext): string {
    try {
      if (!(plaintext instanceof Uint8Array) || plaintext.byteLength < 1 || plaintext.byteLength > maxPlaintext) return fail();
      const keyId = this.#activeKeyId, aad = associatedData(context, keyId), nonce = randomBytes(12);
      const cipher = createCipheriv(algorithm, this.#keys.get(keyId)!, nonce, {authTagLength: 16});
      cipher.setAAD(aad);
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      return JSON.stringify({version, algorithm, keyId, nonce: nonce.toString("base64url"),
        tag: cipher.getAuthTag().toString("base64url"), ciphertext: ciphertext.toString("base64url")});
    } catch {throw new OwnerVaultError();}
  }

  open(envelope: string, context: OwnerVaultContext): Buffer {
    try {
      if (typeof envelope !== "string" || envelope.length > maxEnvelope || Buffer.byteLength(envelope, "utf8") > maxEnvelope) return fail();
      const value = record(JSON.parse(envelope), ["version", "algorithm", "keyId", "nonce", "tag", "ciphertext"]);
      if (value.version !== version || value.algorithm !== algorithm || typeof value.keyId !== "string"
        || !keyIdPattern.test(value.keyId)) return fail();
      const canonical = JSON.stringify({version, algorithm, keyId: value.keyId, nonce: value.nonce, tag: value.tag, ciphertext: value.ciphertext});
      if (envelope !== canonical) return fail();
      const key = this.#keys.get(value.keyId);
      if (!key) return fail();
      const nonce = decode(value.nonce, 12, 12), tag = decode(value.tag, 16, 16), ciphertext = decode(value.ciphertext, 1, maxPlaintext);
      const decipher = createDecipheriv(algorithm, key, nonce, {authTagLength: 16});
      decipher.setAAD(associatedData(context, value.keyId));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {throw new OwnerVaultError();}
  }
}
