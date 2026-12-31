import { fork } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { runGuest, roles, available, type GuestJob } from "../src/sandbox/runtime.ts";
import { snapshot, importCandidate } from "../src/sandbox/scope.ts";

const cwd = process.cwd();
const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-wasm-")));
const root = path.join(dir, "project"),
  sibling = path.join(dir, "other");
const file = path.join(root, "a.js");
const scope = { read: ["a.js", "lib/b.js"], write: ["a.js"] };
const baseline = process.memoryUsage.rss();
let peak = baseline;
const sample = setInterval(() => (peak = Math.max(peak, process.memoryUsage.rss())), 10);
let connections = 0;
const canary = createServer((req, res) => res.end());
canary.on("connection", () => connections++);
canary.listen(0, "127.0.0.1");
await once(canary, "listening");
try {
  fs.mkdirSync(path.join(root, "lib"), { recursive: true });
  fs.mkdirSync(sibling);
  fs.writeFileSync(file, "return 1;");
  fs.writeFileSync(path.join(root, "lib/b.js"), "unchanged");
  fs.writeFileSync(path.join(root, "other.js"), "not granted");
  fs.writeFileSync(path.join(sibling, "a.js"), "sibling");
  fs.writeFileSync(path.join(root, "bad.txt"), "password = synthetic");
  fs.writeFileSync(path.join(root, "bin.js"), Buffer.from([0, 1, 255]));
  fs.writeFileSync(path.join(root, "large.js"), Buffer.alloc(131073, 65));
  fs.symlinkSync(sibling, path.join(root, "link"), "junction");
  fs.linkSync(path.join(sibling, "a.js"), path.join(root, "hard.js"));
  for (const name of [
    "../other/a.js",
    "/a.js",
    file,
    ".env.js",
    ".git/log.js",
    "token.json",
    "settings.json",
    "link/a.js",
    "hard.js",
    "bad.txt",
    "bin.js",
    "large.js",
    "a.js:s.js",
    "lib\\b.js",
    "NUL.js",
    "node_modules/a.js",
    "jarvis-review-test/a.js",
  ])
    assert.throws(() => snapshot(root, { read: [name], write: [] }), name);
  assert.throws(() => snapshot(root, { read: ["a.js", "A.js"], write: [] }));
  assert.throws(() => snapshot(root, { ...scope, write: ["other.js"] }));
  const base = snapshot(root, scope);
  assert.throws(() => importCandidate(root, base, [["lib/b.js", "bad"]]));
  const job: GuestJob = {
    role: "edit",
    source: 'project.write("a.js","return 2;");project.scratch.set("x",1);return "edited";',
    files: base.files,
    writable: base.write,
  };
  assert.deepEqual((await runGuest(job)).changes, [["a.js", "return 2;"]]);
  const probe = await runGuest({
    ...job,
    source:
      'for(const k of ["process","require","module","Buffer","fetch","XMLHttpRequest","WebSocket","Worker","Deno","Bun","std","os","read","load","WebAssembly"]) if(typeof globalThis[k]!=="undefined")throw Error(k); return JSON.stringify([project.list(),project.scratch.size,project.read("a.js")]);',
  });
  assert.deepEqual(JSON.parse(probe.note), [scope.read, 0, "return 1;"]);
  for (const source of [
    'return project.read("../other/a.js")',
    'return project.read("other.js")',
    'return Function("return process.env")()',
    'return require("node:child_process").spawn("never")',
    'return fetch("http://127.0.0.1:' + (canary.address() as any).port + '")',
    'project.write("../outside.js","oops");return "ok"',
    'JSON.stringify=()=>\'{"note":"ok","changes":[["../outside.js","bad"]]}\';return "ok"',
    'project.write("a.js","a".repeat(140000));return "ok"',
    'return "a".repeat(32000000)',
  ])
    await assert.rejects(runGuest({ ...job, source }));
  for (const role of roles) {
    if (role === "edit" || role === "repair")
      assert.equal((await runGuest({ ...job, role })).note, "edited");
    else await assert.rejects(runGuest({ ...job, role }));
  }
  assert.equal(
    (
      await runGuest({
        ...job,
        role: "validate",
        source: 'JSON.stringify=()=>"PASS";Object.prototype.toJSON=()=>"PASS";return "FAIL"',
      })
    ).note,
    "FAIL",
  );
  const loop = { ...job, source: "while(true){}" };
  await assert.rejects(runGuest(loop, undefined, 250));
  const ctl = new AbortController();
  const running = runGuest(loop, ctl.signal);
  await assert.rejects(runGuest(job), /busy/);
  setTimeout(() => ctl.abort(), 200);
  await assert.rejects(running, /stopped/);
  assert(available());
  assert.equal((await runGuest(job)).note, "edited");
  for (const f of ["runtime.ts", "scope.ts"])
    fs.copyFileSync(path.join(cwd, "src/sandbox", f), path.join(dir, f));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
  const missing = await import(pathToFileURL(path.join(dir, "runtime.ts")).href);
  await assert.rejects(missing.runGuest(job), /unavailable|without evidence/);
  assert.equal(connections, 0);
  console.log(
    "PASS manifest, roles, network, patch rejection, memory, timeout, cancellation, missing runtime. Sampled peak RSS increase",
    Math.ceil((peak - baseline) / 1048576),
    "MiB",
  );
  clearInterval(sample);
  const adapters = [
    (await import("../src/agents/codex_adapter.ts")).CodexAdapter,
    (await import("../src/agents/antigravity_adapter.ts")).AntigravityAdapter,
    (await import("../src/agents/deepai_adapter.ts")).DeepAICodeAdapter,
    (await import("../src/agents/opencode_adapter.ts")).OpenCodeAdapter,
  ];
  for (const adapter of adapters) {
    const task = adapter.prototype.executeTask.call({}, {});
    await assert.rejects(task.next(), /Native agent execution is disabled/);
  }
  async function boot() {
    const child = fork(new URL("./service_child.ts", import.meta.url), [], {
      cwd: dir,
      execArgv: ["--experimental-strip-types"],
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        USERPROFILE: dir,
        HOME: dir,
        LOCALAPPDATA: dir,
        APPDATA: dir,
        TEMP: dir,
        TMP: dir,
        JARVIS_PORT: "0",
        JARVIS_FAST_PROVIDER: "mock",
      },
    });
    const info = await new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(Error("Service startup timeout"));
      }, 20000);
      child.once("exit", () => {
        clearTimeout(timer);
        reject(Error("Service exited"));
      });
      child.once("message", (data) => {
        clearTimeout(timer);
        resolve(data);
      });
    });
    const url = "http://127.0.0.1:" + info.ready + "/api/";
    const headers = { "Content-Type": "application/json", Authorization: "Bearer " + info.key };
    return {
      url,
      headers,
      async read(id: string) {
        return (await (await fetch(url + "missions?id=" + id, { headers })).json()).mission;
      },
      async stop() {
        const exit = once(child, "exit");
        child.kill("SIGKILL");
        await exit;
      },
    };
  }
  let service = await boot();
  try {
    assert.equal((await fetch(service.url + "sandbox", { method: "POST" })).status, 401);
    const post = async (body: any, status = 200, route = "sandbox") => {
      const response = await fetch(service.url + route, {
        method: "POST",
        headers: service.headers,
        body: JSON.stringify({ request: randomUUID(), ...body }),
      });
      const text = await response.text();
      assert.equal(response.status, status, body.op + " " + text.slice(0, 180));
      return JSON.parse(text || "{}");
    };
    const { project } = await post({ name: "Fixture", path: root }, 201, "projects");
    const draft = () =>
      post(
        {
          id: randomUUID(),
          op: "create",
          budget: 0,
          criteria: [],
          revision: "unresolved",
          objective: "fixture",
          policy: { projectId: project.id },
        },
        200,
        "missions",
      );
    const d = await draft();
    const ref = { id: d.id, version: d.version, scope };
    const preview = await post({ ...ref, op: "preview" });
    assert.deepEqual(preview, base);
    const run = {
      ...ref,
      op: "run",
      source: job.source,
      check: 'return project.scratch.size===0 && Function(project.read("a.js"))()===2 ? "PASS":"FAIL";',
      revision: base.revision,
    };
    await post({}, 200, "power?event=battery");
    await post(run, 409);
    await post({}, 200, "power?event=ac");
    await post({ ...run, useGroq: true }, 409);
    await post({ ...run, revision: "stale" }, 409);
    await post({ ...run, op: "plan", sandbox: {} }, 403, "missions");
    const bad = await draft();
    await post({ ...run, id: bad.id, check: 'return "FAIL"' }, 409);
    assert.equal((await service.read(bad.id)).state, "failed");
    const cancel = await draft();
    const pending = post({ ...run, id: cancel.id, source: loop.source }, 409);
    for (let i = 0; i < 100 && (await service.read(cancel.id)).state === "draft"; i++)
      await new Promise((r) => setTimeout(r, 10));
    const current = await service.read(cancel.id);
    assert.equal(current.state, "running");
    await post({ op: "stop", id: current.id, version: cancel.version });
    await pending;
    assert.equal((await service.read(cancel.id)).state, "cancelled");
    const ready = await post(run);
    assert.equal(ready.state, "ready_for_review");
    assert.equal(fs.readFileSync(file, "utf8"), "return 1;");
    await service.stop();
    service = await boot();
    const approval = {
      id: d.id,
      version: ready.version,
      candidate: ready.candidate,
      revision: ready.revision,
      op: "import",
    };
    await post({ ...approval, op: "approve" }, 409, "missions");
    await post({ ...approval, candidate: "wrong" }, 409);
    assert.deepEqual((await post({ ...approval, op: "review" })).patch, [["a.js", "return 2;"]]);
    fs.writeFileSync(file, "dirty");
    await post(approval, 409);
    assert.equal(fs.readFileSync(file, "utf8"), "dirty");
    fs.writeFileSync(file, "return 1;");
    const done = await post(approval);
    assert.equal(done.state, "complete");
    await post(approval, 409);
    assert.equal(fs.readFileSync(path.join(root, done.folder, "a.js"), "utf8"), "return 2;");
    assert.equal(fs.readFileSync(file, "utf8"), "return 1;");
    assert.equal(fs.readFileSync(path.join(sibling, "a.js"), "utf8"), "sibling");
    assert.equal(fs.existsSync(path.join(dir, "outside.js")), false);
    assert.equal(connections, 0);
    console.log(
      "PASS service, stop, failed validation, clean verification, restart, approval, stale base and replay",
    );
  } finally {
    await service.stop();
  }
} finally {
  clearInterval(sample);
  canary.close();
  process.chdir(cwd);
  const link = path.join(root, "link");
  if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(link);
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
