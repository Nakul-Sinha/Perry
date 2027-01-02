import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import type {BlobRead, Snapshot} from "../src/contracts.ts";
import {inspect} from "../src/inspect.ts";

const missing:BlobRead = {kind:"missing"};
const text = (value:string):BlobRead => ({kind:"text",text:value});
const manifest = JSON.stringify({scripts:{dev:"npm run start"}},null,2);
function fixture(options:{prior?:BlobRead; head?:BlobRead; before?:BlobRead; after?:BlobRead; config?:BlobRead; changes?:Snapshot["changes"]} = {}):Snapshot {
  return {base:"b".repeat(40), merge_base:"a".repeat(40), head:"f".repeat(40),
    changes:options.changes ?? [{path:"app/server.js",status:"deleted"}],
    async read(ref,path) {
      if (path.endsWith(".npmrc")) return options.config ?? missing;
      if (path === "app/server.js") return ref === "head" ? options.head ?? missing : options.prior ?? text("process.exit(0);\n");
      if (path === "app/package.json") return ref === "head" ? options.after ?? text(manifest) : options.before ?? text(manifest);
      return missing;
    }};
}

test("deleted default server breaks an unchanged direct caller", async () => {
  const result = await inspect(fixture());
  assert.equal(result.findings.length,1);
  assert.match(result.findings[0]!.title,/start/i);
  assert.equal(result.findings[0]!.evidence.path,"app/package.json");
  assert.equal(result.findings[0]!.evidence.sha,"f".repeat(40));
  assert.equal(result.findings[0]!.evidence.line,3);
});

test("missing, unsupported or ambiguous evidence cannot establish a regression", async () => {
  const unavailable:BlobRead = {kind:"unavailable",reason:"unsafe"};
  const withoutStart = JSON.stringify({scripts:{dev:"npm run start",start:"node app.js"}});
  const hooked = JSON.stringify({scripts:{predev:"node setup.js",dev:"npm run start"}});
  for (const options of [
    {prior:missing}, {prior:unavailable}, {head:unavailable}, {head:text("replacement")},
    {after:unavailable}, {before:unavailable}, {after:text(withoutStart),before:text(withoutStart)},
    {after:text(hooked),before:text(hooked)}, {config:text("script-shell=other")},
    {changes:[{path:"app/server.js",status:"deleted"},{path:"app/other.js",previousPath:"app/server.js",status:"added"}] as Snapshot["changes"]},
    {changes:[{path:"app/server.js",status:"deleted"},{path:"app/package.json",status:"modified"}] as Snapshot["changes"]},
    {changes:[{path:"secret/server.js",status:"deleted"}] as Snapshot["changes"]},
    {changes:[{path:"app/server.js",status:"deleted"},{path:"app/server.js",status:"deleted"}] as Snapshot["changes"]},
  ]) {
    const result = await inspect(fixture(options));
    assert.ok(result.findings.every(finding => !finding.id.startsWith("deleted-default-start:")),JSON.stringify(options));
  }
});

test("lifecycle hooks and private caller names never establish a deletion finding", async () => {
  for (const hook of ["predev", "postdev", "prestart", "poststart"]) {
    const body = JSON.stringify({scripts:{dev:"npm run start",[hook]:"node other.js"}});
    const result = await inspect(fixture({before:text(body),after:text(body)}));
    assert.equal(result.findings.length,0,hook);
    assert.equal(result.coverage[0]!.disposition,"incomplete");
  }
  const body = JSON.stringify({scripts:{secret_token:"npm run start"}});
  const result = await inspect(fixture({before:text(body),after:text(body)}));
  assert.equal(result.findings.length,0);
  assert.doesNotMatch(JSON.stringify(result),/secret_token/);
});

test("snapshot mutation does not produce a deletion finding", async () => {
  const snapshot = fixture();
  const read = snapshot.read;
  snapshot.read = async (ref,path) => {
    const result = await read(ref,path);
    if (path === "app/package.json") snapshot.head = "e".repeat(40);
    return result;
  };
  const result = await inspect(snapshot);
  assert.equal(result.findings.length,0);
});

test("private deletion paths are withheld before source reads", async () => {
  const snapshot = fixture({changes:[{path:"secret/server.js",status:"deleted"}]});
  let reads = 0;
  snapshot.read = async () => {reads++; return missing;};
  const result = await inspect(snapshot);
  assert.equal(reads,0);
  assert.equal(result.findings.length,0);
  assert.doesNotMatch(result.changes.join("\n"),/secret\/server/);
});

test("public review uses pinned deleted server state despite dirty edits", t => {
  const root = mkdtempSync(join(tmpdir(),"perry-start-delete-"));
  t.after(() => rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const env = {PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"};
  const git = (...args:string[]) => execFileSync("git",["-C",root,...args],{encoding:"utf8",env,windowsHide:true}).trim();
  git("init","--template=","-q","-b","main"); git("config","user.name","Perry Fixture"); git("config","user.email","fixture@example.invalid");
  writeFileSync(join(root,"package.json"),manifest); writeFileSync(join(root,"server.js"),"process.exit(0);\n");
  git("add","."); git("commit","-qm","record baseline"); const base = git("rev-parse","HEAD");
  git("rm","server.js"); git("commit","-qm","remove server"); const head = git("rev-parse","HEAD");
  writeFileSync(join(root,"server.js"),"process.exit(0);\n");
  const cli = fileURLToPath(new URL("../src/index.ts",import.meta.url));
  const result = spawnSync(process.execPath,[cli,"review","--repo",root,"--base",base,"--head",head,"--json"],
    {encoding:"utf8",env,windowsHide:true,timeout:60_000});
  assert.equal(result.status,0,result.stderr);
  const report = JSON.parse(result.stdout) as {findings:string};
  assert.match(report.findings,/default.*start|start.*default/i);
});
