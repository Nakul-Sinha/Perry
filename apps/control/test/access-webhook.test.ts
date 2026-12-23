import assert from "node:assert/strict";
import {createHmac} from "node:crypto";
import {createServer, request} from "node:http";
import {once} from "node:events";
import {test} from "node:test";
import {webhookHandler, type AccessChange} from "../src/intake.ts";

test("signed access change notifications are scoped, validated and retryable", async t => {
  const calls: AccessChange[] = [];
  let fail = false;
  const server = createServer(webhookHandler("fixture", async () => assert.fail(), undefined, async change => {
    if (fail) throw new Error("unavailable");
    calls.push(change);
  })).listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const send = (event: string, value: unknown, valid = true) => new Promise<number>((resolve,reject) => {
    const body = JSON.stringify(value);
    const signature = valid ? createHmac("sha256","fixture").update(body).digest("hex") : "0".repeat(64);
    const req = request({hostname:"127.0.0.1",port:address.port,path:"/webhooks/github",method:"POST",headers:{
      "x-github-event":event,"x-github-delivery":"00000000-1111-2222-3333-444444444444","x-hub-signature-256":"sha256="+signature,
    }},res => {res.resume();res.on("end",() => resolve(res.statusCode!));});
    req.on("error",reject); req.end(body);
  });
  const removed = {action:"removed",installation:{id:1},repositories_removed:[{id:2},{id:3}]};
  assert.equal(await send("installation_repositories",removed,false),401);
  assert.equal(await send("installation_repositories",removed),202);
  assert.equal(await send("installation_repositories",removed),202);
  assert.deepEqual(calls,[{installationId:"1",repositoryIds:["2","3"]},{installationId:"1",repositoryIds:["2","3"]}]);
  assert.equal(await send("installation",{action:"deleted",installation:{id:1}}),202);
  assert.deepEqual(calls.at(-1),{installationId:"1",repositoryIds:null});
  assert.equal(await send("installation",{action:"created",installation:{id:1}}),204);
  assert.equal(await send("installation_repositories",{...removed,repositories_removed:[{id:0}]}),400);
  assert.equal(await send("installation_repositories",{...removed,repositories_removed:Array(1001).fill({id:2})}),202);
  // Event headers are unsigned: a signed unrelated deletion can produce a false hint.
  const ambiguous = {action:"deleted",installation:{id:1},comment:{id:7}};
  assert.equal(await send("installation",ambiguous),202);
  assert.deepEqual(calls.at(-1),{installationId:"1",repositoryIds:null});
  fail = true;
  assert.equal(await send("installation_repositories",removed),503);
});
