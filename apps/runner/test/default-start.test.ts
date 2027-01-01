import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import type {BlobRead, Snapshot} from "../src/contracts.ts";
import {inspect} from "../src/inspect.ts";

const text = (value:unknown):BlobRead => ({kind:"text",text:JSON.stringify(value,null,2)});
const missing:BlobRead = {kind:"missing"};
const unavailable:BlobRead = {kind:"unavailable",reason:"not a regular source"};
function fixture(base:unknown, head:unknown, oldServer:BlobRead, newServer:BlobRead, oldConfig:BlobRead = missing):Snapshot {
  return {base:"b".repeat(40),merge_base:"a".repeat(40),head:"f".repeat(40),changes:[{path:"packages/app/package.json",status:"modified"}],
    async read(ref,path) {
      if (path.endsWith(".npmrc")) return ref === "head" ? missing : oldConfig;
      if (path === "packages/app/server.js") return ref === "head" ? newServer : oldServer;
      assert.equal(path,"packages/app/package.json");
      return text(ref === "head" ? head : base);
    }};
}

test("new start delegation requires a committed package-root default server", async () => {
  const before = {scripts:{}};
  const after = {scripts:{dev:"npm run start"}};
  const broken = await inspect(fixture(before,after,missing,missing));
  assert.equal(broken.findings.length,1);
  assert.match(broken.findings[0]!.title,/Missing npm script start/);
  assert.equal(broken.findings[0]!.evidence.line,3);
  const clean = await inspect(fixture(before,after,missing,{kind:"text",text:"process.exit(0)"}));
  assert.equal(clean.findings.length,0);
  const unknown = await inspect(fixture(before,after,missing,unavailable));
  assert.equal(unknown.findings.length,0);
  assert.equal(unknown.coverage[0]!.disposition,"incomplete");
});

test("previous custom or unavailable npm configuration makes the default baseline uncertain", async () => {
  const same = {scripts:{dev:"npm run start"}};
  for (const oldConfig of [{kind:"text",text:"script-shell=missing"} as const, unavailable]) {
    const result = await inspect(fixture(same,same,{kind:"text",text:""},missing,oldConfig));
    assert.equal(result.findings.length,0);
    assert.equal(result.coverage[0]!.disposition,"incomplete");
    assert.match(result.coverage[0]!.reason,/previous npm configuration/);
  }
  const clean = await inspect(fixture(same,same,{kind:"text",text:""},missing));
  assert.equal(clean.findings.length,1);
});

test("unchanged callers only report a newly lost start default", async () => {
  const same = {scripts:{dev:"npm run start"}};
  const existed = await inspect(fixture(same,same,{kind:"text",text:""},missing));
  assert.equal(existed.findings.length,1);
  const preexisting = await inspect(fixture(same,same,missing,missing));
  assert.equal(preexisting.findings.length,0);
  const unknown = await inspect(fixture(same,same,unavailable,missing));
  assert.equal(unknown.findings.length,0);
  assert.equal(unknown.coverage[0]!.disposition,"incomplete");
});

test("prior lifecycle hooks prevent claiming an introduced default-start failure", async () => {
  for (const hook of ["predev", "prestart"]) {
    const before = {scripts:{dev:"npm run start",[hook]:"node prepare.js"}};
    const after = {scripts:{dev:"npm run start"}};
    const result = await inspect(fixture(before,after,{kind:"text",text:""},missing));
    assert.equal(result.findings.length,0,hook);
    assert.equal(result.coverage[0]!.disposition,"incomplete");
    assert.match(result.coverage[0]!.reason,/previous npm lifecycle hook/);
  }
  const introduced = await inspect(fixture({scripts:{predev:"node prepare.js"}},
    {scripts:{dev:"npm run start"}},{kind:"text",text:""},missing));
  assert.equal(introduced.findings.length,1);
});

test("current lifecycle hooks have distinct default-start behavior", async () => {
  const before = {scripts:{}};
  const predev = await inspect(fixture(before,{scripts:{dev:"npm run start",predev:"node prepare.js"}},missing,missing));
  assert.equal(predev.findings.length,0);
  assert.equal(predev.coverage[0]!.disposition,"incomplete");
  const prestart = await inspect(fixture(before,{scripts:{dev:"npm run start",prestart:"node prepare.js"}},missing,missing));
  assert.equal(prestart.findings.length,1);
});

test("public review uses pinned server state rather than a dirty working tree", t => {
  const root = mkdtempSync(join(tmpdir(),"perry-start-"));
  t.after(() => rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const env = {PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"};
  const git = (...args:string[]) => execFileSync("git",["-C",root,...args],{encoding:"utf8",env,windowsHide:true}).trim();
  git("init","--template=","-q","-b","main");
  git("config","user.name","Perry Fixture"); git("config","user.email","fixture@example.invalid");
  const manifest = (scripts:Record<string,string>) => writeFileSync(join(root,"package.json"),JSON.stringify({scripts},null,2));
  manifest({}); git("add","."); git("commit","-qm","record baseline");
  const base = git("rev-parse","HEAD");
  manifest({dev:"npm run start"}); git("add","."); git("commit","-qm","add delegation");
  const broken = git("rev-parse","HEAD");
  writeFileSync(join(root,"server.js"),"process.exit(0);\n");
  const cli = fileURLToPath(new URL("../src/index.ts",import.meta.url));
  const review = (head:string) => {
    const result = spawnSync(process.execPath,[cli,"review","--repo",root,"--base",base,"--head",head,"--json"],
      {encoding:"utf8",env,windowsHide:true,timeout:60_000});
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout) as {findings:string};
  };
  assert.match(review(broken).findings,/Missing npm script start/);
  git("add","server.js"); git("commit","-qm","add default server");
  const clean = git("rev-parse","HEAD");
  assert.doesNotMatch(review(clean).findings,/Missing npm script start/);
});
