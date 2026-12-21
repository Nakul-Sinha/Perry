import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {setTimeout as sleep} from "node:timers/promises";
import {test} from "node:test";
import {Pool} from "pg";
import {Store} from "../src/store.ts";
import type {MentionRequest} from "../src/intake.ts";

const database = process.env.PERRY_TEST_DATABASE_URL;
const request = (commentId: string, repoId = "3"): MentionRequest => ({
  installationId:"9473182340221", repoId, owner:"example", repo:"repo", number:1,
  commentId, sender:"maintainer", senderId:"4", kind:"review", text:"review", isPR:true,
});

test("delivery receipts map atomically to mentions without rebinding", {skip:!database}, async t => {
  const schema = "perry_delivery_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({connectionString:database});
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({connectionString:database, options:"-c search_path=" + schema, application_name:schema});
  t.after(async () => {await pool.end(); try {await admin.query("DROP SCHEMA " + schema + " CASCADE");} finally {await admin.end();}});
  await pool.query("CREATE TABLE perry_deliveries (id text PRIMARY KEY)");
  await pool.query("INSERT INTO perry_deliveries (id) VALUES ('legacy')");
  const store = new Store(pool);
  await store.init();
  await store.accept("legacy",request("1"));
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM perry_mentions")).rows[0].n,0);
  const legacy = (await pool.query("SELECT mention_id,received_at FROM perry_deliveries WHERE id='legacy'")).rows[0];
  assert.equal(legacy.mention_id,null); assert.equal(legacy.received_at,null);

  await Promise.all([store.accept("a",request("2")),new Store(pool).accept("b",request("2"))]);
  const mapped = await pool.query("SELECT id,mention_id,received_at FROM perry_deliveries WHERE id IN ('a','b') ORDER BY id");
  assert.equal(mapped.rowCount,2); assert.ok(mapped.rows[0].mention_id);
  assert.equal(mapped.rows[0].mention_id,mapped.rows[1].mention_id);
  assert.ok(mapped.rows.every(row => row.received_at instanceof Date));
  await new Store(pool).accept("a",request("3","9"));
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM perry_mentions")).rows[0].n,1);
  assert.equal((await pool.query("SELECT mention_id FROM perry_deliveries WHERE id='a'")).rows[0].mention_id,mapped.rows[0].mention_id);
  await Promise.all([store.accept("one-id",request("6","3")),store.accept("one-id",request("6","9"))]);
  const winner = await pool.query(`SELECT d.repo_id AS receipt_repo,m.request->>'repoId' AS mention_repo
    FROM perry_deliveries d JOIN perry_mentions m ON m.id=d.mention_id WHERE d.id='one-id'`);
  assert.equal(winner.rowCount,1); assert.equal(winner.rows[0].receipt_repo,winner.rows[0].mention_repo);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM perry_mentions WHERE comment_id='6'")).rows[0].n,1);

  const blocked = await pool.connect();
  try {
    await blocked.query("BEGIN");
    const scope = JSON.stringify([request("4").installationId,request("4").repoId,1]);
    await blocked.query("SELECT pg_advisory_xact_lock(185300, hashtext($1))",[scope]);
    const pending = store.accept("after-wait",request("4"));
    let waiting = false;
    for (let i=0;i<100 && !waiting;i++) {
      const rows = await admin.query("SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock' AND query LIKE '%pg_advisory_xact_lock(185300%'",[schema]);
      waiting = !!rows.rowCount;
      if (!waiting) await sleep(10);
    }
    assert.ok(waiting);
    const winner = await blocked.query<{id:string}>("INSERT INTO perry_mentions(scope,comment_id,request) VALUES ($1,'4',$2::jsonb) RETURNING id",[scope,JSON.stringify(request("4"))]);
    await blocked.query("COMMIT");
    await pending;
    assert.equal((await pool.query("SELECT mention_id FROM perry_deliveries WHERE id='after-wait'")).rows[0].mention_id,winner.rows[0]!.id);
  } finally {await blocked.query("ROLLBACK"); blocked.release();}

  await pool.query(`CREATE FUNCTION fail_mention() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture failure'; END $$`);
  await pool.query("CREATE TRIGGER fail_insert BEFORE INSERT ON perry_mentions FOR EACH ROW EXECUTE FUNCTION fail_mention()");
  await assert.rejects(store.accept("rolled-back",request("5")));
  assert.equal((await pool.query("SELECT id FROM perry_deliveries WHERE id='rolled-back'")).rowCount,0);
  await pool.query("DROP TRIGGER fail_insert ON perry_mentions");
  await new Store(pool).accept("rolled-back",request("5"));
  assert.ok((await pool.query("SELECT mention_id FROM perry_deliveries WHERE id='rolled-back'")).rows[0].mention_id);
});
