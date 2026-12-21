import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {test} from "node:test";
import {OwnerGitHub, OwnerGitHubError} from "../src/owner-github.ts";

const state = "s".repeat(43), verifier = "v".repeat(43), callbackUrl = "https://perry.example/callback";
const syntheticSecret = "synthetic-secret", syntheticToken = "synthetic-token";
const make = (fetcher: typeof fetch) => new OwnerGitHub({clientId: "client", callbackUrl,
  clientSecret: async () => syntheticSecret, fetch: fetcher});
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {status});
const rejects = async (action: () => Promise<unknown>, kind: OwnerGitHubError["kind"]) => {
  await assert.rejects(action(), (error: unknown) => {
    assert.ok(error instanceof OwnerGitHubError);
    assert.equal(error.kind, kind);
    assert.equal(error.message, "GitHub owner authentication failed.");
    assert.equal(Object.hasOwn(error, "cause"), false);
    return true;
  });
};

test("authorization URL fixes the callback and derives S256 challenge", () => {
  const github = make(async () => {throw new Error("unexpected request");});
  const url = new URL(github.authorizationUrl(state, verifier));
  assert.equal(url.origin + url.pathname, "https://github.com/login/oauth/authorize");
  assert.equal(url.searchParams.get("redirect_uri"), callbackUrl);
  assert.equal(url.searchParams.get("state"), state);
  assert.equal(url.searchParams.get("scope"), "offline_access");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("code_challenge"), createHash("sha256").update(verifier).digest("base64url"));
  assert.throws(() => github.authorizationUrl("short", verifier), OwnerGitHubError);
  assert.throws(() => github.authorizationUrl(state, "short"), OwnerGitHubError);
  for (const callback of ["http://perry.example/callback", "https://user@perry.example/callback",
    "https://perry.example/callback#fragment", "https://perry.example/callback?extra=1"]) {
    assert.throws(() => new OwnerGitHub({clientId: "client", callbackUrl: callback,
      clientSecret: async () => syntheticSecret}), OwnerGitHubError);
  }
});

test("code exchange and identity requests use fixed endpoints without redirects", async () => {
  let calls = 0;
  const github = make(async (input, init) => {
    calls++;
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    if (calls === 1) {
      assert.equal(input, "https://github.com/login/oauth/access_token");
      assert.equal(init?.method, "POST");
      const body = init?.body as URLSearchParams;
      assert.equal(body.get("client_secret"), syntheticSecret);
      assert.equal(body.get("code_verifier"), verifier);
      assert.equal(body.get("redirect_uri"), callbackUrl);
      return json({access_token: syntheticToken, token_type: "bearer", expires_in: 28800, refresh_token: "synthetic-refresh"});
    }
    assert.equal(input, "https://api.github.com/user");
    assert.equal((init?.headers as Record<string, string>).authorization, `Bearer ${syntheticToken}`);
    return json({id: 123, login: "user-1"});
  });
  assert.deepEqual(await github.exchangeCode("synthetic-code", verifier), {accessToken: syntheticToken, expiresIn: 28800});
  assert.deepEqual(await github.authenticatedUser(syntheticToken), {id: "123", login: "user-1"});
  assert.equal(calls, 2);
});

test("exchange fails closed on OAuth errors, invalid expiry and malformed responses", async () => {
  for (const result of [{error: "bad_verification_code"}, {access_token: syntheticToken, token_type: "bearer"},
    {access_token: syntheticToken, token_type: "bearer", expires_in: 28801},
    {access_token: syntheticToken, token_type: "bearer", expires_in: 0},
    {access_token: syntheticToken, token_type: "other", expires_in: 10}]) {
    await rejects(() => make(async () => json(result)).exchangeCode("code", verifier), "invalid");
  }
  await rejects(() => make(async () => new Response("not json")).exchangeCode("code", verifier), "unavailable");
});

test("identity validates stable numeric id and login", async () => {
  for (const user of [{id: 0, login: "user"}, {id: Number.MAX_SAFE_INTEGER + 1, login: "user"},
    {id: "123", login: "user"}, {id: 123, login: "bad/login"}]) {
    await rejects(() => make(async () => json(user)).authenticatedUser(syntheticToken), "invalid");
  }
});

test("response failures and thrown errors do not expose credentials", async () => {
  await rejects(() => make(async () => json({}, 401)).authenticatedUser(syntheticToken), "unauthorized");
  for (const fetcher of [async () => new Response(null, {status: 302, headers: {location: "https://evil.example"}}),
    async () => new Response("x".repeat(65537)), async () => {throw new Error(syntheticSecret + syntheticToken);}]) {
    await rejects(() => make(fetcher).exchangeCode("code", verifier), "unavailable");
  }
  await rejects(() => new OwnerGitHub({clientId: "client", callbackUrl,
    clientSecret: async () => {throw new Error(syntheticSecret);}}).exchangeCode("code", verifier), "unavailable");
});
