import assert from "node:assert/strict";
import {test} from "node:test";
import {mintRemoteReceipt,readRemoteReceipt} from "../src/remote-receipt.ts";
import type {MentionRequest} from "../src/intake.ts";

test("host receipts preserve immutable snapshots and cannot be reconstructed from data", () => {
  const request:MentionRequest = {installationId:"1",repoId:"2",owner:"owner",repo:"repo",number:3,commentId:"4",sender:"user",senderId:"5",kind:"question",text:"question",isPR:true};
  const refs = {base:"a".repeat(40),head:"b".repeat(40),sameRepository:true};
  const jobId = "01234567-89ab-4def-8123-456789abcdef";
  const token = mintRemoteReceipt(jobId,request,refs);
  request.text = "changed"; refs.base = "c".repeat(40);
  const saved = readRemoteReceipt(token)!;
  assert.equal(saved.request.text,"question"); assert.equal(saved.refs.base,"a".repeat(40));
  assert.ok(Object.isFrozen(saved) && Object.isFrozen(saved.request) && Object.isFrozen(saved.refs));
  assert.equal(readRemoteReceipt(JSON.parse(JSON.stringify(token))),undefined);
  assert.equal(readRemoteReceipt({...token}),undefined); assert.equal(readRemoteReceipt(null),undefined);
  for (const bad of ["", "not-a-uuid", "01234567-89ab-1def-8123-456789abcdef"]) assert.throws(() => mintRemoteReceipt(bad,request,refs),/Invalid remote receipt input/);
  assert.throws(() => mintRemoteReceipt(jobId,{...request,repoId:"0"},refs));
  assert.throws(() => mintRemoteReceipt(jobId,request,{...refs,head:"HEAD"}));
  assert.throws(() => mintRemoteReceipt(jobId,{...request,kind:"clarification"},refs));
});
