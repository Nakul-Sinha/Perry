import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {setTimeout as sleep} from "node:timers/promises";
import {test} from "node:test";
import {Pool} from "pg";
import {Store} from "../src/store.ts";
import {LifecycleStore} from "../src/lifecycle-store.ts";
import type {MentionRequest} from "../src/intake.ts";

const database = process.env.PERRY_TEST_DATABASE_URL;
const request = (commentId: string, repoId = "3"): MentionRequest => ({
  installationId:"9473182340230", repoId, owner:"example", repo:"repo", number:1,
  commentId, sender:"maintainer", senderId:"4", kind:"review", text:"review", isPR:true,
});
const thread = (r: MentionRequest) => JSON.stringify([r.installationId,r.repoId,r.number]);

test("retired mentions suppress replays until explicit disconnect", {skip:!database}, async t => {
  const schema = "perry_tombstone_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({connectionString:database});
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({connectionString:database,options:"-c search_path="+schema,application_name:schema});
  t.after(async () => {await pool.end(); try {await admin.query("DROP SCHEMA "+schema+" CASCADE");} finally {await admin.end();}});
  const store = new Store(pool), lifecycle = new LifecycleStore(pool), r = request("1");
  await store.init();
  await store.accept("initial",r);
  const connection = await pool.connect();
  try {
    await connection.query("BEGIN");
    await connection.query("SELECT pg_advisory_xact_lock(185300,hashtext($1))",[thread(r)]);
    await connection.query("INSERT INTO perry_mention_tombstones(scope,comment_id) VALUES ($1,$2)",[thread(r),r.commentId]);
    await connection.query("DELETE FROM perry_mentions WHERE scope=$1 AND comment_id=$2",[thread(r),r.commentId]);
    const pending = store.accept("replay",r);
    let waiting = false;
    for (let i=0;i<100 && !waiting;i++) {
      const found = await admin.query("SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock' AND query LIKE '%pg_advisory_xact_lock(185300%'",[schema]);
      waiting = !!found.rowCount;
      if (!waiting) await sleep(10);
    }
    assert.ok(waiting);
    await connection.query("COMMIT");
    await pending;
  } finally {await connection.query("ROLLBACK"); connection.release();}
  assert.equal((await pool.query("SELECT id FROM perry_mentions WHERE scope=$1 AND comment_id=$2",[thread(r),r.commentId])).rowCount,0);
  assert.equal((await pool.query("SELECT mention_id FROM perry_deliveries WHERE id='replay'")).rows[0].mention_id,null);
  await new Store(pool).accept("later-replay",r);
  assert.equal((await pool.query("SELECT id FROM perry_mentions WHERE scope=$1",[thread(r)])).rowCount,0);
  const neighbor = request("1","9");
  await store.accept("neighbor",neighbor);
  assert.equal((await pool.query("SELECT id FROM perry_mentions WHERE scope=$1",[thread(neighbor)])).rowCount,1);
  const rollback = request("2");
  await store.accept("rollback-first",rollback);
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    await tx.query("INSERT INTO perry_mention_tombstones(scope,comment_id) VALUES ($1,$2)",[thread(rollback),rollback.commentId]);
    await tx.query("DELETE FROM perry_mentions WHERE scope=$1 AND comment_id=$2",[thread(rollback),rollback.commentId]);
    await tx.query("ROLLBACK");
  } finally {tx.release();}
  await store.accept("rollback-retry",rollback);
  assert.equal((await pool.query("SELECT id FROM perry_mentions WHERE scope=$1 AND comment_id=$2",[thread(rollback),rollback.commentId])).rowCount,1);
  await lifecycle.disconnect(r);
  assert.equal((await pool.query("SELECT scope FROM perry_mention_tombstones WHERE scope=$1",[thread(r)])).rowCount,0);
  assert.equal((await pool.query("SELECT id FROM perry_mentions WHERE scope=$1",[thread(neighbor)])).rowCount,1);
  await lifecycle.connect(r);
  await store.accept("after-connect",r);
  assert.equal((await pool.query("SELECT id FROM perry_mentions WHERE scope=$1 AND comment_id=$2",[thread(r),r.commentId])).rowCount,1);
});
