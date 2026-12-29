import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import type {BlobRead, Revision, Snapshot} from "../src/contracts.ts";
import {collectContext, questionPath} from "../src/model-context.ts";
import {collectChangedPeers, readChangedPeers} from "../src/changed-peers.ts";
import {investigate} from "../src/model-review.ts";
import {openSnapshot} from "../src/snapshot.ts";
import {schemaMigrationPath, schemaMigrationText} from "../src/sql-context.ts";

const base="1".repeat(40), head="2".repeat(40), sql="db/migrations/change.sql";
const before="CREATE TABLE invoice (amount INTEGER);\n";
const after="DROP TABLE invoice;\n";
function fixture() {
  const old:Record<string,string>={[sql]:before,"app.py":"def work(): return 1\n"};
  const next:Record<string,string>={[sql]:after,"app.py":"def work(): return 2\n"};
  const snapshot:Snapshot={base,head,merge_base:base,changes:[{path:sql,status:"modified"},{path:"app.py",status:"modified"}],
    listPaths:async ref=>Object.keys(ref === "head" ? next : old),
    read:async (ref:Revision,path:string):Promise<BlobRead>=>{
      const text=(ref === "head" ? next : old)[path];
      return text === undefined ? {kind:"missing"} : {kind:"text",text};
    }};
  return {snapshot,old,next};
}

test("SQL screening admits only the documented narrow migration profile", () => {
  assert.equal(schemaMigrationPath(sql),true);
  for (const path of ["schema.sql","migrations/../private.sql","migrations/password.sql","migrations/.hidden.sql","migrations\\file.sql"]) {
    assert.equal(schemaMigrationPath(path),false,path);
  }
  for (const text of [before,after,"ALTER TABLE invoice ADD COLUMN total INTEGER;\n", "CREATE UNIQUE INDEX invoice_idx ON invoice (amount);\n"]) {
    assert.equal(schemaMigrationText(text),true,text);
  }
  for (const text of ["", "-- private comment\nCREATE TABLE invoice (id INT);", "CREATE TABLE invoice (id INT); /* private */",
    "CREATE TABLE invoice (name TEXT DEFAULT 'synthetic-private-value');", "CREATE TABLE invoice (id INT DEFAULT 1e10);",
    "CREATE TABLE invoice (api_token TEXT);", "CREATE TABLE invoice (id INT); INSERT INTO invoice VALUES (1);",
    "CREATE TABLE invoice AS SELECT * FROM private_data;", "CREATE FUNCTION run() RETURNS INT;", "CREATE TABLE invoice (id INT)\r",
    "CREATE TABLE invoice (id INT) TRUNCATE TABLE private_data", "CREATE TABLE invoice (id INT) DROP TABLE old_invoice",
    "ALTER TABLE invoice ADD COLUMN total INTEGER UNKNOWN EXTRA", "CREATE TABLE invoice (id INT, CONSTRAINT untrusted);"]) {
    assert.equal(schemaMigrationText(text),false,text);
  }
  assert.equal(questionPath(sql),false);
});

test("SQL context is pinned, partial, non-executing and does not guess related SQL", async () => {
  const f=fixture();
  f.next["db/migrations/unrelated.sql"]="DROP TABLE unrelated;\n";
  const result=await collectContext(f.snapshot);
  assert.equal(result.materialGap,true);
  assert.match(result.limitations.join(" "),/SQL migration context.*not verified/i);
  assert.deepEqual(result.files.filter(file=>file.path === sql).map(file=>[file.ref,file.sha,file.text]),[["head",head,after],["merge_base",base,before]]);
  assert.ok(!result.files.some(file=>file.path === "db/migrations/unrelated.sql"));
  const peers=await collectChangedPeers(f.snapshot,result.files);
  assert.ok(peers.proof);
  assert.deepEqual(readChangedPeers(peers.proof,f.snapshot,result.files),[]);
  const headIndex=result.files.findIndex(file=>file.path === sql && file.ref === "head");
  const baseIndex=result.files.findIndex(file=>file.path === sql && file.ref === "merge_base");
  const cause={file:headIndex,line:1,quote:after.trim()}, prior={file:baseIndex,line:1,quote:before.trim()};
  const candidate={title:"Schema change",severity:"high",trigger:"Apply the migration.",impact:"The table is removed.",fix:"Preserve the table.",cause,prior};
  const review=await investigate(result.files,async role=>role === "investigator" ? JSON.stringify({candidates:[candidate],incomplete:false})
    : JSON.stringify({decisions:[{index:0,verdict:"accept",reason:"The pinned change removes the table.",cause,prior}]}),
    undefined,[],result.addedProof,result.history,result.renamedProof,{snapshot:f.snapshot,proof:peers.proof});
  assert.deepEqual(review.findings[0]?.evidence,{path:sql,line:1,sha:head});
  assert.equal(result.materialGap,true);
});

test("unsupported, sensitive, absent or forged SQL cannot be sent as peer context", async () => {
  for (const variant of ["old-secret","new-secret","unsupported-path","oversize","binary","missing-base","forged","rename"] as const) {
    const f=fixture();
    if (variant === "old-secret") f.old[sql]="CREATE TABLE invoice (password TEXT);";
    if (variant === "new-secret") f.next[sql]="INSERT INTO invoice VALUES ('synthetic-private-value');";
    if (variant === "oversize") f.next[sql]="CREATE TABLE invoice ("+"x".repeat(13*1024)+" INTEGER);";
    if (variant === "binary") f.next[sql]="CREATE TABLE invoice (id INT);\0";
    if (variant === "missing-base") delete f.old[sql];
    if (variant === "unsupported-path") f.snapshot.changes[0]!.path="schema.sql";
    if (variant === "rename") f.snapshot.changes[0]!.previousPath="db/migrations/old.sql";
    const context=await collectContext(f.snapshot);
    if (variant === "forged") {
      const file=context.files.find(item=>item.path === sql && item.ref === "head")!;
      file.text="DROP TABLE forged;";
    }
    const peer=await collectChangedPeers(f.snapshot,context.files);
    assert.equal(peer.proof,undefined,variant);
    assert.doesNotMatch(JSON.stringify({context,peer}),/synthetic-private-value/);
  }
});

test("real Git uses pinned migrations across changed-source batches", async t => {
  const repo=mkdtempSync(join(tmpdir(),"perry-sql-git-"));
  t.after(()=>rmSync(repo,{recursive:true,force:true,maxRetries:3}));
  const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"};
  const git=(...args:string[])=>execFileSync("git",["-C",repo,...args],{env,encoding:"utf8",windowsHide:true}).trim();
  git("init","--template=","-q"); git("config","user.name","Perry Fixture"); git("config","user.email","fixture@example.invalid");
  git("config","core.autocrlf","false"); mkdirSync(join(repo,"db","migrations"),{recursive:true});
  const path=join(repo,"db","migrations","change.sql"); writeFileSync(path,before);
  for (let i=0;i<6;i++) writeFileSync(join(repo,`a${i}.py`),`def f${i}(): return 1\n`);
  git("add","."); git("commit","-qm","record baseline"); const old=git("rev-parse","HEAD");
  writeFileSync(path,after);
  for (let i=0;i<6;i++) writeFileSync(join(repo,`a${i}.py`),`def f${i}(): return 2\n`);
  writeFileSync(join(repo,"db","migrations","new.sql"),"CREATE TABLE totals (amount INTEGER);\n");
  git("add","."); git("commit","-qm","record migration"); const current=git("rev-parse","HEAD");
  writeFileSync(path,"INSERT INTO invoice VALUES ('DIRTY_PRIVATE_VALUE');\n");
  const snapshot=await openSnapshot(repo,old,current);
  const first=await collectContext(snapshot,undefined,undefined,0);
  const firstPeers=await collectChangedPeers(snapshot,first.files);
  assert.ok(firstPeers.proof);
  assert.deepEqual(readChangedPeers(firstPeers.proof,snapshot,first.files)?.find(item=>item.path === sql),
    {path:sql,status:"modified",before,after});
  const second=await collectContext(snapshot,undefined,undefined,6);
  assert.equal(second.materialGap,true);
  assert.deepEqual(second.files.filter(file=>file.path === sql).map(file=>file.text),[after,before]);
  assert.ok(second.files.some(file=>file.path === "db/migrations/new.sql" && file.ref === "head"));
  assert.ok((await collectChangedPeers(snapshot,second.files)).proof);
  assert.doesNotMatch(JSON.stringify({first,second}),/DIRTY_PRIVATE_VALUE/);
});
