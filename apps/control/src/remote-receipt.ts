import type {MentionRequest} from "./intake.ts";
import type {Refs} from "./worker.ts";

export type RemoteReceipt = Readonly<object>;
export type RemoteReceiptData = Readonly<{jobId:string; request:Readonly<MentionRequest>; refs:Readonly<Refs>}>;
const receipts = new WeakMap<RemoteReceipt, RemoteReceiptData>();
const id = /^[1-9]\d{0,19}$/;
const sha = /^[a-f0-9]{40}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

// This module is a host-internal authority boundary, not a sandbox for host code.
// Runner and model data must never be allowed to call mint directly.
export function mintRemoteReceipt(jobId:string, request:MentionRequest, refs:Refs): RemoteReceipt {
  if (typeof jobId !== "string" || !uuid.test(jobId) || !request || !refs
    || ![request.installationId,request.repoId,request.commentId,request.senderId].every(value => typeof value === "string" && id.test(value))
    || !Number.isSafeInteger(request.number) || request.number < 1
    || ![request.owner,request.repo,request.sender].every(value => typeof value === "string" && value.length > 0 && value.length <= 100)
    || !["review","question"].includes(request.kind) || typeof request.text !== "string" || !request.text.trim() || request.text.length > 16384
    || typeof request.isPR !== "boolean" || typeof refs.base !== "string" || !sha.test(refs.base)
    || typeof refs.head !== "string" || !sha.test(refs.head)
    || (refs.sameRepository !== undefined && typeof refs.sameRepository !== "boolean")) throw new Error("Invalid remote receipt input.");
  const snapshot = Object.freeze({jobId, request:Object.freeze({installationId:request.installationId,repoId:request.repoId,
    owner:request.owner,repo:request.repo,number:request.number,commentId:request.commentId,sender:request.sender,
    senderId:request.senderId,kind:request.kind,text:request.text,isPR:request.isPR}),
    refs:Object.freeze({base:refs.base,head:refs.head,...(refs.sameRepository === undefined ? {} : {sameRepository:refs.sameRepository})})});
  const receipt:RemoteReceipt = Object.freeze({});
  receipts.set(receipt,snapshot);
  return receipt;
}

export function readRemoteReceipt(receipt:unknown): RemoteReceiptData | undefined {
  return typeof receipt === "object" && receipt !== null ? receipts.get(receipt) : undefined;
}

const bodyReceipts = new WeakMap<object, RemoteReceipt>();
export function attachRemoteReceipt<T extends object>(body:T, receipt:RemoteReceipt): T {
  if (!receipts.has(receipt)) throw new Error("Invalid remote receipt.");
  bodyReceipts.set(body,receipt);
  return body;
}
export function receiptForRemoteBody(body:unknown): RemoteReceipt | undefined {
  return typeof body === "object" && body !== null ? bodyReceipts.get(body) : undefined;
}
