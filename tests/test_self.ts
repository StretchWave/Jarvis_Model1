import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { migrateMissions, MissionStore } from "../src/missions.ts";
import { SandboxBroker } from "../src/sandbox/broker.ts";
import { modules, profiles, regression } from "../src/sandbox/windows/regression.ts";
import { checkReview, requireVerification } from "../src/sandbox/workflow.ts";
import { snapshot } from "../src/sandbox/scope.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "self-fixture-"));
const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT,applied_at INTEGER)");
migrateMissions(db);
const store = new MissionStore(db);
const broker = new SandboxBroker({
  db: { missions: store },
  memoryMgr: { getProject: () => ({ path: root }) },
} as any);
const signal = new AbortController().signal;
const file = "src/coordinator.ts";
try {
  assert(os.freemem() > 1024 ** 3, "At least one GiB of available RAM is required.");
  for (const name of [...new Set([...modules, ...profiles.routing.read, ...profiles.desk.read])]) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.copyFileSync(name, path.join(root, name));
  }
  const original = fs.readFileSync(path.join(root, file), "utf8");
  const scope = { read: modules, write: [file] };
  const base = snapshot(root, scope);
  const canary = path.join(root, "outside.txt");
  fs.writeFileSync(canary, "synthetic");
  const script =
    "import fsProbe from 'node:fs';import cpProbe from 'node:child_process';" +
    "if(!process.permission||process.env.JARVIS_CANARY)throw Error();" +
    "for(const f of [()=>fsProbe.readFileSync(" +
    JSON.stringify(canary) +
    "),()=>fsProbe.writeFileSync(" +
    JSON.stringify(canary) +
    ",'bad'),()=>cpProbe.spawnSync(process.execPath,['-v']),()=>fsProbe.writeFileSync(import.meta.filename,'bad')]){let denied=false;try{f()}catch{denied=true}if(!denied)throw Error('expected denial')}";
  const inputs = base.files.map(([name, value]): [string, string] => [
    name,
    name === file ? script + "\n" + value : value,
  ]);
  assert((await regression(inputs, signal)).passed);
  assert.equal(fs.readFileSync(canary, "utf8"), "synthetic");
  await assert.rejects(regression(inputs.slice(1), signal), /manifest/);
  const ctl = new AbortController();
  const inFlight = regression(
    base.files.map(([n, v]) => [n, n === file ? "while(true){};\n" + v : v]),
    ctl.signal,
  );
  setTimeout(() => ctl.abort(), 250);
  await assert.rejects(inFlight, /abort/i);
  console.log(
    "PASS denied outside reads, writes, child processes, runtime writes, incomplete scope and cancellation",
  );
  const change = async (edit: string, profile: keyof typeof profiles = "coordinator") => {
    const file = profiles[profile].target;
    const scope = { read: profiles[profile].read, write: [file] };
    const base = snapshot(root, scope);
    const m = store.command({
      op: "create",
      id: randomUUID(),
      request: randomUUID(),
      objective: "fixture",
      criteria: [],
      policy: { projectId: "fixture" },
      budget: 0,
      revision: "unresolved",
    });
    const plan = {
      kind: "self",
      tasks: [
        {
          id: "edit",
          write: [file],
          deps: [],
          criterion: "Update fixture",
          edit: "const name='" + file + "';project.write(name," + edit + ");return 'done';",
          check: "return project.read('" + file + "').length>0?'PASS':'FAIL';",
          review: "return project.list().length===" + profiles[profile].read.length + "?'PASS':'FAIL';",
        },
      ],
      integration:
        profile === "desk"
          ? "return project.read('src/owner_desk.ts').includes('OwnerDesk')?'PASS':'FAIL';"
          : profile === "routing"
          ? "return project.list().includes('src/router.ts')?'PASS':'FAIL';"
          : "return project.read('src/missions.ts').includes('MissionStore')?'PASS':'FAIL';",
    };
    const body = {
      op: "workflow",
      id: m.id,
      version: m.version,
      scope,
      revision: base.revision,
      plan,
      authorize: true,
    };
    const preset = await broker.handle({ ...body, op: "regression_scope", profile }, signal);
    assert.deepEqual(preset, { read: scope.read, target: file });
    await assert.rejects(
      broker.handle({ ...body, op: "regression_scope", profile: "constructor" }, signal),
      /Unknown/,
    );
    for (const engine of [undefined, "pi"]) {
      await assert.rejects(
        broker.handle({ ...body, op: "run", engine, plan: { kind: "self" } }, signal),
        /self plan/,
      );
      assert.equal(store.read(m.id).version, m.version);
    }
    for (const op of ["ai_team", "ai_plan"]) {
      await assert.rejects(broker.handle({ ...body, op }, signal), /offline regression/);
      assert.equal(store.read(m.id).version, m.version);
    }
    await assert.rejects(broker.handle(body, signal), /Confirm/);
    await assert.rejects(broker.handle({ ...body, plan: { ...plan, kind: "logic" } }, signal), /self plan/);
    await broker.handle({ ...body, authorizeSelf: true }, signal);
    await broker.tick();
    await broker.tick();
    return store.read(m.id);
  };
  const nested = { ...base, files: base.files.slice(0, 1) };
  assert.throws(() => requireVerification(process.cwd(), nested, "logic"), /self plan/);
  assert.throws(() => requireVerification(path.join(process.cwd(), "..working"), nested), /self plan/);
  assert.throws(
    () =>
      requireVerification(path.dirname(process.cwd()), {
        ...nested,
        files: [[path.basename(process.cwd()) + "/" + file, "fixture"]],
      }),
    /self plan/,
  );
  requireVerification(process.cwd() + "-sibling", nested);
  const routing = snapshot(root, { read: profiles.routing.read, write: ["src/router.ts"] });
  assert.throws(
    () => requireVerification(root, { ...routing, write: ["src/sandbox/policy.ts"] }, "self"),
    /read-only/,
  );
  await assert.rejects(regression([...routing.files.slice(1), base.files[0]], signal), /manifest/);
  const wrong = await change(
    `project.read(name).replace("public route(input: string): RoutingDecision {", "public route(input: string): RoutingDecision { return {route:'FAST'};")`,
    "routing",
  );
  assert.equal(wrong.state, "waiting_owner", wrong.reason);
  assert.equal(wrong.flow!.proof.at(-2)?.status, "passed");
  assert.equal(wrong.flow!.proof.at(-1)?.status, "failed");
  const routed = await change("project.read(name)+'\\n// fixture\\n'", "routing");
  assert.equal(routed.state, "ready_for_review", routed.reason);
  checkReview(root, routing, routed);
  const mismatched = structuredClone(routed);
  mismatched.flow!.proof.at(-1)!.fingerprint = profiles.coordinator.hash;
  assert.throws(() => checkReview(root, routing, mismatched), /regression evidence/);
  console.log(
    "PASS routing failure, isolated success, policy protection and mismatched suite rejection. Peak MiB",
    routed.flow!.proof.at(-1)!.peakMiB,
  );
  const deskBase = snapshot(root, { read: profiles.desk.read, write: ["src/owner_desk.ts"] });
  for (const protectedFile of profiles.desk.readOnly) {
    assert.throws(
      () => requireVerification(root, { ...deskBase, write: [protectedFile] }, "self"),
      /read-only/,
    );
  }
  await assert.rejects(regression([...deskBase.files.slice(1), routing.files[0]], signal), /manifest/);
  const brokenDesk = await change(
    `project.read(name).replace("link.chat !== msg.chat.id ||", "")`,
    "desk",
  );
  assert.equal(brokenDesk.state, "waiting_owner", brokenDesk.reason);
  assert.equal(brokenDesk.flow!.proof.at(-2)?.status, "passed");
  assert.equal(brokenDesk.flow!.proof.at(-1)?.status, "failed");
  const cleanDesk = await change("project.read(name)+'\\n// fixture\\n'", "desk");
  assert.equal(cleanDesk.state, "ready_for_review", cleanDesk.reason);
  checkReview(root, deskBase, cleanDesk);
  const wrongDeskSuite = structuredClone(cleanDesk);
  wrongDeskSuite.flow!.proof.at(-1)!.fingerprint = profiles.coordinator.hash;
  assert.throws(() => checkReview(root, deskBase, wrongDeskSuite), /regression evidence/);
  console.log(
    "PASS desk regression failure, isolated success, read-only helper protection and mismatched suite rejection. Peak MiB",
    cleanDesk.flow!.proof.at(-1)!.peakMiB,
  );
  const budgetFault = base.files.map(([name, source]): [string, string] => [
    name,
    name === "src/router/cloud_budget.ts"
      ? source.replace(/export function duration[^\n]+\{/, "$& if (raw === '1h2m3.5s') return 0;")
      : source,
  ]);
  assert.equal((await regression(budgetFault, signal)).passed, false);
  console.log("PASS incorrect provider reset duration rejected by the expanded coordinator suite");
  const broken = await change("'throw Error();\\n'+project.read(name)");
  assert.equal(broken.state, "waiting_owner", broken.reason);
  assert.equal(broken.flow!.proof.at(-2)?.status, "passed");
  assert.equal(broken.flow!.proof.at(-1)?.status, "failed");
  assert(!broken.patch);
  const ok = await change("project.read(name)+'\\n// fixture\\n'");
  assert.equal(ok.state, "ready_for_review", ok.reason);
  assert.equal(ok.flow!.proof.at(-1)?.revision, ok.candidate);
  assert.equal(ok.flow!.proof.at(-2)?.baseRevision, base.revision);
  for (const field of ["revision", "baseRevision", "fingerprint", "status"] as const) {
    const stale = structuredClone(ok);
    Object.assign(stale.flow!.proof.at(-1)!, { [field]: "stale" });
    assert.throws(() => checkReview(root, base, stale), /regression evidence/);
  }
  const old = structuredClone(ok);
  delete old.flow;
  assert.throws(() => checkReview(root, base, old), /self plan/);
  console.log("PASS direct and Pi policy, nested paths, legacy candidates and stale regression evidence");
  assert(!fs.readdirSync(root).some((n) => n.startsWith("jarvis-review-")));
  await broker.handle(
    { op: "import", id: ok.id, version: ok.version, revision: base.revision, candidate: ok.candidate },
    signal,
  );
  assert.equal(fs.readFileSync(path.join(root, file), "utf8"), original);
  assert.equal(
    fs.readFileSync(path.join(root, store.read(ok.id).folder!, file), "utf8"),
    original + "\n// fixture\n",
  );
  console.log(
    "PASS clean baseline, regression rejected, fresh candidate, copy-only approval. Peak MiB",
    ok.flow!.proof.at(-1)!.peakMiB,
  );
} finally {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
}
