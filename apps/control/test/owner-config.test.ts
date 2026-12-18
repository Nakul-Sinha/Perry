import assert from "node:assert/strict";
import {test} from "node:test";
import {ownerConfig} from "../src/owner-config.ts";

const fixture = {PERRY_OWNER_ORIGIN: "https://perry.example", PERRY_OWNER_CLIENT_ID: "synthetic-client",
  PERRY_OWNER_CLIENT_SECRET: "synthetic-secret", PERRY_OWNER_KEY_ID: "current", PERRY_OWNER_KEY: Buffer.alloc(32, 8).toString("base64url"),
  PERRY_OWNER_IDS: "12,34"};
test("owner setup is opt-in and requires a complete, valid configuration", async () => {
  assert.equal(ownerConfig({}), undefined);
  for (const name of Object.keys(fixture)) {
    const incomplete: NodeJS.ProcessEnv = {...fixture}; delete incomplete[name];
    assert.throws(() => ownerConfig(incomplete), /incomplete/);
  }
  const config = ownerConfig(fixture)!;
  assert.equal(config.origin, fixture.PERRY_OWNER_ORIGIN);
  assert.deepEqual(config.ownerIds, ["12", "34"]);
  assert.equal(await config.clientSecret(), "synthetic-secret");
});
test("owner configuration rejects invalid origins, keys and identity selections without disclosure", () => {
  for (const overrides of [{PERRY_OWNER_ORIGIN: "http://perry.example"}, {PERRY_OWNER_ORIGIN: "https://perry.example/path"},
    {PERRY_OWNER_KEY: "not-a-valid-key"}, {PERRY_OWNER_KEY_ID: "not valid"}, {PERRY_OWNER_IDS: "12,12"},
    {PERRY_OWNER_IDS: "0"}, {PERRY_OWNER_CLIENT_SECRET: "{{resolve:secretsmanager:unresolved}}"}]) {
    assert.throws(() => ownerConfig({...fixture, ...overrides}), error => error instanceof Error
      && error.message === "Owner setup configuration is invalid." && !error.message.includes("synthetic-secret"));
  }
});
