import assert from "node:assert/strict";
import {test} from "node:test";
import {anthropicBackend} from "../src/model-review.ts";
import {ProviderUsage} from "../src/provider-usage.ts";

const complete = {stop_reason:"end_turn",content:[{type:"text",text:"{}"}]};

test("Anthropic records complete input totals and rejects ambiguous metadata", async t => {
  let response: unknown = {...complete,model:"fixture-20260101",usage:{input_tokens:10,cache_creation_input_tokens:20,cache_read_input_tokens:30,output_tokens:4}};
  t.mock.method(globalThis,"fetch",async () => Response.json(response));
  const usage = new ProviderUsage();
  const call = anthropicBackend("fixture",() => "synthetic-key",undefined,usage);
  assert.equal(await call("investigator","{}"),"{}");
  assert.deepEqual(usage.snapshot(),{actualModel:"fixture-20260101",usage:{status:"reported",inputTokens:60,outputTokens:4}});
  response = {...complete,model:"xoxb-sensitive",usage:{input_tokens:5,cache_creation_input_tokens:null,cache_read_input_tokens:2,output_tokens:6}};
  assert.equal(await call("verifier","{}"),"{}");
  assert.deepEqual(usage.snapshot(),{actualModel:null,usage:{status:"partial",inputTokens:60,outputTokens:10}});
  for (const value of [undefined,-1,1.5,Number.MAX_SAFE_INTEGER+1,"2"]) {
    const other = new ProviderUsage();
    response = {...complete,model:"fixture",usage:{input_tokens:1,cache_creation_input_tokens:value,cache_read_input_tokens:2,output_tokens:3}};
    await anthropicBackend("fixture",() => "synthetic-key",undefined,other)("investigator","{}");
    assert.deepEqual(other.snapshot(),{actualModel:"fixture",usage:{status:"partial",inputTokens:null,outputTokens:3}});
  }
  const overflow = new ProviderUsage();
  response = {...complete,model:"fixture",usage:{input_tokens:Number.MAX_SAFE_INTEGER,cache_creation_input_tokens:1,cache_read_input_tokens:0,output_tokens:3}};
  await anthropicBackend("fixture",() => "synthetic-key",undefined,overflow)("investigator","{}");
  assert.deepEqual(overflow.snapshot(),{actualModel:"fixture",usage:{status:"partial",inputTokens:null,outputTokens:3}});
});

test("Anthropic retains decoded incomplete usage and leaves failed transport unknown", async t => {
  let response = Response.json({stop_reason:"max_tokens",model:"fixture",usage:{input_tokens:2,cache_creation_input_tokens:0,cache_read_input_tokens:0,output_tokens:3}});
  t.mock.method(globalThis,"fetch",async () => response);
  const usage = new ProviderUsage();
  const call = anthropicBackend("fixture",() => "synthetic-key",undefined,usage);
  await assert.rejects(call("investigator","{}"),{message:"The provider returned an incomplete or unsupported reply."});
  assert.deepEqual(usage.snapshot(),{actualModel:"fixture",usage:{status:"reported",inputTokens:2,outputTokens:3}});
  response = new Response("synthetic-private",{status:503});
  await assert.rejects(call("verifier","{}"),{message:"The model endpoint did not return a usable response."});
  assert.deepEqual(usage.snapshot(),{actualModel:null,usage:{status:"partial",inputTokens:2,outputTokens:3}});
  const noKey = new ProviderUsage();
  await assert.rejects(anthropicBackend("fixture",() => undefined,undefined,noKey)("investigator","{}"));
  assert.deepEqual(noKey.snapshot(),{actualModel:null,usage:null});
});
