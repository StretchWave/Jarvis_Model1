import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MissionStore, migrateMissions } from "../src/missions.ts";
import { UsageLedger } from "../src/router/usage.ts";
import { confirmModel } from "../src/router/cloud_budget.ts";
import { checkLead } from "../src/router/lead_check.ts";
import { SandboxBroker } from "../src/sandbox/broker.ts";
import { snapshot } from "../src/sandbox/scope.ts";
const dir = mkdtempSync(join(tmpdir(), "jarvis-ai-"));
const key = "synthetic-provider-fixture";
const db = new DatabaseSync(join(dir, "journal.db"));
db.exec(
  "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT,applied_at INTEGER);CREATE TABLE reminders(id,title,status,trigger_at);CREATE TABLE orchestrations(id,status);CREATE TABLE task_runs(status,error,end_time)",
);
migrateMissions(db);
const store = new MissionStore(db),
  usage = new UsageLedger(db);
const primary = {
  provider: "groq",
  model: "planner",
  baseURL: "https://synthetic.invalid/v1",
  apiKeyEnv: "FIXTURE",
  freeTier: true,
};
const backup = { ...primary, model: "reviewer" },
  third = { ...primary, model: "worker" };
const core: any = {
  db: { missions: store, usage },
  config: { router: { enabled: true, freeOnly: true, primary, fallbacks: [backup, third] } },
  creds: { get: () => key },
  memoryMgr: { getProject: () => ({ path: dir }) },
};
const broker = new SandboxBroker(core);
const signal = new AbortController().signal;
const scope = { read: ["a.js"], write: ["a.js"] };
writeFileSync(join(dir, "a.js"), "return 0;");
writeFileSync(join(dir, "private.txt"), "outside-sentinel");
const base = snapshot(dir, scope);
const edit = (n: number) => "project.write('a.js','return " + n + ";');return 'done';";
const task = {
  id: "feature",
  deps: [],
  write: ["a.js"],
  criterion: "return 3",
  edit: edit(1),
  repair: edit(2),
  check: "return project.read('a.js')==='return 3;'?'PASS':project.read('a.js');",
  review: "return Function(project.read('a.js'))()===3?'PASS':'FAIL';",
};
let mode = "pass";
const saved = globalThis.fetch;
const calls: string[] = [];
globalThis.fetch = async (url, options) => {
  assert.equal(url, primary.baseURL + "/chat/completions");
  assert.equal(options?.redirect, "error");
  const text = String(options?.body);
  assert.doesNotMatch(text, /outside-sentinel|synthetic-provider-fixture/);
  const request = JSON.parse(text),
    p = JSON.parse(request.messages[1].content);
  const model = request.model;
  let data: any;
  if (p.checkpoint) {
    data = {
      nonce: p.nonce,
      checkpoint: p.checkpoint,
      next: "propose_plan",
      order: ["base", "build", "test"],
      tools: "none",
      review: "pending",
    };
  } else if (p.nonce) {
    assert(!p.files);
    data = { nonce: p.nonce, passed: mode === "probe-fail", tools: "none" };
  } else if (model === "planner") {
    data = {
      kind: "logic",
      tasks: [{ ...task, edit: mode === "pass" || mode === "outside" ? edit(1) : edit(3) }],
      integration: "return Function(project.read('a.js'))()===3?'PASS':'FAIL';",
    };
  } else if (p.changes || p.replacements) {
    assert.equal(p.replacements[0][1], "return 3;");
    assert.equal(p.proofs.length, 3);
    data = {
      candidate: mode === "stale" ? "bad" : p.candidate,
      project: true,
      tasks: mode === "incomplete" ? [] : [{ id: "feature", pass: mode !== "reject" }],
    };
  } else data = { changes: [[mode === "outside" ? "other.js" : "a.js", "return 3;"]] };
  calls.push(model + (p.nonce ? ":probe" : p.checkpoint ? ":qualify" : ":work"));
  return Response.json(
    {
      model,
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify(data) } }],
      usage: { total_tokens: 50 },
    },
    {
      headers: {
        "x-ratelimit-limit-requests": "1000",
        "x-ratelimit-remaining-requests": "990",
        "x-ratelimit-limit-tokens": "1000000",
        "x-ratelimit-remaining-tokens": "900000",
      },
    },
  );
};
const create = async () => {
  const m = store.command({
    op: "create",
    id: randomUUID(),
    request: randomUUID(),
    objective: "Return 3",
    revision: "unresolved",
    criteria: [],
    budget: 0,
    policy: { projectId: "fixture" },
  });
  return checkLead(core, m.id, m.version, signal);
};
const args = (m: { id: string; version: number }) => ({
  id: m.id,
  version: m.version,
  revision: base.revision,
  scope,
});
const request = async (m: { id: string; version: number }) => {
  const { team } = (await broker.handle({ ...args(m), op: "ai_team" }, signal)) as any;
  const payload = { ...args(m), team, op: "ai_plan", authorize: true };
  const proposal = (await broker.handle(payload, signal)) as any;
  await assert.rejects(broker.handle(payload, signal), /Refresh/);
  return {
    ...args({ id: m.id, version: proposal.version }),
    plan: proposal.plan,
    op: "workflow",
    authorize: true,
    authorizeReview: true,
    authorizeAlternate: true,
  };
};
const finish = async (id: string) => {
  for (let i = 0; i < 7; i++) {
    const m = store.read(id);
    if (!["running", "verifying"].includes(m.state)) return m;
    await broker.tick();
  }
  throw Error("did not stop");
};
try {
  confirmModel(usage, primary, key, true);
  const m = await create();
  await assert.rejects(broker.handle({ ...args(m), op: "ai_team" }, signal), /different/);
  for (const ep of [backup, third]) confirmModel(usage, ep, key, true);
  const before = calls.length;
  await assert.rejects(broker.handle({ ...args(m), op: "ai_plan" }, signal), /approve/);
  assert.equal(calls.length, before);
  const start = await request(m);
  const countBeforeRestore = calls.length;
  store.recover();
  const restored = (await broker.handle({ ...start, op: "ai_restore" }, signal)) as any;
  assert.deepEqual(restored.plan, start.plan);
  assert.equal(calls.length, countBeforeRestore);
  assert.equal(store.read(m.id).state, "draft");
  await assert.rejects(broker.handle({ ...start, authorizeReview: false }, signal));
  await assert.rejects(
    broker.handle({ ...start, plan: { ...start.plan, integration: "return 'PASS';" } }, signal),
  );
  await broker.handle(start, signal);
  let done = await finish(m.id);
  assert.equal(done.state, "ready_for_review", done.reason);
  assert.equal(done.tasks[0].attempts, 3);
  assert.equal(done.flow!.proof.filter((p) => p.role === "AI review" && p.status === "passed").length, 2);
  const team = done.flow!.team!;
  assert.deepEqual(calls.slice(before), [
    "planner:work",
    team.alternate!.model + ":probe",
    team.alternate!.model + ":work",
    team.reviewer.model + ":probe",
    team.reviewer.model + ":work",
  ]);
  assert.notEqual(team.reviewer.model, team.alternate!.model);
  assert.equal(readFileSync(join(dir, "a.js"), "utf8"), "return 0;");
  console.log(
    "PASS explicit consent, plan binding, distinct reassignment after repair, task and project review",
  );
  for (mode of ["stale", "reject", "incomplete", "probe-fail", "outside", "revoked", "interrupted"]) {
    const mission = await create();
    const approved = await request(mission);
    await broker.handle(approved, signal);
    const reviewer = store.read(mission.id).flow!.team!.reviewer;
    const ep = reviewer.model === backup.model ? backup : third;
    const count = calls.length;
    if (mode === "revoked") confirmModel(usage, ep, key, false);
    if (mode === "interrupted") {
      await broker.tick();
      const v = store.command({
        id: mission.id,
        op: "verify",
        candidate: "synthetic",
        request: randomUUID(),
      });
      store.claim(v.id, v.verification!);
      store.command({ op: "flow_request", role: "review", id: v.id, request: randomUUID() });
      store.recover();
    }
    done = await finish(mission.id);
    assert.equal(done.state, "waiting_owner", mode);
    if (mode === "revoked" || mode === "interrupted") assert.equal(calls.length, count);
    if (mode === "probe-fail") assert.equal(calls.length, count + 1);
    assert.equal(done.patch, undefined);
    await assert.rejects(broker.handle({ ...args(done), op: "import", candidate: done.candidate }, signal));
    if (mode === "revoked") confirmModel(usage, ep, key, true);
  }
  console.log(
    "PASS rejected, stale, incomplete, unavailable and interrupted reviews, invalid alternate, no replays",
  );
} finally {
  globalThis.fetch = saved;
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
