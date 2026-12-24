import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Pool } from "pg";
import { prepareCache } from "./cache.ts";
import { GitHubGateway } from "./github.ts";
import { webhookHandler } from "./intake.ts";
import { approvedCheck, approvedModel, runLocal } from "./local-runner.ts";
import { Store } from "./store.ts";
import { checkReview, processMention } from "./worker.ts";
import { PairingStore } from "./pairing-store.ts";
import { issueCodeFile, PairingFileError, runnerHandler } from "./pairing.ts";
import { RemoteStore } from "./remote-store.ts";
import { awaitRemote, remoteHandler } from "./remote.ts";
import { UsageStore } from "./usage-store.ts";
import { assessmentAdmission, dailyAssessmentLimit } from "./assessment-budget.ts";
import { LifecycleError, LifecycleStore, type ServiceLease } from "./lifecycle-store.ts";
import { createHash } from "node:crypto";
import { ownerConfig } from "./owner-config.ts";
import { OwnerStore } from "./owner-store.ts";
import { OwnerGitHub } from "./owner-github.ts";
import { checkOwnerAccess } from "./owner-access.ts";
import { ownerHttp } from "./owner-http.ts";
import { ReportStore } from "./report-store.ts";
import { RetentionObservationStore } from "./retention-observation.ts";
import { retentionPreview, RetentionPreviewError } from "./retention-preview.ts";
import { AccessReconciliationStore } from "./access-reconciliation.ts";
import { initRemoteConsumption } from "./remote-consumption.ts";
import { retireQuestion } from "./retire-question.ts";

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error("Configure " + name + " before starting Perry.");
  return value;
}

async function main() {
  const installation = required("PERRY_INSTALLATION_ID");
  const repository = required("PERRY_REPOSITORY_ID");
  if (![installation, repository].every(id => /^[1-9]\d{0,19}$/.test(id))) throw new Error("Invalid repository or installation ID.");
  const scope = {installationId: installation, repoId: repository};
  const args = process.argv.slice(2);
  if (["--disconnect", "--connect", "--suspend", "--resume"].includes(args[0] ?? "")) {
    if (args.length !== 1) throw new LifecycleError("Run the repository lifecycle command without arguments for the configured repository.");
    const pool = new Pool({connectionString: required("DATABASE_URL"), connectionTimeoutMillis: 4000});
    try {
      const lifecycle = new LifecycleStore(pool);
      await lifecycle.init();
      if (args[0] === "--disconnect") {
        await lifecycle.disconnect(scope);
        console.log("Disconnected the repository and removed stored review data. Lifecycle and access-change markers, published GitHub comments, local caches and backups have separate retention.");
      } else if (args[0] === "--connect") {
        await lifecycle.connect(scope);
        console.log("Connected the repository. Previous runner identities and stored assessments remain removed. Any suspension remains in effect.");
      } else if (args[0] === "--suspend") {
        await lifecycle.suspend(scope);
        console.log("Suspended repository access. Stored review data and runner identities remain intact.");
      } else {
        await lifecycle.resume(scope);
        console.log("Cleared repository suspension. A disconnected repository remains disconnected.");
      }
    } finally { await pool.end(); }
    return;
  }
  if (args[0] === "--usage") {
    if (args.length !== 1) throw new Error("Configure PERRY_INSTALLATION_ID and PERRY_REPOSITORY_ID, then run --usage without arguments.");
    const limit = dailyAssessmentLimit(process.env.PERRY_DAILY_ASSESSMENT_LIMIT);
    const pool = new Pool({connectionString: required("DATABASE_URL"), connectionTimeoutMillis: 4000});
    try {
      const usage = new UsageStore(pool);
      await usage.init();
      const totals = await usage.totals(scope);
      console.log("UTC day: " + totals.date + "\nAdmitted assessments: " + totals.used
        + "\nDaily limit: " + (limit ?? "unlimited") + "\nCounts include admissions while a limit is enabled.");
    } finally { await pool.end(); }
    return;
  }
  if (args[0] === "--access-status") {
    if (args.length !== 1) throw new Error("Run --access-status without arguments for the configured repository.");
    const pool = new Pool({connectionString: required("DATABASE_URL"), connectionTimeoutMillis: 4000});
    try {
      const access = new AccessReconciliationStore(pool);
      await access.init();
      const revision = await access.current(scope);
      console.log(revision ? "An unverified access-change signal requires investigation. Work is not suspended.\nRevision: " + revision
        : "No access-change signal recorded. This does not confirm current repository access.");
    } finally { await pool.end(); }
    return;
  }
  if (args[0] === "--acknowledge-access") {
    if (args.length !== 2 || !args[1]) throw new Error("Provide the revision shown by --access-status.");
    const pool = new Pool({connectionString: required("DATABASE_URL"), connectionTimeoutMillis: 4000});
    try {
      const access = new AccessReconciliationStore(pool);
      await access.init();
      if (!await access.acknowledge(scope, args[1])) throw new Error("The signal changed or is unavailable. Run --access-status again.");
      console.log("Acknowledged the access-change signal. This does not confirm access or change suspension.");
    } finally { await pool.end(); }
    return;
  }
  if (args[0] === "--retire-question") {
    if (args.length !== 2 || !args[1]) throw new Error("Provide one stored question ID for retirement.");
    const pool = new Pool({connectionString: required("DATABASE_URL"), connectionTimeoutMillis: 4000, statement_timeout: 5000});
    try {
      await retireQuestion(pool, scope, args[1]);
      console.log("Question payload retired. Saved slots and published GitHub comments remain.");
    } finally { await pool.end(); }
    return;
  }
  if (args[0] === "--retention-preview") {
    if (args.length > 2) throw new RetentionPreviewError();
    const pool = new Pool({connectionString: required("DATABASE_URL"), connectionTimeoutMillis: 4000});
    try {
      const sample = await retentionPreview(pool, scope, args[1] ?? "0");
      console.log("Approximate sample only; this does not authorize deletion. Rows may change between pages. Protection details are unavailable.\n" + JSON.stringify(sample));
    } finally { await pool.end(); }
    return;
  }
  if (args[0] === "--issue-pairing" || args[0] === "--revoke-runner") {
    if (args.length !== 2 || !args[1]) throw new Error("Provide a destination file or runner ID.");
    const pool = new Pool({connectionString: required("DATABASE_URL"), connectionTimeoutMillis: 4000});
    let lease: ServiceLease | undefined;
    try {
      const lifecycle = new LifecycleStore(pool);
      await lifecycle.init();
      lease = await lifecycle.holdService(scope);
      const pairs = new PairingStore(pool);
      await pairs.init();
      if (args[0] === "--issue-pairing") {
        await issueCodeFile(pairs, scope, args[1]);
        console.log("Wrote a single-use pairing code valid for ten minutes.");
      } else {
        const revoked = await pairs.revoke(scope, args[1]);
        console.log(revoked ? "Revoked the runner." : "No active matching runner.");
        if (!revoked) process.exitCode = 1;
      }
    } finally { await lease?.close(); await pool.end(); }
    return;
  }
  if (args.length) {
    const [flag, scope, repoId, number, comment] = args;
    if (args.length !== 5 || flag !== "--retry" || scope !== installation || repoId !== repository
      || !/^[1-9]\d*$/.test(number!) || !Number.isSafeInteger(Number(number)) || !/^[1-9]\d*$/.test(comment!)) {
      throw new Error("Configure PERRY_INSTALLATION_ID and PERRY_REPOSITORY_ID to match --retry INSTALLATION_ID REPOSITORY_ID ISSUE_NUMBER COMMENT_ID.");
    }
    const pool = new Pool({connectionString: required("DATABASE_URL"), connectionTimeoutMillis: 4000});
    let lease: ServiceLease | undefined;
    try {
      const lifecycle = new LifecycleStore(pool);
      await lifecycle.init();
      lease = await lifecycle.holdService({installationId: installation, repoId: repository});
      const retried = await new Store(pool).retryFailed(installation, repository, Number(number), comment!);
      console.log(retried ? "Queued the failed request." : "No matching failed request.");
      if (!retried) process.exitCode = 1;
    } finally { await lease?.close(); await pool.end(); }
    return;
  }
  const limit = dailyAssessmentLimit(process.env.PERRY_DAILY_ASSESSMENT_LIMIT);
  const model = approvedModel(process.env);
  const execution = process.env.PERRY_EXECUTION_MODE ?? "local";
  if (!["local","remote"].includes(execution)) throw new Error("Configure PERRY_EXECUTION_MODE as local or remote.");
  if (execution === "remote" && (model || process.env.PERRY_TEST_PATH || process.env.PERRY_TEST_MODULE || process.env.PERRY_TEST_SOURCES)) {
    throw new Error("Configure PERRY_EXECUTION_MODE remote with model and check settings on the paired runner.");
  }
  const cache = execution === "local" ? resolve(required("PERRY_CACHE_DIR")) : "";
  const signingSecret = required("PERRY_WEBHOOK_SECRET");
  const ownerSettings = ownerConfig(process.env);
  const check = approvedCheck(process.env.PERRY_TEST_PATH, process.env.PERRY_TEST_MODULE, process.env.PERRY_TEST_SOURCES?.split(","));
  const port = Number(process.env.PERRY_PORT ?? "3000");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PERRY_PORT.");
  const pool = new Pool({ connectionString: required("DATABASE_URL"), max: 6, connectionTimeoutMillis: 4000, statement_timeout: 5000 });
  pool.on("error", () => console.error("An idle database connection closed."));
  let lease: ServiceLease | undefined;
  let stop = () => {};
  const leaseLost = () => {
    console.error("The repository service lease closed. Stopping Perry.");
    process.exitCode = 1;
    stop();
  };
  const pending = new Set<Promise<void>>();
  try {
    const lifecycle = new LifecycleStore(pool);
    await lifecycle.init();
    lease = await lifecycle.holdService(scope);
    const github = new GitHubGateway({
      appId: required("PERRY_APP_ID"), botId: required("PERRY_BOT_ID"),
      privateKey: await readFile(required("PERRY_APP_KEY_FILE"), "utf8"),
    });
    const store = new Store(pool, ownerSettings ? {appId: required("PERRY_APP_ID"), origin: ownerSettings.origin} : undefined);
    await store.init();
    const retentionObservations = new RetentionObservationStore(pool);
    const accessReconciliation = new AccessReconciliationStore(pool);
    await accessReconciliation.init();
    let lastAccessWarning = 0;
    const warnAccess = () => {
      const now = Date.now();
      if (now - lastAccessWarning < 60_000) return;
      lastAccessWarning = now;
      console.error("An unverified access-change signal requires investigation. Work is not suspended.");
    };
    if (await accessReconciliation.status(scope)) warnAccess();
    const reports = ownerSettings ? new ReportStore(pool) : undefined;
    await reports?.init();
    const usage = new UsageStore(pool);
    if (limit !== undefined) await usage.init();
    const pairs = new PairingStore(pool);
    await pairs.init();
    const ownerScope = {appId: required("PERRY_APP_ID"), ...scope};
    const owners = ownerSettings ? new OwnerStore(pool, ownerSettings.vault) : undefined;
    await owners?.init();
    const ownerRoutes = owners && ownerSettings ? ownerHttp({scope: ownerScope, origin: ownerSettings.origin,
      callbackUrl: ownerSettings.origin + "/owner/callback", store: owners, pairs, ...(reports ? {reports} : {}),
      github: new OwnerGitHub({clientId: ownerSettings.clientId, callbackUrl: ownerSettings.origin + "/owner/callback",
        clientSecret: ownerSettings.clientSecret}),
      currentAccess: async ({userId, userToken}) => {
        try {
          const installationToken = await github.ownerAccessToken(scope, shutdown.signal);
          return checkOwnerAccess({...ownerScope, expectedUserId: userId, designatedOwnerIds: ownerSettings.ownerIds,
            userToken, installationToken});
        } catch {return {access: "unavailable"};}
      },
    }) : undefined;
    const runners = runnerHandler(pairs, scope);
    const remote = new RemoteStore(pool);
    await remote.init();
    await initRemoteConsumption(pool);
    let stopping = false;
    const shutdown = new AbortController();
    const jobs = remoteHandler(pairs,remote,github,scope,shutdown.signal);
    const intake = webhookHandler(signingSecret, async (delivery, request) => {
      if (request.installationId === installation && request.repoId === repository) await store.accept(delivery, request);
    }, owners ? async (delivery, userId) => {
      await owners.revokeUser(ownerScope.appId, userId, createHash("sha256").update(delivery).digest("hex"));
    } : undefined, async change => {
      if (change.installationId === installation && (change.repositoryIds === null || change.repositoryIds.includes(repository))) {
        await accessReconciliation.mark(scope);
        warnAccess();
      }
    });
    const server = createServer((req, res) => {
      if (shutdown.signal.aborted) { res.writeHead(503).end(); return; }
      if (req.method === "GET" && req.url === "/health/live") { res.writeHead(200).end("ok"); return; }
      if (req.method === "GET" && req.url === "/health/ready") {
        void pool.query("SELECT 1").then(
          () => res.writeHead(200).end("ready"),
          () => res.writeHead(503).end("unavailable"),
        );
        return;
      }
      const handler = req.url?.startsWith("/owner/") && ownerRoutes ? ownerRoutes
        : req.url?.startsWith("/runners/jobs/") ? jobs : req.url?.startsWith("/runners/") ? runners : intake;
      const task = handler(req, res).catch(() => { if (!res.headersSent) res.writeHead(503, {"Cache-Control": "no-store"}); res.end(); })
        .finally(() => { pending.delete(task); });
      pending.add(task);
    });
    server.headersTimeout = 10_000;
    server.requestTimeout = 15_000;
    stop = () => {
      if (stopping) return;
      stopping = true;
      shutdown.abort();
      server.close();
      server.closeAllConnections();
    };
    lease.signal.addEventListener("abort", leaseLost, {once: true});
    lease.signal.throwIfAborted();
    await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", done); });
    lease.signal.throwIfAborted();
    console.log("Perry control listening on 127.0.0.1:" + port);
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    const maintenance = async () => {
      let ownerCleanupDue = 0;
      let pairingCleanupDue = 0;
      let retentionObservationDue = 0;
      while (!stopping) {
        try { await store.pollOne(scope, watch => checkReview({...watch, signal: AbortSignal.any([watch.signal, shutdown.signal])}, github)); }
        catch { if (!stopping) console.error("Review freshness checking will retry."); }
        if (owners && Date.now() >= ownerCleanupDue && !stopping) {
          ownerCleanupDue = Date.now() + 5 * 60_000;
          try { await owners.cleanup(); }
          catch { if (!stopping) console.error("Expired owner session cleanup will retry."); }
        }
        if (Date.now() >= pairingCleanupDue && !stopping) {
          pairingCleanupDue = Date.now() + 5 * 60_000;
          try { await pairs.cleanupExpired(scope); }
          catch { if (!stopping) console.error("Expired pairing code cleanup will retry."); }
        }
        if (Date.now() >= retentionObservationDue && !stopping) {
          retentionObservationDue = Date.now() + 5 * 60_000;
          try { await retentionObservations.observe(scope); }
          catch { if (!stopping) console.error("Review retention observation will retry."); }
        }
        await sleep(5000, undefined, {signal:shutdown.signal}).catch(() => {});
      }
    };
    const work = async () => {
      while (!stopping) {
        try {
          const active = await store.workOne(async (request, job) => {
            const currentJob = {...job, signal: AbortSignal.any([job.signal, shutdown.signal])};
            return processMention(request, currentJob, github, async (r, refs, signal) => {
              const denied = await assessmentAdmission(usage, r, refs, limit, signal);
              if (denied) return denied;
              if (execution === "remote") return awaitRemote(remote,r,refs,signal);
              const token = await github.sourceToken(r, signal);
              const repo = await prepareCache(cache, r, refs, token, signal);
              return runLocal(repo, r, refs, signal, model, check);
            });
          }, scope);
          if (!active) await sleep(500);
        } catch {
          if (!stopping) {
            console.error("The queue worker lost its connection. Retrying.");
            await sleep(2000);
          }
        }
      }
    };
    await Promise.all([work(), work(), maintenance()]);
  } finally {
    stop();
    await Promise.allSettled(pending);
    lease?.signal.removeEventListener("abort", leaseLost);
    await lease?.close();
    await pool.end();
  }
}

main().catch(error => {
  const message = error instanceof PairingFileError || error instanceof LifecycleError || error instanceof RetentionPreviewError || error instanceof Error && error.message.startsWith("Configure PERRY_") ? error.message : "Perry control could not start. Check the database, App configuration and port.";
  console.error(message);
  process.exitCode = 1;
});
