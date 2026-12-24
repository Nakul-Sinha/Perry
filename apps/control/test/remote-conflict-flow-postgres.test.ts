import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {Pool} from "pg";
import {Store} from "../src/store.ts";
import {RemoteStore} from "../src/remote-store.ts";
import {processMention} from "../src/worker.ts";
import type {MentionRequest} from "../src/intake.ts";

const database = process.env.PERRY_TEST_DATABASE_URL;
test("remote identity conflict produces a failure review and leaves the thread usable", {skip:!database,timeout:30000}, async t => {
  const schema = "perry_remote_conflict_" + randomUUID().replaceAll("-","");
  const admin = new Pool({connectionString:database});
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({connectionString:database,options:"-c search_path=" + schema,max:8});
  t.after(async () => {await pool.end(); await admin.query("DROP SCHEMA " + schema + " CASCADE"); await admin.end();});
  const store = new Store(pool), remote = new RemoteStore(pool);
  await store.init(); await remote.init();
  const scope = {installationId:"7031",repoId:"7032"};
  const req:MentionRequest = {...scope,owner:"fixture",repo:"repo",number:1,commentId:"77",sender:"user",senderId:"9",kind:"review",text:"review",isPR:true};
  const refs = {base:"a".repeat(40),head:"b".repeat(40),sameRepository:true};
  const oldJob = await remote.enqueue({...req,text:"different request"},refs);
  await pool.query("UPDATE perry_remote_jobs SET result=$2::jsonb WHERE id=$1",[oldJob,JSON.stringify({answer:"OLD RESULT MUST NOT APPEAR"})]);
  await store.accept("first",req);
  const comments:string[] = [];
  const github = {async authorize() {return true;},async refs() {return refs;},
    async writeSlot(_r:unknown,_slot:unknown,body:string,receipt?:string,_create?:boolean,_signal?:AbortSignal,reserve?:()=>Promise<void>) {
      await reserve?.(); comments.push(body); return receipt ?? String(100 + comments.length);
    }};
  const work = () => store.workOne((r,job) => processMention(r,job,github,async (request,selected) => {
    await remote.enqueue(request,selected);
    throw new Error("fixture evaluation failure");
  }),scope);
  assert.equal(await work(),true);
  const first = await pool.query("SELECT state,result FROM perry_mentions WHERE comment_id='77'");
  assert.equal(first.rows[0].state,"done");
  assert.ok(first.rows[0].result);
  assert.ok(comments.some(text => /HOLD|DO NOT MERGE/.test(text)));
  assert.ok(comments.some(text => /failed|could not be assessed/i.test(text)));
  assert.ok(comments.every(text => !text.includes("OLD RESULT MUST NOT APPEAR")));
  const stored = await pool.query("SELECT request->>'text' AS text FROM perry_remote_jobs WHERE comment_id='77'");
  assert.equal(stored.rows[0].text,"different request");
  await store.accept("second",{...req,commentId:"78"});
  assert.equal(await work(),true);
  assert.equal((await pool.query("SELECT state FROM perry_mentions WHERE comment_id='78'")).rows[0].state,"done");
});
