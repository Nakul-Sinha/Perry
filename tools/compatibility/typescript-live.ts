import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {checkProfile} from "../../apps/runner/src/sandbox.ts";
import {nodeImage} from "../../apps/runner/src/test-evidence.ts";

// This probe only runs fixed synthetic code. It does not enable repository
// TypeScript execution, typechecking, dependency installation or network use.
assert.equal(process.platform, "linux", "The runtime probe requires Linux.");
assert.notEqual(process.getuid?.(), 0, "The runtime probe requires a non-root user.");
assert.equal(process.argv.length, 3, "Provide the preloaded pinned Node image.");
assert.equal(process.argv[2], nodeImage, "Use the installed pinned Node image.");
const info=spawnSync("podman",["--remote=false","info","--format","{{.Host.Security.Rootless}} {{.Host.CgroupsVersion}}"],
  {encoding:"utf8",timeout:10000});
assert.equal(info.status,0,"Could not inspect the local Podman runtime.");
assert.equal(info.stdout.trim(),"true v2","Rootless Podman and cgroup v2 are required.");

const source=`export function total(values: number[]): number { return values.reduce((sum, value) => sum + value, 0); }`;
const passing=`import assert from "node:assert/strict";
import test from "node:test";
import {total} from "../src/cart.mts";
test("synthetic typescript module", () => { console.log("PERRY_NODE_VERSION=" + process.version); const value: string = total([1, 2]); assert.equal(value, 3); });`;
const failing=passing.replace("value, 3)", "value, 4)");
assert.notEqual(failing,passing);
const unsupported=`export enum Status { Ready }\n` + source;

for (const [label,testSource,moduleSource,expected] of [
  ["erasable syntax",passing,source,0],
  ["assertion failure",failing,source,1],
  ["non-erasable syntax",passing,unsupported,1],
] as const) {
  const name="perry-check-ts-probe-"+randomUUID();
  const [, ...args]=checkProfile(name,nodeImage,10000,{testPath:"test/cart.test.mts",modulePath:"src/cart.mts",moduleSource});
  try {
    const result=spawnSync("podman",["--remote=false","run",...args],{
      input:JSON.stringify([testSource,moduleSource]),encoding:"utf8",timeout:15000,maxBuffer:16384,
    });
    assert.ifError(result.error);
    assert.equal(result.signal,null,"Probe terminated before the expected outcome.");
    assert.equal(result.status,expected,`${label} did not produce the expected process status. ${result.stdout} ${result.stderr}`);
    if (label === "assertion failure") assert.match(result.stdout + result.stderr,/ERR_ASSERTION/);
    if (label === "non-erasable syntax") assert.match(result.stdout + result.stderr,/ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/);
    if (label === "erasable syntax") {
      const version=/\bPERRY_NODE_VERSION=(v24\.\d+\.\d+)\b/.exec(result.stdout);
      assert.ok(version,"The synthetic test did not report the Node patch version.");
      console.log("Pinned image Node version: " + version[1]);
    }
  } finally {
    const cleanup=spawnSync("podman",["--remote=false","rm","--force","--ignore","--time=0",name],{timeout:10000});
    assert.equal(cleanup.status,0,"Could not confirm probe container disposal.");
  }
  console.log(label + " verified in the pinned image.");
}
console.log("Type stripping is not TypeScript typechecking.");
