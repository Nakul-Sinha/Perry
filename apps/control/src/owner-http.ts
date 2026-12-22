import {createHash, randomBytes, timingSafeEqual} from "node:crypto";
import type {IncomingMessage, ServerResponse} from "node:http";
import type {PoolClient} from "pg";
import type {OwnerScope, OwnerStore} from "./owner-store.ts";
import type {OwnerGitHub} from "./owner-github.ts";
import type {OwnerAccess} from "./owner-access.ts";
import type {ReportStore} from "./report-store.ts";
import {decodeDisclosableAssessment} from "./report-disclosure.ts";

const opaque = /^[A-Za-z0-9_-]{43}$/;
const names = {pending: "__Host-PerryPending", session: "__Host-PerrySession", csrf: "__Host-PerryCsrf"};
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const random = () => randomBytes(32).toString("base64url");
const equal = (a: string, b: string) => /^[a-f0-9]{64}$/.test(a) && /^[a-f0-9]{64}$/.test(b)
  && timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
const escape = (s: string) => s.replace(/[&<>"']/g, c => ({"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"})[c]!);
const cookie = (name: string, value: string, maxAge: number) => `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
const headers = {"Cache-Control":"no-store", "Referrer-Policy":"no-referrer", "X-Content-Type-Options":"nosniff",
  "Content-Security-Policy":"default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"};

type Store = Pick<OwnerStore, "createPending" | "consumePending" | "completeLogin" | "loadSession" | "withSession" | "logout">;
type GitHub = Pick<OwnerGitHub, "authorizationUrl" | "exchangeCode" | "authenticatedUser">;
export interface OwnerHttpOptions {
  scope: OwnerScope;
  origin: string;
  callbackUrl: string;
  github: GitHub;
  store: Store;
  pairs: {
    issueWithClient(client: PoolClient, scope: OwnerScope): Promise<{code: string; expiresAt: Date}>;
    listWithClient(client: PoolClient, scope: OwnerScope): Promise<{runners: {id: string; revoked: boolean}[]; truncated: boolean}>;
    revokeWithClient(client: PoolClient, scope: OwnerScope, id: string): Promise<boolean>;
  };
  reports?: Pick<ReportStore, "getWithClient">;
  currentAccess(input: {scope: OwnerScope; userId: string; userToken: string}): Promise<OwnerAccess>;
}

function singleHeader(req: IncomingMessage, name: string): string | undefined {
  const values: string[] = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i]!.toLowerCase() === name) values.push(req.rawHeaders[i + 1]!);
  return values.length === 1 ? values[0] : undefined;
}
function cookies(req: IncomingMessage): Map<string, string> | null {
  const raw = singleHeader(req, "cookie");
  if (raw === undefined) return req.headers.cookie === undefined ? new Map() : null;
  if (raw.length > 8192) return null;
  const result = new Map<string, string>();
  for (const part of raw.split(";")) {
    const match = /^\s*([^=\s;]+)=([^;]*)\s*$/.exec(part);
    if (!match || result.has(match[1]!)) return null;
    result.set(match[1]!, match[2]!);
  }
  return result;
}
async function form(req: IncomingMessage): Promise<URLSearchParams | null> {
  if (singleHeader(req, "content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded") return null;
  if (Number(req.headers["content-length"]) > 2048) return null;
  const chunks: Buffer[] = []; let size = 0;
  for await (const part of req.iterator({destroyOnReturn:false})) {
    const chunk = Buffer.from(part); size += chunk.length;
    if (size > 2048) return null;
    chunks.push(chunk);
  }
  try {return new URLSearchParams(new TextDecoder("utf-8", {fatal:true}).decode(Buffer.concat(chunks)));} catch {return null;}
}
function credentials(value: Buffer): {accessToken: string; csrfToken: string} | null {
  try {
    if (value.length > 8192) return null;
    const data: unknown = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(value));
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const item = data as Record<string, unknown>;
    if (Object.keys(item).sort().join(",") !== "accessToken,csrfToken" || typeof item.accessToken !== "string"
      || !/^[\x21-\x7e]{1,4096}$/.test(item.accessToken) || typeof item.csrfToken !== "string" || !opaque.test(item.csrfToken)) return null;
    return {accessToken:item.accessToken, csrfToken:item.csrfToken};
  } catch {return null;}
}

export function ownerHttp(options: OwnerHttpOptions) {
  const origin = new URL(options.origin);
  if (origin.protocol !== "https:" || origin.origin !== options.origin || origin.username || origin.password
    || options.callbackUrl !== options.origin + "/owner/callback") throw new Error("Invalid owner HTTP configuration.");
  const {scope, store, github} = options;
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const reply = (status: number, body = "", extra: Record<string, string | string[]> = {}) => {
      res.writeHead(status, {...headers, "Content-Type":"text/html; charset=utf-8", ...extra}); res.end(body);
    };
    const fail = (status = 403) => reply(status, "Request unavailable.");
    const redirect = (location: string, setCookies?: string[]) => reply(303, "", {Location:location, ...(setCookies ? {"Set-Cookie":setCookies} : {})});
    const clearPending = cookie(names.pending, "", 0);
    const clearSession = [cookie(names.session, "", 0), cookie(names.csrf, "", 0)];
    try {
      if (!req.url || !req.url.startsWith("/") || req.url.startsWith("//") || req.url.length > 8192) return fail(400);
      const url = new URL(req.url, origin);
      const jar = cookies(req);
      if (!jar) return fail(400);
      if (url.pathname === "/owner/login" && req.method === "GET" && !url.search) {
        const state = random(), browser = random(), verifier = random();
        await store.createPending(scope, {stateDigest:hash(state), browserDigest:hash(browser), pkceVerifier:Buffer.from(verifier)});
        return redirect(github.authorizationUrl(state, verifier), [cookie(names.pending, browser, 600)]);
      }
      if (url.pathname === "/owner/callback" && req.method === "GET") {
        res.setHeader("Set-Cookie", [clearPending]);
        const entries = [...url.searchParams];
        const state = url.searchParams.get("state"), code = url.searchParams.get("code"), browser = jar.get(names.pending);
        if (entries.length !== 2 || url.searchParams.getAll("state").length !== 1 || url.searchParams.getAll("code").length !== 1
          || !state || !opaque.test(state) || !code || !browser || !opaque.test(browser)) return reply(400, "Request unavailable.", {"Set-Cookie":[clearPending]});
        const pending = await store.consumePending(scope, {stateDigest:hash(state), browserDigest:hash(browser)});
        if (!pending) return reply(403, "Request unavailable.", {"Set-Cookie":[clearPending]});
        const started = Date.now();
        let grant: Awaited<ReturnType<GitHub["exchangeCode"]>>;
        try {grant = await github.exchangeCode(code, pending.pkceVerifier.toString("utf8"));}
        finally {pending.pkceVerifier.fill(0);}
        const user = await github.authenticatedUser(grant.accessToken);
        const session = random(), csrf = random();
        const data = Buffer.from(JSON.stringify({accessToken:grant.accessToken, csrfToken:csrf}));
        let completed: Awaited<ReturnType<Store["completeLogin"]>>;
        try {completed = await store.completeLogin(scope, {stateDigest:hash(state), browserDigest:hash(browser), userId:user.id,
          sessionDigest:hash(session), csrfDigest:hash(csrf), credentials:data, tokenExpiresAt:new Date(started + grant.expiresIn * 1000)});}
        finally {data.fill(0);}
        if (!completed) return reply(403, "Request unavailable.", {"Set-Cookie":[clearPending]});
        return redirect("/owner/setup", [clearPending, cookie(names.session, session, 28800), cookie(names.csrf, csrf, 28800)]);
      }
      const report = /^\/owner\/reports\/([A-Za-z0-9_-]{43})$/.exec(url.pathname);
      const revoke = /^\/owner\/runners\/([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\/revoke$/i.exec(url.pathname);
      if ((!report && !revoke && !["/owner/setup", "/owner/logout", "/owner/pairing"].includes(url.pathname)) || url.search) return fail(404);
      if (url.pathname === "/owner/setup" || report ? req.method !== "GET" : req.method !== "POST") return fail(405);
      const session = jar.get(names.session), csrfCookie = jar.get(names.csrf);
      if (!session || !opaque.test(session) || !csrfCookie || !opaque.test(csrfCookie)) return fail(401);
      const loaded = await store.loadSession(scope, hash(session));
      if (!loaded) return fail(401);
      const secret = credentials(loaded.credentials); loaded.credentials.fill(0);
      if (!secret || !equal(hash(csrfCookie), loaded.csrfDigest) || !equal(hash(secret.csrfToken), loaded.csrfDigest)) return fail(403);
      if (req.method === "POST") {
        if (singleHeader(req, "origin") !== options.origin) return fail(403);
        const fields = await form(req);
        if (!fields || [...fields].length !== 1 || fields.getAll("csrf").length !== 1
          || !equal(hash(fields.get("csrf")!), loaded.csrfDigest)) return fail(403);
      }
      if (url.pathname === "/owner/logout") {
        await store.logout(scope, hash(session));
        return redirect("/owner/login", clearSession);
      }
      const access = await options.currentAccess({scope, userId:loaded.userId, userToken:secret.accessToken});
      if (access.access === "expired") {await store.logout(scope, hash(session)); return reply(401, "Session expired.", {"Set-Cookie":clearSession});}
      if (access.access === "unavailable") return fail(503);
      if (!["read", "manage"].includes(access.access) || (url.pathname === "/owner/pairing" || revoke) && access.access !== "manage") return fail(403);
      if (report) {
        if (!options.reports) return fail(404);
        const retrieved = await store.withSession(scope, loaded, client => options.reports!.getWithClient(client, scope, report[1]!));
        if (!retrieved) return fail(401);
        const assessment = retrieved.value && decodeDisclosableAssessment(retrieved.value.assessment);
        if (!assessment) return fail(404);
        return reply(200, `<h1>Stored Perry assessment</h1><p>Historical assessment. Current pull request status is not established by this page.</p><pre>${escape(JSON.stringify(assessment, null, 2))}</pre>`);
      }
      if (url.pathname === "/owner/pairing") {
        const issued = await store.withSession(scope, loaded, client => options.pairs.issueWithClient(client, scope));
        if (!issued) return fail(401);
        return reply(200, `<h1>Runner pairing</h1><p>Copy this single-use code:</p><pre>${escape(issued.value.code)}</pre>`);
      }
      if (revoke) {
        const revoked = await store.withSession(scope, loaded, client => options.pairs.revokeWithClient(client, scope, revoke[1]!));
        if (!revoked) return fail(401);
        return redirect("/owner/setup");
      }
      const fenced = await store.withSession(scope, loaded, async client => access.access === "manage"
        ? options.pairs.listWithClient(client, scope) : null);
      if (!fenced) return fail(401);
      const field = `<input type="hidden" name="csrf" value="${escape(secret.csrfToken)}">`;
      const pairing = access.access === "manage" ? `<form method="post" action="/owner/pairing">${field}<button>Issue pairing code</button></form>` : "";
      const runners = fenced.value ? `<h2>Paired runners</h2><p>Runner availability is not shown.</p><ul>${fenced.value.runners.map(runner =>
        `<li><code>${escape(runner.id)}</code> ${runner.revoked ? "Revoked" : `<form method="post" action="/owner/runners/${escape(runner.id)}/revoke">${field}<button>Revoke</button></form>`}</li>`).join("")}</ul>${fenced.value.truncated ? "<p>Only the first 100 runners are shown. Use the operator CLI for other runner IDs.</p>" : ""}` : "";
      return reply(200, `<h1>Perry setup</h1>${pairing}${runners}<form method="post" action="/owner/logout">${field}<button>Log out</button></form>`);
    } catch {return fail(503);}
  };
}
