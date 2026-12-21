import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {Pool} from "pg";
import {COMMENT_BUDGET_BYTES} from "@perry/review";
import {Store} from "../src/store.ts";
import {ReportStore} from "../src/report-store.ts";
import {processMention} from "../src/worker.ts";
import {assessmentFixture} from "./support/assessment.ts";

const connectionString = process.env.PERRY_TEST_DATABASE_URL;
const refs = {base: "a".repeat(40), head: "b".repeat(40)};
// Advisory locks span schemas, so this suite needs its own repository scope.
const request = {installationId:"9473182340195", repoId:"3", owner:"example", repo:"repo", number:1, commentId:"10",
  sender:"maintainer", senderId:"4", kind:"review" as const, text:"review", isPR:true};
const options = {appId:"1", origin:"https://perry.example"};

test("protected overflow is durable before publication, retry-stable and fails closed", {skip:!connectionString}, async t => {
  const schema = "perry_publish_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({connectionString});
  const pool = new Pool({connectionString, options:"-c search_path=" + schema, max:6});
  await admin.query("CREATE SCHEMA " + schema);
  t.after(async () => {await pool.end(); try {await admin.query("DROP SCHEMA " + schema + " CASCADE");} finally {await admin.end();}});
  const store = new Store(pool, options), reports = new ReportStore(pool);
  await store.init(); await reports.init();
  for (const origin of ["http://perry.example", "https://perry.example/", "https://perry.example/path", "https://user@perry.example"]) {
    assert.throws(() => new Store(pool, {...options, origin}));
  }
  const assessment = assessmentFixture(refs, {blocked:true});
  const finding = assessment.findings[0]!;
  assessment.findings = Array.from({length:160}, (_, i) => ({...finding, id:"finding-" + i,
    title:i === 0 ? "Injected ` title [link](https://invalid.example)" : finding.title,
    trigger:"A".repeat(500)}));
  const comments = new Map<string,{id:string;body:string}>();
  let loseReceipt = true, evaluations = 0;
  const github = {
    async authorize() {return true;},
    async refs() {return refs;},
    async writeSlot(_r:typeof request, slot:"summary"|"findings"|"answer", body:string, known?:string, canCreate = true,
      _signal?:AbortSignal, reserve?:() => Promise<void>) {
      const existing = comments.get(slot);
      if (known) assert.equal(existing?.id, known);
      if (!existing) assert.ok(canCreate);
      await reserve?.();
      const id = existing?.id ?? String(comments.size + 100);
      if (slot === "findings" && body.includes("/owner/reports/")) {
        const rows = await pool.query("SELECT id,assessment FROM perry_protected_reports");
        assert.equal(rows.rowCount, 1);
        assert.ok(body.includes(rows.rows[0].id));
        assert.deepEqual(rows.rows[0].assessment, assessment);
        assert.ok(Buffer.byteLength(body + `\n\n<!-- perry:${request.installationId}:${request.repoId}:${request.number}:findings -->`) <= COMMENT_BUDGET_BYTES);
      }
      comments.set(slot,{id,body});
      if (slot === "findings" && loseReceipt) {loseReceipt = false; throw new Error("lost receipt");}
      return id;
    },
  };
  const work = () => store.workOne((r,job) => processMention(r,job,github,async () => {evaluations++; return {assessment,summary:"",findings:""};}), request);
  await store.accept("first",request);
  assert.equal(await work(),true);
  const first = comments.get("findings")!.body;
  assert.match(first,/complete protected assessment/);
  assert.match(first,/showing 160/);
  assert.match(first,/`` Injected ` title \[link\]\(https:\/\/invalid\.example\) ``/);
  await pool.query("UPDATE perry_mentions SET available_at=now()");
  assert.equal(await work(),true);
  assert.equal(comments.get("findings")!.body,first);
  assert.equal(evaluations,1);
  assert.match(comments.get("summary")!.body,/HOLD \| 0\/10/);
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM perry_protected_reports")).rows[0].count,1);

  const secret = structuredClone(assessment);
  secret.findings[0]!.trigger = 'password="synthetic-value"';
  const other = {...request, number:2, commentId:"11"};
  await store.accept("second",other);
  const safeGateway = {...github, async writeSlot(_r:typeof request, slot:"summary"|"findings"|"answer", body:string,
    _known?:string, _canCreate?:boolean, _signal?:AbortSignal, reserve?:() => Promise<void>) {
    await reserve?.(); comments.set(slot,{id:slot === "summary" ? "200" : "201",body}); return slot === "summary" ? "200" : "201";
  }};
  await store.workOne((r,job) => processMention(r,job,safeGateway,async () => ({assessment:secret, summary:"",findings:""})), other);
  assert.doesNotMatch(comments.get("findings")!.body,/owner\/reports|synthetic-value/);
  assert.match(comments.get("summary")!.body,/HOLD \| 0\/10/);
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM perry_protected_reports")).rows[0].count,1);

  const stale = {...request, number:3, commentId:"12"};
  let observations = 0;
  const movedGateway = {...safeGateway, async refs() {
    observations++;
    return observations >= 3 ? {...refs,head:"c".repeat(40)} : refs;
  }};
  await store.accept("third",stale);
  await store.workOne((r,job) => processMention(r,job,movedGateway,async () => ({assessment,summary:"",findings:""})),stale);
  assert.doesNotMatch(comments.get("findings")!.body,/owner\/reports/);
  assert.match(comments.get("findings")!.body,/pull request changed/);
  assert.match(comments.get("summary")!.body,/HOLD \| 0\/10/);
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM perry_protected_reports")).rows[0].count,2);
});
