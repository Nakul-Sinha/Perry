import assert from "node:assert/strict";
import {test} from "node:test";
import {opencodeMessage} from "../src/opencode.ts";
import type {ProviderObservation} from "../src/provider-usage.ts";

const completed = {choices:[{finish_reason:"stop",message:{role:"assistant",content:"{}"}}]};
const tokens = {input:10,cache_read:20,cache_write_5m:30,cache_write_1h:40,output:7,reasoning:6};

test("OpenCode observes validated model and token counts without changing output", async t => {
  let response: unknown = {...completed,model:"fixture-20260101",usage:{opencode:{tokens}}};
  t.mock.method(globalThis,"fetch",async () => Response.json(response));
  const observations: ProviderObservation[] = [];
  const send = () => opencodeMessage("fixture","instructions","payload","fixture-key",undefined,value => observations.push(value));
  assert.equal(await send(),"{}");
  assert.deepEqual(observations.pop(),{model:"fixture-20260101",inputTokens:100,outputTokens:7});
  response = {...completed,model:"fixture-2026-01-01",usage:{opencode:{tokens:{input:0,cache_read:0,cache_write_5m:0,cache_write_1h:0,output:0}}}};
  assert.equal(await send(),"{}");
  assert.deepEqual(observations.pop(),{model:"fixture-2026-01-01",inputTokens:0,outputTokens:0});
  for (const bad of [undefined,-1,1.5,"1",Number.MAX_SAFE_INTEGER+1]) {
    response = {...completed,model:"sk-private-fixture",usage:{opencode:{tokens:{...tokens,cache_read:bad,output:bad}}}};
    assert.equal(await send(),"{}");
    assert.deepEqual(observations.pop(),{model:null,inputTokens:null,outputTokens:null});
  }
  response = {...completed,model:"fixture",usage:{opencode:{tokens:{...tokens,input:Number.MAX_SAFE_INTEGER}}}};
  assert.equal(await send(),"{}");
  assert.deepEqual(observations.pop(),{model:"fixture",inputTokens:null,outputTokens:7});
  response = completed;
  assert.equal(await send(),"{}");
  assert.deepEqual(observations.pop(),{model:null,inputTokens:null,outputTokens:null});
  assert.equal(observations.length,0);
});

test("OpenCode observes decoded incomplete responses but not transport failures", async t => {
  let result = Response.json({model:"fixture",usage:{opencode:{tokens}},error:{message:"synthetic-private"}});
  t.mock.method(globalThis,"fetch",async () => result);
  const observations: ProviderObservation[] = [];
  const send = () => opencodeMessage("fixture","instructions","payload","fixture-key",undefined,value => observations.push(value));
  await assert.rejects(send(),{message:"OpenCode returned an incomplete or unsupported response."});
  assert.deepEqual(observations.splice(0),[{model:"fixture",inputTokens:100,outputTokens:7}]);
  result = new Response("synthetic-private",{status:500});
  await assert.rejects(send(),{message:"The model endpoint did not return a usable response."});
  assert.deepEqual(observations,[]);
});
