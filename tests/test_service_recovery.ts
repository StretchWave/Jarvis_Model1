import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const root = mkdtempSync(join(tmpdir(), "jarvis-phase1-"));
const folder = join(root, ".jarvis_data");
mkdirSync(folder);
const file = join(folder, "jarvis.db");
const old = new DatabaseSync(file);
old.exec(
  "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT,applied_at INTEGER); INSERT INTO schema_migrations VALUES(2,'existing',1); CREATE TABLE sentinel(value TEXT); INSERT INTO sentinel VALUES('preserved')",
);
old.close();

let child: ChildProcess, url: string, key: string;
function spawn() {
  return fork(new URL("./service_child.ts", import.meta.url), [], {
    cwd: root,
    execArgv: ["--experimental-strip-types"],
    silent: true,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      USERPROFILE: root,
      HOME: root,
      LOCALAPPDATA: root,
      APPDATA: root,
      TMP: root,
      TEMP: root,
      JARVIS_PORT: "0",
      JARVIS_FAST_PROVIDER: "mock",
    },
  });
}
async function response() {
  return new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error("Timed out")), 20000);
    const exit = () => finish(new Error("Unexpected exit"));
    function finish(err?: Error, data?: unknown) {
      clearTimeout(timer);
      child.off("message", message);
      child.off("exit", exit);
      if (err) reject(err);
      else resolve(data);
    }
    const message = (m: any) => finish(m.error ? new Error(m.error) : undefined, m);
    child.once("message", message);
    child.once("exit", exit);
  });
}
async function kill() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const ended = once(child, "exit");
  child.kill("SIGKILL");
  await ended;
}
async function boot() {
  await kill();
  child = spawn();
  child.stderr!.on("data", (b) => process.stderr.write(b));
  child.stdout!.resume();
  const msg = await response();
  url = "http://127.0.0.1:" + msg.ready;
  key = msg.key;
}
async function send(m: any) {
  const pending = response();
  child.send(m);
  return (await pending).result;
}
const id = randomUUID();
const cmd = (op: string, fields: object = {}) => ({ id, request: randomUUID(), op, ...fields });
const read = () => send({ op: "read", id });
const headers = () => ({ Authorization: "Bearer " + key, "Content-Type": "application/json" });
try {
  await boot();
  assert.equal((await fetch(url + "/api/status")).status, 401);
  assert.equal((await fetch(url + "/api/health")).status, 200);
  assert.equal((await fetch(url + "/api/status", { headers: headers() })).status, 200);
  assert.equal(
    (await fetch(url + "/api/status", { headers: { ...headers(), Origin: "https://foreign.invalid" } }))
      .status,
    403,
  );
  const duplicate = spawn();
  duplicate.stdout!.resume();
  duplicate.stderr!.resume();
  const [duplicateCode] = await once(duplicate, "exit");
  assert.notEqual(duplicateCode, 0);
  const post = (route: string, body: object = {}) =>
    fetch(url + route, { method: "POST", headers: headers(), body: JSON.stringify(body) });
  assert.equal((await fetch(url + "/api/desk")).status, 401);
  assert.equal((await fetch(url + "/api/voice/transcribe", { method: "POST" })).status, 401);
  assert.equal((await post("/api/voice/transcribe")).status, 415);
  assert.equal((await post("/api/desk", { op: "pair" })).status, 409);
  assert.equal((await post("/api/desk", { op: "hold" })).status, 200);
  assert.equal((await post("/api/sandbox", { op: "run" })).status, 409);
  assert.equal((await post("/api/desk", { op: "release" })).status, 200);
  assert.equal((await post("/api/orchestrations")).status, 409);
  assert.equal((await post("/api/missions", cmd("verified"))).status, 403);
  const code = await (await post("/api/pair-code")).text();
  const pair = () =>
    fetch(url + "/api/pair", { method: "POST", headers: { Authorization: "Bearer " + code } });
  assert.equal((await pair()).status, 200);
  assert.equal((await pair()).status, 401);
  const prompt = { requestId: randomUUID(), prompt: "Implement a new TypeScript feature in my project" };
  const draft = await post("/api/chat/stream", prompt);
  assert.match(await draft.text(), /Saved mission/);
  await (await post("/api/chat/stream", prompt)).text();
  const drafts = await (await fetch(url + "/api/missions", { headers: headers() })).json();
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].state, "draft");
  const create = cmd("create", {
    objective: "Verify counts",
    revision: "base1",
    criteria: ["count"],
    policy: { project: "fixture" },
    budget: 0,
  });
  await send(create);
  await assert.rejects(send({ ...create, objective: "different" }));
  const quotaDeadline = Date.now() + 360000;
  await send(cmd("quota_wait", { until: quotaDeadline }));
  await boot();
  assert.equal((await read()).returnToDraft, true);
  await send({ op: "tick", now: quotaDeadline + 1 });
  assert.equal((await read()).state, "draft");
  await assert.rejects(send(cmd("leave_quota_wait")));
  await assert.rejects(send(cmd("plan", { tasks: [{ id: "cycle", deps: ["cycle"] }] })));
  assert.equal((await read()).state, "draft");
  await send(
    cmd("plan", {
      tasks: [
        { id: "A", deps: [] },
        { id: "B", deps: [] },
        { id: "C", deps: ["A", "B"] },
      ],
    }),
  );
  await send(cmd("start"));
  const reset = Date.now() + 360000;
  await send(cmd("wait", { until: reset, reason: "fixture quota" }));
  await boot();
  assert.equal((await read()).state, "waiting_resources");
  await send({ op: "tick", now: reset + 100 });
  assert.equal((await read()).state, "running");
  await send(cmd("block", { task: "B", reason: "wording" }));
  const dispatch = cmd("dispatch", { task: "A" });
  let state = await send(dispatch);
  const job = state.tasks[0].job;
  await boot();
  assert.equal((await read()).tasks[0].job, job);
  assert.equal((await send({ op: "tick" })).filter((a: any) => a.id === job).length, 1);
  await send({ op: "claim", id, job });
  const retired = key;
  await boot();
  assert.equal(
    (await fetch(url + "/api/status", { headers: { Authorization: "Bearer " + retired } })).status,
    401,
  );
  state = await read();
  assert.equal(state.tasks[0].state, "uncertain");
  await send(dispatch);
  await assert.rejects(send({ op: "claim", id, job }));
  await assert.rejects(send(cmd("dispatch", { task: "A" })));
  await send(cmd("reconcile", { job, outcome: "done", evidence: "A passed" }));
  assert.equal((await read()).state, "waiting_owner");
  await assert.rejects(send(cmd("dispatch", { task: "C" })));
  await send(cmd("answer", { task: "B", decision: "completed" }));
  for (const task of ["B", "C"]) {
    state = await send(cmd("dispatch", { task }));
    const job = state.tasks.find((t: any) => t.id === task).job;
    await send({ op: "claim", id, job });
    await send(cmd("result", { job, evidence: task + " passed" }));
  }
  state = await send(cmd("verify", { candidate: "revision3" }));
  await send({ op: "claim", id, job: state.verification });
  await boot();
  assert.equal((await read()).state, "waiting_owner");
  await assert.rejects(send(cmd("approve", { candidate: "revision3" })));
  await send(cmd("reconcile", { job: state.verification, outcome: "not_run" }));
  state = await send(cmd("verify", { candidate: "revision3" }));
  await send({ op: "claim", id, job: state.verification });
  await send(
    cmd("verified", { job: state.verification, candidate: "revision3", evidence: ["count passed"] }),
  );
  await boot();
  assert.equal((await read()).state, "ready_for_review");
  await assert.rejects(send(cmd("approve", { candidate: "revision2" })));
  const approve = cmd("approve", { candidate: "revision3" });
  await send(approve);
  await boot();
  await send(approve);
  assert.equal((await read()).state, "complete");
  assert.equal((await send({ op: "events", id })).filter((e: any) => e.kind === "approve").length, 1);
  const second = randomUUID();
  await send({ ...create, id: second, request: randomUUID() });
  await send(cmd("pause", { id: second }));
  await boot();
  assert.equal((await send({ op: "read", id: second })).state, "paused");
  await send(cmd("cancel", { id: second }));
  await boot();
  assert.equal((await send({ op: "read", id: second })).state, "cancelled");
  await assert.rejects(send(cmd("resume", { id: second })));
  const third = randomUUID();
  await send({ ...create, id: third, request: randomUUID() });
  await send(cmd("plan", { id: third, tasks: [{ id: "X", deps: [] }] }));
  await send(cmd("start", { id: third }));
  const active = await send(cmd("dispatch", { id: third, task: "X" }));
  const activeJob = active.tasks[0].job;
  await send({ op: "claim", id: third, job: activeJob });
  await send(cmd("pause", { id: third }));
  await boot();
  assert.equal((await send({ op: "read", id: third })).state, "paused");
  assert.equal((await send(cmd("resume", { id: third }))).state, "waiting_owner");
  await send(cmd("cancel", { id: third }));
  await assert.rejects(send(cmd("result", { id: third, job: activeJob, evidence: "late" })));
  const notices = async () => await (await fetch(url + "/api/notifications", { headers: headers() })).json();
  const first = (await notices())[0];
  await post("/api/notifications", { request: first.request });
  await kill();
  const fixture = new DatabaseSync(file);
  fixture.exec(
    "INSERT INTO reminders VALUES ('R','Wake',1,NULL,'pending',1); INSERT INTO orchestrations(id,session_id,goal,status,created_at,updated_at) VALUES ('old','s','old work','running',1,1)",
  );
  fixture.close();
  await boot();
  const pending = await notices();
  assert(!pending.some((n: any) => n.request === first.request));
  assert.equal(pending.filter((n: any) => n.title === "Wake").length, 1);
  assert.equal((await send({ op: "read", id: "legacy:old" })).state, "waiting_owner");
  await boot();
  assert.equal((await notices()).filter((n: any) => n.title === "Wake").length, 1);
  await kill();
  const migrated = new DatabaseSync(file);
  assert.equal(migrated.prepare("SELECT value FROM sentinel").get()!.value, "preserved");
  assert.equal(migrated.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
  assert.equal(migrated.prepare("SELECT count(*) n FROM schema_migrations WHERE version=3").get()!.n, 1);
  migrated.close();
  const backups = readdirSync(folder).filter((f) => f.includes(".before-phase1-"));
  assert.equal(backups.length, 1);
  copyFileSync(join(folder, backups[0]), join(root, "restored.db"));
  const restored = new DatabaseSync(join(root, "restored.db"));
  assert.equal(restored.prepare("SELECT max(version) v FROM schema_migrations").get()!.v, 2);
  restored.close();
  console.log(
    "PASS migration, authentication, dispatch, approval, verification, pause and cancellation across forced restarts",
  );
} finally {
  await kill();
  rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
}
