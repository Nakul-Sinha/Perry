import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {Pool} from "pg";
import {Store} from "../src/store.ts";
import type {MentionRequest} from "../src/intake.ts";

const database = process.env.PERRY_TEST_DATABASE_URL;
const repo = {installationId:"9473182340220",repoId:"3"};
const request = (commentId:string, kind:"review"|"question" = "question"): MentionRequest => ({
  ...repo, owner:"example",repo:"repo",number:1,commentId,sender:"maintainer",senderId:"4",kind,text:kind,isPR:true,
});

test("completion times survive upgrades, retries and watched reviews", {skip:!database}, async t => {
  const schema = "perry_completion_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({connectionString:database});
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({connectionString:database,options:"-c search_path=" + schema});
  t.after(async () => {await pool.end(); try {await admin.query("DROP SCHEMA " + schema + " CASCADE");} finally {await admin.end();}});
  const store = new Store(pool);
  await store.init();
  await store.accept("legacy",request("1"));
  await pool.query("UPDATE perry_mentions SET state='done' WHERE comment_id='1'; ALTER TABLE perry_mentions DROP COLUMN completed_at");
  await store.init();
  await store.init();
  assert.equal((await pool.query("SELECT completed_at FROM perry_mentions WHERE comment_id='1'")).rows[0].completed_at,null);

  await store.accept("question",request("2"));
  await store.workOne(async () => {throw new Error("temporary failure");},repo);
  let row = (await pool.query("SELECT state,completed_at FROM perry_mentions WHERE comment_id='2'")).rows[0];
  assert.equal(row.state,"pending"); assert.equal(row.completed_at,null);
  await pool.query("UPDATE perry_mentions SET available_at=now() WHERE comment_id='2'");
  const before = (await pool.query("SELECT clock_timestamp() AS now")).rows[0].now as Date;
  assert.equal(await store.workOne(async () => {},repo),true);
  row = (await pool.query("SELECT state,completed_at FROM perry_mentions WHERE comment_id='2'")).rows[0];
  assert.equal(row.state,"done"); assert.ok(row.completed_at >= before);
  const saved = row.completed_at.getTime();
  await store.init();
  assert.equal((await pool.query("SELECT completed_at FROM perry_mentions WHERE comment_id='2'")).rows[0].completed_at.getTime(),saved);

  await store.accept("review",request("3","review"));
  const refs = {base:"a".repeat(40),head:"b".repeat(40)};
  assert.equal(await store.workOne(async () => refs,repo),true);
  row = (await pool.query(`SELECT m.state,m.completed_at,w.mention_id FROM perry_mentions m
    JOIN perry_review_watches w ON w.mention_id=m.id WHERE m.comment_id='3'`)).rows[0];
  assert.equal(row.state,"done"); assert.ok(row.completed_at instanceof Date);

  await store.accept("failed",request("4"));
  for (let i=0; i<5; i++) {
    await store.workOne(async () => {throw new Error("failure");},repo);
    await pool.query("UPDATE perry_mentions SET available_at=now() WHERE comment_id='4'");
  }
  row = (await pool.query("SELECT state,completed_at FROM perry_mentions WHERE comment_id='4'")).rows[0];
  assert.equal(row.state,"failed"); assert.equal(row.completed_at,null);
  await pool.query("UPDATE perry_mentions SET completed_at=clock_timestamp(),retention_observed_at=clock_timestamp() WHERE comment_id='4'");
  assert.equal(await store.retryFailed(repo.installationId,repo.repoId,1,"4"),true);
  row = (await pool.query("SELECT state,completed_at,retention_observed_at FROM perry_mentions WHERE comment_id='4'")).rows[0];
  assert.equal(row.state,"pending"); assert.equal(row.completed_at,null); assert.equal(row.retention_observed_at,null);
  await pool.query("UPDATE perry_mentions SET retention_observed_at=clock_timestamp() WHERE comment_id='4'");
  assert.equal(await store.workOne(async () => {},repo),true);
  row = (await pool.query("SELECT completed_at,retention_observed_at FROM perry_mentions WHERE comment_id='4'")).rows[0];
  assert.ok(row.completed_at instanceof Date); assert.equal(row.retention_observed_at,null);

  await store.accept("rollback",request("5","review"));
  await pool.query(`CREATE FUNCTION reject_watch() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic watch failure'; END $$;
    CREATE TRIGGER reject_watch BEFORE INSERT ON perry_review_watches FOR EACH ROW EXECUTE FUNCTION reject_watch()`);
  assert.equal(await store.workOne(async () => refs,repo),true);
  row = (await pool.query("SELECT state,completed_at FROM perry_mentions WHERE comment_id='5'")).rows[0];
  assert.equal(row.state,"pending"); assert.equal(row.completed_at,null);
});
