import { profiles } from "./windows/regression.ts";
import { generate, plannerInput, teamFor, checkTeam } from "./ai.ts";
import {
  advance,
  checkReview,
  preparePlan,
  requiresSelf,
  requireVerification,
  workflowSummary,
} from "./workflow.ts";
import { freemem } from "node:os";
import { model, ready, runPi } from "./windows/native.ts";
import { groqProposal } from "./windows/groq.ts";
import { statfsSync } from "node:fs";
import type { JarvisCore } from "../core.ts";
import { randomUUID } from "node:crypto";
import { snapshot, digest, importCandidate, validateText } from "./scope.ts";
import { runGuest, available } from "./runtime.ts";

export class SandboxBroker {
  private core: JarvisCore;
  private battery = false;
  private suspended = false;
  setPower(event: string) {
    if (event === "ac" || event === "battery") this.battery = event === "battery";
    if (event === "suspend" || event === "resume") this.suspended = event === "suspend";
    if (this.suspended || this.battery) this.stop();
  }
  private active?: { id: string; version: number; controller: AbortController };
  constructor(core: JarvisCore) {
    this.core = core;
  }
  stop(id?: string) {
    if (!id || this.active?.id === id) this.active?.controller.abort();
  }

  async tick() {
    if (this.active || this.suspended || this.battery || !available()) return;
    const store = this.core.db.missions;
    const m = store.nextWorkflow();
    if (!m) return;
    const controller = new AbortController();
    this.active = { id: m.id, version: m.version, controller };
    try {
      const root = this.core.memoryMgr.getProject(String(m.policy.projectId))?.path;
      if (!root) throw Error("Project unavailable");
      for (const dir of [process.cwd(), root]) {
        const disk = statfsSync(dir);
        if (disk.bavail * disk.bsize < 10 * 1024 ** 3 + 8 * 1024 ** 2) throw Error("Disk space low");
      }
      await advance(store, m, root, controller.signal, this.core);
    } catch (error) {
      if (controller.signal.aborted) return;
      // A fresh read-only guest can safely be rebuilt from the durable claim.
      if (
        Date.now() < m.flow!.deadline &&
        (!available() || (error instanceof Error && error.message === "Resource wait"))
      )
        return;
      const current = store.read(m.id);
      if (
        !["running", "verifying"].includes(current.state) ||
        current.term !== m.term ||
        current.approval ||
        current.leadership?.pending
      )
        return;
      const reason =
        Date.now() >= m.flow!.deadline
          ? "Workflow expired"
          : error instanceof Error && error.message === "Base changed"
            ? "Selected files changed"
            : "Sandbox execution interrupted or unavailable";
      store.command({
        op: "flow_wait",
        id: m.id,
        version: current.version,
        request: randomUUID(),
        reason: reason + ". Check the files, scripts and resources before starting a new draft.",
        proofs: [
          { task: "project", role: "execution", status: "unverified", revision: m.revision, attempt: 1 },
        ],
      });
    } finally {
      this.active = undefined;
    }
  }

  async handle(body: any, owner: AbortSignal) {
    const { id, version, op } = body;
    const store = this.core.db.missions;
    let m = store.read(id);
    if (op === "stop" && this.active && this.active.id === id && this.active.version === version) {
      const stopped = store.command({ op: "cancel", id, version: m.version, request: randomUUID() });
      this.stop(id);
      return stopped;
    }
    if (version !== m.version || m.budget !== 0) throw Error("Refresh this mission.");
    const projectId = m.policy.projectId;
    const root = typeof projectId === "string" && this.core.memoryMgr.getProject(projectId)?.path;
    if (!root) throw Error("Choose a registered project when creating a draft.");
    if (body.engine !== undefined && body.engine !== "pi") throw Error("Unsupported sandbox engine");
    if (body.useGroq || body.network || body.dependencies || body.model)
      throw Error("Custom networking, models and dependencies are disabled.");
    if (op === "regression_scope" && m.state === "draft") {
      const key = body.profile ?? "coordinator";
      if (!Object.hasOwn(profiles, key)) throw Error("Unknown regression preset.");
      const { read, target } = profiles[key as keyof typeof profiles];
      return { read: [...read], target };
    }
    const review = op === "review" || op === "import";
    if (
      review
        ? m.state !== "ready_for_review" || !m.sandbox || !m.patch
        : m.state !== "draft" ||
          !["preview", "run", "workflow", "ai_team", "ai_plan", "ai_restore"].includes(op)
    )
      throw Error("Unavailable action");
    const base = (() => {
      try {
        return snapshot(root, review ? m.sandbox! : body.scope);
      } catch {
        throw Error("Check the file list. Missing, linked, private or oversized files are blocked.");
      }
    })();
    const command = (op: string, data: Record<string, unknown> = {}) =>
      (m = store.command({ ...data, op, id, version: m.version, request: randomUUID() }));
    if (op === "preview") return base;
    owner.throwIfAborted();
    if (op === "run" || op === "import" || op === "workflow" || op === "ai_plan") {
      if (this.battery || this.suspended) throw Error("Sandbox paused for power. Connect AC and retry.");
      for (const dir of [process.cwd(), root]) {
        const disk = statfsSync(dir);
        if (disk.bavail * disk.bsize < 10 * 1024 ** 3 + 8 * 1024 ** 2)
          throw Error("Keep 10 GiB of disk space free.");
      }
    }
    if (review) {
      const grant = m.sandbox!,
        patch = m.patch!;
      if (
        grant.expires <= Date.now() ||
        base.revision !== m.revision ||
        digest([id, base.revision, grant, patch]) !== m.candidate
      )
        throw Error("Expired or changed project. Create a fresh draft.");
      checkReview(root, base, m);
      if (op === "review") return { base, patch, candidate: m.candidate };
      if (body.candidate !== m.candidate || body.revision !== base.revision) throw Error("Wrong approval");
      command("begin_import", { candidate: m.candidate });
      try {
        const folder = importCandidate(root, base, patch);
        return command("imported", { folder, approval: m.approval });
      } catch {
        command("fail", { reason: "Import interrupted. Inspect review folders before retrying." });
        throw Error("Import failed. Originals preserved.");
      }
    }
    if (body.revision !== base.revision || !base.write.length)
      throw Error("Preview the current files and select writable paths.");
    if (op === "ai_restore") {
      if (
        !m.savedScript ||
        m.proposal?.revision !== base.revision ||
        digest(m.savedScript) !== m.proposal.hash
      )
        throw Error("No plan matches this preview.");
      return { team: checkTeam(this.core, m), plan: m.savedScript };
    }
    if (op === "ai_team" || op === "ai_plan") {
      const self = requiresSelf(root, base);
      if (self) requireVerification(root, base, "self");
      plannerInput(m, base, self);
      const team = teamFor(this.core, m);
      if (op === "ai_team") return { team };
      if (
        body.authorize !== true ||
        digest(body.team ?? null) !== digest(team) ||
        this.active ||
        !available()
      )
        throw Error("Refresh the selected team and approve a single planning request.");
      const controller = new AbortController();
      this.active = { id, version, controller };
      try {
        command("plan_request", {
          team,
          revision: base.revision,
          scope: { read: base.files.map(([name]) => name), write: base.write },
        });
        const plan = await generate(this.core, m, base, AbortSignal.any([owner, controller.signal]));
        preparePlan(plan, base);
        requireVerification(root, base, plan.kind);
        if (snapshot(root, body.scope).revision !== base.revision)
          throw Error("Files changed during planning.");
        command("plan_proposed", { hash: digest(plan), plan });
        return { plan, version: m.version };
      } finally {
        this.active = undefined;
      }
    }
    if (m.proposal && op !== "workflow") throw Error("Use the reviewed AI plan or create a new draft.");
    if (op === "workflow") {
      if (body.engine || body.authorize !== true) throw Error("Approve this offline plan first.");
      const args = preparePlan(body.plan, base);
      requireVerification(root, base, body.plan.kind);
      if (body.plan.kind === "self" && body.authorizeSelf !== true)
        throw Error("Confirm the isolated Windows regression runs before starting a self plan.");
      if (m.proposal) {
        const team = checkTeam(this.core, m);
        if (
          m.proposal.revision !== base.revision ||
          m.proposal.hash !== args.sandbox.check ||
          body.authorizeReview !== true
        )
          throw Error("Confirm the exact generated plan and its independent reviewer.");
        args.flow.team = {
          ...team,
          alternate: body.authorizeAlternate === true ? team.alternate : undefined,
        };
      } else if (body.authorizeReview) throw Error("Missing AI plan");
      return workflowSummary(command("flow_start", args));
    }
    requireVerification(root, base);
    const cli = body.engine === "pi";
    if (!body.check?.trim() || (!cli && !body.source?.trim()))
      throw Error("Enter an edit and a separate check.");
    if (cli) {
      if (body.consent !== model || body.freeAccountConfirmed !== true)
        throw Error("Confirm free access and approve this one Groq request.");
      if (!ready())
        throw Error(
          "Windows CLI unavailable. Check Node 24 and run npm run sandbox:setup in the development checkout.",
        );
      if (freemem() < 2560 * 1024 ** 2)
        throw Error("Pi needs at least 2.5 GiB available memory. Retry later.");
    } else validateText(body.source);
    validateText(body.check);
    if (this.active || !available()) throw Error("Worker busy or less than 512 MiB available.");
    let editCall: string | undefined;
    let waitUntil = 0;
    const waitForQuota = () => command("quota_wait", { until: waitUntil });
    let propose;
    try {
      propose = cli
        ? groqProposal(this.core, base, m.objective, {
            completed: (call) => {
              editCall = call;
            },
            wait: (until) => {
              waitUntil = until;
            },
          })
        : undefined;
    } catch (error) {
      if (waitUntil > Date.now() && !owner.aborted) return waitForQuota();
      throw error;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, owner]);
    this.active = { id, version, controller };
    const grant = {
      read: base.files.map(([name]) => name),
      write: base.write,
      check: digest(body.check),
      ...(cli ? { engine: "pi", model, approvedRequests: 1, freeAccountConfirmed: true } : {}),
      expires: Date.now() + 900000,
    };
    try {
      command("plan", {
        revision: base.revision,
        sandbox: grant,
        criteria: ["Owner check " + grant.check],
        tasks: [{ id: "edit", deps: [] }],
      });
      command("start");
      command("dispatch", { task: "edit" });
      const job = m.tasks[0].job!;
      m = store.claim(id, job);
      const proposed = propose
        ? await runPi(base, m.objective, propose, signal)
        : await runGuest(
            { role: "edit", files: base.files, writable: base.write, source: body.source },
            signal,
          );
      signal.throwIfAborted();
      const files = new Map(base.files);
      const patch = proposed.changes.filter(([name, value]) => files.get(name) !== value);
      if (!patch.length) throw Error("No changes");
      for (const [name, value] of patch) files.set(name, value);
      const candidate = digest([id, base.revision, grant, patch]);
      command("result", {
        job,
        evidence:
          "peakMiB" in proposed
            ? "Pi 1.11.0 · Windows LPAC · Groq " +
              model +
              " · peak job memory " +
              (proposed.peakMiB || "unknown") +
              " MiB"
            : "QuickJS Wasm edit " + digest(body.source),
      });
      command("verify", { candidate });
      const verify = m.verification!;
      m = store.claim(id, verify);
      const check = await runGuest(
        { role: "validate", files: [...files], writable: [], source: body.check },
        signal,
      );
      signal.throwIfAborted();
      if (editCall) this.core.db.usage.recordValidation(editCall, check.note === "PASS");
      if (check.note !== "PASS") throw Error("Validation failed");
      return command("verified", {
        job: verify,
        candidate,
        evidence: ["PASS in clean read-only guest for " + candidate],
        patch,
      });
    } catch {
      if (waitUntil > Date.now() && !signal.aborted && store.read(id).state === "running")
        return waitForQuota();
      if (["running", "planned", "verifying"].includes(store.read(id).state))
        command("fail", {
          reason: cli
            ? "CLI, model request or validation failed. A request may have used quota. Nothing imported."
            : "Isolated edit or check failed, timed out or was interrupted. Nothing imported.",
        });
      throw Error("Run stopped or check failed. Nothing imported.");
    } finally {
      this.active = undefined;
    }
  }
}
