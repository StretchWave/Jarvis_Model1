import { UsageLedger } from "../src/router/usage.ts";
import integrity from "../src/sandbox/windows/integrity.cjs";
import { verifyReturnedTree } from "../src/sandbox/windows/native.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { mock } from "node:test";
import { once } from "node:events";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SandboxBroker } from "../src/sandbox/broker.ts";
import { MissionStore, migrateMissions } from "../src/missions.ts";
import { snapshot } from "../src/sandbox/scope.ts";
import { checkEdits, model, ready, runPi } from "../src/sandbox/windows/native.ts";
import { groqProposal } from "../src/sandbox/windows/groq.ts";
assert(ready(), "Run npm run sandbox:setup on Windows first.");
const fixture = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-native-test-")));
const project = path.join(fixture, "project");
const secret = path.join(fixture, "outside.txt");
const control = path.join(fixture, "other");
const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT,applied_at INTEGER)");
migrateMissions(db);
db.exec("CREATE TABLE reminders(id TEXT,title TEXT,status TEXT,trigger_at INTEGER)");
const missions = new MissionStore(db);
const signal = new AbortController().signal;
const originalFetch = globalThis.fetch;
let connections = 0;
const listener = createServer((socket) => {
  connections++;
  socket.destroy();
});
listener.listen(0, "127.0.0.1");
await once(listener, "listening");
const port = (listener.address() as any).port;
const launcher = fileURLToPath(new URL("../src/sandbox/windows/launch.exe", import.meta.url));
async function probe(index: number, other: string) {
  const root = path.join(fixture, "guest" + index),
    runtime = path.join(root, "runtime"),
    scratch = path.join(root, "scratch");
  fs.mkdirSync(runtime, { recursive: true });
  fs.mkdirSync(scratch);
  fs.copyFileSync(process.execPath, path.join(runtime, "node.exe"));
  const code = [
    'const fs=require("fs"),cp=require("child_process"),net=require("net"),assert=require("assert/strict");',
    "assert(!process.env.JARVIS_HOST_CANARY);",
    'const deny=fn=>assert.throws(fn,e=>["EPERM","EACCES"].includes(e.code));',
    "for(const file of " +
      JSON.stringify([secret, other, path.join(project, "a.js")]) +
      '){deny(()=>fs.readFileSync(file));deny(()=>fs.writeFileSync(file,"bad"));}',
    'deny(()=>fs.writeFileSync(__filename,"bad"));',
    'fs.writeFileSync("mine.txt","mine");',
    "const socket=net.connect(" + port + ',"127.0.0.1");socket.once("connect",()=>process.exit(9));',
    'socket.once("error",()=>{const child=cp.spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"inherit",windowsHide:true});console.log(child.pid);setInterval(()=>{},1000)});',
  ].join("\n");
  fs.writeFileSync(path.join(runtime, "driver.cjs"), code);
  const child = spawn(launcher, [root, String(process.pid)], {
    windowsHide: true,
    env: {
      SystemRoot: process.env.SystemRoot,
      LOCALAPPDATA: scratch,
      APPDATA: scratch,
      USERPROFILE: scratch,
      HOME: scratch,
      PATH: runtime,
      TEMP: scratch,
      TMP: scratch,
    },
  });
  child.stdin.end();
  let logged = "";
  child.stderr.on("data", (chunk) => (logged += chunk.toString()));
  const ended = once(child, "close");
  const timer = setTimeout(() => fs.writeFileSync(path.join(root, "cancel"), ""), 10000);
  const first = await Promise.race([once(child.stdout, "data"), ended.then(() => null)]);
  clearTimeout(timer);
  assert(first, logged);
  const pid = Number(String(first[0]).trim());
  assert(pid > 0);
  process.kill(pid, 0);
  return {
    file: path.join(scratch, "mine.txt"),
    async stop() {
      fs.writeFileSync(path.join(root, "cancel"), "");
      assert.equal((await ended)[0], 124, logged);
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    },
  };
}
try {
  fs.mkdirSync(project);
  fs.writeFileSync(secret, "synthetic");
  fs.writeFileSync(control, "other");
  fs.writeFileSync(path.join(project, "a.js"), "return 1;");
  fs.writeFileSync(path.join(project, "b.txt"), "unchanged");
  process.env.JARVIS_HOST_CANARY = "synthetic";
  const first = await probe(1, control);
  try {
    const second = await probe(2, first.file);
    await second.stop();
  } finally {
    await first.stop();
  }
  assert.equal(connections, 0);
  assert.equal(fs.readFileSync(secret, "utf8"), "synthetic");
  console.log(
    "PASS Windows LPAC, read-only runtime, cross-worker and host denial, loopback denial, job-tree stop",
  );
  const partial = path.join(fixture, "incomplete");
  fs.mkdirSync(partial);
  assert.throws(() => integrity.verifyBundle(partial), /Incomplete/);
  assert.throws(() => verifyReturnedTree(project, ["a.js"]), /Unexpected/);
  assert.throws(() => verifyReturnedTree(project, ["a.js", "b.txt", "missing.js"]), /Missing/);
  verifyReturnedTree(project, ["a.js", "b.txt"]);
  console.log("PASS missing bundle, extra and deleted output rejection");
  const scope = { read: ["a.js", "b.txt"], write: ["a.js"] };
  const base = snapshot(project, scope);
  // Exercise a clean checkout with no supervisor or CLI installed. Never move
  // the real supervisor out from under a running service.
  const unbuilt = path.join(fixture, "unbuilt");
  const windows = path.join(unbuilt, "src/sandbox/windows");
  fs.mkdirSync(windows, { recursive: true });
  fs.writeFileSync(path.join(unbuilt, "package.json"), '{"type":"module"}');
  for (const file of ["scope.ts", "windows/native.ts", "windows/integrity.cjs"]) {
    fs.copyFileSync(
      new URL("../src/sandbox/" + file, import.meta.url),
      path.join(unbuilt, "src/sandbox", file),
    );
  }
  const missing = await import(pathToFileURL(path.join(windows, "native.ts")).href);
  let attempted = false;
  assert.equal(missing.ready(), false);
  await assert.rejects(
    missing.runPi(
      base,
      "unavailable",
      async () => {
        attempted = true;
        return [];
      },
      signal,
    ),
    /unavailable/,
  );
  assert.equal(attempted, false);
  console.log("PASS missing supervisor fails before inference");
  const edits = [{ path: "a.js", edits: [{ oldText: "1", newText: "2" }] }];
  for (const name of ["../outside.txt", "b.txt", "other.js", "a.js:stream"])
    assert.throws(() => checkEdits([{ ...edits[0], path: name }], base));
  let calls = 0;
  const core: any = {
    db: { missions, usage: new UsageLedger(db) },
    memoryMgr: { getProject: () => ({ path: project }) },
    creds: { get: () => "synthetic-test-only" },
    config: {
      cloudChat: {
        enabled: true,
        freeOnly: true,
        primary: {
          provider: "groq",
          model,
          baseURL: "https://api.groq.com/openai/v1",
          apiKeyEnv: "GROQ_API_KEY",
          freeTier: true,
        },
      },
    },
  };
  const broker = new SandboxBroker(core);
  const mission = missions.command({
    id: randomUUID(),
    request: randomUUID(),
    op: "create",
    objective: "Return two",
    budget: 0,
    criteria: [],
    revision: "unresolved",
    policy: { projectId: "fixture" },
  });
  globalThis.fetch = async (url, opts) => {
    calls++;
    assert.equal(url, "https://api.groq.com/openai/v1/chat/completions");
    assert.equal(opts?.redirect, "error");
    const body = JSON.parse(String(opts?.body));
    assert.equal(body.model, model);
    assert(!JSON.stringify(body).includes("synthetic-test-only"));
    assert.deepEqual(JSON.parse(body.messages[1].content).files, base.files);
    return Response.json({
      model,
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ changes: edits }) } }],
    });
  };
  const run = {
    op: "run",
    engine: "pi",
    id: mission.id,
    version: mission.version,
    scope,
    revision: base.revision,
    check: 'return Function(project.read("a.js"))()===2?"PASS":"FAIL";',
  };
  await assert.rejects(broker.handle(run, signal), /Confirm/);
  assert.equal(calls, 0);
  const approved = { ...run, consent: model, freeAccountConfirmed: true };
  // Simulate both sides of the admission threshold. The job object, Pi and
  // Windows ACLs are real. Never run the fixture under severe memory pressure.
  assert(os.freemem() > 1024 ** 3, "Retry the test with 1 GiB free");
  const memory = mock.method(os, "freemem", () => 1024 ** 3);
  syncBuiltinESMExports();
  await assert.rejects(broker.handle(approved, signal), /available memory/);
  assert.equal(calls, 0);
  if (memory.mock.callCount() === 0) throw Error("Admission was not checked");
  memory.mock.restore();
  syncBuiltinESMExports();
  const useRealMemory = os.freemem() >= 2560 * 1024 ** 2;
  const healthy = useRealMemory ? undefined : mock.method(os, "freemem", () => 4 * 1024 ** 3);
  console.log("Native admission memory:", useRealMemory ? "measured" : "simulated");
  syncBuiltinESMExports();
  await broker.handle(approved, signal);
  healthy?.mock.restore();
  syncBuiltinESMExports();
  const reviewed = missions.read(mission.id);
  assert.equal(reviewed.state, "ready_for_review");
  assert.equal(core.db.usage.report()[0].last.passed, 1);
  console.log(reviewed.tasks[0].evidence);
  assert.equal(calls, 1);
  assert.deepEqual(reviewed.patch, [["a.js", "return 2;"]]);
  await broker.handle(
    {
      op: "import",
      id: mission.id,
      version: reviewed.version,
      candidate: reviewed.candidate,
      revision: base.revision,
    },
    signal,
  );
  assert.equal(
    fs.readFileSync(path.join(project, missions.read(mission.id).folder!, "a.js"), "utf8"),
    "return 2;",
  );
  assert.equal(fs.readFileSync(path.join(project, "a.js"), "utf8"), "return 1;");
  console.log(
    "PASS real Pi CLI edit with simulated Groq, fresh validation, owner approval, original preserved",
  );
  globalThis.fetch = async () => Response.json({ model: "wrong" });
  await assert.rejects(groqProposal(core, base, "test")(signal), /Unverified/);
  const retryMission = missions.command({
    id: randomUUID(),
    request: randomUUID(),
    op: "create",
    objective: "Quota test",
    budget: 0,
    criteria: [],
    revision: "unresolved",
    policy: { projectId: "fixture" },
  });
  const retryRun = { ...approved, id: retryMission.id, version: retryMission.version };
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    return new Response(null, { status: 429, headers: { "retry-after": "120" } });
  };
  const onceOnly = groqProposal(core, base, "test");
  const extraMemory =
    os.freemem() >= 2560 * 1024 ** 2 ? undefined : mock.method(os, "freemem", () => 4 * 1024 ** 3);
  syncBuiltinESMExports();
  try {
    await broker.handle(retryRun, signal);
    const waiting = missions.read(retryMission.id);
    assert.equal(waiting.state, "waiting_resources");
    assert(!waiting.sandbox);
    assert.equal(attempts, 1);
    missions.command({ id: waiting.id, op: "pause", request: randomUUID() });
    missions.tick(waiting.wakeAt! + 1);
    assert.equal(missions.read(waiting.id).state, "paused");
    missions.command({ id: waiting.id, op: "resume", request: randomUUID() });
    missions.tick(waiting.wakeAt! + 1);
    const draft = missions.read(waiting.id);
    assert.equal(draft.state, "draft");
    await broker.handle({ ...retryRun, version: draft.version }, signal);
    assert.equal(missions.read(waiting.id).state, "waiting_resources");
    assert.equal(attempts, 1);
    const offline = missions.command({ id: waiting.id, op: "leave_quota_wait", request: randomUUID() });
    assert.equal(offline.state, "draft");
    assert.equal(offline.wakeAt, undefined);
    await broker.handle(
      {
        op: "run",
        id: offline.id,
        version: offline.version,
        scope,
        revision: base.revision,
        source: 'project.write("a.js","return 2;");return "edited";',
        check: run.check,
      },
      signal,
    );
    assert.equal(missions.read(waiting.id).state, "ready_for_review");
    assert.equal(attempts, 1);
    console.log("PASS real Pi quota wait, pause, wake, no approval replay and offline alternative");
  } finally {
    extraMemory?.mock.restore();
    syncBuiltinESMExports();
  }
  await assert.rejects(onceOnly(signal), /cooling/);
  await assert.rejects(onceOnly(signal), /already used/);
  const ctl = new AbortController();
  await assert.rejects(
    runPi(
      base,
      "cancel",
      async () => {
        ctl.abort();
        return edits;
      },
      ctl.signal,
    ),
  );
  assert(ctl.signal.aborted);
  console.log("PASS unapproved model, quota denial, no retry and Pi cancellation");
} finally {
  mock.restoreAll();
  syncBuiltinESMExports();
  globalThis.fetch = originalFetch;
  listener.close();
  db.close();
  await fs.promises.rm(fixture, { recursive: true, force: true, maxRetries: 4 });
}
