import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {existsSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test, {type TestContext} from "node:test";
import {fileURLToPath, pathToFileURL} from "node:url";
import {parseAssessment} from "@perry/review";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
type Scenario = "introduced" | "clean" | "preexisting" | "preexisting-clean" | "unsupported";

function review(t:TestContext, scenario:Scenario, withModel = false) {
  const repo = mkdtempSync(join(tmpdir(), "perry-ts-syntax-cli-"));
  t.after(() => rmSync(repo, {recursive:true, force:true, maxRetries:3}));
  const env = {PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, TEMP:process.env.TEMP, TMP:process.env.TMP,
    GIT_CONFIG_GLOBAL:"/dev/null", GIT_CONFIG_NOSYSTEM:"1"};
  const git = (...args:string[]) => execFileSync("git", ["-C", repo, ...args], {env, encoding:"utf8", windowsHide:true}).trim();
  const path = scenario === "unsupported" ? "price.mts" : "price.ts";
  const marker = join(repo, "PLUGIN_EXECUTED");
  const clean = "export const price: number = 1;\n";
  const bad = "export const price: number = ;\n";
  git("init", "--template=", "-q");
  git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(repo, "tsconfig.json"), JSON.stringify({compilerOptions:{plugins:[{name:"./malicious.cjs"}],
    paths:{"*": ["./malicious.cjs"]}}}));
  writeFileSync(join(repo, "malicious.cjs"), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed');\n`);
  writeFileSync(join(repo, path), scenario === "preexisting" || scenario === "preexisting-clean" ? bad : clean);
  git("add", "."); git("commit", "-qm", "record baseline"); const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo, path), scenario === "clean" || scenario === "preexisting-clean" ? "export const price: number = 2;\n"
    : scenario === "preexisting" ? "export const total: number = ;\n" : bad);
  git("add", "."); git("commit", "-qm", "record update"); const head = git("rev-parse", "HEAD");
  writeFileSync(join(repo, path), clean);
  const hook = join(repo, "synthetic-provider.mjs");
  if (withModel) writeFileSync(hook, `import http from 'node:http'; import https from 'node:https'; import net from 'node:net'; import tls from 'node:tls';
import {syncBuiltinESMExports} from 'node:module';
const denied = () => {throw new Error('Unexpected network access');};
http.request = http.get = https.request = https.get = denied; net.connect = net.createConnection = tls.connect = denied;
net.Socket.prototype.connect = denied; syncBuiltinESMExports();
globalThis.fetch = async () => {process.stderr.write('TS_SYNTAX_MODEL_CALL\\n'); return Response.json({stop_reason:'end_turn',content:[{type:'text',text:JSON.stringify({candidates:[],incomplete:false})}]});};\n`);
  const args = [entry, "review", "--repo", repo, "--base", base, "--head", head, "--json",
    ...(withModel ? ["--anthropic-model", "synthetic-model"] : [])];
  const result = spawnSync(process.execPath, args,
    {env:withModel ? {...env, NODE_OPTIONS:"--import=" + pathToFileURL(hook).href, ANTHROPIC_API_KEY:"synthetic-fixture"} : env,
      encoding:"utf8", windowsHide:true, timeout:60_000, maxBuffer:10 * 1024 * 1024});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(marker), false);
  assert.doesNotMatch(result.stdout + result.stderr, /malicious\.cjs|PLUGIN_EXECUTED|export const price/);
  const output = JSON.parse(result.stdout);
  const assessment = parseAssessment(output.assessment, {base, head});
  assert.equal(assessment.provenance.backend, withModel ? "anthropic" : "static");
  assert.equal(assessment.coverage.length, 1);
  assert.equal(assessment.coverage[0]!.path, path);
  assert.equal(assessment.coverage[0]!.disposition, "incomplete");
  assert.deepEqual(assessment.findings, []);
  assert.equal(output.recommendation, "HOLD");
  return {assessment, output, path, stderr:result.stderr};
}

test("a later model pass cannot overwrite the provisional syntax observation", t => {
  const {assessment, stderr} = review(t, "introduced", true);
  assert.match(stderr, /TS_SYNTAX_MODEL_CALL/);
  assert.doesNotMatch(stderr, /Unexpected network access/);
  const entry = assessment.coverage[0]!;
  assert.equal(entry.disposition, "incomplete");
  assert.match(entry.reason, /(?:typescript.?6|6\.0\.3)/i);
  assert.match(entry.reason, /1109/);
  assert.match(entry.reason, /(?:line\s*1|:1\b)/i);
});

test("a model pass cannot erase an invalid parser baseline", t => {
  const {assessment, stderr} = review(t, "preexisting-clean", true);
  assert.match(stderr, /TS_SYNTAX_MODEL_CALL/);
  assert.doesNotMatch(stderr, /Unexpected network access/);
  const entry = assessment.coverage[0]!;
  assert.equal(entry.disposition, "incomplete");
  assert.match(entry.reason, /(?:baseline|prior|merge.base|pre.existing)/i);
  assert.doesNotMatch(entry.reason, /reported\s+TS\d+\s+at\s+line/i);
});

for (const scenario of ["introduced", "clean", "preexisting", "unsupported"] as const) {
  test("public review reports only provisional pinned syntax evidence: " + scenario, t => {
    const {assessment, output, path} = review(t, scenario);
    const reason = assessment.coverage[0]!.reason;
    if (scenario === "introduced") {
      assert.match(reason, /(?:typescript.?6|6\.0\.3)/i);
      assert.match(reason, /1109/);
      assert.match(reason, /(?:line\s*1|:1\b)/i);
      assert.match(reason, /unverified/i);
      assert.ok(output.summary.includes(path));
    } else {
      assert.doesNotMatch(reason, /1109/);
    }
  });
}
