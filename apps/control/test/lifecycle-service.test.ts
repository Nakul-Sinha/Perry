import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Pool } from "pg";
import { repositoryScope } from "../src/lifecycle-store.ts";
import { PairingStore } from "../src/pairing-store.ts";
import { Store } from "../src/store.ts";

const connectionString = process.env.PERRY_TEST_DATABASE_URL;
const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));

test("operators disconnect a stopped service and startup stays fenced until explicit reconnect", {skip: !connectionString, timeout: 25_000}, async t => {
  const schema = "perry_disconnect_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({connectionString});
  const root = await mkdtemp(join(tmpdir(), "perry-disconnect-"));
  const children: {child: ChildProcess; closed: Promise<unknown>}[] = [];
  t.after(async () => {
    for (const {child, closed} of children) { child.kill(); await closed; }
    try { await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); }
    finally { await admin.end(); await rm(root, {recursive: true, force: true, maxRetries: 3}); }
  });
  await admin.query("CREATE SCHEMA " + schema);
  const url = new URL(connectionString!);
  url.searchParams.set("options", "-c search_path=" + schema);
  const scope = {installationId: "7001", repoId: "7002"};
  const env = {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, DATABASE_URL: url.href,
    PERRY_INSTALLATION_ID: scope.installationId, PERRY_REPOSITORY_ID: scope.repoId};
  const run = promisify(execFile);
  const command = (...args: string[]) => run(process.execPath, [entry, ...args], {env, windowsHide: true});
  const failure = (text: string) => (error: unknown) => error instanceof Error && "stderr" in error && String(error.stderr).includes(text);
  const marker = join(root, "local-source-fixture");
  await writeFile(marker, "Owner cache remains separate.");
  const disconnected = await command("--disconnect");
  assert.match(disconnected.stdout, /Disconnected the repository/);
  assert.equal(await readFile(marker, "utf8"), "Owner cache remains separate.");
  assert.match((await command("--disconnect")).stdout, /Disconnected/);
  await assert.rejects(command("--disconnect", "extra"), failure("without arguments"));
  await assert.rejects(command("--retry", scope.installationId, scope.repoId, "1", "1"), failure("repository is disconnected"));
  await assert.rejects(command("--issue-pairing", join(root, "must-not-exist")), failure("repository is disconnected"));

  const app = join(root, "inert-app-fixture");
  await writeFile(app, "inert fixture, no external requests");
  async function port() {
    const reservation = createServer();
    await new Promise<void>(resolve => reservation.listen(0, "127.0.0.1", resolve));
    const value = (reservation.address() as AddressInfo).port;
    await new Promise<void>(resolve => reservation.close(() => resolve()));
    return value;
  }
  const serviceEnv = {...env, PERRY_EXECUTION_MODE: "remote", PERRY_WEBHOOK_SECRET: "synthetic-fixture", PERRY_PORT: String(await port()),
    PERRY_APP_ID: "1", PERRY_BOT_ID: "2", PERRY_APP_KEY_FILE: app};
  await assert.rejects(run(process.execPath, [entry], {env: serviceEnv, windowsHide: true}), failure("repository is disconnected"));
  assert.match((await command("--connect")).stdout, /Connected the repository/);
  const fixturePool = new Pool({connectionString: url.href});
  try {
    const pairs = new PairingStore(fixturePool);
    await pairs.init();
    await pairs.issue(scope);
    await new Store(fixturePool).init();
  } finally { await fixturePool.end(); }
  await admin.query(`INSERT INTO ${schema}.perry_pairing_codes (code_digest, installation_id, repo_id, expires_at)
    VALUES ('expired-selected', $1, $2, clock_timestamp() - interval '1 minute'),
      ('expired-neighbor', $1, '7003', clock_timestamp() - interval '1 minute')`, [scope.installationId, scope.repoId]);
  await admin.query(`INSERT INTO ${schema}.perry_mentions (scope,comment_id,request,state)
    VALUES ($1,'1',$2::jsonb,'done'), ($3,'1',$4::jsonb,'done')`,
    [JSON.stringify([scope.installationId,scope.repoId,1]),JSON.stringify(scope),
      JSON.stringify([scope.installationId,"7003",1]),JSON.stringify({...scope,repoId:"7003"})]);

  async function start() {
    const selected = await port();
    const child = spawn(process.execPath, [entry], {env: {...serviceEnv, PERRY_PORT: String(selected)}, windowsHide: true, stdio: ["ignore", "pipe", "pipe"]});
    const closed = once(child, "close");
    children.push({child, closed});
    let stderr = "";
    child.stderr.on("data", data => { stderr += data; });
    const ready = once(child.stdout, "data");
    await Promise.race([ready, closed.then(() => assert.fail("Service exited before startup: " + stderr))]);
    assert.equal((await fetch("http://127.0.0.1:" + selected + "/health/ready")).status, 200);
    return {child, closed, selected, stderr: () => stderr};
  }
  const first = await start();
  let selectedExpired = 1;
  for (let attempt = 0; attempt < 100 && selectedExpired; attempt++) {
    const rows = await admin.query(`SELECT count(*)::int AS count FROM ${schema}.perry_pairing_codes WHERE code_digest='expired-selected'`);
    selectedExpired = rows.rows[0].count;
    if (selectedExpired) await sleep(50);
  }
  assert.equal(selectedExpired, 0);
  const remaining = await admin.query(`SELECT code_digest FROM ${schema}.perry_pairing_codes ORDER BY code_digest`);
  assert.equal(remaining.rowCount, 2);
  assert.ok(remaining.rows.some(row => row.code_digest === "expired-neighbor"));
  let observed = false;
  for (let attempt = 0; attempt < 100 && !observed; attempt++) {
    const rows = await admin.query(`SELECT retention_observed_at IS NOT NULL AS observed FROM ${schema}.perry_mentions WHERE scope=$1`,
      [JSON.stringify([scope.installationId,scope.repoId,1])]);
    observed = rows.rows[0].observed;
    if (!observed) await sleep(50);
  }
  assert.ok(observed);
  const neighborObservation = await admin.query(`SELECT retention_observed_at FROM ${schema}.perry_mentions WHERE scope=$1`,
    [JSON.stringify([scope.installationId,"7003",1])]);
  assert.equal(neighborObservation.rows[0].retention_observed_at,null);
  await assert.rejects(command("--disconnect"), failure("Stop all control processes"));
  let leasePid: number | undefined;
  for (let attempt = 0; attempt < 50 && !leasePid; attempt++) {
    const locks = await admin.query(`
      SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND classid = 185308
        AND objid = hashtext($1)::bigint & 4294967295 AND mode = 'ShareLock'
    `, [repositoryScope(scope)]);
    if (locks.rowCount === 1) leasePid = locks.rows[0].pid;
    else await sleep(10);
  }
  assert.ok(leasePid);
  const second = await start();
  await assert.rejects(command("--disconnect"), failure("Stop all control processes"));
  await admin.query("SELECT pg_terminate_backend($1)", [leasePid]);
  const [code] = await first.closed;
  assert.equal(code, 1);
  assert.match(first.stderr(), /service lease closed.*Stopping Perry/);
  assert.equal((await fetch("http://127.0.0.1:" + second.selected + "/health/ready")).status, 200);
  await assert.rejects(command("--disconnect"), failure("Stop all control processes"));
  second.child.kill();
  await second.closed;
  assert.match((await command("--disconnect")).stdout, /Disconnected/);
  await assert.rejects(run(process.execPath, [entry], {env: serviceEnv, windowsHide: true}), failure("repository is disconnected"));
  assert.match((await command("--connect")).stdout, /Connected/);
});
