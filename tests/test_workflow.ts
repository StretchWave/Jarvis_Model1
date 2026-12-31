import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MissionStore, migrateMissions } from "../src/missions.ts";
import { OwnerDesk } from "../src/owner_desk.ts";
import { SandboxBroker } from "../src/sandbox/broker.ts";
import { snapshot } from "../src/sandbox/scope.ts";
import { checkReview, workflowSummary } from "../src/sandbox/workflow.ts";
const root = mkdtempSync(join(tmpdir(), "jarvis-loop-"));
const file = join(root, "test.sqlite");
let db = new DatabaseSync(file);
db.exec(
  "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT,applied_at INTEGER);CREATE TABLE reminders(id,title,status,trigger_at);CREATE TABLE orchestrations(id,status);CREATE TABLE task_runs(status,error,end_time)",
);
migrateMissions(db);
let store = new MissionStore(db);
function broker() {
  return new SandboxBroker({
    db: { missions: store },
    memoryMgr: { getProject: () => ({ path: root }) },
  } as any);
}
let service = broker();
const files = ["a.js", "b.js", "c.js"];
for (const f of files) writeFileSync(join(root, f), "return 0;");
const scope = { read: files, write: files };
const { revision } = snapshot(root, scope);
const signal = new AbortController().signal;
const write = (f: string, n: number) => 'project.write("' + f + '","return ' + n + ';");return "done";';
function step(f: string, n: number, deps: string[] = []) {
  return {
    id: f[0],
    deps,
    write: [f],
    criterion: f + " returns " + n,
    edit: write(f, n),
    check: 'return Function(project.read("' + f + '"))()===' + n + '?"PASS":"wrong value";',
    review: 'return project.read("' + f + '")==="return ' + n + ';"?"PASS":"incomplete";',
  };
}
const a = { ...step("a.js", 2), edit: write("a.js", 1), repair: write("a.js", 2) };
const b = {
  ...step("b.js", 3, ["a"]),
  edit: 'const n=Function(project.read("a.js"))();project.write("b.js","return "+(n+1)+";");return "done";',
};
const c = step("c.js", 4);
const plan = {
  kind: "logic",
  tasks: [b, a, c],
  integration: 'return project.list().reduce((n,f)=>n+Function(project.read(f))(),0)===9?"PASS":"FAIL";',
};
const command = (id: string, op: string, args: object = {}) =>
  store.command({ id, op, request: randomUUID(), ...args });
const start = async (p: any = plan) => {
  const m = command(randomUUID(), "create", {
    objective: "fixture",
    revision: "unresolved",
    budget: 0,
    policy: { projectId: "fixture" },
    criteria: [],
  });
  await service.handle(
    {
      op: "workflow",
      id: m.id,
      version: m.version,
      scope,
      revision,
      plan: p,
      authorize: true,
      authorizeSelf: true,
    },
    signal,
  );
  return m.id;
};
const finish = async (id: string) => {
  for (let i = 0; i < 14; i++) {
    const m = store.read(id);
    if (!["running", "verifying"].includes(m.state)) return m;
    await service.tick();
  }
  throw Error("Workflow did not stop");
};
const restart = () => {
  db.close();
  db = new DatabaseSync(file);
  store = new MissionStore(db);
  store.recover();
  service = broker();
};
try {
  await assert.rejects(start({ ...plan, tasks: [a, a, c] }), /owner/);
  await assert.rejects(start({ ...plan, tasks: [{ ...a, deps: ["b"] }, b, c] }), /cyclic/);
  await assert.rejects(start({ ...plan, tasks: [{ ...a, write: ["outside.js"] }, b, c] }), /owner/);
  const ordinary = await start();
  const gated = await start({ ...plan, tasks: [b, { ...a, confirmBeforeRun: true }, c] });
  store.prioritize(gated, store.read(gated).version, true);
  assert.equal(store.nextWorkflow()?.id, gated);
  await service.tick();
  assert.equal(store.read(gated).tasks[2].state, "done");
  assert.equal(store.read(gated).tasks[1].attempts, 0);
  command(ordinary, "cancel");
  const wait = await finish(gated);
  assert.equal(wait.state, "waiting_owner");
  assert.throws(() =>
    command(gated, "flow_continue", { version: wait.version, task: "a", planHash: "bad", revision }),
  );
  let desk = new OwnerDesk(db, store);
  const token = "synthetic";
  const update = (i: number, text: string, reply?: number) => ({
    update_id: i,
    message: {
      text,
      date: Math.floor(Date.now() / 1000),
      chat: { type: "private", id: 1 },
      from: { id: 1, is_bot: false },
      reply_to_message: { message_id: reply },
    },
  });
  desk.receive(update(1, "/pair " + desk.begin(token)), token);
  let mid = 0;
  const transport = async (method: string) => (method === "getUpdates" ? [] : { message_id: ++mid });
  desk.scan();
  await desk.pump(token, transport);
  await desk.pump(token, transport);
  const message = Number(
    db.prepare("SELECT message FROM desk_outbox WHERE mission=? AND task='a'").get(gated)?.message,
  );
  assert(message);
  restart();
  desk = new OwnerDesk(db, store);
  desk.receive(update(2, "/continue", message), token);
  desk.receive(update(2, "/continue", message), token);
  assert.equal(store.read(gated).state, "running");
  assert.equal(store.events(gated).filter((e) => e.kind === "flow_continue").length, 1);
  const released = await finish(gated);
  assert.equal(released.state, "ready_for_review", released.reason);
  assert.equal(released.tasks[2].attempts, 1);
  assert.equal(store.priority(gated), false);
  command(gated, "cancel");
  const pending = await start({ ...plan, tasks: [b, { ...a, confirmBeforeRun: true }, c] });
  assert.equal((await finish(pending)).state, "waiting_owner");
  desk.control("stop");
  desk.control("release");
  assert.equal(store.read(pending).state, "cancelled");
  assert.equal(store.nextWorkflow(), undefined);
  desk.unlink();
  console.log(
    "PASS priority, unrelated task proceeds, phone confirmation survives restart and releases only the approved task",
  );
  const id = await start();
  await service.tick();
  assert.equal(store.read(id).flow!.proof[0].status, "failed");
  assert.equal(store.read(id).flow!.changes.length, 0);
  const queued = command(id, "dispatch", { task: "a" });
  const job = queued.tasks.find((t) => t.id === "a")!.job!;
  store.claim(id, job);
  restart();
  assert.equal(store.read(id).tasks[1].job, job);
  const done = await finish(id);
  assert.equal(done.state, "ready_for_review", done.reason);
  assert.equal(done.tasks[1].attempts, 2);
  assert.equal(done.flow!.interruptions, 1);
  assert.equal(
    done.flow!.proof.filter((p) => p.revision === done.candidate && p.status === "passed").length,
    7,
  );
  assert(!JSON.stringify(workflowSummary(done)).includes("project.write"));
  assert.equal(new Map(done.patch).get("b.js"), "return 3;");
  const approval = { op: "import", id, version: done.version, candidate: done.candidate, revision };
  await assert.rejects(service.handle({ ...approval, candidate: "other" }, signal), /approval/);
  await service.handle(approval, signal);
  await assert.rejects(service.handle(approval, signal));
  assert.equal(readFileSync(join(root, "a.js"), "utf8"), "return 0;");
  assert.equal(readFileSync(join(root, store.read(id).folder!, "a.js"), "utf8"), "return 2;");
  console.log(
    "PASS failed test, durable repair, stable job on restart, dependent edit, fresh checks and one-time approval",
  );
  const incomplete = await finish(
    await start({
      ...plan,
      tasks: [{ ...a, check: 'return "PASS";', repair: write("a.js", 5), alternate: write("a.js", 2) }, b, c],
    }),
  );
  assert.equal(incomplete.state, "waiting_owner");
  assert.equal(incomplete.tasks[0].attempts, 2);
  assert.equal(incomplete.tasks[2].state, "done");
  assert(incomplete.flow!.proof.some((p) => p.status === "skipped"));
  assert.equal(incomplete.candidate, undefined);
  assert.match(incomplete.reason!, /Repeated/);
  const reassigned = await finish(
    await start({
      ...plan,
      tasks: [
        {
          ...a,
          repair: write("a.js", 5),
          alternate: write("a.js", 2),
          check: 'return project.read("a.js")==="return 2;"?"PASS":project.read("a.js");',
        },
        b,
        c,
      ],
    }),
  );
  assert.equal(reassigned.state, "ready_for_review");
  assert.equal(reassigned.tasks[0].attempts, 3);
  console.log(
    "PASS incomplete feature, repeated failure cutoff, unrelated work, skipped dependency and alternate implementation",
  );
  const missing = await finish(await start({ ...plan, tasks: [{ ...a, review: undefined }, b, c] }));
  assert.equal(missing.state, "waiting_owner");
  assert(missing.flow!.proof.some((p) => p.role === "review" && p.status === "unverified"));
  const draft = command(randomUUID(), "create", {
    objective: "fixture",
    revision: "unresolved",
    budget: 0,
    policy: { projectId: "fixture" },
    criteria: [],
  });
  for (const name of ["page.HTML", "app.css", "view.tsx", "widget.vue"]) {
    writeFileSync(join(root, name), "synthetic");
    const selected = { read: [name], write: [name] };
    const preview = snapshot(root, selected);
    for (const engine of [undefined, "pi"]) {
      await assert.rejects(
        service.handle(
          {
            op: "run",
            id: draft.id,
            version: draft.version,
            engine,
            scope: selected,
            revision: preview.revision,
            plan: { kind: "logic" },
          },
          signal,
        ),
        /browser verification/,
      );
      assert.equal(store.read(draft.id).version, draft.version);
    }
    assert.throws(() => checkReview(root, preview, draft), /browser verification/);
  }
  console.log("PASS UI verification enforced for direct edits, Pi and old review candidates");
  const ui = await finish(await start({ ...plan, kind: "ui" }));
  assert.equal(ui.state, "waiting_owner");
  assert.equal(ui.flow!.proof.at(-1)?.role, "browser");
  const integration = await finish(await start({ ...plan, integration: 'return "FAIL";' }));
  assert.equal(integration.state, "waiting_owner");
  assert.equal(integration.flow!.proof.at(-1)?.status, "failed");
  console.log("PASS unavailable review, missing browser and failed integration prevent approval");
  const mixed = await finish(
    await start({
      ...plan,
      tasks: [a, b, step("c.js", 0)],
      integration: 'return project.read("c.js")==="return 0;"?"PASS":"FAIL";',
    }),
  );
  assert.equal(mixed.state, "ready_for_review");
  assert.equal(mixed.patch!.length, 2);
  const denied = await finish(
    await start({ ...plan, tasks: [{ ...a, edit: 'project.write("b.js","oops");return "done";' }, b, c] }),
  );
  assert.equal(denied.state, "waiting_owner");
  assert.equal(denied.tasks[0].attempts, 1);
  assert.equal(denied.tasks[2].state, "done");
  assert.equal(denied.flow!.changes.length, 1);
  console.log("PASS mixed unchanged files and task write isolation with unrelated work");
  const timed = await start();
  const oldNow = Date.now;
  const expiry = store.read(timed).flow!.deadline;
  try {
    Date.now = () => expiry + 1;
    await service.tick();
    assert.equal(store.read(timed).state, "waiting_owner");
    assert.match(store.read(timed).reason!, /expired/);
    assert.equal(store.read(timed).tasks[0].attempts, 0);
  } finally {
    Date.now = oldNow;
  }
  const stopped = await start();
  command(stopped, "pause");
  await service.tick();
  assert.equal(store.read(stopped).tasks[0].attempts, 0);
  command(stopped, "resume");
  service.setPower("battery");
  await service.tick();
  assert.equal(store.read(stopped).tasks[1].attempts, 0);
  service.setPower("ac");
  const executing = service.tick();
  command(stopped, "cancel");
  service.stop(stopped);
  await executing;
  assert.equal(store.read(stopped).state, "cancelled");
  await assert.rejects(start({ ...plan, kind: "self" }), /self-test manifest/);
  const stale = await finish(await start());
  assert.equal(readdirSync(root).filter((f) => f.startsWith("jarvis-review-")).length, 1);
  writeFileSync(join(root, "c.js"), "return 9;");
  await assert.rejects(
    service.handle({ ...approval, id: stale.id, version: stale.version, candidate: stale.candidate }, signal),
    /changed/,
  );
  assert.equal(readFileSync(join(root, "c.js"), "utf8"), "return 9;");
  console.log("PASS pause, power, cancellation, no self-install and stale approval rejection");
} finally {
  db.close();
  rmSync(root, { recursive: true, force: true });
}
