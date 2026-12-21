import assert from "node:assert/strict";
import {test} from "node:test";
import {checkOwnerAccess} from "../src/owner-access.ts";

const base = {appId: "1", installationId: "2", repoId: "3", expectedUserId: "4", designatedOwnerIds: ["4"],
  userToken: "synthetic-user-token", installationToken: "synthetic-installation-token"};
const list = (key: string, rows: unknown[]) => ({total_count: rows.length, [key]: rows});
const permissionPath = "/repos/org/repo/collaborators/person/permission";
const bodies: Record<string, unknown> = {
  "/user": {id: 4, login: "person"},
  "/user/installations": list("installations", [{id: 2, app_id: 1, suspended_at: null}]),
  "/installation/repositories": list("repositories", [{id: 3, full_name: "org/repo"}]),
  "/user/installations/2/repositories": list("repositories", [{id: 3, permissions: {pull: true}}]),
};

async function check(permission = "admin", header?: {path: string; value: string}, designatedOwnerIds = ["4"]) {
  return checkOwnerAccess({...base, designatedOwnerIds, fetch: async input => {
    const path = new URL(String(input)).pathname;
    const body = path === permissionPath ? {permission, user: {id: 4}} : bodies[path];
    return Response.json(body, {headers: header?.path === path ? {"X-GitHub-SSO": header.value} : {}});
  }});
}

test("an explicit current permission of none cannot retain earlier read access", async () => {
  assert.deepEqual(await check("none"), {access: "denied"});
});

for (const path of ["/user/installations", "/installation/repositories", "/user/installations/2/repositories", permissionPath]) {
  test("a partial authorization header cannot establish access at " + path, async () => {
    assert.deepEqual(await check("admin", {path, value: "partial-results; organizations=123"}), {access: "unavailable"});
  });
}

test("SSO authorization instructions remain unavailable and never enter output", async () => {
  const result = await check("admin", {path: "/user/installations", value: "required; url=https://example.invalid/synthetic-sso-marker"});
  assert.deepEqual(result, {access: "unavailable"});
  assert.ok(!JSON.stringify(result).includes("synthetic-sso-marker"));
});

test("clean read, write and designated admin grants keep their intended authority", async () => {
  assert.deepEqual(await check("read"), {access: "read"});
  assert.deepEqual(await check("write"), {access: "read"});
  assert.deepEqual(await check("admin"), {access: "manage"});
  assert.deepEqual(await check("admin", undefined, ["5"]), {access: "read"});
  assert.deepEqual(await check("unknown"), {access: "unavailable"});
});
