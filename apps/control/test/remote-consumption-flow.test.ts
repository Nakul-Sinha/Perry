import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {Pool} from "pg";
import {Store} from "../src/store.ts";
import {RemoteStore} from "../src/remote-store.ts";
import {initRemoteConsumption} from "../src/remote-consumption.ts";
import {awaitRemote} from "../src/remote.ts";
import {processMention} from "../src/worker.ts";
import {LifecycleStore} from "../src/lifecycle-store.ts";
import type {MentionRequest} from "../src/intake.ts";

const database=process.env.PERRY_TEST_DATABASE_URL;
test("worker records only actual remote consumption and disconnect purges bindings",{skip:!database,timeout:30000},async t=>{
 const schema="perry_consume_flow_"+randomUUID().replaceAll("-","");const admin=new Pool({connectionString:database});await admin.query("CREATE SCHEMA "+schema);
 const pool=new Pool({connectionString:database,options:"-c search_path="+schema,max:8});t.after(async()=>{await pool.end();await admin.query("DROP SCHEMA "+schema+" CASCADE");await admin.end();});
 const store=new Store(pool),remote=new RemoteStore(pool);await store.init();await remote.init();await initRemoteConsumption(pool);
 const scope={installationId:"931",repoId:"932"};const request:MentionRequest={...scope,owner:"fixture",repo:"repo",number:1,commentId:"55",sender:"user",senderId:"88",kind:"question",text:"where?",isPR:true};
 const refs={base:"a".repeat(40),head:"b".repeat(40),sameRepository:true};const jobId=await remote.enqueue(request,refs);
 const result={answer:"## Perry answer\n\nremote fixture"};await pool.query("UPDATE perry_remote_jobs SET result=$2::jsonb WHERE id=$1",[jobId,JSON.stringify(result)]);
 const github={async authorize(){return true;},async refs(){return refs;},async writeSlot(_r:unknown,_s:unknown,_b:string,id?:string,_c?:boolean,_sig?:AbortSignal,reserve?:()=>Promise<void>){await reserve?.();return id??"123";}};
 await store.accept("first",request);assert.equal(await store.workOne((r,job)=>processMention(r,job,github,(req,ref,signal)=>awaitRemote(remote,req,ref,signal)),scope),true);
 const rows=await pool.query("SELECT m.id,m.result,c.remote_job_id::text AS job FROM perry_mentions m JOIN perry_remote_consumptions c ON c.mention_id=m.id WHERE m.comment_id='55'");assert.equal(rows.rowCount,1);assert.equal(rows.rows[0].job,jobId);assert.deepEqual(rows.rows[0].result,{refs,bodies:result});
 await store.accept("again",request);assert.equal(await store.workOne((r,job)=>processMention(r,job,github,async()=>result),scope),false);
 const local={...request,commentId:"56"};await store.accept("local",local);assert.equal(await store.workOne((r,job)=>processMention(r,job,github,async()=>JSON.parse(JSON.stringify(result))),scope),true);
 const fallback={...request,commentId:"57"};await store.accept("fallback",fallback);assert.equal(await store.workOne((r,job)=>processMention(r,job,github,async()=>{throw new Error("fixture");}),scope),true);
 assert.equal((await pool.query("SELECT count(*)::int AS n FROM perry_remote_consumptions")).rows[0].n,1);
 const canceled={...request,commentId:"58"};const cancelJob=await remote.enqueue(canceled,refs);await pool.query("UPDATE perry_remote_jobs SET result=$2::jsonb WHERE id=$1",[cancelJob,JSON.stringify(result)]);await store.accept("cancel",canceled);
 const controller=new AbortController();let watcher:Promise<void>|undefined;
 await store.workOne((r,job)=>processMention(r,{...job,signal:AbortSignal.any([job.signal,controller.signal])},github,async(req,ref,signal)=>{
   const body=await awaitRemote(remote,req,ref,signal);const blocker=await pool.connect();await blocker.query("BEGIN");await blocker.query("SELECT id FROM perry_remote_jobs WHERE id=$1 FOR UPDATE",[cancelJob]);
   watcher=(async()=>{try{let waiting=false;for(let i=0;i<150&&!waiting;i++){const rows=await pool.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%FROM perry_remote_jobs WHERE id=%FOR UPDATE%'");waiting=(rows.rowCount??0)>0;if(!waiting)await new Promise(resolve=>setTimeout(resolve,20));}assert.ok(waiting,"consumption did not wait on the remote job");controller.abort();}finally{await blocker.query("COMMIT");blocker.release();}})();return body;
 }),scope);await watcher;
 const pending=await pool.query("SELECT result FROM perry_mentions WHERE comment_id='58'");assert.equal(pending.rows[0].result,null);assert.equal((await pool.query("SELECT count(*)::int AS n FROM perry_remote_consumptions WHERE remote_job_id=$1",[cancelJob])).rows[0].n,0);
 const lifecycle=new LifecycleStore(pool);await lifecycle.disconnect(scope);assert.equal((await pool.query("SELECT count(*)::int AS n FROM perry_remote_consumptions")).rows[0].n,0);
});
