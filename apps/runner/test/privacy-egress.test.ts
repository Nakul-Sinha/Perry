import assert from "node:assert/strict";
import test from "node:test";
import type {Snapshot} from "../src/contracts.ts";
import {inspect} from "../src/inspect.ts";
import {collectContext} from "../src/model-context.ts";
import {investigate} from "../src/model-review.ts";
import {answerQuestion} from "../src/answer.ts";
import {summarizeSourceChanges} from "../src/source-summary.ts";
import {inspectImports} from "../src/module-imports.ts";
import {collectTestEvidence} from "../src/test-evidence.ts";
import {collectSourceSetEvidence} from "../src/source-set-evidence.ts";
import {privateReviewPath} from "../src/summary-privacy.ts";
import type {RepositoryPolicy} from "../src/repository-policy.ts";

const base="1".repeat(40),head="2".repeat(40);
function fixture(before:Record<string,string>,after:Record<string,string>,changes:Snapshot["changes"]):Snapshot {
  return {base,merge_base:base,head,changes,listPaths:async ref=>Object.keys(ref === "head" ? after : before),
    read:async(ref,path) => {const value=(ref === "head" ? after : before)[path];return value === undefined ? {kind:"missing"} : {kind:"text",text:value};}};
}

test("path privacy detects token values and credential-designated names without blocking common paths",()=>{
  for (const path of [".env", ".env.example", ".envrc", "tests/fixtures/password.json", "src/passwords/config.js", "src/api-key.js", "src/ghp_"+"A".repeat(30)+".js"]) assert.equal(privateReviewPath(path),true,path);
  for (const path of [".github/workflows/check.yml", "tests/fixtures/cart.js", "src/handler.js", "docs/tokenization.md"]) assert.equal(privateReviewPath(path),false,path);
});

test("manifest script and dependency identifiers stay out of summaries and findings",async()=>{
  const secret="ghp_"+"A".repeat(30);
  const before={"package.json":JSON.stringify({scripts:{build:"echo old"},dependencies:{react:"1.0.0"}})};
  const after={"package.json":JSON.stringify({scripts:{build:"npm run apiKey",accessKey:"npm run absent",lint:"npm run missing"},
    dependencies:{react:"2.0.0",[secret]:"1.0.0"}})};
  const result=await inspect(fixture(before,after,[{path:"package.json",status:"modified"}]));
  assert.doesNotMatch(JSON.stringify(result),/apiKey|accessKey|ghp_A{30}/);
  assert.match(result.changes.join(" "),/react/); assert.match(result.changes.join(" "),/withheld/);
  assert.ok(result.findings.some(item=>item.title.includes("missing")));
  assert.equal(result.coverage[0]!.disposition,"incomplete");assert.match(result.coverage[0]!.reason,/privacy filter/);
});

test("JS and TypeScript declaration facts with private identifiers are withheld",async()=>{
  for (const extension of ["mjs","ts"]) {
    const path=`src/handler.${extension}`, before={[path]:"export function customerPassword() {}\n"},after={[path]:"export async function customerPassword() {}\n"};
    const result=await summarizeSourceChanges(fixture(before,after,[{path,status:"modified"}]));
    assert.doesNotMatch(JSON.stringify(result),/customerPassword/);assert.match(result.limitations.join(" "),/withheld/);
  }
});

test("unchanged private importers and private imported names cannot become findings",async()=>{
  for (const mode of ["importer","binding"] as const) for (const deletion of [false,true]) {
    const provider="src/provider.mjs",consumer=mode === "importer" ? "src/passwords/client.mjs" : "src/client.mjs";
    const name=mode === "binding" ? "apiKey" : "ordinary";
    const before={[provider]:`export const ${name} = 1;\n`,[consumer]:`import {${name}} from './provider.mjs';\n`};
    const after:Record<string,string> = {[consumer]:before[consumer]!};
    if (!deletion) after[provider]="export const replacement = 1;\n";
    // The credential directory is one level down, so use its actual relative import.
    if (mode === "importer") before[consumer]=after[consumer]="import {ordinary} from '../provider.mjs';\n";
    const result=await inspectImports(fixture(before,after,[{path:provider,status:deletion ? "deleted" : "modified"}]));
    assert.deepEqual(result.findings,[]);assert.match(result.limitations.join(" "),/privacy filter/);
    assert.doesNotMatch(JSON.stringify(result),/apiKey|passwords\/client/);
  }
});

test("private selected runtime paths are withheld before any source or sandbox access",async()=>{
  const never=async()=>{throw new Error("unexpected access");};
  const snapshot:Snapshot={base,merge_base:base,head,changes:[],read:never};
  for (const result of [await collectTestEvidence(snapshot,"tests/passwords/cart.test.mjs",never),
    await collectSourceSetEvidence(snapshot,"tests/cart.test.mjs",["src/api-key.mjs"],never)]) {
    assert.deepEqual(result.checks,[]);assert.match(result.notes.join(" "),/privacy filter/);
    assert.doesNotMatch(JSON.stringify(result),/passwords|api-key/);
  }
});

test("single-file sensitive source never reaches numbered context or a provider",async()=>{
  const path="src/cart.js",before={[path]:'export const token = "synthetic-private-value";\n'},
    after={[path]:'export const token = "synthetic-private-value";\nexport const total = 2;\n'};
  const context=await collectContext(fixture(before,after,[{path,status:"modified"}]));
  assert.equal(context.materialGap,true);assert.doesNotMatch(JSON.stringify(context.files),/synthetic-private-value/);
  let called=false;
  await investigate(context.files,async()=>{called=true;return "{}";});
  assert.equal(called,false);
});

test("compound sensitive assignments withhold selected source before a provider",async()=>{
  const path="src/cart.ts";
  for (const [sourcePath,secret] of [[path,'const customerpassword = "synthetic-private-value";'],
    [path,'const customerPassword: string = "synthetic-private-value";'], [path,'const customerPassword = `synthetic-private-value`;'],
    [path,'const customerPassword =\n`synthetic-private-value\nmore`;'], ["src/cart.py",'customerPassword = """synthetic-private-value\nmore"""']]) {
    const context=await collectContext(fixture({[sourcePath!]:secret!},{[sourcePath!]:secret!},[{path:sourcePath!,status:"modified"}]));
    assert.equal(context.materialGap,true);assert.doesNotMatch(JSON.stringify(context.files),/synthetic-private-value/);
    let called=false;await investigate(context.files,async()=>{called=true;return "{}";});assert.equal(called,false);
  }
  const safe="// Passwords protect accounts.\nconst subtotal: string = `available`;";
  const context=await collectContext(fixture({[path]:safe},{[path]:safe},[{path,status:"modified"}]));
  assert.match(JSON.stringify(context.files),/subtotal/);
});

test("question source and synthetic model answers with bare token values are withheld",async()=>{
  const path="src/cart.js", secret='token = "synthetic-private-value"';
  const bad=fixture({[path]:secret},{[path]:secret},[]);
  for (const model of [undefined,"fixture"]) {
    let invoked=false;
    const result=await answerQuestion(bad,"Where is token?",model,()=>{invoked=true;throw new Error("unexpected provider");});
    assert.equal(invoked,false);assert.doesNotMatch(result,/synthetic-private-value/);
  }
  const safe=fixture({[path]:"export const total = 1;"},{[path]:"export const total = 1;"},[]);
  const answer=await answerQuestion(safe,"Where is total?","fixture",()=>async()=>JSON.stringify({answer:secret,citations:[0]}));
  assert.doesNotMatch(answer,/synthetic-private-value/);
});

test("private approved planning paths never reach the question reader or provider",async()=>{
  const secret="docs/password.md",safe="docs/intent.md";
  const before={[secret]:"The reservation requires a private control.",[safe]:"The reservation requires idempotency."};
  const snapshot=fixture(before,{},[]),read=snapshot.read;
  snapshot.read=async(ref,path)=>{assert.notEqual(path,secret);return read(ref,path);};
  const policy:RepositoryPolicy={version:1,review:{profile:null,planningPaths:["docs/*.md"],maxMinutes:20},
    sync:{reconcileIntervalSeconds:300,localCommitHints:false},execution:{profile:null,checks:[],experiments:[],networkPolicy:"none"}};
  let invoked=false;
  const answer=await answerQuestion(snapshot,"reservation", "fixture",()=>async(_role,payload)=>{
    invoked=true;assert.doesNotMatch(payload,/password|private control/);
    const input=JSON.parse(payload);assert.equal(input.excerpts[0].path,safe);
    return JSON.stringify({answer:"The reservation requires idempotency.",citations:[0]});
  },policy);
  assert.equal(invoked,true);assert.match(answer,/withheld by the privacy filter/);assert.doesNotMatch(answer,/password|private control/);
});

test("historical questions exclude private changed paths before acquisition",async()=>{
  const hidden="src/password.ts",safe="src/cart.js";
  const before={[hidden]:"export const subtotal = 1;",[safe]:"export const subtotal = 1;"};
  const after={[hidden]:"export const subtotal = 2;",[safe]:"export const subtotal = 2;"};
  const snapshot=fixture(before,after,[{path:hidden,status:"modified"},{path:safe,status:"modified"}]);
  snapshot.history=async(paths)=>{
    assert.ok(paths.includes(safe));assert.ok(!paths.includes(hidden));
    return {anchor:base,limitations:[],changes:[{sha:"3".repeat(40),parent:"4".repeat(40),path:safe,
      before:{kind:"text",text:"export const subtotal = 0;"},after:{kind:"text",text:"export const subtotal = 1;"}}]};
  };
  let invoked=false;
  const answer=await answerQuestion(snapshot,"How did subtotal change before?","fixture",()=>async(_role,payload)=>{
    invoked=true;assert.doesNotMatch(payload,/password/);
    return JSON.stringify({answer:"The prior subtotal changed.",citations:[],historyCitations:[0]});
  });
  assert.equal(invoked,true);assert.doesNotMatch(answer,/password/);
});

test("Q&A withholds identifier-shaped names but retains ordinary password prose",async()=>{
  const path="README.md",source="Passwords protect the account. A password is useful.\nThe customerPassword and customerpassword variables store private data.\n";
  const snapshot=fixture({[path]:source},{[path]:source},[]);
  let payloadSeen="";
  const result=await answerQuestion(snapshot,"What is a password?","fixture",()=>async(_role,payload)=>{
    payloadSeen=payload;return JSON.stringify({answer:"Passwords protect the account. A password is useful.",citations:[0]});
  });
  assert.match(result,/Passwords protect/);assert.doesNotMatch(payloadSeen,/customerpassword/i);assert.doesNotMatch(result,/customerpassword/i);
  for (const name of ["customerPassword","customerpassword"]) {
    const bad=await answerQuestion(snapshot,"What is a password?","fixture",()=>async()=>JSON.stringify({answer:`Use ${name}.`,citations:[0]}));
    assert.doesNotMatch(bad,/customerpassword/i);
  }
  const noModel=await answerQuestion(snapshot,"What is a password?");assert.doesNotMatch(noModel,/customerpassword/i);
  const dependency=fixture({"package.json":'{"dependencies":{"customerpassword":"1.0.0"}}'},
    {"package.json":'{"dependencies":{"customerpassword":"1.0.0"}}'},[]);
  const answer=await answerQuestion(dependency,"What version of customerpassword is declared in package.json?");
  assert.doesNotMatch(answer,/customerpassword/);assert.match(answer,/did not establish an answer/);
});

test("comparison blocks with private identifiers do not reach the model",async()=>{
  const path="src/cart.js",before={[path]:"const customerPassword = 1;\n"},after={[path]:"const customerPassword = 2;\n"};
  let invoked=false;
  const answer=await answerQuestion(fixture(before,after,[{path,status:"modified"}]),"What changed in this PR in src/cart.js?","fixture",()=>{
    invoked=true;throw new Error("unexpected provider");});
  assert.equal(invoked,false);assert.doesNotMatch(answer,/customerPassword/);
});

test("question fragments cannot assemble a credential across excerpts or the model answer",async()=>{
  const prefix="ghp_", suffix="A".repeat(30);
  const files={"notes/one.js":`// cart ${prefix}`,"notes/two.js":`${suffix} // cart`};
  const snapshot=fixture(files,files,[]);
  let invoked=false;
  const withheld=await answerQuestion(snapshot,"Where is cart?","fixture",()=>{invoked=true;throw new Error("unexpected provider");});
  assert.equal(invoked,false);assert.doesNotMatch(withheld,/ghp_|A{30}/);assert.match(withheld,/privacy filter/);
  const noModel=await answerQuestion(snapshot,"Where is cart?");assert.doesNotMatch(noModel,/ghp_|A{30}/);
  const single=fixture({"notes/one.js":files["notes/one.js"]},{"notes/one.js":files["notes/one.js"]},[]);
  const reply=await answerQuestion(single,"Where is cart?","fixture",()=>async()=>JSON.stringify({answer:suffix,citations:[0]}));
  assert.doesNotMatch(reply,/ghp_|A{30}/);
  const clean={"notes/one.js":"// cart total", "notes/two.js":"// cart items"};
  let sent=false;
  const result=await answerQuestion(fixture(clean,clean,[]),"Where is cart?","fixture",()=>async(_role,payload)=>{
    sent=true;assert.match(payload,/total/);assert.match(payload,/items/);return JSON.stringify({answer:"The cart has a total and items.",citations:[0,1]});
  });
  assert.equal(sent,true);assert.match(result,/cart has a total and items/);
});
