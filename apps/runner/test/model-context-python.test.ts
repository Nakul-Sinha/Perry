import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import type {Revision, Snapshot} from "../src/contracts.ts";
import {collectContext} from "../src/model-context.ts";
import {openSnapshot} from "../src/snapshot.ts";

const base = "1".repeat(40), merge = "3".repeat(40), head = "2".repeat(40);
function fixture(before:Record<string,string>, after:Record<string,string>, changes:Snapshot["changes"]) {
  const reads:string[] = [];
  const snapshot:Snapshot = {base, merge_base:merge, head, changes,
    listPaths:async ref => Object.keys(ref === "head" ? after : before),
    read:async (ref:Revision, path:string) => {
      reads.push(ref + ":" + path);
      const source = (ref === "head" ? after : before)[path];
      return source === undefined ? {kind:"missing"} : {kind:"text",text:source};
    }};
  return {snapshot, reads};
}
const has = (result:Awaited<ReturnType<typeof collectContext>>, path:string) => result.files.some(file => file.ref === "head" && file.path === path);

for (const [label, declaration, caller] of [
  ["function", "def compute_total(value):\n    return value // 2\n", "result = (99 // 2) + compute_total(3)\n"],
  ["async function", "async def load_total(value):\n    return value + 1\n", "result = await load_total(3)\n"],
  ["class", "class CartEngine:\n    pass\n", "engine = CartEngine()\n"],
] as const) {
  test(`pinned Python ${label} retrieves an unchanged caller`, async () => {
    const before = {"source.py":declaration + "# baseline\n", "caller.py":caller};
    const after = {...before, "source.py":declaration};
    const f = fixture(before, after, [{path:"source.py",status:"modified"}]);
    const result = await collectContext(f.snapshot);
    assert.ok(has(result,"caller.py"));
    assert.equal(result.materialGap, false);
    assert.deepEqual(result.files.filter(file => file.path === "source.py").map(file => [file.ref,file.sha,file.text]), [
      ["head",head,after["source.py"]], ["merge_base",merge,before["source.py"]],
    ]);
    assert.ok(result.files.some(file => file.path === "caller.py" && file.sha === head && !file.changed));
  });
}

test("Python comments and ordinary and triple-quoted strings do not create caller matches", async () => {
  const before = {"source.py":"def calculate_total(x):\n    return x\n",
    "comment.py":"# calculate_total(100)\nother = 1\n",
    "string.py":"message = 'calculate_total(1)'\nother = 1\n",
    "docstring.py":`def unrelated():\n    """calculate_total(1)\n    more words\n    """\n    return 3\n`,
    "raw.py":"value = r'calculate_total(1)'\n"};
  const after = {...before,"source.py":"def calculate_total(x):\n    return x + 1\n"};
  const result = await collectContext(fixture(before,after,[{path:"source.py",status:"modified"}]).snapshot);
  for (const path of ["comment.py","string.py","docstring.py","raw.py"]) assert.equal(has(result,path),false,path);
  assert.equal(result.materialGap, false);
});

test("a matching formatted-string caller is retained as ambiguous retrieval-only context", async () => {
  const before = {"source.py":"def calculate_total(x): return x\n", "caller.py":'text = f"{calculate_total(1)}"\n'};
  const after = {...before,"source.py":"def calculate_total(x): return x + 1\n"};
  const result = await collectContext(fixture(before,after,[{path:"source.py",status:"modified"}]).snapshot);
  assert.ok(has(result,"caller.py"));
  assert.equal(result.materialGap, true);
  assert.match(result.limitations.join(" "), /raw identifier retrieval hints/i);
  assert.match(result.limitations.join(" "), /do not prove caller relationships/i);
});

test("an unrelated formatted string does not make an otherwise complete Python context material", async () => {
  const before = {"source.py":"def calculate_total(x): return x\n", "caller.py":"answer = calculate_total(4)\n",
    "unrelated.py":'text = f"{unrelated_value}"\n'};
  const after = {...before,"source.py":"def calculate_total(x): return x + 1\n"};
  const result = await collectContext(fixture(before,after,[{path:"source.py",status:"modified"}]).snapshot);
  assert.ok(has(result,"caller.py"));
  assert.equal(has(result,"unrelated.py"),false);
  assert.equal(result.materialGap,false);
});

for (const [label, declaration, caller] of [
  ["Unicode normalization", "def \u212Aelvin(x): return x\n", "answer = Kelvin(1)\n"],
  ["line continuation", "def calculate_total(x): return x\n", "answer = calculate_total(\\\n    1)\n"],
  ["unterminated triple string", "def calculate_total(x): return x\n", 'text = """unterminated calculate_total(1)\n'],
] as const) {
  test(`Python ${label} uses bounded ambiguous retrieval`, async () => {
    const before = {"source.py":declaration, "caller.py":caller};
    const after = {...before,"source.py":declaration.replace("return x", "return x + 1")};
    const result = await collectContext(fixture(before,after,[{path:"source.py",status:"modified"}]).snapshot);
    assert.ok(has(result,"caller.py"));
    assert.equal(result.materialGap,true);
    assert.match(result.limitations.join(" "), /raw identifier retrieval hints/i);
  });
}

test("Python source and inventory budgets and sensitive source remain bounded", async () => {
  const token = "ghp_" + "a".repeat(30);
  const before = {"source.py":"def calculate_total(x): return x\n", "caller.py":"answer = calculate_total(4)\n",
    "credentials.py":"calculate_total(100)\n", [`${token}.py`]:"calculate_total(200)\n",
    "private-content.py":`calculate_total(1)\nvalue = '${token}'\n`};
  const after = {...before,"source.py":"def calculate_total(x): return x + 1\n"};
  const f = fixture(before,after,[{path:"source.py",status:"modified"}]);
  const result = await collectContext(f.snapshot);
  assert.ok(has(result,"caller.py"));
  assert.ok(!f.reads.some(item => item.includes("credentials.py") || item.includes(token)));
  assert.doesNotMatch(JSON.stringify(result),new RegExp(token));
  assert.equal(has(result,"private-content.py"),false);
  assert.equal(result.materialGap,true);

  const many = Object.fromEntries(Array.from({length:65},(_,i) => [`z${String(i).padStart(2,"0")}.py`,"unrelated = 1\n"]));
  const scanned = fixture({...before,...many},{...after,...many},[{path:"source.py",status:"modified"}]);
  const limited = await collectContext(scanned.snapshot);
  assert.match(limited.limitations.join(" "), /64-file scan limit/i);
  assert.equal(limited.materialGap,true);
});

test("excessive Unicode normalization remains a disclosed material gap", async () => {
  const expanding = "\uFDFA".repeat(3700);
  const source = `def calculate_total(x): return x\n${expanding} = 1\n`;
  assert.ok(Buffer.byteLength(source) < 12 * 1024);
  assert.ok(source.normalize("NFKC").length > 64 * 1024);
  const f = fixture({"source.py":source},{"source.py":source.replace("return x","return x + 1")},[{path:"source.py",status:"modified"}]);
  const result = await collectContext(f.snapshot);
  assert.equal(result.materialGap,true);
  assert.doesNotMatch(result.limitations.join(" "),new RegExp(expanding.slice(0,10)));
});

test("the JavaScript retrieval path still includes an unchanged caller", async () => {
  const before = {"source.mjs":"export function total(value) { return value; }\n", "caller.mjs":"import {total} from './source.mjs';\nexport const amount = total(2);\n"};
  const after = {...before,"source.mjs":"export function total(value) { return value + 1; }\n"};
  const result = await collectContext(fixture(before,after,[{path:"source.mjs",status:"modified"}]).snapshot);
  assert.ok(has(result,"caller.mjs"));
  assert.equal(result.materialGap,false);
});

test("Python ambiguity affects a JavaScript review only when the Python candidate is selected", async () => {
  for (const [caller, expected] of [['text = f"{unrelated_value}"\n',false], ['text = f"{compute_total(1)}"\n',true]] as const) {
    const before = {"source.mjs":"export function compute_total(value) { return value; }\n", "consumer.py":caller};
    const after = {...before,"source.mjs":"export function compute_total(value) { return value + 1; }\n"};
    const result = await collectContext(fixture(before,after,[{path:"source.mjs",status:"modified"}]).snapshot);
    assert.equal(has(result,"consumer.py"),expected);
    assert.equal(result.materialGap,expected);
    if (expected) assert.match(result.limitations.join(" "), /raw identifier retrieval hints/i);
  }
});

test("real Git Python retrieval uses pinned source and ignores dirty edits", async t => {
  const repo = mkdtempSync(join(tmpdir(),"perry-python-context-"));
  t.after(() => rmSync(repo,{recursive:true,force:true,maxRetries:3}));
  const env = {PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP,
    GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"};
  const git = (...args:string[]) => execFileSync("git",["-C",repo,...args],{env,encoding:"utf8",windowsHide:true}).trim();
  git("init","--template=","-q"); git("config","user.name","Fixture"); git("config","user.email","fixture@example.invalid"); git("config","core.autocrlf","false");
  writeFileSync(join(repo,"source.py"),"def calculate_total(x): return x\n");
  writeFileSync(join(repo,"caller.py"),"value = calculate_total(4)\n");
  git("add","."); git("commit","-qm","record baseline"); const old = git("rev-parse","HEAD");
  writeFileSync(join(repo,"source.py"),"def calculate_total(x): return x + 1\n");
  git("add","."); git("commit","-qm","record update"); const current = git("rev-parse","HEAD");
  writeFileSync(join(repo,"caller.py"),"DIRTY_CONTEXT_SHOULD_NOT_APPEAR\n");
  const snapshot = await openSnapshot(repo,old,current);
  const result = await collectContext(snapshot);
  const caller = result.files.find(file => file.path === "caller.py" && file.ref === "head");
  assert.ok(caller);
  assert.equal(caller.sha,current);
  assert.equal(caller.text,"value = calculate_total(4)\n");
  assert.doesNotMatch(JSON.stringify(result),/DIRTY_CONTEXT_SHOULD_NOT_APPEAR/);
});
