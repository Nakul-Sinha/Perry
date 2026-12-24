import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {Pool} from "pg";
import {RemoteStore} from "../src/remote-store.ts";
import type {MentionRequest} from "../src/intake.ts";

const database = process.env.PERRY_TEST_DATABASE_URL;
test("remote enqueue rejects a conflicting identity without changing the original job", {skip:!database}, async t => {
  const schema = "perry_enqueue_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({connectionString:database});
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({connectionString:database, options:"-c search_path=" + schema, max:8});
  t.after(async () => {await pool.end(); await admin.query("DROP SCHEMA " + schema + " CASCADE"); await admin.end();});
  const store = new RemoteStore(pool); await store.init();
  const request: MentionRequest = {installationId:"1",repoId:"2",owner:"owner",repo:"project",number:7,
    commentId:"77",senderId:"8",sender:"author",kind:"question",text:"original question",isPR:true};
  const refs = {base:"1".repeat(40),head:"2".repeat(40),sameRepository:true};
  const id = await store.enqueue(request,refs);
  assert.equal(await store.enqueue({...request}, {...refs}), id);
  for (const changed of [{...request,text:"synthetic-private-value"},{...request,senderId:"9"},{...request,owner:"other"}]) {
    await assert.rejects(store.enqueue(changed,refs), error => error instanceof Error && !error.message.includes("synthetic-private-value"));
  }
  await assert.rejects(store.enqueue(request,{...refs,sameRepository:false}));
  await assert.rejects(store.enqueue(request,{base:refs.base,head:refs.head}));
  const variants = await Promise.all([
    store.enqueue({...request,repoId:"3"},refs),
    store.enqueue({...request,installationId:"4"},refs),
    store.enqueue(request,{...refs,head:"3".repeat(40)}),
  ]);
  assert.equal(new Set([id,...variants]).size,4);
  const original = await pool.query("SELECT request,same_repository FROM perry_remote_jobs WHERE id=$1",[id]);
  assert.deepEqual(original.rows[0],{request,same_repository:true});
  const competing = {...request,commentId:"88"};
  const results = await Promise.allSettled([
    store.enqueue(competing,refs), store.enqueue({...competing,text:"different"},refs),
  ]);
  assert.equal(results.filter(result => result.status === "fulfilled").length,1);
  assert.equal(results.filter(result => result.status === "rejected").length,1);
  const rows = await pool.query("SELECT request FROM perry_remote_jobs WHERE installation_id='1' AND repo_id='2' AND comment_id='88'");
  assert.equal(rows.rowCount,1);
  assert.ok([competing.text,"different"].includes(rows.rows[0].request.text));
});
