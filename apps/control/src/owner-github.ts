import {createHash} from "node:crypto";

type Fetch = typeof fetch;
export class OwnerGitHubError extends Error {
  readonly kind: "invalid" | "unauthorized" | "unavailable";
  constructor(kind: "invalid" | "unauthorized" | "unavailable") {
    super("GitHub owner authentication failed.");
    this.name = "OwnerGitHubError";
    this.kind = kind;
  }
}

const invalid = (): never => {throw new OwnerGitHubError("invalid");};
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;
const opaquePattern = /^[A-Za-z0-9_-]{43,128}$/;
const maxBody = 64 * 1024;
const timeoutMs = 10_000;

function boundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && /^[\x21-\x7e]+$/.test(value);
}

export class OwnerGitHub {
  #clientId!: string;
  #callbackUrl!: string;
  #clientSecret!: () => Promise<string>;
  #fetch!: Fetch;

  constructor(options: {clientId: string; callbackUrl: string; clientSecret: () => Promise<string>; fetch?: Fetch}) {
    try {
      if (!boundedString(options.clientId, 256) || typeof options.clientSecret !== "function") return invalid();
      const callback = new URL(options.callbackUrl);
      if (callback.protocol !== "https:" || callback.username || callback.password || callback.hash || callback.search
        || callback.href !== options.callbackUrl) return invalid();
      this.#clientId = options.clientId;
      this.#callbackUrl = options.callbackUrl;
      this.#clientSecret = options.clientSecret;
      this.#fetch = options.fetch ?? fetch;
    } catch {throw new OwnerGitHubError("invalid");}
  }

  authorizationUrl(state: string, verifier: string): string {
    if (!opaquePattern.test(state) || !verifierPattern.test(verifier)) return invalid();
    const url = new URL("https://github.com/login/oauth/authorize");
    url.search = new URLSearchParams({client_id: this.#clientId, redirect_uri: this.#callbackUrl, state,
      scope: "offline_access", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256"}).toString();
    return url.href;
  }

  async exchangeCode(code: string, verifier: string): Promise<{accessToken: string; expiresIn: number}> {
    if (!boundedString(code, 2048) || !verifierPattern.test(verifier)) return invalid();
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const operation = new AbortController();
    try {
      return await Promise.race([(async () => {
        const secret = await this.#clientSecret();
        if (expired) throw new OwnerGitHubError("unavailable");
        if (!boundedString(secret, 4096)) return invalid();
        const body = new URLSearchParams({client_id: this.#clientId, client_secret: secret, code,
          redirect_uri: this.#callbackUrl, code_verifier: verifier});
        const result = await this.#request("https://github.com/login/oauth/access_token", {
          method: "POST", headers: {accept: "application/json", "content-type": "application/x-www-form-urlencoded"}, body
        }, operation.signal);
        if (result.error !== undefined || !boundedString(result.access_token, 4096) || result.token_type !== "bearer"
          || !Number.isSafeInteger(result.expires_in) || (result.expires_in as number) < 1 || (result.expires_in as number) > 28800) return invalid();
        return {accessToken: result.access_token, expiresIn: result.expires_in as number};
      })(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => {expired = true; operation.abort(); reject(new OwnerGitHubError("unavailable"));}, timeoutMs);
      })]);
    } catch (error) {
      if (error instanceof OwnerGitHubError) throw error;
      throw new OwnerGitHubError("unavailable");
    } finally {if (timer) clearTimeout(timer); operation.abort();}
  }

  async authenticatedUser(accessToken: string): Promise<{id: string; login: string}> {
    if (!boundedString(accessToken, 4096)) return invalid();
    const result = await this.#request("https://api.github.com/user", {method: "GET", headers: {
      accept: "application/vnd.github+json", authorization: `Bearer ${accessToken}`, "x-github-api-version": "2026-03-10"
    }});
    if (!Number.isSafeInteger(result.id) || (result.id as number) < 1 || typeof result.login !== "string"
      || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(result.login)) return invalid();
    return {id: String(result.id), login: result.login};
  }

  async #request(url: string, init: RequestInit, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, {once: true});
    if (signal?.aborted) controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const request = async () => {
        const response = await this.#fetch(url, {...init, redirect: "error", signal: controller.signal});
        if (response.redirected || (response.url && response.url !== url) || response.status >= 300 && response.status < 400) {
          throw new OwnerGitHubError("unavailable");
        }
        if (response.status === 401) throw new OwnerGitHubError("unauthorized");
        if (!response.ok || !response.body) throw new OwnerGitHubError("unavailable");
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let length = 0;
        try {
          while (true) {
            const {done, value} = await reader.read();
            if (done) break;
            length += value.byteLength;
            if (length > maxBody) throw new OwnerGitHubError("unavailable");
            chunks.push(value);
          }
        } finally {reader.releaseLock();}
        const parsed: unknown = JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(Buffer.concat(chunks)));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return invalid();
        return parsed as Record<string, unknown>;
      };
      return await Promise.race([request(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => {controller.abort(); reject(new OwnerGitHubError("unavailable"));}, timeoutMs);
      })]);
    } catch (error) {
      if (error instanceof OwnerGitHubError) throw error;
      throw new OwnerGitHubError("unavailable");
    } finally {if (timer) clearTimeout(timer); signal?.removeEventListener("abort", abort); controller.abort();}
  }
}
