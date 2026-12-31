import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertRegressionScope, profiles, regression } from "./windows/regression.ts";
import type { JarvisCore } from "../core.ts";
import { independentReview, reassign, type Team } from "./ai.ts";
import { randomUUID } from "node:crypto";
import { digest, snapshot, validateText, type Snapshot, type FileEntry } from "./scope.ts";
import { runGuest, available } from "./runtime.ts";
import type { Mission, MissionStore } from "../missions.ts";

const checkout = fileURLToPath(new URL("../../", import.meta.url));

function inCheckout(file: string) {
  const relative = path.relative(checkout, file);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

// Check selected files too. A registered project may be a parent of the checkout.
export function requiresSelf(root: string, base: Snapshot) {
  return (
    base.files.some(([name]) => inCheckout(path.join(root, name))) ||
    Object.values(profiles).some((p) => p.read.every((name) => base.files.some(([file]) => file === name)))
  );
}

export function requireVerification(root: string, base: Snapshot, kind?: Plan["kind"]) {
  if (kind === "self") {
    const profile = assertRegressionScope(base.files);
    if (base.write.some((file) => profile.readOnly.includes(file)))
      throw Error("Protected security or runtime files are read-only.");
  } else if (requiresSelf(root, base))
    throw Error("JARVIS changes require a self plan and isolated regression checks.");
  if (!kind && needsBrowser(base))
    throw Error("UI changes require a workflow with sandbox browser verification.");
}

function needsBrowser(base: Snapshot, kind?: Plan["kind"]) {
  return kind === "ui" || base.write.some((p) => /\.(html|css|scss|vue|svelte|jsx|tsx)$/i.test(p));
}

// Recheck saved candidates under current policy, including pre-upgrade drafts.
export function checkReview(root: string, base: Snapshot, m: Mission) {
  const kind = m.flow?.plan.kind;
  requireVerification(root, base, kind);
  if (needsBrowser(base, kind)) throw Error("Sandbox browser verification pending.");
  if (kind !== "self") return;
  const suiteHash = assertRegressionScope(base.files).hash;
  if (
    !["baseline regression", "candidate regression"].every((role) =>
      m.flow?.proof.some(
        (p) =>
          p.task === "project" &&
          p.role === role &&
          p.status === "passed" &&
          p.baseRevision === base.revision &&
          p.revision === m.candidate &&
          p.fingerprint === suiteHash,
      ),
    )
  )
    throw Error("Missing or outdated regression evidence. Create a fresh self plan.");
}

type Step = {
  id: string;
  deps: string[];
  write: string[];
  criterion: string;
  edit: string;
  repair?: string;
  confirmBeforeRun?: boolean;
  alternate?: string;
  check: string;
  review?: string;
};
export type Plan = { tasks: Step[]; integration: string; kind: "logic" | "ui" | "self" };
export type Proof = {
  task: string;
  attempt: number;
  role: string;
  revision: string;
  status: "passed" | "failed" | "skipped" | "unverified";
  fingerprint?: string;
  peakMiB?: number;
  baseRevision?: string;
};
export type Workflow = {
  team?: Team;
  requests?: string[];
  waitingConfirmation?: boolean;
  plan: Plan;
  changes: FileEntry[];
  proof: Proof[];
  deadline: number;
  interruptions: number;
};
function script(s: unknown): asserts s is string {
  validateText(s);
  if (!s.trim()) throw Error("Provide a nonempty script or criterion.");
}
export function preparePlan(plan: Plan, base: Snapshot) {
  if (
    !plan ||
    !Array.isArray(plan.tasks) ||
    !plan.tasks.length ||
    plan.tasks.length > 8 ||
    !["logic", "ui", "self"].includes(plan.kind) ||
    Buffer.byteLength(JSON.stringify(plan)) > 48000
  )
    throw Error("Select a project kind and one to eight tasks.");
  script(plan.integration);
  const owned = new Set<string>();
  for (const t of plan.tasks) {
    if (
      !t ||
      typeof t.id !== "string" ||
      !/^[a-zA-Z0-9_-]{1,48}$/.test(t.id) ||
      !Array.isArray(t.deps) ||
      !Array.isArray(t.write) ||
      !t.write.length
    )
      throw Error("Each task needs an ID, dependencies and writable files.");
    if (
      t.deps.some((d) => typeof d !== "string" || !/^[a-zA-Z0-9_-]{1,48}$/.test(d)) ||
      new Set(t.deps).size !== t.deps.length
    )
      throw Error("Invalid task dependencies.");
    for (const path of t.write) {
      if (!base.write.includes(path) || owned.has(path))
        throw Error("Each writable file must have one task owner.");
      owned.add(path);
    }
    for (const s of [t.criterion, t.edit, t.check]) script(s);
    for (const s of [t.repair, t.alternate, t.review]) if (s !== undefined) script(s);
    if (
      (t.confirmBeforeRun !== undefined && typeof t.confirmBeforeRun !== "boolean") ||
      t.criterion.length > 300 ||
      t.review?.trim() === t.check.trim() ||
      (t.alternate && [t.edit, t.repair].includes(t.alternate))
    )
      throw Error("Provide distinct checks and independent alternatives.");
    if (
      Object.keys(t).some(
        (k) =>
          !["id", "deps", "write", "criterion", "confirmBeforeRun", "edit", "repair", "alternate", "check", "review"].includes(k),
      )
    )
      throw Error("Unsupported task field.");
  }
  if (
    owned.size !== base.write.length ||
    Object.keys(plan).some((k) => !["tasks", "integration", "kind"].includes(k))
  )
    throw Error("Check plan fields and assign all writable files.");
  // Validate the graph before presenting or saving a generated proposal.
  const pending = new Map(plan.tasks.map((t) => [t.id, t.deps]));
  if (pending.size !== plan.tasks.length) throw Error("Duplicate task ID.");
  const resolved = new Set<string>();
  while (pending.size) {
    const ready = [...pending].find(([, deps]) => deps.every((dep) => resolved.has(dep)));
    if (!ready) throw Error("Missing or cyclic dependency.");
    resolved.add(ready[0]);
    pending.delete(ready[0]);
  }
  const deadline = Date.now() + 15 * 60_000;
  const flow: Workflow = { plan, changes: [], proof: [], deadline, interruptions: 0 };
  return {
    flow,
    criteria: [...plan.tasks.map((t) => t.criterion), "Fresh integration"],
    revision: base.revision,
    tasks: plan.tasks.map(({ id, deps }) => ({ id, deps })),
    sandbox: {
      engine: "workflow",
      read: base.files.map(([name]) => name),
      write: base.write,
      check: digest(plan),
      expires: deadline,
    },
  };
}

export function workflowSummary(m: Mission) {
  const { flow, patch, savedScript, ...visible } = m;
  const rest = {...visible,changedFiles:patch?.map(([file])=>file)};
  if (!flow) return rest;
  return {
    ...rest,
    flow: {
      kind: flow.plan.kind,
      team: flow.team,
      requests: flow.requests,
      waitingConfirmation:flow.waitingConfirmation,
      deadline: flow.deadline,
      proof: flow.proof,
      interruptions: flow.interruptions,
      ownership: flow.plan.tasks.map(({ id, write }) => ({ id, write })),
    },
  };
}

// One durable unit per scheduler turn. All writes are disposable until the owner
// separately approves the verified candidate in SandboxBroker.
export async function advance(
  store: MissionStore,
  m: Mission,
  root: string,
  signal: AbortSignal,
  core: JarvisCore,
) {
  const flow = m.flow!,
    grant = m.sandbox!;
  const send = (op: string, args: object = {}) =>
    (m = store.command({ op, id: m.id, version: m.version, request: randomUUID(), ...args }));
  const fresh = () => {
    signal.throwIfAborted();
    if (
      Date.now() >= flow.deadline ||
      store.read(m.id).version !== m.version ||
      digest(flow.plan) !== grant.check
    )
      throw Error("Stale workflow");
    const base = snapshot(root, grant);
    if (base.revision !== m.revision) throw Error("Base changed");
    return base;
  };
  const base = fresh();
  requireVerification(root, base, flow.plan.kind);
  const files = new Map(base.files);
  for (const [path, value] of flow.changes) files.set(path, value);
  const proofs: Proof[] = [];
  const guest = async (
    role: "edit" | "repair" | "validate" | "review" | "integrate",
    source: string,
    writable: string[] = [],
  ) => {
    fresh();
    if (!available()) throw Error("Resource wait");
    return runGuest(
      { role, files: [...files], writable, source },
      signal,
      Math.min(5000, Math.max(1, flow.deadline - Date.now())),
    );
  };
  const evaluate = async (t: Step, attempt: number, revision: string, final: boolean) => {
    for (const role of ["validate", "review"] as const) {
      const source = role === "review" ? t.review : t.check;
      const test: Proof = {
        task: t.id,
        attempt,
        revision,
        role: (final ? "final " : "") + role,
        status: "unverified",
      };
      proofs.push(test);
      if (!source) return "missing";
      let result;
      try {
        result = await guest(role, source);
      } catch (error) {
        fresh();
        if (!available() || (error instanceof Error && error.message === "Resource wait")) throw error;
        return "unavailable";
      }
      if (result.note !== "PASS") {
        test.status = "failed";
        test.fingerprint = digest([role, result.note]);
        return "failed";
      }
      test.status = "passed";
    }
    return "passed";
  };
  if (m.state === "running") {
    const t =
      m.tasks.find((t) => t.state === "queued" || t.state === "active") ??
      m.tasks.find(
        (t) =>
          t.state === "pending" && t.deps.every((d) => m.tasks.some((x) => x.id === d && x.state === "done")),
      );
    if (t) {
      const spec = flow.plan.tasks.find((s) => s.id === t.id)!;
      if (t.state === "pending") send("dispatch", { task: t.id });
      const task = m.tasks.find((x) => x.id === t.id)!;
      if (task.state === "queued") m = store.claim(m.id, task.job!);
      const attempt = task.attempts;
      let source = [spec.edit, spec.repair, spec.alternate][attempt - 1];
      // A task sees only the original snapshot and its verified dependency chain.
      const inherited = new Set<string>();
      const include = (id: string) => {
        const parent = flow.plan.tasks.find((p) => p.id === id)!;
        parent.write.forEach((path) => inherited.add(path));
        parent.deps.forEach(include);
      };
      spec.deps.forEach(include);
      for (const [path, value] of base.files) if (!inherited.has(path)) files.set(path, value);
      if (attempt === 3 && flow.team?.alternate) {
        try {
          fresh();
          send("flow_request", { role: "alternate" });
          source = await reassign(core, m, spec, [...files], signal);
          fresh();
        } catch {
          fresh();
          return send("flow_result", {
            task: t.id,
            job: task.job,
            delta: [],
            retry: false,
            reason: "Independent worker unavailable",
            proofs: [
              {
                task: t.id,
                attempt,
                revision: digest([base.revision, [...files]]),
                role: "reassignment",
                status: "unverified",
              },
            ],
          });
        }
      }
      if (!source) throw Error("Worker unavailable");
      let proposal;
      try {
        proposal = await guest(attempt === 2 ? "repair" : "edit", source, spec.write);
      } catch (error) {
        fresh();
        if (!available() || (error instanceof Error && error.message === "Resource wait")) throw error;
        return send("flow_result", {
          task: t.id,
          job: task.job,
          delta: [],
          retry: false,
          reason: "Worker stopped or output rejected",
          proofs: [
            {
              task: t.id,
              attempt,
              revision: digest([base.revision, [...files]]),
              role: "edit",
              status: "unverified",
            },
          ],
        });
      }
      const delta = proposal.changes.filter(([p, v]) => files.get(p) !== v);
      for (const [path, value] of delta) files.set(path, value);
      const revision = digest([base.revision, [...files]]);
      const outcome = await evaluate(spec, attempt, revision, false);
      fresh();
      const last = proofs.at(-1)!;
      const repeated =
        last.fingerprint && flow.proof.some((p) => p.task === t.id && p.fingerprint === last.fingerprint);
      const retry =
        outcome === "failed" &&
        !repeated &&
        !![spec.repair, spec.alternate ?? (!flow.requests?.includes("alternate") && flow.team?.alternate)][
          attempt - 1
        ];
      return send("flow_result", {
        task: t.id,
        job: task.job,
        proofs,
        revision,
        delta: outcome === "passed" ? delta : [],
        retry,
        reason:
          outcome === "unavailable"
            ? "Verification runtime or script unavailable"
            : outcome === "missing"
              ? "Independent review missing"
              : repeated
                ? "Repeated failure"
                : "Acceptance test failed",
      });
    }
    if (m.tasks.some((t) => t.state !== "done")) {
      if(m.tasks.some(t=>t.needsConfirmation&&t.deps.every(d=>m.tasks.some(x=>x.id===d&&x.state==="done"))))
        return send("flow_question");
      const blocked = m.tasks.find((t) => t.state === "blocked");
      for (const pending of m.tasks.filter((t) => t.state === "pending"))
        proofs.push({
          task: pending.id,
          attempt: 0,
          revision: m.revision,
          role: "dependency",
          status: "skipped",
        });
      return send("flow_wait", {
        proofs,
        reason:
          (blocked?.question ?? "Dependency unavailable") +
          ". Which check or implementation should change? Start a revised draft.",
      });
    }
    if (!flow.changes.length)
      return send("flow_wait", {
        proofs,
        reason: "All task checks passed without any changes. No candidate to import.",
      });
    send("verify", { candidate: digest([m.id, m.revision, grant, flow.changes]) });
  }
  if (m.state !== "verifying" || m.approval) throw Error("Invalid integration");
  const job = m.verification!;
  if (!store.isClaimed(m.id, job)) m = store.claim(m.id, job);
  for (const t of flow.plan.tasks) {
    await evaluate(t, m.tasks.find((x) => x.id === t.id)!.attempts, m.candidate!, true);
  }
  const integration = await guest("integrate", flow.plan.integration);
  proofs.push({
    task: "project",
    attempt: 1,
    role: "integration",
    revision: m.candidate!,
    status: integration.note === "PASS" ? "passed" : "failed",
  });
  if (needsBrowser(base, flow.plan.kind))
    proofs.push({
      task: "project",
      attempt: 1,
      role: "browser",
      revision: m.candidate!,
      status: "unverified",
    });
  fresh();
  const failed = proofs.find((p) => p.status !== "passed");
  if (failed)
    return send("flow_wait", {
      job,
      proofs,
      reason:
        failed.role === "browser"
          ? "Sandbox browser unavailable. UI verification remains pending."
          : "Final checks failed. Review the evidence and revise the draft.",
    });
  if (flow.plan.kind === "self") {
    const timeout = AbortSignal.timeout(Math.max(1, flow.deadline - Date.now()));
    const stop = AbortSignal.any([signal, timeout]);
    for (const baseline of [true, false]) {
      fresh();
      const proof: Proof = {
        task: "project",
        role: baseline ? "baseline regression" : "candidate regression",
        attempt: 1,
        revision: m.candidate!,
        baseRevision: m.revision,
        status: "unverified",
      };
      proofs.push(proof);
      try {
        const result = await regression(baseline ? base.files : [...files], stop);
        proof.status = result.passed ? "passed" : "failed";
        proof.peakMiB = result.peakMiB;
        proof.fingerprint = result.suite;
      } catch {
        signal.throwIfAborted();
      }
      fresh();
      if (proof.status !== "passed")
        return send("flow_wait", {
          job,
          proofs,
          reason:
            proof.status === "failed"
              ? "The " + proof.role + " failed. Review the change and rerun in a fresh draft."
              : "Windows self-regression unavailable. Check the selected regression preset, supervisor, RAM and time limit.",
        });
    }
  }
  if (flow.team) {
    try {
      send("flow_request", { role: "review" });
      const verdicts = await independentReview(core, m, base, proofs, signal);
      fresh();
      proofs.push(...verdicts);
      if (verdicts.some((p) => p.status !== "passed"))
        return send("flow_wait", {
          job,
          proofs,
          reason:
            "Independent AI review rejected this candidate. Inspect failed criteria and revise the draft.",
        });
    } catch {
      fresh();
      proofs.push({
        task: "project",
        attempt: 1,
        role: "AI review",
        revision: m.candidate!,
        status: "unverified",
      });
      return send("flow_wait", {
        job,
        proofs,
        reason:
          "No verified independent AI review. Check usage and model access before starting a new draft.",
      });
    }
  }
  return send("verified", {
    job,
    candidate: m.candidate,
    patch: flow.changes,
    proofs,
    evidence: m.criteria.map(
      (_, i) => "PASS " + (flow.plan.tasks[i]?.id ?? "integration") + " · " + m.candidate,
    ),
  });
}
