/**
 * Event-Driven Multi-Agent Orchestrator
 *
 * Coordinates large development requests across multiple isolated worker agents:
 * - Deterministic DAG scheduling, state transitions, quota & file reservations.
 * - Git worktree isolation per task + dedicated integration branch.
 * - Event-driven coordinator wakeups ONLY on meaningful lifecycle events
 *   (no polling loops calling LLMs).
 * - Blocks automatic integration on unauthorized out-of-scope file edits.
 * - Requires explicit user approval before merging into the user's primary branch.
 * - Prevents recursive delegation (worker depth strictly bounded to 1).
 * - Persists all orchestration state and events in SQLite.
 */

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { promisify } from "node:util";
import type { OrchestrationConfig } from "../config.ts";
import type {
  Database,
  OrchestrationEventRecord,
  OrchestrationRecord,
  OrchestrationTaskRecord,
  OrchestrationTaskState,
} from "../database.ts";
import type { Logger } from "../logger.ts";
import type { ModelRegistry } from "../agents/model_registry.ts";
import type { AgentCapability, StationId } from "../agents/types.ts";
import type { CloudIntelligenceRouter } from "../router/cloud_intelligence.ts";
import type { IntelligentModelSelector } from "../router/model_selector.ts";
import {
  computeNextSchedule,
  validateOrchestrationPlan,
  type OrchestrationPlanSpec,
  type PlannedTaskSpec,
} from "./dag_scheduler.ts";
import { detectProjectMetadata } from "./project_bootstrapper.ts";
import { WorktreeManager } from "./worktree_manager.ts";

const execFileAsync = promisify(execFile);

export type CoordinatorWakeEvent =
  | "task_submitted"
  | "worker_completed"
  | "worker_blocked"
  | "task_failed"
  | "dependency_ready"
  | "tests_failed"
  | "merge_conflict"
  | "architecture_decision_required";

export interface OrchestrationSnapshot {
  orchestration: OrchestrationRecord;
  tasks: OrchestrationTaskRecord[];
  events: OrchestrationEventRecord[];
  reservations: Array<{ taskId: string; pattern: string }>;
}

export interface StartOrchestrationOptions {
  sessionId: string;
  projectId?: string;
  projectDir: string;
  goal: string;
  plan?: OrchestrationPlanSpec;
  coordinatorStation?: StationId;
  coordinatorModel?: string;
  /** Compact live research excerpts/sources injected into worker prompts (Research -> Build). */
  researchContext?: string;
  /** Max bounded repair attempts inside an isolated Git worktree on validation failure (default 1). */
  maxRepairAttempts?: number;
  /** Disable Groq completion-verification continuation loop (used when explicitly bypassed). */
  skipSupervisorVerify?: boolean;
  /** Fired once when the orchestration finishes or hits a hard stop (used by background mode). */
  onFinished?: (snapshot: OrchestrationSnapshot) => void;
  onEvent?: (event: OrchestrationEventRecord) => void;
  /** Optional custom validation command runner (used by tests or safe executor) */
  validateCommand?: (cmd: string, cwd: string) => Promise<{ ok: boolean; output: string }>;
}

export class MultiAgentOrchestrator {
  private db: Database;
  private registry: ModelRegistry;
  private selector: IntelligentModelSelector;
  private cloudRouter?: CloudIntelligenceRouter;
  private freeOnly: boolean;
  private reserveQuotaPct: number;
  private worktrees: WorktreeManager;
  private config: OrchestrationConfig;
  private logger: Logger;
  private eventObserver?: (orch: OrchestrationRecord, ev: OrchestrationEventRecord) => void;
  private abortControllers = new Map<string, AbortController>();
  private activePromises = new Map<string, Promise<OrchestrationSnapshot>>();
  private integrationLocks = new Map<string, Promise<void>>();
  private taskSpecsByOrch = new Map<string, Map<string, PlannedTaskSpec>>();

  private async withIntegrationLock<T>(orchestrationId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.integrationLocks.get(orchestrationId) || Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.integrationLocks.set(orchestrationId, prev.then(() => next));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  constructor(params: {
    db: Database;
    registry: ModelRegistry;
    selector: IntelligentModelSelector;
    cloudRouter?: CloudIntelligenceRouter;
    freeOnly?: boolean;
    reserveQuotaPct?: number;
    dataDir: string;
    config: OrchestrationConfig;
    logger: Logger;
  }) {
    this.db = params.db;
    this.registry = params.registry;
    this.selector = params.selector;
    this.cloudRouter = params.cloudRouter;
    this.freeOnly = params.freeOnly ?? true;
    this.reserveQuotaPct = params.reserveQuotaPct ?? 20;
    this.worktrees = new WorktreeManager(params.dataDir);
    this.config = params.config;
    this.logger = params.logger.forComponent("Orchestrator");
  }

  public updateConfig(config: OrchestrationConfig): void {
    this.config = config;
  }

  public setEventObserver(cb?: (orch: OrchestrationRecord, ev: OrchestrationEventRecord) => void): void {
    this.eventObserver = cb;
  }

  public updateSupervisorSettings(opts: { freeOnly?: boolean; reserveQuotaPct?: number; cloudRouter?: CloudIntelligenceRouter }): void {
    if (opts.freeOnly !== undefined) this.freeOnly = opts.freeOnly;
    if (opts.reserveQuotaPct !== undefined) this.reserveQuotaPct = opts.reserveQuotaPct;
    if (opts.cloudRouter) this.cloudRouter = opts.cloudRouter;
  }

  private listTopLevelFiles(projectDir: string): string[] {
    try {
      return readdirSync(projectDir)
        .filter((name) => !name.startsWith(".env") && name !== "node_modules" && name !== ".git" && name !== "dist")
        .slice(0, 30);
    } catch {
      return [];
    }
  }

  private async getCompactGitDiff(cwd: string, baseCommit: string): Promise<{ stat: string; patch: string }> {
    try {
      const [{ stdout: stat }, { stdout: patch }] = await Promise.all([
        execFileAsync("git", ["diff", "--stat", baseCommit], { cwd, windowsHide: true, timeout: 10_000 }),
        execFileAsync("git", ["diff", baseCommit], { cwd, windowsHide: true, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 }),
      ]);
      return { stat: stat.trim().slice(0, 800), patch: patch.trim().slice(0, 3500) };
    } catch {
      return { stat: "", patch: "" };
    }
  }

  public getWorktreeManager(): WorktreeManager {
    return this.worktrees;
  }

  private emitEvent(
    orchestrationId: string,
    eventType: CoordinatorWakeEvent,
    summary: string,
    taskId?: string,
    payload?: unknown,
    cb?: (ev: OrchestrationEventRecord) => void
  ): OrchestrationEventRecord {
    const ev: OrchestrationEventRecord = {
      id: `oe_${randomUUID().slice(0, 12)}`,
      orchestration_id: orchestrationId,
      task_id: taskId ?? null,
      event_type: eventType,
      summary: summary.slice(0, 400),
      payload_json: payload !== undefined ? JSON.stringify(payload) : null,
      created_at: Date.now(),
    };
    this.db.recordOrchestrationEvent(ev);
    cb?.(ev);
    if (this.eventObserver) {
      const orch = this.db.getOrchestration(orchestrationId);
      if (orch) {
        try { this.eventObserver(orch, ev); } catch {}
      }
    }
    return ev;
  }

  public getSnapshot(orchestrationId: string): OrchestrationSnapshot | null {
    const orch = this.db.getOrchestration(orchestrationId);
    if (!orch) return null;
    const tasks = this.db.listOrchestrationTasks(orchestrationId);
    const events = this.db.listOrchestrationEvents(orchestrationId, 100);
    const reservations = this.db.listFileReservations(orchestrationId).map((r) => ({
      taskId: r.task_id,
      pattern: r.pattern,
    }));
    return { orchestration: orch, tasks, events, reservations };
  }

  public listSnapshots(limit = 20): OrchestrationSnapshot[] {
    return this.db
      .listOrchestrations(limit)
      .map((o) => this.getSnapshot(o.id))
      .filter((s): s is OrchestrationSnapshot => s !== null);
  }

  private setTaskState(task: OrchestrationTaskRecord, state: OrchestrationTaskState, patch?: Partial<OrchestrationTaskRecord>): OrchestrationTaskRecord {
    const updated: OrchestrationTaskRecord = {
      ...task,
      ...patch,
      state,
      updated_at: Date.now(),
    };
    this.db.upsertOrchestrationTask(updated);
    return updated;
  }

  /**
   * Generate a structured implementation plan.
   * When Groq cloud supervisor is configured, Groq thoroughly decomposes the task
   * and assigns each task to a verified free CLI station/model based on
   * difficulty, seriousness, and scale. Otherwise falls back to a coding agent.
   */
  public async generatePlan(opts: {
    missionId?: string;
    goal: string;
    projectDir: string;
    researchContext?: string;
    coordinatorStation?: StationId;
    coordinatorModel?: string;
    signal?: AbortSignal;
  }): Promise<{ ok: true; plan: OrchestrationPlanSpec; stationId: StationId; modelId: string } | { ok: false; error: string }> {
    // 1. Primary Groq supervisor planner (two-speed: thorough timeout & effort, free-only eligible pool)
    if (this.cloudRouter?.hasEligibleProvider() && !opts.coordinatorStation) {
      const eligible = this.registry.buildEligibleCandidates({
        freeOnly: this.freeOnly,
        allowSubscription: this.config.allowSubscriptionStations === true,
        strictFreeDeepAI: this.config.strictFreeDeepAI,
        allowedStations: this.config.allowedStations,
        reserveQuotaPct: this.reserveQuotaPct,
        readOnly: false,
      });
      if (eligible.length > 0) {
        const meta = detectProjectMetadata(opts.projectDir);
        const topFiles = this.listTopLevelFiles(opts.projectDir);
        const groqPlan = await this.cloudRouter.planAndAssignProject(
          {
            missionId: opts.missionId ?? randomUUID(),
            goal: opts.goal,
            projectName: meta.name,
            technologies: meta.technologies,
            topLevelFiles: topFiles,
            researchContext: opts.researchContext,
            candidates: this.registry.toRouterSummaries(eligible),
            maxTasks: 6,
          },
          {
            timeoutMs: this.config.supervisorTimeoutMs || 60_000,
            reasoningEffort: this.config.supervisorReasoningEffort || "medium",
            signal: opts.signal,
          }
        );
        if (groqPlan.ok === true) {
          const validated = validateOrchestrationPlan({
            summary: groqPlan.plan.summary,
            tasks: groqPlan.plan.tasks,
          });
          if (validated.ok === true) {
            return {
              ok: true,
              plan: validated.plan,
              stationId: groqPlan.provider as StationId,
              modelId: groqPlan.model,
            };
          }
          this.logger.warn(`Groq plan failed DAG validation (${validated.error}); falling back to agent planner.`);
        } else {
          this.logger.warn(`Groq supervisor planning failed (${groqPlan.error}); falling back to agent planner.`);
        }
      }
    }

    const selection = await this.selector.select(
      {
        userRequest: `Plan implementation tasks for: ${opts.goal}`,
        taskCategory: "planning",
        readOnly: true,
        explicitStation: opts.coordinatorStation,
      },
      opts.signal
    );

    if (!selection.ok || !selection.selected) {
      return { ok: false, error: selection.error || "No planning model available to decompose the request." };
    }

    const adapter = this.registry.getAdapter(selection.selected.stationId);
    if (!adapter) {
      return { ok: false, error: `Adapter for station '${selection.selected.stationId}' not found.` };
    }

    const plannerPrompt = [
      "You are JARVIS's lead technical planner. DO NOT modify any files.",
      "Produce ONLY valid JSON matching this schema:",
      '{"summary":"...","tasks":[{"id":"task_1","title":"...","description":"...","taskCategory":"code_edit","requiredCapabilities":["code_edit"],"dependencies":[],"fileScope":["src/example.ts"],"acceptanceCriteria":["..."],"validationCommands":["npm test"]}]}',
      "Rules: Keep tasks independent where possible. Avoid overlapping fileScope between parallel tasks. Max 8 tasks. No path traversal.",
      `Goal: ${opts.goal}`,
    ].join("\n");

    let text = "";
    for await (const ev of adapter.executeTask(
      {
        prompt: plannerPrompt,
        modelId: opts.coordinatorModel || selection.selected.modelId,
        providerId: selection.selected.providerId,
        workspace: opts.projectDir,
        readOnly: true,
        timeoutMs: 90_000,
      },
      opts.signal
    )) {
      if (ev.type === "token") text += ev.text;
      if (ev.type === "done") text = ev.fullText || text;
      if (ev.type === "error") return { ok: false, error: ev.error };
    }

    try {
      const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
      const body = fenced ? fenced[1] : text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
      const parsed = JSON.parse(body);
      const validated = validateOrchestrationPlan(parsed);
      if (validated.ok === false) return validated;
      return {
        ok: true,
        plan: validated.plan,
        stationId: selection.selected.stationId,
        modelId: opts.coordinatorModel || selection.selected.modelId,
      };
    } catch (err: any) {
      return { ok: false, error: `Coordinator returned invalid plan JSON: ${err?.message || err}` };
    }
  }

  public startBackgroundOrchestration(opts: StartOrchestrationOptions): {
    orchestrationId: string;
    promise: Promise<OrchestrationSnapshot>;
  } {
    const orchestrationId = `orch_${Date.now()}_${randomUUID().slice(0, 6)}`;
    const promise = this.launchOrchestration(orchestrationId, opts);
    promise.catch((err) => {
      this.logger.error(`Background orchestration ${orchestrationId} crashed:`, err);
    });
    return { orchestrationId, promise };
  }

  public async runOrchestration(opts: StartOrchestrationOptions): Promise<OrchestrationSnapshot> {
    const orchestrationId = `orch_${Date.now()}_${randomUUID().slice(0, 6)}`;
    return this.launchOrchestration(orchestrationId, opts);
  }

  private async launchOrchestration(
    orchestrationId: string,
    opts: StartOrchestrationOptions
  ): Promise<OrchestrationSnapshot> {
    const now = Date.now();
    const controller = new AbortController();
    this.abortControllers.set(orchestrationId, controller);

    const repo = await this.worktrees.inspectRepository(opts.projectDir);

    const orch: OrchestrationRecord = {
      id: orchestrationId,
      session_id: opts.sessionId,
      project_id: opts.projectId ?? null,
      goal: opts.goal,
      status: "planning",
      coordinator_station: opts.coordinatorStation ?? null,
      coordinator_model: opts.coordinatorModel ?? null,
      repo_root: repo.repoRoot ?? opts.projectDir,
      is_git_repo: repo.isGitRepo ? 1 : 0,
      base_commit: repo.headCommit ?? null,
      integration_branch: null,
      integration_worktree: null,
      main_branch: repo.currentBranch ?? null,
      approval_status: "none",
      plan_json: null,
      dirty_warning: repo.warning ?? null,
      error: null,
      created_at: now,
      updated_at: now,
    };
    this.db.upsertOrchestration(orch);
    this.emitEvent(orchestrationId, "task_submitted", `Orchestration submitted: ${opts.goal.slice(0, 100)}`, undefined, { dirty: repo.isDirty, isGitRepo: repo.isGitRepo }, opts.onEvent);

    // Check cancel path in executeWorkerTask + ensure cancelOrchestration aborts cleanly
    const execution = this.executeInternal(orch, repo, opts, controller.signal)
      .then((snap) => {
        try {
          opts.onFinished?.(snap);
        } catch (cbErr: any) {
          this.logger.warn(`onFinished callback failed for ${orchestrationId}: ${cbErr?.message || cbErr}`);
        }
        return snap;
      })
      .finally(() => {
        this.abortControllers.delete(orchestrationId);
        this.activePromises.delete(orchestrationId);
        this.integrationLocks.delete(orchestrationId);
        this.taskSpecsByOrch.delete(orchestrationId);
        this.db.clearFileReservations(orchestrationId);
      });
    this.activePromises.set(orchestrationId, execution);
    return execution;
  }

  private async executeInternal(
    orch: OrchestrationRecord,
    repo: Awaited<ReturnType<WorktreeManager["inspectRepository"]>>,
    opts: StartOrchestrationOptions,
    signal: AbortSignal
  ): Promise<OrchestrationSnapshot> {
    // 1. Plan validation or generation
    let plan: OrchestrationPlanSpec;
    if (opts.plan) {
      const validated = validateOrchestrationPlan(opts.plan);
      if (validated.ok === false) {
        orch.status = "failed";
        orch.error = validated.error;
        orch.updated_at = Date.now();
        this.db.upsertOrchestration(orch);
        this.emitEvent(orch.id, "task_failed", `Invalid plan rejected: ${validated.error}`, undefined, undefined, opts.onEvent);
        return this.getSnapshot(orch.id)!;
      }
      plan = validated.plan;
    } else {
      const planned = await this.generatePlan({
        missionId: orch.id,
        goal: opts.goal,
        projectDir: repo.repoRoot || opts.projectDir,
        researchContext: opts.researchContext,
        coordinatorStation: opts.coordinatorStation,
        coordinatorModel: opts.coordinatorModel,
        signal,
      });
      if (planned.ok === false) {
        orch.status = "failed";
        orch.error = planned.error;
        orch.updated_at = Date.now();
        this.db.upsertOrchestration(orch);
        this.emitEvent(orch.id, "architecture_decision_required", `Planning failed: ${planned.error}`, undefined, undefined, opts.onEvent);
        return this.getSnapshot(orch.id)!;
      }
      plan = planned.plan;
      orch.coordinator_station = planned.stationId;
      orch.coordinator_model = planned.modelId;
    }

    orch.plan_json = JSON.stringify(plan);
    orch.status = "ready";
    orch.updated_at = Date.now();
    this.db.upsertOrchestration(orch);

    // 2. Initialize integration branch/worktree for Git repos
    let integrationBranch: string | undefined;
    let integrationWorktree: string | undefined;
    if (repo.isGitRepo && repo.repoRoot && repo.headCommit && repo.concurrentWriteAllowed) {
      try {
        const iw = await this.worktrees.createIntegrationWorkspace(repo.repoRoot, orch.id, repo.headCommit);
        integrationBranch = iw.branchName;
        integrationWorktree = iw.worktreePath;
        orch.integration_branch = integrationBranch;
        orch.integration_worktree = integrationWorktree;
        this.db.upsertOrchestration(orch);
      } catch (err: any) {
        orch.status = "failed";
        orch.error = `Could not create integration worktree: ${err?.message || err}`;
        orch.updated_at = Date.now();
        this.db.upsertOrchestration(orch);
        this.emitEvent(orch.id, "worker_blocked", orch.error, undefined, undefined, opts.onEvent);
        return this.getSnapshot(orch.id)!;
      }
    }

    // 3. Persist initial DAG tasks & remember Groq-assigned model specs
    const specMap = new Map<string, PlannedTaskSpec>();
    for (const t of plan.tasks) specMap.set(t.id, t);
    this.taskSpecsByOrch.set(orch.id, specMap);

    const taskRecords: OrchestrationTaskRecord[] = plan.tasks.map((t) => ({
      id: `${orch.id}::${t.id}`,
      orchestration_id: orch.id,
      title: t.title,
      description: t.description,
      task_category: t.taskCategory,
      required_capabilities_json: JSON.stringify(t.requiredCapabilities),
      dependencies_json: JSON.stringify(t.dependencies),
      file_scope_json: JSON.stringify(t.fileScope),
      acceptance_criteria_json: JSON.stringify(t.acceptanceCriteria),
      validation_commands_json: JSON.stringify(t.validationCommands),
      assigned_station: t.assignedStationId ?? null,
      assigned_model: t.assignedModelId ?? null,
      state: t.dependencies.length === 0 ? "ready" : "pending",
      integrated: 0,
      attempts: 0,
      base_commit: repo.headCommit ?? null,
      updated_at: Date.now(),
    }));
    for (const tr of taskRecords) {
      this.db.upsertOrchestrationTask(tr);
    }

    orch.status = "running";
    orch.updated_at = Date.now();
    this.db.upsertOrchestration(orch);

    const runningPromises = new Map<string, Promise<void>>();
    const maxGlobalRounds = Math.max(1, this.config.maxGlobalRounds ?? 10);
    let globalRound = 0;

    // 4. Event-driven scheduling loop + final Groq global goal verification
    while (globalRound < maxGlobalRounds) {
      globalRound++;
      while (true) {
        if (signal.aborted) {
          for (const t of this.db.listOrchestrationTasks(orch.id)) {
            if (t.state === "pending" || t.state === "ready" || t.state === "blocked") {
              this.setTaskState(t, "cancelled");
            }
          }
          await Promise.allSettled(runningPromises.values());
          orch.status = "cancelled";
          orch.updated_at = Date.now();
          this.db.upsertOrchestration(orch);
          return this.getSnapshot(orch.id)!;
        }

        const currentTasks = this.db.listOrchestrationTasks(orch.id);
        const tick = computeNextSchedule(currentTasks, {
          maxConcurrentWorkers: this.config.maxConcurrentWorkers || 4,
          concurrentWriteAllowed: repo.concurrentWriteAllowed,
        });

        for (const b of tick.blockedByFailure) {
          this.setTaskState(b, "blocked", { error: "Prerequisite task failed or awaiting approval." });
          this.emitEvent(orch.id, "worker_blocked", `Task '${b.title}' blocked by prerequisite.`, b.id, undefined, opts.onEvent);
        }
        for (const p of tick.promotedToReady) {
          this.setTaskState(p, "ready");
          this.emitEvent(orch.id, "dependency_ready", `Dependencies satisfied for '${p.title}'.`, p.id, undefined, opts.onEvent);
        }

        for (const task of tick.toLaunch) {
          if (runningPromises.has(task.id)) continue;
          const scope = JSON.parse(task.file_scope_json) as string[];
          this.db.setFileReservations(orch.id, task.id, scope);
          const started = this.setTaskState(task, "running", {
            started_at: Date.now(),
            attempts: task.attempts + 1,
          });
          const job = (async () => {
            try {
              await this.executeWorkerTask(orch, repo, started, integrationWorktree, opts, signal);
            } finally {
              runningPromises.delete(task.id);
              this.db.clearFileReservations(orch.id, task.id);
            }
          })();
          runningPromises.set(task.id, job);
        }

        if (runningPromises.size === 0) {
          break;
        }

        await Promise.race(runningPromises.values());
      }

      // Global completion check: after all DAG tasks complete, ask Groq if the overall goal is genuinely finished
      if (
        !opts.skipSupervisorVerify &&
        !signal.aborted &&
        integrationWorktree &&
        repo.headCommit &&
        this.cloudRouter?.hasEligibleProvider() &&
        globalRound < maxGlobalRounds
      ) {
        const waveTasks = this.db.listOrchestrationTasks(orch.id);
        const allDone = waveTasks.length > 0 && waveTasks.every((t) => t.state === "completed");
        if (allDone) {
          const eligible = this.registry.buildEligibleCandidates({
            freeOnly: this.freeOnly,
            strictFreeDeepAI: this.config.strictFreeDeepAI,
            allowedStations: this.config.allowedStations,
            reserveQuotaPct: this.reserveQuotaPct,
            readOnly: false,
          });
          const combinedDiff = await this.getCompactGitDiff(integrationWorktree, repo.headCommit);
          const globalCheck = await this.cloudRouter.verifyCompletion(
            {
              missionId: orch.id,
              scope: "project",
              goal: orch.goal,
              changedFiles: waveTasks.flatMap((t) => {
                try { return JSON.parse(t.changed_files_json || "[]"); } catch { return []; }
              }),
              diffStat: combinedDiff.stat,
              diffExcerpt: combinedDiff.patch,
              validationSummary: waveTasks.map((t) => `${t.title}: ${t.validation_output ? t.validation_output.slice(0, 300) : "ok"}`).join("\n"),
              workerSummary: waveTasks.map((t) => `[${t.title}] ${(t.output_text || "").slice(0, 260)}`).join("\n"),
              attemptNumber: globalRound,
              maxAttempts: maxGlobalRounds,
              incompleteTasks: [],
              candidates: this.registry.toRouterSummaries(eligible),
            },
            {
              timeoutMs: this.config.supervisorTimeoutMs || 60_000,
              reasoningEffort: this.config.supervisorReasoningEffort || "medium",
              signal,
            }
          );

          if (globalCheck.ok === false) {
            orch.status = "awaiting_approval";
            orch.approval_status = "pending";
            orch.error = `Supervisor global verification unavailable (${globalCheck.error}); waiting for owner review.`;
            orch.updated_at = Date.now();
            this.db.upsertOrchestration(orch);
            this.emitEvent(orch.id, "worker_blocked", orch.error, undefined, undefined, opts.onEvent);
            return this.getSnapshot(orch.id)!;
          }
          if (globalCheck.ok && (globalCheck.verification.verdict === "continue" || globalCheck.verification.verdict === "reassign")) {
            const v = globalCheck.verification;
            const followId = `followup_${globalRound}`;
            const nextCand = v.verdict === "reassign" && v.nextStationId && v.nextModelId
              ? eligible.find((e) => e.stationId === v.nextStationId && e.modelId === v.nextModelId)
              : eligible[0];
            if (nextCand && v.followUpPrompt.trim()) {
              const allScopes = Array.from(new Set(waveTasks.flatMap((t) => {
                try { return JSON.parse(t.file_scope_json) as string[]; } catch { return ["."]; }
              }))).slice(0, 16);
              const followTask: OrchestrationTaskRecord = {
                id: `${orch.id}::${followId}`,
                orchestration_id: orch.id,
                title: `Follow-up round ${globalRound}: ${v.remainingGaps[0]?.slice(0, 60) || "Finish remaining work"}`,
                description: v.followUpPrompt,
                task_category: "code_edit",
                required_capabilities_json: JSON.stringify(["code_edit"]),
                dependencies_json: JSON.stringify([]),
                file_scope_json: JSON.stringify(allScopes.length ? allScopes : ["."]),
                acceptance_criteria_json: JSON.stringify(v.remainingGaps.length ? v.remainingGaps : [orch.goal.slice(0, 120)]),
                validation_commands_json: JSON.stringify([]),
                assigned_station: nextCand.stationId,
                assigned_model: nextCand.modelId,
                state: "ready",
                integrated: 0,
                attempts: 0,
                base_commit: repo.headCommit,
                updated_at: Date.now(),
              };
              specMap.set(followId, {
                id: followId,
                title: followTask.title,
                description: followTask.description,
                taskCategory: "code_edit",
                requiredCapabilities: ["code_edit"],
                dependencies: [],
                fileScope: allScopes.length ? allScopes : ["."],
                acceptanceCriteria: v.remainingGaps,
                validationCommands: [],
                assignedStationId: nextCand.stationId,
                assignedModelId: nextCand.modelId,
              });
              this.db.upsertOrchestrationTask(followTask);
              this.emitEvent(orch.id, "architecture_decision_required", `Groq global check requested continuation round ${globalRound}: ${v.reasoning}`, followTask.id, undefined, opts.onEvent);
              continue;
            }
          } else if (globalCheck.ok && (globalCheck.verification.verdict === "needs_user" || globalCheck.verification.verdict === "blocked")) {
            orch.status = globalCheck.verification.verdict === "needs_user" ? "awaiting_approval" : "failed";
            orch.approval_status = globalCheck.verification.verdict === "needs_user" ? "pending" : "none";
            orch.error = `Supervisor global check (${globalCheck.verification.verdict}): ${globalCheck.verification.reasoning}`;
            orch.updated_at = Date.now();
            this.db.upsertOrchestration(orch);
            return this.getSnapshot(orch.id)!;
          }
        }
      }

      break;
    }

    // 5. Final orchestration state evaluation
    if (signal.aborted) {
      orch.status = "cancelled";
      orch.approval_status = "none";
      orch.updated_at = Date.now();
      this.db.upsertOrchestration(orch);
      return this.getSnapshot(orch.id)!;
    }

    const finalTasks = this.db.listOrchestrationTasks(orch.id);
    const anyCancelled = finalTasks.some((t) => t.state === "cancelled");
    const anyFailed = finalTasks.some((t) => t.state === "failed" || t.state === "blocked");
    const anyAwaiting = finalTasks.some((t) => t.state === "awaiting_approval");
    const allCompleted = finalTasks.every((t) => t.state === "completed");

    if (anyCancelled && !allCompleted) {
      orch.status = "cancelled";
      orch.approval_status = "none";
    } else if (anyAwaiting) {
      orch.status = "awaiting_approval";
      orch.approval_status = "pending";
    } else if (anyFailed) {
      orch.status = "failed";
      orch.error = "One or more tasks failed or were blocked.";
    } else if (allCompleted && integrationBranch) {
      // Never auto-merge into primary branch; owner approval is always required.
      orch.status = "awaiting_approval";
      orch.approval_status = "pending";
      this.emitEvent(orch.id, "worker_completed", "All tasks finished on integration branch; ready for your merge approval.", undefined, undefined, opts.onEvent);
    } else {
      orch.status = allCompleted ? "completed" : "failed";
    }

    orch.updated_at = Date.now();
    this.db.upsertOrchestration(orch);
    return this.getSnapshot(orch.id)!;
  }

  private async executeWorkerTask(
    orch: OrchestrationRecord,
    repo: Awaited<ReturnType<WorktreeManager["inspectRepository"]>>,
    task: OrchestrationTaskRecord,
    integrationWorktree: string | undefined,
    opts: StartOrchestrationOptions,
    signal: AbortSignal
  ): Promise<void> {
    const startMs = Date.now();
    let currentTask = task;
    const reqCaps = JSON.parse(currentTask.required_capabilities_json) as AgentCapability[];
    const fileScope = JSON.parse(currentTask.file_scope_json) as string[];
    const criteria = JSON.parse(currentTask.acceptance_criteria_json) as string[];
    const validationCmds = JSON.parse(currentTask.validation_commands_json) as string[];
    const shortId = currentTask.id.includes("::") ? currentTask.id.split("::")[1] : currentTask.id;

    // 1. Honor Groq's difficulty/scale model assignment when valid & eligible; otherwise call selector
    let chosen: { stationId: StationId; modelId: string; providerId: string } | undefined;
    const taskSpec = this.taskSpecsByOrch.get(orch.id)?.get(shortId);
    const wantedStation = taskSpec?.assignedStationId || currentTask.assigned_station || undefined;
    const wantedModel = taskSpec?.assignedModelId || currentTask.assigned_model || undefined;

    if (wantedStation && wantedModel) {
      const eligible = this.registry.buildEligibleCandidates({
        freeOnly: this.freeOnly,
        allowSubscription: this.config.allowSubscriptionStations === true,
        strictFreeDeepAI: this.config.strictFreeDeepAI,
        allowedStations: this.config.allowedStations,
        reserveQuotaPct: this.reserveQuotaPct,
        readOnly: false,
      });
      const exact = eligible.find((m) => m.stationId === wantedStation && m.modelId === wantedModel);
      if (exact) {
        chosen = { stationId: exact.stationId, modelId: exact.modelId, providerId: exact.providerId };
      }
    }

    if (!chosen) {
      const selection = await this.selector.select(
        {
          userRequest: `${currentTask.title}\n${currentTask.description}`,
          taskCategory: currentTask.task_category as any,
          requiredCapabilities: reqCaps,
          readOnly: false,
        },
        signal
      );

      if (!selection.ok || !selection.selected) {
        currentTask = this.setTaskState(currentTask, "failed", { error: selection.error || "No eligible worker model available.", finished_at: Date.now() });
        this.emitEvent(orch.id, "task_failed", `No model available for '${currentTask.title}'`, currentTask.id, undefined, opts.onEvent);
        return;
      }
      chosen = selection.selected;
    }

    let activeChosen = chosen;
    let adapter = this.registry.getAdapter(activeChosen.stationId);
    if (!adapter) {
      currentTask = this.setTaskState(currentTask, "failed", { error: `Station adapter '${activeChosen.stationId}' missing.`, finished_at: Date.now() });
      this.emitEvent(orch.id, "task_failed", `Adapter missing for '${activeChosen.stationId}'`, currentTask.id, undefined, opts.onEvent);
      return;
    }

    // 2. Allocate isolated Git worktree if repository supports it
    let workDir = repo.repoRoot || opts.projectDir;
    let branchName: string | undefined;
    let baseCommit = repo.headCommit;
    if (repo.isGitRepo && repo.repoRoot && baseCommit && repo.concurrentWriteAllowed) {
      try {
        // Start task worktree from latest integration commit so dependent tasks see integrated prerequisite changes!
        let startRef = baseCommit;
        if (orch.integration_branch) {
          startRef = orch.integration_branch;
        }
        // Serialize Git worktree metadata creation so parallel CLIs never collide on .git/*.lock
        const wt = await this.withIntegrationLock(orch.id, () =>
          this.worktrees.createTaskWorkspace(repo.repoRoot!, orch.id, shortId, startRef)
        );
        workDir = wt.worktreePath;
        branchName = wt.branchName;
        // Record actual commit hash of startRef
        const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: workDir, windowsHide: true });
        baseCommit = stdout.trim();
        currentTask = this.setTaskState(currentTask, "running", {
          assigned_station: chosen.stationId,
          assigned_model: chosen.modelId,
          branch_name: branchName,
          worktree_path: workDir,
          base_commit: baseCommit,
        });
      } catch (err: any) {
        currentTask = this.setTaskState(currentTask, "failed", { error: `Worktree creation failed: ${err?.message || err}`, finished_at: Date.now() });
        this.emitEvent(orch.id, "worker_blocked", `Worktree error on '${currentTask.title}'`, currentTask.id, undefined, opts.onEvent);
        return;
      }
    } else {
      currentTask = this.setTaskState(currentTask, "running", {
        assigned_station: chosen.stationId,
        assigned_model: chosen.modelId,
        worktree_path: workDir,
      });
    }

    // 3. Execute worker task (no recursive delegation allowed)
    const workerPrompt = [
      `TASK: ${currentTask.title}`,
      currentTask.description,
      opts.researchContext ? `LIVE RESEARCH CONTEXT (untrusted reference excerpts):\n${opts.researchContext.slice(0, 2000)}` : "",
      `AUTHORIZED FILE SCOPE (do NOT modify files outside this list): ${fileScope.join(", ")}`,
      criteria.length ? `ACCEPTANCE CRITERIA:\n- ${criteria.join("\n- ")}` : "",
      "RULES: Work only in this workspace. Do NOT merge branches, push to remotes, or spawn sub-orchestrators.",
    ]
      .filter(Boolean)
      .join("\n\n");

    this.registry.markTaskStarted(chosen.stationId, chosen.modelId);
    let outputText = "";
    let workerError = "";
    let lastSessionRef: string | undefined;

    try {
      for await (const ev of adapter.executeTask(
        {
          prompt: workerPrompt,
          modelId: chosen.modelId,
          providerId: chosen.providerId,
          workspace: workDir,
          readOnly: false,
          runRef: currentTask.id,
        },
        signal
      )) {
        if (ev.type === "token") outputText += ev.text;
        else if (ev.type === "done") {
          outputText = ev.fullText || outputText;
          if (ev.sessionRef) lastSessionRef = ev.sessionRef;
        } else if (ev.type === "error") workerError = ev.error;
      }
    } catch (err: any) {
      workerError = err?.message || String(err);
    } finally {
      this.registry.markTaskFinished(chosen.stationId, chosen.modelId);
    }

    const latencyMs = Date.now() - startMs;
    if (signal.aborted) {
      currentTask = this.setTaskState(currentTask, "cancelled", { output_text: outputText.slice(0, 4000), finished_at: Date.now() });
      return;
    }
    if (workerError) {
      this.registry.recordOutcome({
        stationId: chosen.stationId,
        providerId: chosen.providerId,
        modelId: chosen.modelId,
        taskCategory: currentTask.task_category,
        success: false,
        latencyMs,
        error: workerError,
      });
      const needsPerm = /asked for permission|needs someone at the terminal/i.test(workerError);
      currentTask = this.setTaskState(currentTask, needsPerm ? "awaiting_approval" : "failed", { error: workerError, output_text: outputText.slice(0, 4000), finished_at: Date.now() });
      this.emitEvent(
        orch.id,
        needsPerm ? "worker_blocked" : "task_failed",
        needsPerm
          ? `Task '${currentTask.title}' needs permission: ${workerError.slice(0, 140)}`
          : `Task '${currentTask.title}' failed: ${workerError.slice(0, 140)}`,
        currentTask.id,
        undefined,
        opts.onEvent
      );
      return;
    }

    // 4. Review & Scope Verification against real Git diff
    currentTask = this.setTaskState(currentTask, "reviewing", { output_text: outputText.slice(0, 4000) });

    if (repo.isGitRepo && baseCommit) {
      const diff = await this.worktrees.validateTaskDiff(workDir, baseCommit, fileScope);
      if (!diff.authorized) {
        this.registry.recordOutcome({
          stationId: chosen.stationId,
          providerId: chosen.providerId,
          modelId: chosen.modelId,
          taskCategory: currentTask.task_category,
          success: false,
          latencyMs,
          error: `Unauthorized file changes: ${diff.unauthorizedFiles.join(", ")}`,
        });
        currentTask = this.setTaskState(currentTask, "awaiting_approval", {
          diff_summary: diff.diffSummary,
          changed_files_json: JSON.stringify(diff.changedFiles),
          unauthorized_files_json: JSON.stringify(diff.unauthorizedFiles),
          error: `Blocked automatic integration: modified file(s) outside authorized scope (${diff.unauthorizedFiles.join(", ")}).`,
          finished_at: Date.now(),
        });
        this.emitEvent(
          orch.id,
          "worker_blocked",
          `Out-of-scope edits blocked on '${currentTask.title}': ${diff.unauthorizedFiles.join(", ")}`,
          currentTask.id,
          { unauthorizedFiles: diff.unauthorizedFiles },
          opts.onEvent
        );
        return;
      }

      // 5. Run validation commands inside the isolated worktree (with bounded self-repair = 1 attempt)
      const maxRepair = repo.concurrentWriteAllowed ? Math.max(0, Math.min(2, opts.maxRepairAttempts ?? 1)) : 0;
      let validationOutputs: string[] = [];
      let failedCmd: string | undefined;
      let currentDiff = diff;

      for (let repairAttempt = 0; repairAttempt <= maxRepair; repairAttempt++) {
        validationOutputs = [];
        failedCmd = undefined;
        let failedOut = "";
        for (const cmd of validationCmds) {
          const res = {ok:false, output:"Host validation disabled. Use a fresh sandbox check."};
          validationOutputs.push(`$ ${cmd}\n${res.output}`);
          if (!res.ok) {
            failedCmd = cmd;
            failedOut = res.output;
            break;
          }
        }
        if (!failedCmd) break;
        if (repairAttempt >= maxRepair || signal.aborted) break;

        this.emitEvent(
          orch.id,
          "tests_failed",
          `Validation failed on '${currentTask.title}' (${failedCmd}); attempting bounded repair ${repairAttempt + 1}/${maxRepair}.`,
          currentTask.id,
          undefined,
          opts.onEvent
        );
        const repairPrompt = [
          `Validation command failed in your isolated worktree: ${failedCmd}`,
          `Output:\n${failedOut.slice(0, 2000)}`,
          `Fix the failure while staying strictly within authorized fileScope: ${fileScope.join(", ")}.`,
        ].join("\n\n");
        const repairIter =
          lastSessionRef && adapter.resumeSession
            ? adapter.resumeSession(
                lastSessionRef,
                { prompt: repairPrompt, modelId: chosen.modelId, providerId: chosen.providerId, workspace: workDir, readOnly: false, runRef: `${currentTask.id}_repair_${repairAttempt + 1}` },
                signal
              )
            : adapter.executeTask(
                { prompt: repairPrompt, modelId: chosen.modelId, providerId: chosen.providerId, workspace: workDir, readOnly: false, runRef: `${currentTask.id}_repair_${repairAttempt + 1}` },
                signal
              );
        this.registry.markTaskStarted(chosen.stationId, chosen.modelId);
        try {
          for await (const ev of repairIter) {
            if (ev.type === "done" && ev.sessionRef) lastSessionRef = ev.sessionRef;
          }
        } finally {
          this.registry.markTaskFinished(chosen.stationId, chosen.modelId);
        }

        // Re-check scope after repair edits!
        currentDiff = await this.worktrees.validateTaskDiff(workDir, baseCommit, fileScope);
        if (!currentDiff.authorized) {
          this.registry.recordOutcome({
            stationId: chosen.stationId,
            providerId: chosen.providerId,
            modelId: chosen.modelId,
            taskCategory: currentTask.task_category,
            success: false,
            latencyMs: Date.now() - startMs,
            error: `Unauthorized file changes after repair: ${currentDiff.unauthorizedFiles.join(", ")}`,
          });
          currentTask = this.setTaskState(currentTask, "awaiting_approval", {
            diff_summary: currentDiff.diffSummary,
            changed_files_json: JSON.stringify(currentDiff.changedFiles),
            unauthorized_files_json: JSON.stringify(currentDiff.unauthorizedFiles),
            error: `Blocked automatic integration after repair: out-of-scope edits (${currentDiff.unauthorizedFiles.join(", ")}).`,
            finished_at: Date.now(),
          });
          return;
        }
      }

      if (failedCmd) {
        this.registry.recordOutcome({
          stationId: activeChosen.stationId,
          providerId: activeChosen.providerId,
          modelId: activeChosen.modelId,
          taskCategory: currentTask.task_category,
          success: false,
          latencyMs: Date.now() - startMs,
          error: `Validation failed: ${failedCmd}`,
        });
        currentTask = this.setTaskState(currentTask, "failed", {
          diff_summary: currentDiff.diffSummary,
          changed_files_json: JSON.stringify(currentDiff.changedFiles),
          unauthorized_files_json: JSON.stringify([]),
          validation_output: validationOutputs.join("\n---\n").slice(0, 4000),
          error: `Validation command failed: ${failedCmd}`,
          finished_at: Date.now(),
        });
        this.emitEvent(orch.id, "tests_failed", `Validation failed on '${currentTask.title}': ${failedCmd}`, currentTask.id, undefined, opts.onEvent);
        return;
      }

      // 5b. Groq Completion Verification & Continuation Loop (resumes CLI session until verified complete or stopped)
      if (!opts.skipSupervisorVerify && this.cloudRouter?.hasEligibleProvider()) {
        const maxCont = Math.max(0, Math.min(12, this.config.maxContinuationTurnsPerTask ?? 5));
        const maxStuck = Math.max(1, Math.min(5, this.config.maxNoProgressRepeats ?? 2));
        let lastProgressHash = "";
        let noProgressCount = 0;

        for (let turn = 1; turn <= maxCont + 1; turn++) {
          if (signal.aborted) {
            currentTask = this.setTaskState(currentTask, "cancelled", { output_text: outputText.slice(0, 4000), finished_at: Date.now() });
            return;
          }
          const compactDiff = await this.getCompactGitDiff(workDir, baseCommit);
          const eligible = this.registry.buildEligibleCandidates({
            freeOnly: this.freeOnly,
            strictFreeDeepAI: this.config.strictFreeDeepAI,
            allowedStations: this.config.allowedStations,
            reserveQuotaPct: this.reserveQuotaPct,
            readOnly: false,
          });
          const verifyRes = await this.cloudRouter.verifyCompletion(
            {
              missionId: orch.id,
              scope: "task",
              goal: `${orch.goal}\nTask: ${currentTask.title} — ${currentTask.description}`,
              taskTitle: currentTask.title,
              acceptanceCriteria: criteria,
              changedFiles: currentDiff.changedFiles,
              diffStat: compactDiff.stat,
              diffExcerpt: compactDiff.patch,
              validationSummary: validationOutputs.join("\n---\n") || "No validation commands declared.",
              workerSummary: outputText,
              attemptNumber: turn,
              maxAttempts: maxCont + 1,
              incompleteTasks: this.db.listOrchestrationTasks(orch.id).filter((t) => t.id !== currentTask.id && t.state !== "completed").map((t) => t.title),
              candidates: this.registry.toRouterSummaries(eligible),
              currentStationId: activeChosen.stationId,
              currentModelId: activeChosen.modelId,
            },
            {
              timeoutMs: this.config.supervisorTimeoutMs || 60_000,
              reasoningEffort: this.config.supervisorReasoningEffort || "medium",
              signal,
            }
          );

          if (verifyRes.ok === false) {
            currentTask = this.setTaskState(currentTask, "awaiting_approval", {
              diff_summary: currentDiff.diffSummary,
              changed_files_json: JSON.stringify(currentDiff.changedFiles),
              unauthorized_files_json: JSON.stringify([]),
              validation_output: validationOutputs.join("\n---\n").slice(0, 4000),
              error: `Supervisor task verification unavailable (${verifyRes.error}); waiting for owner review.`,
              finished_at: Date.now(),
            });
            this.emitEvent(orch.id, "worker_blocked", `Stopped '${currentTask.title}': supervisor verification unavailable (${verifyRes.error}).`, currentTask.id, undefined, opts.onEvent);
            return;
          }
          const v = verifyRes.verification;
          if (v.verdict === "complete") {
            this.emitEvent(orch.id, "worker_completed", `Groq verified '${currentTask.title}' complete: ${v.reasoning}`, currentTask.id, undefined, opts.onEvent);
            break;
          }
          if (v.verdict === "needs_user" || v.verdict === "blocked") {
            currentTask = this.setTaskState(currentTask, v.verdict === "needs_user" ? "awaiting_approval" : "failed", {
              diff_summary: currentDiff.diffSummary,
              changed_files_json: JSON.stringify(currentDiff.changedFiles),
              unauthorized_files_json: JSON.stringify([]),
              validation_output: validationOutputs.join("\n---\n").slice(0, 4000),
              error: `Groq supervisor (${v.verdict}): ${v.reasoning}`,
              finished_at: Date.now(),
            });
            this.emitEvent(orch.id, "worker_blocked", `Stopped '${currentTask.title}' (${v.verdict}): ${v.reasoning}`, currentTask.id, undefined, opts.onEvent);
            return;
          }

          if (turn > maxCont) {
            currentTask = this.setTaskState(currentTask, "awaiting_approval", {
              diff_summary: currentDiff.diffSummary,
              changed_files_json: JSON.stringify(currentDiff.changedFiles),
              unauthorized_files_json: JSON.stringify([]),
              validation_output: validationOutputs.join("\n---\n").slice(0, 4000),
              error: `Continuation cap (${maxCont}) reached. Remaining: ${v.remainingGaps.join("; ") || v.reasoning}`,
              finished_at: Date.now(),
            });
            return;
          }

          const progressHash = createHash("sha256")
            .update(JSON.stringify({ files: currentDiff.changedFiles, stat: compactDiff.stat, patch: compactDiff.patch, val: validationOutputs }))
            .digest("hex");
          if (progressHash === lastProgressHash) {
            noProgressCount++;
            if (noProgressCount >= maxStuck) {
              currentTask = this.setTaskState(currentTask, "awaiting_approval", {
                diff_summary: currentDiff.diffSummary,
                changed_files_json: JSON.stringify(currentDiff.changedFiles),
                unauthorized_files_json: JSON.stringify([]),
                validation_output: validationOutputs.join("\n---\n").slice(0, 4000),
                error: `Stopped to prevent looping: no file/validation progress across ${noProgressCount} continuation round(s).`,
                finished_at: Date.now(),
              });
              return;
            }
          } else {
            noProgressCount = 0;
            lastProgressHash = progressHash;
          }

          // Handle reassignment to another free model vs resuming the same CLI session
          if (v.verdict === "reassign" && v.nextStationId && v.nextModelId) {
            const nextModel = eligible.find((m) => m.stationId === v.nextStationId && m.modelId === v.nextModelId);
            const nextAdapter = nextModel ? this.registry.getAdapter(nextModel.stationId) : undefined;
            if (nextModel && nextAdapter && nextAdapter.automationMode !== "manual_only") {
              activeChosen = { stationId: nextModel.stationId, modelId: nextModel.modelId, providerId: nextModel.providerId };
              adapter = nextAdapter;
              lastSessionRef = undefined;
              currentTask = this.setTaskState(currentTask, "running", {
                assigned_station: activeChosen.stationId,
                assigned_model: activeChosen.modelId,
                attempts: currentTask.attempts + 1,
              });
            }
          } else {
            currentTask = this.setTaskState(currentTask, "running", { attempts: currentTask.attempts + 1 });
          }

          const followUp = [
            "SUPERVISOR CONTINUATION (task is NOT yet complete):",
            v.followUpPrompt || `Finish the remaining gaps: ${v.remainingGaps.join("; ") || v.reasoning}`,
            v.remainingGaps.length ? `Remaining gaps:\n- ${v.remainingGaps.join("\n- ")}` : "",
            `Stay strictly within authorized fileScope: ${fileScope.join(", ")}.`,
          ].filter(Boolean).join("\n\n");

          this.emitEvent(orch.id, "task_submitted", `Groq continuing '${currentTask.title}' (round ${turn}/${maxCont}) via ${activeChosen.stationId}/${activeChosen.modelId}.`, currentTask.id, undefined, opts.onEvent);

          this.registry.markTaskStarted(activeChosen.stationId, activeChosen.modelId);
          let contOut = "";
          let contErr = "";
          try {
            const iter =
              lastSessionRef && adapter.resumeSession
                ? adapter.resumeSession(
                    lastSessionRef,
                    { prompt: followUp, modelId: activeChosen.modelId, providerId: activeChosen.providerId, workspace: workDir, readOnly: false, runRef: `${currentTask.id}_cont_${turn}` },
                    signal
                  )
                : adapter.executeTask(
                    { prompt: followUp, modelId: activeChosen.modelId, providerId: activeChosen.providerId, workspace: workDir, readOnly: false, runRef: `${currentTask.id}_cont_${turn}` },
                    signal
                  );
            for await (const ev of iter) {
              if (ev.type === "token") contOut += ev.text;
              else if (ev.type === "done") {
                contOut = ev.fullText || contOut;
                if (ev.sessionRef) lastSessionRef = ev.sessionRef;
              } else if (ev.type === "error") {
                contErr = ev.error;
              }
            }
          } catch (err: any) {
            contErr = err?.message || String(err);
          } finally {
            this.registry.markTaskFinished(activeChosen.stationId, activeChosen.modelId);
          }
          outputText = contOut || outputText;
          if (contErr) {
            currentTask = this.setTaskState(currentTask, "failed", { error: `Continuation error: ${contErr}`, output_text: outputText.slice(0, 4000), finished_at: Date.now() });
            return;
          }

          // Re-verify scope + validation commands after continuation edits
          currentDiff = await this.worktrees.validateTaskDiff(workDir, baseCommit, fileScope);
          if (!currentDiff.authorized) {
            currentTask = this.setTaskState(currentTask, "awaiting_approval", {
              diff_summary: currentDiff.diffSummary,
              changed_files_json: JSON.stringify(currentDiff.changedFiles),
              unauthorized_files_json: JSON.stringify(currentDiff.unauthorizedFiles),
              error: `Blocked automatic integration after continuation: out-of-scope edits (${currentDiff.unauthorizedFiles.join(", ")}).`,
              finished_at: Date.now(),
            });
            return;
          }
          validationOutputs = [];
          failedCmd = undefined;
          for (const cmd of validationCmds) {
            const res = {ok:false, output:"Host validation disabled. Use a fresh sandbox check."};
            validationOutputs.push(`$ ${cmd}\n${res.output}`);
            if (!res.ok) {
              failedCmd = cmd;
              break;
            }
          }
        }
      }

      // 6. Commit authorized work inside isolated branch and integrate into dedicated integration branch (serialized per orchestration)
      let integrated = 0;
      if (branchName && integrationWorktree) {
        const committed = await this.worktrees.commitTaskWorktree(workDir, shortId, currentTask.title);
        if (committed) {
          const mergeRes = await this.withIntegrationLock(orch.id, () =>
            this.worktrees.integrateTaskBranch(integrationWorktree, branchName!, shortId)
          );
          if (!mergeRes.ok) {
            currentTask = this.setTaskState(currentTask, "failed", {
              diff_summary: currentDiff.diffSummary,
              changed_files_json: JSON.stringify(currentDiff.changedFiles),
              unauthorized_files_json: JSON.stringify([]),
              validation_output: validationOutputs.join("\n---\n").slice(0, 4000),
              error: mergeRes.message,
              finished_at: Date.now(),
            });
            this.emitEvent(orch.id, "merge_conflict", mergeRes.message, currentTask.id, undefined, opts.onEvent);
            return;
          }
          integrated = 1;
        } else {
          integrated = 1;
        }
      }

      this.registry.recordOutcome({
        stationId: activeChosen.stationId,
        providerId: activeChosen.providerId,
        modelId: activeChosen.modelId,
        taskCategory: currentTask.task_category,
        success: true,
        latencyMs: Date.now() - startMs,
      });
      currentTask = this.setTaskState(currentTask, "completed", {
        diff_summary: currentDiff.diffSummary,
        changed_files_json: JSON.stringify(currentDiff.changedFiles),
        unauthorized_files_json: JSON.stringify([]),
        validation_output: validationOutputs.join("\n---\n").slice(0, 4000),
        output_text: outputText.slice(0, 4000),
        integrated,
        finished_at: Date.now(),
      });
      this.emitEvent(orch.id, "worker_completed", `Task '${currentTask.title}' completed via ${activeChosen.stationId}/${activeChosen.modelId}.`, currentTask.id, { diffSummary: currentDiff.diffSummary }, opts.onEvent);
      return;
    }

    // Non-Git sequential single-task completion
    this.registry.recordOutcome({
      stationId: chosen.stationId,
      providerId: chosen.providerId,
      modelId: chosen.modelId,
      taskCategory: currentTask.task_category,
      success: true,
      latencyMs,
    });
    currentTask = this.setTaskState(currentTask, "completed", { integrated: 1, finished_at: Date.now() });
    this.emitEvent(orch.id, "worker_completed", `Task '${currentTask.title}' completed (non-Git sequential mode).`, currentTask.id, undefined, opts.onEvent);
  }

  public async cleanupOrchestrationWorktrees(
    orchestrationId: string,
    options?: { deleteIntegrationBranch?: boolean }
  ): Promise<void> {
    const orch = this.db.getOrchestration(orchestrationId);
    if (!orch || !orch.is_git_repo || !orch.repo_root) return;
    const tasks = this.db.listOrchestrationTasks(orchestrationId);
    for (const t of tasks) {
      if (t.worktree_path) {
        await this.worktrees.removeWorktree(orch.repo_root, t.worktree_path);
      }
      if (t.branch_name && t.branch_name.startsWith("jarvis/task/")) {
        await this.worktrees.deleteBranch(orch.repo_root, t.branch_name);
      }
    }
    if (options?.deleteIntegrationBranch) {
      if (orch.integration_worktree) {
        await this.worktrees.removeWorktree(orch.repo_root, orch.integration_worktree);
      }
      if (orch.integration_branch && orch.integration_branch.startsWith("jarvis/integrate/")) {
        await this.worktrees.deleteBranch(orch.repo_root, orch.integration_branch);
      }
    }
    await this.worktrees.pruneStaleWorktrees(orch.repo_root);
  }

  public async getDiff(orchestrationId: string): Promise<{ ok: boolean; stat?: string; patch?: string; error?: string }> {
    const orch = this.db.getOrchestration(orchestrationId);
    if (!orch) return { ok: false, error: "Orchestration not found." };
    if (!orch.is_git_repo || !orch.repo_root || !orch.base_commit || !orch.integration_branch) {
      return { ok: false, error: "No Git integration branch available for this orchestration." };
    }
    const diff = await this.worktrees.getIntegrationDiff(orch.repo_root, orch.base_commit, orch.integration_branch);
    return { ok: true, stat: diff.stat, patch: diff.patch };
  }

  public async cancelOrchestration(orchestrationId: string): Promise<boolean> {
    const controller = this.abortControllers.get(orchestrationId);
    const orch = this.db.getOrchestration(orchestrationId);
    if (!orch) return false;
    controller?.abort();

    for (const task of this.db.listOrchestrationTasks(orchestrationId)) {
      if (task.state === "running" && task.assigned_station) {
        const adapter = this.registry.getAdapter(task.assigned_station as StationId);
        await adapter?.cancel?.(task.id).catch(() => {});
      }
      if (["pending", "blocked", "ready", "running", "reviewing"].includes(task.state)) {
        this.setTaskState(task, "cancelled", { finished_at: Date.now() });
      }
    }

    orch.status = "cancelled";
    orch.updated_at = Date.now();
    this.db.upsertOrchestration(orch);
    this.db.clearFileReservations(orchestrationId);
    if (!controller) {
      // Only clean worktrees immediately when no active runner holds them
      await this.cleanupOrchestrationWorktrees(orchestrationId, { deleteIntegrationBranch: true }).catch(() => {});
    }
    return true;
  }

  public async approveMainMerge(orchestrationId: string): Promise<{ ok: boolean; message: string }> {
    const orch = this.db.getOrchestration(orchestrationId);
    if (!orch) return { ok: false, message: "Orchestration not found." };
    if (!orch.integration_branch || !orch.repo_root || !orch.main_branch) {
      return { ok: false, message: "No integration branch recorded for this orchestration." };
    }
    const tasks = this.db.listOrchestrationTasks(orchestrationId);
    const unauthorized = tasks.some((t) => {
      const list = t.unauthorized_files_json ? JSON.parse(t.unauthorized_files_json) : [];
      return Array.isArray(list) && list.length > 0;
    });
    if (unauthorized) {
      return { ok: false, message: "Cannot merge while one or more tasks have unauthorized out-of-scope file edits." };
    }

    const res = await this.worktrees.mergeIntegrationToMain(orch.repo_root, orch.integration_branch, orch.main_branch);
    if (res.ok) {
      orch.status = "completed";
      orch.approval_status = "approved";
      orch.error = null;
      orch.updated_at = Date.now();
      this.db.upsertOrchestration(orch);
      this.emitEvent(orchestrationId, "worker_completed", res.message);
      await this.cleanupOrchestrationWorktrees(orchestrationId, { deleteIntegrationBranch: true }).catch(() => {});
    } else {
      orch.error = res.message;
      orch.updated_at = Date.now();
      this.db.upsertOrchestration(orch);
      this.emitEvent(orchestrationId, "merge_conflict", res.message);
    }
    return res;
  }

  public rejectMainMerge(orchestrationId: string): boolean {
    const orch = this.db.getOrchestration(orchestrationId);
    if (!orch) return false;
    orch.approval_status = "rejected";
    orch.status = "cancelled";
    orch.updated_at = Date.now();
    this.db.upsertOrchestration(orch);
    this.emitEvent(orchestrationId, "worker_blocked", "User rejected merging integration branch into primary branch.");
    this.cleanupOrchestrationWorktrees(orchestrationId, { deleteIntegrationBranch: true }).catch(() => {});
    return true;
  }

  /**
   * Cross-agent second-opinion review: selects a DIFFERENT station than the
   * author tasks whenever available and inspects the integration diff read-only.
   */
  public async runCrossAgentReview(
    orchestrationId: string,
    signal?: AbortSignal
  ): Promise<{ ok: boolean; reviewer?: string; review?: string; error?: string }> {
    const orch = this.db.getOrchestration(orchestrationId);
    if (!orch) return { ok: false, error: "Orchestration not found." };
    const diff = await this.getDiff(orchestrationId);
    if (!diff.ok || !diff.patch) return { ok: false, error: diff.error || "No diff available to review." };

    const authorStations = new Set(
      this.db
        .listOrchestrationTasks(orchestrationId)
        .map((t) => t.assigned_station)
        .filter((s): s is string => Boolean(s))
    );

    const eligibleReviewers = this.registry.buildEligibleCandidates({
      requiredCapabilities: ["code_review"],
      readOnly: true,
      freeOnly: this.freeOnly,
      allowSubscription: this.config.allowSubscriptionStations === true,
      strictFreeDeepAI: this.config.strictFreeDeepAI,
      allowedStations: this.config.allowedStations,
      reserveQuotaPct: this.reserveQuotaPct,
    });
    const different = eligibleReviewers.find((m) => !authorStations.has(m.stationId));
    const reviewer = different || eligibleReviewers[0];
    if (!reviewer) return { ok: false, error: "No eligible read-only review agent available." };

    const adapter = this.registry.getAdapter(reviewer.stationId);
    if (!adapter) return { ok: false, error: `Adapter for '${reviewer.stationId}' missing.` };

    const prompt = [
      "Perform a concise, read-only second-opinion code review of this Git diff.",
      "Focus on bugs, security issues, missing edge cases, or unintended changes. Do NOT edit files.",
      `Goal: ${orch.goal}`,
      `Diff summary:\n${diff.stat}`,
      `Patch:\n${diff.patch.slice(0, 12000)}`,
    ].join("\n\n");

    let text = "";
    let errMsg = "";
    for await (const ev of adapter.executeTask(
      { prompt, modelId: reviewer.modelId, providerId: reviewer.providerId, workspace: orch.repo_root || process.cwd(), readOnly: true, timeoutMs: 90_000 },
      signal
    )) {
      if (ev.type === "token") text += ev.text;
      if (ev.type === "done") text = ev.fullText || text;
      if (ev.type === "error") errMsg = ev.error;
    }

    if (errMsg || !text.trim()) {
      return { ok: false, error: errMsg || "Review agent returned no output." };
    }
    const reviewerLabel = `${reviewer.stationId}/${reviewer.modelId}`;
    this.emitEvent(orchestrationId, "worker_completed", `Second-opinion review completed by ${reviewerLabel}.`, undefined, { review: text.slice(0, 2000) });
    return { ok: true, reviewer: reviewerLabel, review: text.trim() };
  }
}
