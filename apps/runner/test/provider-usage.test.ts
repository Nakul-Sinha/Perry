import assert from "node:assert/strict";
import {test} from "node:test";
import {ProviderUsage} from "../src/provider-usage.ts";

test("provider usage distinguishes complete, partial and unobserved attempts", () => {
  const usage = new ProviderUsage();
  assert.deepEqual(usage.snapshot(), {actualModel:null, usage:null});
  const first = usage.begin();
  first({model:"gpt-example-2026-01-01",inputTokens:10,outputTokens:4});
  first({model:"other",inputTokens:999,outputTokens:999});
  assert.deepEqual(usage.snapshot(), {actualModel:"gpt-example-2026-01-01",usage:{status:"reported",inputTokens:10,outputTokens:4}});
  const second = usage.begin();
  assert.deepEqual(usage.snapshot(), {actualModel:null,usage:{status:"partial",inputTokens:10,outputTokens:4}});
  second({model:"gpt-example-2026-01-01",inputTokens:2,outputTokens:3});
  assert.deepEqual(usage.snapshot(), {actualModel:"gpt-example-2026-01-01",usage:{status:"reported",inputTokens:12,outputTokens:7}});
  usage.begin()({model:"other-model",inputTokens:null,outputTokens:5});
  assert.deepEqual(usage.snapshot(), {actualModel:null,usage:{status:"partial",inputTokens:12,outputTokens:12}});
});

test("invalid metadata and overflowing totals remain unknown", () => {
  const usage = new ProviderUsage();
  usage.begin()({model:"secret value",inputTokens:-1,outputTokens:1.5});
  assert.deepEqual(usage.snapshot(), {actualModel:null,usage:null});
  const overflow = new ProviderUsage();
  overflow.begin()({model:"valid-model",inputTokens:Number.MAX_SAFE_INTEGER,outputTokens:0});
  overflow.begin()({model:"valid-model",inputTokens:1,outputTokens:2});
  assert.deepEqual(overflow.snapshot(), {actualModel:"valid-model",usage:{status:"partial",inputTokens:null,outputTokens:2}});
});
