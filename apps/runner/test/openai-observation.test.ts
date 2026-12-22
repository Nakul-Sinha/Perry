import assert from "node:assert/strict";
import {test} from "node:test";
import {openaiMessage, type OpenAIObservation} from "../src/openai.ts";

const completed = {status:"completed",output:[{type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text:"{}"}]}]};

test("OpenAI observations preserve only validated metadata without changing output", async t => {
  let response: unknown = {...completed,model:"fixture-2026-01-01",usage:{input_tokens:0,output_tokens:23}};
  t.mock.method(globalThis,"fetch",async () => Response.json(response));
  const observations: OpenAIObservation[] = [];
  const send = () => openaiMessage("fixture","instructions","payload","fixture-key",undefined,value => observations.push(value));
  assert.equal(await send(),"{}");
  assert.deepEqual(observations.pop(),{model:"fixture-2026-01-01",inputTokens:0,outputTokens:23});
  response = {...completed,model:"sk-private-token-value",usage:{input_tokens:-1,output_tokens:1.5}};
  assert.equal(await send(),"{}");
  assert.deepEqual(observations.pop(),{model:null,inputTokens:null,outputTokens:null});
  response = {...completed,model:"xoxb-sensitive-fixture",usage:{input_tokens:4,output_tokens:5}};
  assert.equal(await send(),"{}");
  assert.deepEqual(observations.pop(),{model:null,inputTokens:4,outputTokens:5});
  response = {...completed,model:"x".repeat(129),usage:{input_tokens:Number.MAX_SAFE_INTEGER+1,output_tokens:"2"}};
  assert.equal(await send(),"{}");
  assert.deepEqual(observations.pop(),{model:null,inputTokens:null,outputTokens:null});
  response = completed;
  assert.equal(await send(),"{}");
  assert.deepEqual(observations.pop(),{model:null,inputTokens:null,outputTokens:null});
  assert.equal(observations.length,0);
});

test("incomplete responses can report observed usage while transport failures never invent it", async t => {
  let result = Response.json({status:"incomplete",model:"fixture",usage:{input_tokens:17,output_tokens:4},error:{message:"synthetic-private"}});
  t.mock.method(globalThis,"fetch",async () => result);
  const observations: OpenAIObservation[] = [];
  const send = () => openaiMessage("fixture","instructions","payload","fixture-key",undefined,value => observations.push(value));
  await assert.rejects(send(),{message:"OpenAI returned an incomplete or unsupported response."});
  assert.deepEqual(observations.splice(0),[{model:"fixture",inputTokens:17,outputTokens:4}]);
  result = new Response("synthetic-private",{status:500});
  await assert.rejects(send(),{message:"The model endpoint did not return a usable response."});
  assert.deepEqual(observations,[]);
  result = new Response(JSON.stringify({...completed,output:"x".repeat(262145)}),{headers:{"Content-Type":"application/json"}});
  await assert.rejects(send(),{message:"The model response exceeds the transport budget."});
  assert.deepEqual(observations,[]);
});
