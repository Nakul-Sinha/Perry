import assert from "node:assert/strict";
import {test} from "node:test";
import {checkOwnerAccess, type OwnerAccessRequest} from "../src/owner-access.ts";

const base = {appId: "1", installationId: "2", repoId: "3", expectedUserId: "4", designatedOwnerIds: ["4"],
  userToken: "synthetic-user-token", installationToken: "synthetic-installation-token"};
type Handler = (path: string, init: RequestInit) => Response;
const data = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status});
const list = (key: string, rows: unknown[]) => ({total_count: rows.length, [key]: rows});
function fixture(overrides: Record<string, unknown> = {}): Handler {
  const values: Record<string, unknown> = {
    "/user": {id: 4, login: "person"},
    "/user/installations": list("installations", [{id: 2, app_id: 1, suspended_at: null}]),
    "/installation/repositories": list("repositories", [{id: 3, full_name: "org/repo"}]),
    "/user/installations/2/repositories": list("repositories", [{id: 3, permissions: {pull: true}}]),
    "/repos/org/repo/collaborators/person/permission": {permission: "admin", user: {id: 4}}, ...overrides
  };
  return path => data(values[path]);
}
async function check(handler: Handler = fixture(), options: Partial<OwnerAccessRequest> = {}) {
  return checkOwnerAccess({...base, ...options, fetch: async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    const authorization = (init?.headers as Record<string, string>).authorization;
    assert.equal(authorization, `Bearer ${url.pathname.startsWith("/installation/") || url.pathname.startsWith("/repos/") ? base.installationToken : base.userToken}`);
    return handler(url.pathname, init!);
  }});
}

test("read and management require the independent current grants", async () => {
  assert.deepEqual(await check(), {access: "manage"});
  assert.deepEqual(await check(fixture(), {designatedOwnerIds: ["5"]}), {access: "read"});
  assert.deepEqual(await check(fixture({"/repos/org/repo/collaborators/person/permission": {permission: "write", user: {id: 4}}})), {access: "read"});
  for (const overrides of [
    {"/user": {id: 5, login: "person"}},
    {"/user/installations": list("installations", [])},
    {"/user/installations": list("installations", [{id: 2, app_id: 7, suspended_at: null}])},
    {"/user/installations": list("installations", [{id: 2, app_id: 1, suspended_at: "2026-01-01"}])},
    {"/installation/repositories": list("repositories", [])},
    {"/user/installations/2/repositories": list("repositories", [])},
    {"/user/installations/2/repositories": list("repositories", [{id: 3, permissions: {pull: false}}])}
  ]) assert.deepEqual(await check(fixture(overrides)), {access: "denied"});
});

test("admin lookup binds returned user id and safe repository names", async () => {
  assert.deepEqual(await check(fixture({"/repos/org/repo/collaborators/person/permission": {permission: "admin", user: {id: 9}}})), {access: "unavailable"});
  for (const full_name of ["org/../repo", "../repo", "org/repo?bad", "https://evil/repo"]) {
    assert.deepEqual(await check(fixture({"/installation/repositories": list("repositories", [{id: 3, full_name}])})), {access: "unavailable"});
  }
});

test("user token expiry differs from installation failures and ambiguous responses", async () => {
  assert.deepEqual(await check(path => path === "/user" ? data({}, 401) : fixture()(path, {})), {access: "expired"});
  assert.deepEqual(await check(path => path === "/installation/repositories" ? data({}, 401) : fixture()(path, {})), {access: "unavailable"});
  for (const status of [403, 404, 429, 500]) {
    assert.deepEqual(await check(() => data({}, status)), {access: "unavailable"});
  }
  assert.deepEqual(await check(() => new Response(null, {status: 302, headers: {location: "https://evil.example"}})), {access: "unavailable"});
  assert.deepEqual(await check(() => new Response("x".repeat(1024 * 1024 + 1))), {access: "unavailable"});
  assert.deepEqual(await check(() => {throw new Error(base.userToken + base.installationToken);}), {access: "unavailable"});
});

test("pagination uses bounded generated page URLs and fails closed on incomplete lists", async () => {
  let installationCalls = 0;
  const handler: Handler = path => {
    if (path !== "/user/installations") return fixture()(path, {});
    installationCalls++;
    if (installationCalls === 1) return data({total_count: 11, installations: Array.from({length: 10}, (_, i) => ({id: 100 + i}))});
    return data({total_count: 11, installations: [{id: 2, app_id: 1, suspended_at: null}]});
  };
  assert.deepEqual(await check(handler), {access: "manage"});
  assert.equal(installationCalls, 2);
  assert.deepEqual(await check(fixture({"/user/installations": {total_count: 2, installations: []}})), {access: "unavailable"});
  assert.deepEqual(await check(path => path === "/user/installations" ? data({total_count: 101,
    installations: Array.from({length: 10}, (_, i) => ({id: 100 + i}))}) : fixture()(path, {})), {access: "unavailable"});
});
