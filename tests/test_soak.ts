import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statfsSync,
} from "node:fs";
import { tmpdir, freemem } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";

const minutes = Number(process.argv[2] || 0);
assert([0, 30, 120, 480].includes(minutes));
const root = mkdtempSync(join(tmpdir(), "jarvis-soak-"));
const project = join(root, "project");
mkdirSync(project);
const source = join(project, "count.js");
writeFileSync(source, "return 1;");
let proc: ChildProcess, url: string, key: string;
async function stop() {
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    const end = once(proc, "exit");
    proc.kill("SIGKILL");
    await end;
  }
}
async function start() {
  await stop();
  proc = fork(new URL("./service_child.ts", import.meta.url), [], {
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
      TEMP: root,
      TMP: root,
      JARVIS_PORT: "0",
      JARVIS_FAST_PROVIDER: "mock",
    },
  });
  proc.stdout!.resume();
  proc.stderr!.resume();
  const [info] = await once(proc, "message", { signal: AbortSignal.timeout(20000) });
  url = "http://127.0.0.1:" + info.ready + "/api/";
  key = info.key;
}
async function api(endpoint: string, body?: object) {
  const response = await fetch(url + endpoint, {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  assert(response.ok, endpoint + " " + response.status);
  return (await response.json()) as any;
}
const scope = { read: ["count.js"], write: ["count.js"] };
const startAt = Date.now();
let iterations = 0;
try {
  await start();
  const {
    project: { id: projectId },
  } = await api("projects", { name: "Synthetic", path: project });
  do {
    const space = statfsSync(root);
    assert(space.bavail * space.bsize > 11 * 1024 ** 3 && freemem() > 512 * 1024 ** 2);
    const id = randomUUID();
    const draft = await api("missions", {
      op: "create",
      id,
      request: randomUUID(),
      budget: 0,
      revision: "unresolved",
      policy: { projectId },
      objective: "Test count",
      criteria: [],
    });
    const args = { id, scope, version: draft.version };
    const base = await api("sandbox", { ...args, op: "preview" });
    const plan = {
      kind: "logic",
      tasks: [
        {
          id: "edit",
          deps: [],
          write: scope.write,
          criterion: "Return two",
          edit: 'project.write("count.js","return 2;");return "done";',
          check: 'return project.read("count.js")==="return 2;"?"PASS":"FAIL";',
          review: 'return Function(project.read("count.js"))()===2?"PASS":"FAIL";',
        },
      ],
      integration: 'return project.list().length===1?"PASS":"FAIL";',
    };
    await api("sandbox", { op: "workflow", ...args, revision: base.revision, authorize: true, plan });
    if (iterations % 4 === 0) {
      await api("desk", { op: "hold" });
      await start();
      assert.equal((await api("desk")).held, true);
      const { mission } = await api("missions?id=" + id);
      assert.equal(mission.state, "paused");
      await api("desk", { op: "release" });
      await api("missions", { id, version: mission.version, request: randomUUID(), op: "resume" });
    }
    let result;
    for (let i = 0; i < 32; i++) {
      await sleep(500);
      result = await api("missions?id=" + id);
      if (result.mission.state === "ready_for_review") break;
    }
    const m = result.mission;
    assert.equal(m.state, "ready_for_review", m.reason);
    assert(m.flow.proof.every((p: any) => p.status === "passed"));
    assert.equal(result.events.filter((e: any) => e.kind === "verified").length, 1);
    assert.equal(result.events.filter((e: any) => e.kind === "flow_result").length, 1);
    await api("missions", { op: "cancel", request: randomUUID(), id, version: m.version });
    assert.equal(readFileSync(source, "utf8"), "return 1;");
    assert.deepEqual(readdirSync(project), ["count.js"]);
    iterations++;
    if (minutes === 0 && iterations === 2) break;
    if (minutes) {
      if (iterations % 5 === 1) console.log("Verified cycles", iterations);
      await sleep(Math.min(55000, Math.max(0, startAt + minutes * 60000 - Date.now())));
    }
  } while (!minutes || Date.now() - startAt < minutes * 60000);
  await start();
  assert((await api("missions")).every((m: any) => m.state === "cancelled"));
  console.log(
    "PASS",
    iterations,
    "isolated cycles, persisted holds, restart, one verification per edit, no imports.",
    Math.round((Date.now() - startAt) / 1000),
    "seconds",
  );
} finally {
  await stop();
  rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
}
