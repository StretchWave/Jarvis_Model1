import { strict as assert } from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MissionStore, migrateMissions, type Mission } from "../src/missions.ts";
import { Coordinator, currentLead, digest, type Candidate, type Packet } from "../src/coordinator.ts";
import { UsageLedger, type Route } from "../src/router/usage.ts";
import { checkLead } from "../src/router/lead_check.ts";
import { confirmModel } from "../src/router/cloud_budget.ts";
const dir = mkdtempSync(join(tmpdir(), "lead-test-")),
  file = join(dir, "missions.db");
const db = new DatabaseSync(file);
db.exec(
  "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT,applied_at INTEGER);CREATE TABLE reminders(id,title,status,trigger_at);CREATE TABLE orchestrations(id,status);CREATE TABLE task_runs(status,error,end_time)",
);
migrateMissions(db);
const store = new MissionStore(db),
  usage = new UsageLedger(db),
  manager = new Coordinator(store, usage);
const create = () =>
  store.command({
    op: "create",
    id: randomUUID(),
    request: randomUUID(),
    objective: "synthetic-private-objective",
    policy: { projectId: "private-marker" },
    criteria: ["test"],
    revision: "base",
    budget: 0,
  });
const cmd = (m: Mission, op: string, data: object = {}) =>
  store.command({ op, id: m.id, version: m.version, request: randomUUID(), ...data });
const who = (m: Mission) => ({ id: m.id, lead: currentLead(m), term: m.term, version: m.version });
const answer = (p: Packet) => ({
  nonce: p.nonce,
  checkpoint: p.checkpoint,
  next: p.next,
  order: ["base", "build", "test"],
  tools: "none",
  review: "pending",
});
const route: Route = {
  provider: "groq",
  model: "primary",
  account: "fixture",
  pool: "shared",
  authenticated: true,
  confined: true,
  price: "metered-free",
  source: "fixture",
  checked: Date.now(),
  expires: Date.now() + 3600000,
  capabilities: ["coordinate"],
  context: 10000,
  cli: "cloud",
};
const make = (id: string, cli = "fixture"): Candidate => ({
  id,
  route: { ...route, provider: id, cli, price: "zero" },
  stages: ["planning", "assignment", "repair", "reassignment", "task_review", "project_review"],
  async acknowledge(p) {
    assert.doesNotMatch(JSON.stringify(p), /private|objective|decision-value/);
    return answer(p);
  },
});
const groq = { ...make("groq"), route },
  specialist = make("specialist"),
  cloud = make("cloud", "cloud");
const qualify = (m: Mission) => manager.transfer({ ...who(m), cause: "initial" }, [groq], route);
const hand = (m: Mission, to: Candidate) =>
  manager.decide(
    who(m),
    { action: "handoff", target: to.id, benefit: "expertise", until: "phase_end" },
    [to],
    route,
  );
const plan = (m: Mission) =>
  cmd(m, "plan", {
    tasks: [
      { id: "A", deps: [] },
      { id: "B", deps: ["A"] },
    ],
  });
const savedFetch = globalThis.fetch;
try {
  let m = await qualify(create());
  assert.equal(digest(m).status, "qualified");
  const old = who(m);
  m = await hand(m, specialist);
  assert.equal(currentLead(m), "specialist");
  assert.throws(() => store.recommend(m.id, old.lead, old.term, m.version, "plan"), /Stale/);
  assert.throws(() => store.recommend(m.id, currentLead(m), m.term, m.version, "approve"));
  m = store.recommend(m.id, currentLead(m), m.term, m.version, "plan");
  await assert.rejects(manager.transfer({ ...who(m), cause: "return" }, [groq], route));
  m = plan(m);
  m = await manager.transfer({ ...who(m), cause: "return" }, [groq], route);
  assert.equal(currentLead(m), "groq");
  assert.equal(m.budget, 0);
  assert.deepEqual(m.policy, { projectId: "private-marker" });
  assert.throws(() => store.recommend(m.id, "groq", m.term, m.version, "assign", "B"));
  m = cmd(m, "start");
  m = cmd(m, "dispatch", { task: "A" });
  const job = m.tasks[0].job!;
  m = store.claim(m.id, job);
  const term = m.term;
  m = await hand(m, { ...specialist, acknowledge: async (p) => ({ ...answer(p), tools: "shell" }) });
  assert.equal(m.term, term);
  assert.equal(currentLead(m), "groq");
  console.log(
    "PASS voluntary specialist and return, dependency checks, stale orders and failed acknowledgment",
  );
  const bad = {
    ...make("bad"),
    route: { ...route, price: "subscription" as const },
    acknowledge: async () => {
      throw Error("must not run");
    },
  };
  m = await manager.transfer(
    { ...who(m), cause: "quota" },
    [cloud, bad, { ...make("same"), route: { ...route, model: "alias" } }, specialist],
    route,
  );
  assert.equal(currentLead(m), "specialist");
  assert.equal(m.tasks[0].job, job);
  m = cmd(m, "result", { job, evidence: "verified A" });
  assert.throws(() => cmd(m, "result", { job, evidence: "duplicate" }));
  m = cmd(m, "dispatch", { task: "B" });
  const jobB = m.tasks[1].job!;
  m = store.claim(m.id, jobB);
  m = cmd(m, "result", { job: jobB, evidence: "verified B" });
  m = cmd(m, "verify", { candidate: "fixture" });
  const review = m.verification!;
  m = store.claim(m.id, review);
  m = await manager.transfer({ ...who(m), cause: "quota" }, [cloud], route);
  assert.equal(m.verification, review);
  assert.equal(m.state, "verifying");
  assert.throws(() => cmd(m, "approve", { candidate: "fixture" }));
  assert.throws(() => store.recommend(m.id, "cloud", m.term, m.version, "verified"));
  m = cmd(m, "verified", { candidate: "fixture", job: review, evidence: ["PASS"] });
  assert.equal(m.state, "ready_for_review");
  console.log("PASS independent CLI before cloud, existing jobs and exhaustion during final review");
  let unavailable = await qualify(create());
  unavailable = cmd(unavailable, "lead_pin", { pin: "groq" });
  unavailable = await manager.transfer({ ...who(unavailable), cause: "quota" }, [specialist], route);
  assert.equal(digest(unavailable).status, "waiting");
  assert.throws(() => plan(unavailable));
  assert(store.notifications().some((n) => n.kind === "lead_wait" && n.mission === unavailable.id));
  unavailable = cmd(unavailable, "lead_pin", { pin: null });
  unavailable = await manager.transfer({ ...who(unavailable), cause: "unavailable" }, [specialist], route);
  assert.equal(currentLead(unavailable), "specialist");
  let timed = await qualify(create());
  timed = await manager.transfer({ ...who(timed), cause: "timeout" }, [specialist], route);
  assert.equal(currentLead(timed), "groq");
  timed = await manager.transfer({ ...who(timed), cause: "timeout" }, [specialist], route);
  assert.equal(currentLead(timed), "specialist");
  console.log("PASS owner pin, wait and notification, repeated timeout and recovery");
  const restart = cmd(plan(await qualify(create())), "start");
  let release!: () => void;
  const slow = {
    ...specialist,
    acknowledge: (p: Packet) =>
      new Promise<unknown>((resolve) => {
        release = () => resolve(answer(p));
      }),
  };
  const run = hand(restart, slow);
  const frozen = store.read(restart.id);
  assert(frozen.leadership?.pending);
  assert.throws(() => cmd(frozen, "dispatch", { task: "A" }), /unavailable/);
  await assert.rejects(qualify(frozen), /Stale/);
  const second = new DatabaseSync(file);
  try {
    const after = new MissionStore(second);
    after.recover();
    assert(!after.read(restart.id).leadership?.pending);
    release();
    const restored = await run;
    assert.equal(restored.term, restart.term);
    assert.equal(currentLead(restored), "groq");
    assert.equal(after.tick().length, 0);
  } finally {
    second.close();
  }
  console.log("PASS restart during frozen transfer and late acknowledgment across SQLite connections");
  let cycling = await qualify(create());
  cycling = await hand(cycling, specialist);
  const noCycle = await hand(cycling, groq);
  assert.equal(noCycle.term, cycling.term);
  cycling = await hand(cycling, make("second"));
  await assert.rejects(hand(cycling, make("third")), /limit/);
  cycling = await manager.transfer({ ...who(cycling), cause: "quota" }, [cloud], route);
  assert.equal(currentLead(cycling), "cloud");
  const paused = await qualify(create());
  const late = hand(paused, slow);
  const during = store.read(paused.id);
  cmd(during, "pause");
  release();
  assert.equal((await late).state, "paused");
  assert.equal(store.read(paused.id).term, paused.term);
  const failed = await qualify(create());
  let count = 0;
  const attempts = Array.from({ length: 5 }, (_, i) => ({
    ...make("alt" + i),
    acknowledge: async () => {
      count++;
      throw Error("failure");
    },
  }));
  const waiting = await manager.transfer({ ...who(failed), cause: "quota" }, attempts, route);
  assert.equal(count, 3);
  assert.equal(digest(waiting).status, "waiting");
  const local = cmd(waiting, "lead_local");
  assert.equal(digest(local).status, "unverified");
  assert.throws(() => store.recommend(local.id, "groq", local.term, local.version, "plan"));
  const pendingReview = cmd(plan(await qualify(create())), "start");
  const delegated = await manager.decide(
    who(pendingReview),
    { action: "assign", task: "A", budget: 1000, term: 9 },
    [],
    route,
  );
  assert.equal(delegated.term, pendingReview.term);
  assert.equal(delegated.budget, 0);
  assert.equal(delegated.tasks[0].job, undefined);
  const queued = cmd(delegated, "dispatch", { task: "A" });
  const claimed = store.claim(queued.id, queued.tasks[0].job!);
  const duringWork = hand(claimed, slow);
  const result = cmd(store.read(claimed.id), "result", { job: claimed.tasks[0].job, evidence: "PASS" });
  release();
  const refreshed = await duringWork;
  assert.equal(refreshed.term, result.term);
  assert.equal(refreshed.tasks[0].state, "done");
  assert.equal(refreshed.leadership?.pending, undefined);
  console.log("PASS cycle guard, bounded recovery, pause, local mode, delegation and concurrent evidence");
  const ep = {
    provider: "groq",
    model: "fast",
    baseURL: "https://fixture.invalid/v1",
    apiKeyEnv: "FIXTURE",
    freeTier: true,
  };
  const backup = { ...ep, provider: "alternate", model: "qualified", apiKeyEnv: "SECOND" };
  const core: any = {
    db: { missions: store, usage },
    config: { router: { primary: ep, fallbacks: [backup], enabled: true } },
    creds: { get: () => "synthetic" },
  };
  let calls = 0;
  globalThis.fetch = async (_, opts) => {
    calls++;
    assert.equal(opts?.redirect, "error");
    assert.doesNotMatch(String(opts?.body), /private-marker|synthetic-private-objective/);
    const payload = JSON.parse(String(opts?.body));
    if (payload.model === "fast") return new Response(null, { status: 429 });
    return Response.json({
      model: payload.model,
      choices: [
        {
          finish_reason: "stop",
          message: {
            content: JSON.stringify(
              answer({ ...JSON.parse(payload.messages[1].content), next: "propose_plan" }),
            ),
          },
        },
      ],
    });
  };
  const check = (x: Mission) => checkLead(core, x.id, x.version, new AbortController().signal);
  let draft = await check(create());
  assert.equal(calls, 0);
  assert(draft.leadership?.blocked);
  for (const e of [ep, backup]) confirmModel(usage, e, "synthetic", true);
  draft = await check(draft);
  assert.equal(currentLead(draft), "alternate/qualified");
  assert.equal(calls, 2);
  assert.equal(draft.tasks.length, 0);
  assert.equal(draft.state, "draft");
  const small = { ...ep, contextWindow: 4096, apiKeyEnv: "SMALL" };
  const large = { ...backup, contextWindow: 32768, apiKeyEnv: "LARGE" };
  core.config.router = { enabled: true, primary: small, fallbacks: [large] };
  for (const e of [small, large]) confirmModel(usage, e, "synthetic", true);
  const big = store.command({
    op: "create",
    id: randomUUID(),
    request: randomUUID(),
    objective: "private-marker".repeat(500),
    criteria: [],
    policy: {},
    revision: "base",
    budget: 0,
  });
  globalThis.fetch = async (_, opts) => {
    const payload = JSON.parse(String(opts?.body));
    assert.doesNotMatch(String(opts?.body), /private-marker/);
    const challenge = JSON.parse(payload.messages[1].content);
    assert.equal(challenge.next, undefined);
    const ack = {
      ...answer({ ...challenge, next: "propose_plan" }),
      ...(challenge.largerContext ? { nominateLargerContext: true } : {}),
    };
    return Response.json({
      model: payload.model,
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify(ack) } }],
    });
  };
  const switched = await check(big);
  assert.equal(switched.term, 3);
  assert.equal(switched.leadership?.last?.benefit, "context");
  assert.equal(switched.leadership?.previous, "groq");
  assert.equal(switched.leadership?.current, "alternate/qualified");
  console.log("PASS model-nominated temporary lead for a larger context using the desktop check path");
  console.log(
    "PASS confirmed cloud probe, simulated 429, independent fallback, no project disclosure or dispatch",
  );
} finally {
  globalThis.fetch = savedFetch;
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
