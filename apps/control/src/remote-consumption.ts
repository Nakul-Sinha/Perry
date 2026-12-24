import type {Pool, PoolClient} from "pg";
import type {MentionRequest} from "./intake.ts";
import {readRemoteReceipt} from "./remote-receipt.ts";
import {normalizeRemoteBody} from "./remote-normalization.ts";
import {RESULT_BYTES} from "./review-result.ts";

// Initialize only after the mention and remote job tables exist.
export class RemoteConsumptionConnectionError extends Error {
  constructor() {super("Remote consumption transaction could not be rolled back.");}
}

export async function initRemoteConsumption(pool: Pool): Promise<void> {
  await pool.query(`SELECT pg_advisory_xact_lock(185311, 0);
    CREATE TABLE IF NOT EXISTS perry_remote_consumptions (
      mention_id bigint PRIMARY KEY REFERENCES perry_mentions(id) ON DELETE CASCADE,
      remote_job_id uuid NOT NULL UNIQUE REFERENCES perry_remote_jobs(id) ON DELETE CASCADE
    )`);
}

// The worker session already holds its lifecycle and thread fences. Lock the
// mention before the job; do not call this while another transaction is open.
// The session owner must discard the client on RemoteConsumptionConnectionError.
export async function saveRemoteConsumption(client: PoolClient, mentionId: string, actualRequest: MentionRequest,
  assessment: unknown, opaqueReceipt: unknown, signal: AbortSignal): Promise<void> {
  let began = false;
  try {
    signal.throwIfAborted();
    const receipt = readRemoteReceipt(opaqueReceipt);
    if (!receipt || (receipt.request.kind !== "question" && receipt.request.kind !== "review") || !/^[1-9]\d{0,18}$/.test(mentionId) || BigInt(mentionId) > 9223372036854775807n) throw new Error();
    const requestJson = JSON.stringify(actualRequest), receiptRequest = JSON.stringify(receipt.request);
    const proposed = JSON.stringify(assessment), refsJson = JSON.stringify(receipt.refs);
    if (!requestJson || !receiptRequest || !proposed || !refsJson || Buffer.byteLength(proposed) > RESULT_BYTES) throw new Error();
    await client.query("BEGIN"); began = true;
    signal.throwIfAborted();
    const mention = await client.query<{result:unknown; request_match:boolean; prior_job:string|null}>(`
      SELECT m.result, m.request = $2::jsonb AND m.request = $3::jsonb AND m.scope = $4 AND m.comment_id = $5 AND m.state = 'pending' AS request_match,
        (SELECT remote_job_id::text FROM perry_remote_consumptions WHERE mention_id=m.id) AS prior_job
      FROM perry_mentions m WHERE m.id=$1::bigint FOR UPDATE`, [mentionId,requestJson,receiptRequest,JSON.stringify([receipt.request.installationId,receipt.request.repoId,receipt.request.number]),receipt.request.commentId]);
    const saved = mention.rows[0];
    if (!saved || !saved.request_match || saved.result !== null && saved.prior_job !== receipt.jobId
      || saved.result === null && saved.prior_job !== null) throw new Error();
    const job = await client.query<{result:unknown; matches:boolean}>(`
      SELECT result, installation_id=$2 AND repo_id=$3 AND comment_id=$4
        AND request=$5::jsonb AND base_sha=$6 AND head_sha=$7
        AND same_repository IS NOT DISTINCT FROM $8::boolean AND NOT cancelled AS matches
      FROM perry_remote_jobs WHERE id=$1::uuid FOR UPDATE`, [receipt.jobId,receipt.request.installationId,
        receipt.request.repoId,receipt.request.commentId,receiptRequest,receipt.refs.base,receipt.refs.head,
        receipt.refs.sameRepository ?? null]);
    const source = job.rows[0];
    if (!source || !source.matches || source.result === null) throw new Error();
    const normalized = normalizeRemoteBody(receipt.request.kind, receipt.refs, source.result);
    const canonical = JSON.stringify({refs:receipt.refs,bodies:normalized});
    const equal = await client.query<{valid:boolean}>(`SELECT $1::jsonb = $2::jsonb AS valid`, [proposed,canonical]);
    if (!equal.rows[0]?.valid) throw new Error();
    const updated = await client.query(`UPDATE perry_mentions SET result=$2::jsonb
      WHERE id=$1::bigint AND (result IS NULL OR result=$2::jsonb)`, [mentionId,proposed]);
    if (updated.rowCount !== 1) throw new Error();
    if (!saved.prior_job) {
      const linked = await client.query(`INSERT INTO perry_remote_consumptions(mention_id,remote_job_id)
        VALUES ($1::bigint,$2::uuid)`, [mentionId,receipt.jobId]);
      if (linked.rowCount !== 1) throw new Error();
    }
    signal.throwIfAborted();
    await client.query("COMMIT"); began = false;
  } catch {
    if (began) {
      try {await client.query("ROLLBACK");} catch {throw new RemoteConsumptionConnectionError();}
    }
    signal.throwIfAborted();
    throw new Error("Remote consumption could not be recorded.");
  }
}
