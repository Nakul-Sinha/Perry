import type {Pool} from "pg";
import {assertRepositoryActive, repositoryScope} from "./lifecycle-store.ts";
import type {RunnerScope} from "./pairing-store.ts";

export class RetirementError extends Error {
  constructor() {super("Question retirement is unavailable or the selected request is protected.");}
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The caller must stop and drain all compatible control processes and reconcile
// any already-issued external work. This does not establish an age or retention deadline.
export async function retireQuestion(pool: Pool, scope: RunnerScope, mentionId: string): Promise<void> {
  const key = repositoryScope(scope);
  if (!/^[1-9]\d{0,18}$/.test(mentionId) || BigInt(mentionId) > 9223372036854775807n) throw new RetirementError();
  const client = await pool.connect().catch(() => {throw new RetirementError();});
  let discard = false;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL statement_timeout = '5s'");
    const lifecycle = await client.query<{locked:boolean}>("SELECT pg_try_advisory_xact_lock(185308, hashtext($1)) AS locked", [key]);
    if (!lifecycle.rows[0]?.locked) throw new RetirementError();
    await assertRepositoryActive(client, scope);
    // The exclusive lifecycle lease prevents compatible services from changing
    // scope while the thread-specific locks are acquired.
    const selected = await client.query<{scope:string;comment_id:string;request:unknown;result:unknown;state:string}>(
      "SELECT scope,comment_id,request,result,state FROM perry_mentions WHERE id=$1::bigint", [mentionId]);
    const row = selected.rows[0];
    if (!row || !record(row.request) || !record(row.result) || !record(row.result.refs) || !record(row.result.bodies)) throw new RetirementError();
    const request = row.request, refs = row.result.refs, bodies = row.result.bodies;
    if (request.installationId !== scope.installationId || request.repoId !== scope.repoId || request.kind !== "question"
      || typeof request.number !== "number" || !Number.isSafeInteger(request.number) || request.number < 1
      || typeof request.commentId !== "string" || !/^[1-9]\d{0,19}$/.test(request.commentId)
      || row.comment_id !== request.commentId || row.scope !== JSON.stringify([scope.installationId,scope.repoId,request.number])
      || row.state !== "done" || typeof refs.base !== "string" || !/^[a-f0-9]{40}$/.test(refs.base)
      || typeof refs.head !== "string" || !/^[a-f0-9]{40}$/.test(refs.head)
      || typeof bodies.answer !== "string" || !bodies.answer.startsWith("## Perry answer\n\n")) throw new RetirementError();
    for (const namespace of [185300,185301]) {
      const lock = await client.query<{locked:boolean}>("SELECT pg_try_advisory_xact_lock($1, hashtext($2)) AS locked", [namespace,row.scope]);
      if (!lock.rows[0]?.locked) throw new RetirementError();
    }
    const locked = await client.query("SELECT 1 FROM perry_mentions WHERE id=$1::bigint AND scope=$2 AND comment_id=$3 AND state='done' AND request=$4::jsonb AND result=$5::jsonb FOR UPDATE", [mentionId,row.scope,row.comment_id,JSON.stringify(row.request),JSON.stringify(row.result)]);
    if (locked.rowCount !== 1) throw new RetirementError();
    const slot = await client.query<{comment_id:string}>("SELECT comment_id FROM perry_slots WHERE scope=$1 AND name=$2", [row.scope,"answer:"+row.comment_id]);
    if (slot.rowCount !== 1 || !/^[1-9]\d{0,19}$/.test(slot.rows[0]!.comment_id)) throw new RetirementError();
    const dependencies = await client.query<{blocked:boolean}>(`SELECT
      EXISTS(SELECT 1 FROM perry_review_watches WHERE mention_id=$1::bigint) OR
      EXISTS(SELECT 1 FROM perry_protected_reports WHERE mention_id=$1::bigint) OR
      EXISTS(SELECT 1 FROM perry_remote_jobs WHERE installation_id=$2 AND repo_id=$3 AND comment_id=$4) OR
      EXISTS(SELECT 1 FROM perry_deliveries WHERE mention_id=$1::bigint AND
        (installation_id IS DISTINCT FROM $2 OR repo_id IS DISTINCT FROM $3)) AS blocked`, [mentionId,scope.installationId,scope.repoId,row.comment_id]);
    if (dependencies.rows[0]?.blocked !== false) throw new RetirementError();
    const tombstone = await client.query("INSERT INTO perry_mention_tombstones(scope,comment_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [row.scope,row.comment_id]);
    if (tombstone.rowCount !== 1) throw new RetirementError();
    await client.query("DELETE FROM perry_deliveries WHERE mention_id=$1::bigint AND installation_id=$2 AND repo_id=$3", [mentionId,scope.installationId,scope.repoId]);
    const removed = await client.query("DELETE FROM perry_mentions WHERE id=$1::bigint AND scope=$2 AND comment_id=$3 AND state='done'", [mentionId,row.scope,row.comment_id]);
    if (removed.rowCount !== 1) throw new RetirementError();
    await client.query("COMMIT");
  } catch {
    try {await client.query("ROLLBACK");} catch {discard = true;}
    throw new RetirementError();
  } finally {client.release(discard);}
}
