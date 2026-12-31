import type { Proposal } from "./sandbox/ai.ts";
import type { Workflow } from "./sandbox/workflow.ts";
import { currentLead, digest, stage, type Leadership, type Transfer } from "./coordinator.ts";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

type Phase =
  | "draft"
  | "planned"
  | "running"
  | "verifying"
  | "ready_for_review"
  | "waiting_owner"
  | "waiting_resources"
  | "paused"
  | "failed"
  | "cancelled"
  | "complete";
type Task = {
  id: string;
  deps: string[];
  attempts: number;
  job?: string;
  state: "pending" | "blocked" | "queued" | "active" | "uncertain" | "done" | "revoked";
  question?: string;
  decision?: string;
  needsConfirmation?: boolean;
  evidence?: string;
};
export interface Mission {
  leadership?: Leadership;
  flow?: Workflow;
  proposal?: Proposal;
  savedScript?: Workflow["plan"];
  id: string;
  objective: string;
  revision: string;
  criteria: string[];
  policy: Record<string, unknown>;
  budget: number;
  term: number;
  version: number;
  state: Phase;
  tasks: Task[];
  reason?: string;
  resumeWhen?: string;
  priorWait?: { reason?: string; resumeWhen?: string };
  pausedFrom?: Phase;
  wakeAt?: number;
  returnToDraft?: boolean;
  candidate?: string;
  verification?: string;
  evidence?: string[];
  sandbox?: {
    engine?: "pi" | "workflow";
    model?: string;
    approvedRequests?: number;
    freeAccountConfirmed?: boolean;
    read: string[];
    write: string[];
    check: string;
    expires: number;
  };
  patch?: [string, string][];
  folder?: string;
  approval?: string;
  updated: number;
}
type Command = Record<string, any> & { id: string; op: string; request: string };
// Keep program text and working copies in the checkpoint, not repeated in the event outbox.
function journalPayload(command: Command) {
  const raw = JSON.stringify(command);
  if (!["flow_start", "flow_result", "plan_proposed"].includes(command.op)) return raw;
  return JSON.stringify({ digestOfCommand: createHash("sha256").update(raw).digest("hex") });
}
function check(condition: unknown, message = "Invalid transition"): asserts condition {
  if (!condition) throw new Error(message);
}
function text(value: unknown): string {
  check(typeof value === "string" && value.trim() && value.length <= 16000, "Expected nonempty text");
  return value.trim();
}
function plan(input: any): Task[] {
  check(Array.isArray(input) && input.length && input.length <= 100);
  const tasks: Task[] = input.map((t) => {
    check(Array.isArray(t.deps) && t.deps.length <= 100);
    return { id: text(t.id), deps: t.deps.map(text), attempts: 0, state: "pending" };
  });
  const done = new Set<string>();
  while (done.size < tasks.length) {
    const prev = done.size;
    for (const t of tasks) if (t.deps.every((d) => done.has(d))) done.add(t.id);
    check(done.size > prev, "Duplicate, missing or cyclic dependency");
  }
  return tasks;
}

export function migrateMissions(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM schema_migrations WHERE version=3").get()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    // Additive tables leave existing session IDs and historical orchestration records intact.
    db.exec(`
      CREATE TABLE IF NOT EXISTS missions (
        id TEXT PRIMARY KEY, state TEXT NOT NULL, checkpoint TEXT NOT NULL,
        wake_at INTEGER, updated INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mission_wake ON missions(state,wake_at);
      CREATE TABLE IF NOT EXISTS mission_events (
        seq INTEGER PRIMARY KEY, request TEXT UNIQUE NOT NULL, mission TEXT NOT NULL,
        kind TEXT NOT NULL, payload TEXT NOT NULL, created INTEGER NOT NULL,
        notified INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS mission_history ON mission_events(mission,seq);
      CREATE TABLE IF NOT EXISTS mission_actions (
        id TEXT PRIMARY KEY, mission TEXT NOT NULL, task TEXT, term INTEGER NOT NULL,
        state TEXT NOT NULL, updated INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS action_state ON mission_actions(state,mission);
      INSERT OR IGNORE INTO schema_migrations VALUES(3,'durable_missions',unixepoch()*1000);
      COMMIT;
    `);
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

// The service owns this journal. Worker results and claims are never public HTTP commands.
export class MissionStore {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(
      "CREATE INDEX IF NOT EXISTS workflow_queue ON missions(updated) WHERE state IN ('running','verifying') AND json_extract(checkpoint,'$.flow.deadline') IS NOT NULL",
    );
    this.db.exec("CREATE TABLE IF NOT EXISTS mission_priority (mission TEXT PRIMARY KEY, changed INTEGER NOT NULL)");
    // The service tick must not scan every mission's JSON each second.
    db.exec(
      "CREATE INDEX IF NOT EXISTS lead_deadline ON missions(json_extract(checkpoint,'$.leadership.pending.expires'))",
    );
  }
  prioritize(id:string,version:number,enabled:boolean) {
    const m=this.read(id);
    check(m.flow && m.version===version && ["running","waiting_owner","paused"].includes(m.state) && !m.approval);
    if(enabled)this.db.prepare("INSERT OR REPLACE INTO mission_priority VALUES(?,?)").run(id,Date.now());
    else this.db.prepare("DELETE FROM mission_priority WHERE mission=?").run(id);
  }
  priority(id:string){return !!this.db.prepare("SELECT 1 FROM mission_priority WHERE mission=?").get(id)}
  nextWorkflow(): Mission | undefined {
    const row = this.db
      .prepare(
        "SELECT checkpoint FROM missions WHERE state IN ('running','verifying') AND json_extract(checkpoint,'$.flow.deadline') IS NOT NULL AND json_extract(checkpoint,'$.approval') IS NULL AND json_extract(checkpoint,'$.leadership.pending') IS NULL AND coalesce(json_extract(checkpoint,'$.leadership.blocked'),0)=0 ORDER BY EXISTS(SELECT 1 FROM mission_priority WHERE mission=missions.id) DESC, updated LIMIT 1",
      )
      .get();
    return row ? JSON.parse(String(row.checkpoint)) : undefined;
  }
  isClaimed(id: string, job: string) {
    return !!this.db
      .prepare("SELECT 1 FROM mission_actions WHERE id=? AND mission=? AND state='active'")
      .get(job, id);
  }
  private atomic<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  read(id: string): Mission {
    const row = this.db.prepare("SELECT checkpoint FROM missions WHERE id=?").get(id);
    check(row, "Unknown mission");
    return JSON.parse(String(row.checkpoint));
  }
  list(): Mission[] {
    return this.db
      .prepare("SELECT checkpoint FROM missions ORDER BY updated DESC LIMIT 100")
      .all()
      .map((row) => JSON.parse(String(row.checkpoint)));
  }
  events(id: string) {
    return this.db
      .prepare("SELECT seq,request,kind,created FROM mission_events WHERE mission=? ORDER BY seq")
      .all(id);
  }
  notifications() {
    return this.db
      .prepare(
        "SELECT seq,request,mission,kind,created,CASE WHEN kind='reminder' THEN json_extract(payload,'$.title') END AS title,CASE WHEN kind LIKE 'lead_%' THEN json_extract(payload,'$.digest') END AS coordinator FROM mission_events WHERE notified=0 ORDER BY seq LIMIT 100",
      )
      .all();
  }
  acknowledge(request: string) {
    this.db.prepare("UPDATE mission_events SET notified=1 WHERE request=?").run(text(request));
  }
  private save(m: Mission, c: Command) {
    if(["failed","complete","cancelled","ready_for_review"].includes(m.state))
      this.db.prepare("DELETE FROM mission_priority WHERE mission=?").run(m.id);
    m.updated = Date.now();
    m.version++;
    this.db
      .prepare("INSERT OR REPLACE INTO missions VALUES(?,?,?,?,?)")
      .run(m.id, m.state, JSON.stringify(m), m.wakeAt ?? null, m.updated);
    this.db
      .prepare("INSERT INTO mission_events(request,mission,kind,payload,created) VALUES(?,?,?,?,?)")
      .run(c.request, m.id, c.op, journalPayload(c), m.updated);
    return m;
  }
  // Only the service calls these transitions. No model or HTTP request supplies a journal command.
  leadEvent(
    expected: Mission,
    op: "lead_begin" | "lead_commit" | "lead_reject" | "lead_wait" | "lead_failure",
    change?: Transfer,
    next?: string,
  ) {
    return this.atomic(() => {
      const m = this.read(expected.id);
      check(
        m.version === expected.version &&
          m.term === expected.term &&
          currentLead(m) === currentLead(expected),
        "Stale coordinator",
      );
      check(["draft", "planned", "running", "verifying"].includes(m.state) && !m.approval);
      const lead: Leadership = m.leadership ?? { current: "groq", pool: "" };
      if (op === "lead_begin") {
        check(
          !lead.pending &&
            change &&
            change.term === m.term &&
            change.from === lead.current &&
            change.phase === stage(m),
        );
        lead.pending = change;
      } else if (op === "lead_commit" || op === "lead_reject") {
        const pending = lead.pending;
        check(pending && change && pending.nonce === change.nonce && pending.term === m.term);
        if (op === "lead_commit") {
          check(
            pending.expires > Date.now() &&
              pending.priceUntil > Date.now() &&
              pending.phase === stage(m) &&
              (!lead.pin || lead.pin === pending.target),
          );
          const voluntary = pending.cause === "specialist" || pending.cause === "return";
          if (lead.stage !== pending.phase) {
            lead.switches = 0;
            lead.visited = [];
          }
          if (voluntary) {
            check((lead.switches ?? 0) < 2);
            lead.switches = (lead.switches ?? 0) + 1;
            lead.visited = [...(lead.visited ?? []), lead.current];
          }
          lead.previous = pending.cause === "specialist" ? lead.current : undefined;
          lead.stage = pending.phase;
          lead.current = pending.target;
          lead.pool = pending.pool;
          lead.last = pending;
          lead.qualifiedUntil = Math.min(pending.priceUntil, Date.now() + 1800000);
          lead.next = next;
          lead.blocked = false;
          lead.failures = 0;
          // Existing actions retain their IDs. Only their ownership fence changes.
          this.db
            .prepare(
              "UPDATE mission_actions SET term=? WHERE mission=? AND term=? AND state IN ('queued','active')",
            )
            .run(m.term + 1, m.id, m.term);
          m.term++;
        }
        if (op === "lead_reject" && !["specialist", "return"].includes(pending.cause)) lead.blocked = true;
        delete lead.pending;
      } else {
        check(!lead.pending);
        if (op === "lead_wait") lead.blocked = true;
        else lead.failures = (lead.failures ?? 0) + 1;
      }
      m.leadership = lead;
      return this.save(m, { id: m.id, op, request: randomUUID(), change, digest: digest(m) });
    });
  }
  recommend(id: string, lead: string, term: number, version: number, action: string, task?: string) {
    return this.atomic(() => {
      const m = this.read(id),
        l = m.leadership;
      check(
        l &&
          !l.pending &&
          !l.blocked &&
          l.current === lead &&
          m.term === term &&
          version === m.version &&
          (l.qualifiedUntil ?? 0) > Date.now(),
        "Stale coordinator",
      );
      check(["draft", "planned", "running", "verifying"].includes(m.state) && !m.approval);
      const t = m.tasks.find((t) => t.id === task);
      const runnable =
        t?.state === "pending" &&
        t.deps.every((dep) => m.tasks.some((d) => d.id === dep && d.state === "done"));
      check(
        (action === "plan" && m.state === "draft") ||
          (["assign", "repair", "reassign"].includes(action) &&
            ["planned", "running"].includes(m.state) &&
            runnable &&
            action === (t!.attempts > 1 ? "reassign" : t!.attempts ? "repair" : "assign")) ||
          (action === "task_review" && t?.state === "done" && t.evidence) ||
          (action === "project_review" &&
            m.tasks.length &&
            m.tasks.every((t) => t.state === "done" && t.evidence)),
      );
      l.next = action;
      return this.save(m, { id, op: "lead_recommend", request: randomUUID(), lead, term, action, task });
    });
  }
  private action(m: Mission, job: string, from: string, to: string) {
    check(
      this.db
        .prepare(
          "UPDATE mission_actions SET state=?,updated=? WHERE id=? AND mission=? AND state=? AND term=?",
        )
        .run(to, Date.now(), text(job), m.id, from, m.term).changes === 1,
      "Stale or already handled action",
    );
  }
  private queue(m: Mission, task?: Task) {
    const id = randomUUID();
    this.db
      .prepare("INSERT INTO mission_actions VALUES(?,?,?,?,?,?)")
      .run(id, m.id, task?.id ?? null, m.term, "queued", Date.now());
    return id;
  }
  claim(id: string, job: string) {
    return this.atomic(() => {
      const m = this.read(id);
      check(!m.leadership?.pending && !m.leadership?.blocked, "Coordinator unavailable");
      const task = m.tasks.find((t) => t.job === job);
      check(
        task
          ? m.state === "running" && task.state === "queued"
          : m.state === "verifying" && m.verification === job,
      );
      this.action(m, job, "queued", "active");
      if (task) task.state = "active";
      return this.save(m, { op: "claim", id, job, request: randomUUID() });
    });
  }
  command(c: Command): Mission {
    return this.atomic(() => {
      const id = text(c.id);
      check(id === c.id && text(c.request) === c.request);
      const existing = this.db.prepare("SELECT payload FROM mission_events WHERE request=?").get(c.request);
      if (existing) {
        check(existing.payload === journalPayload(c), "Request ID already used");
        return this.read(id);
      }
      if (c.op === "create") {
        check(!this.db.prepare("SELECT 1 FROM missions WHERE id=?").get(id), "Duplicate mission");
        check(
          Array.isArray(c.criteria) &&
            c.criteria.length <= 100 &&
            c.policy &&
            typeof c.policy === "object" &&
            !Array.isArray(c.policy),
        );
        check(Number.isSafeInteger(c.budget) && c.budget >= 0);
        return this.save(
          {
            id,
            objective: text(c.objective),
            revision: text(c.revision),
            criteria: c.criteria.map(text),
            policy: c.policy,
            budget: c.budget,
            term: 1,
            version: 0,
            state: "draft",
            tasks: [],
            updated: 0,
          },
          c,
        );
      }
      const m = this.read(id);
      check(!["complete", "failed", "cancelled"].includes(m.state), "Mission is terminal");
      if (c.version !== undefined) check(c.version === m.version, "Stale mission version");
      if (["plan", "start", "dispatch", "verify"].includes(c.op))
        check(!m.leadership?.pending && !m.leadership?.blocked, "Coordinator unavailable");
      if (["cancel", "pause", "fail"].includes(c.op) && m.leadership?.pending) {
        if (!["specialist", "return"].includes(m.leadership.pending.cause)) m.leadership.blocked = true;
        delete m.leadership.pending;
      }
      const task = m.tasks.find((t) => t.id === c.task);
      const clear = () => {
        delete m.reason;
        delete m.resumeWhen;
        delete m.wakeAt;
        delete m.returnToDraft;
      };
      switch (c.op) {
        case "lead_pin":
          check(
            m.state === "draft" && !m.leadership?.pending && (c.pin === null || c.pin === currentLead(m)),
          );
          m.leadership ??= { current: "groq", pool: "" };
          m.leadership.pin = c.pin ?? undefined;
          break;
        case "lead_local":
          check(m.state === "draft" && m.leadership?.blocked && !m.leadership.pending);
          m.leadership.blocked = false;
          delete m.leadership.next;
          delete m.leadership.qualifiedUntil;
          m.term++;
          break;
        case "plan_request":
          check(
            m.state === "draft" &&
              m.budget === 0 &&
              !m.leadership?.pending &&
              !m.leadership?.blocked &&
              m.term === c.team.term,
          );
          m.proposal = { team: c.team, revision: c.revision, scope: c.scope };
          delete m.savedScript;
          break;
        case "plan_proposed":
          check(m.state === "draft" && m.proposal && !m.proposal.hash && m.proposal.team.term === m.term);
          m.proposal.hash = text(c.hash);
          m.savedScript = c.plan;
          break;
        case "flow_request":
          check(
            m.flow?.team &&
              m.flow.team.term === m.term &&
              !m.leadership?.pending &&
              !m.leadership?.blocked &&
              !m.approval,
          );
          check(
            (c.role === "review" && m.state === "verifying") ||
              (c.role === "alternate" && m.state === "running" && m.flow.team.alternate),
          );
          m.flow.requests ??= [];
          check(!m.flow.requests.includes(c.role), "Request already consumed");
          m.flow.requests.push(c.role);
          break;
        case "flow_start":
          check(m.state === "draft" && m.budget === 0 && !m.leadership?.blocked && !m.leadership?.pending);
          check(!m.proposal || (m.proposal.hash === c.sandbox?.check && c.flow?.team?.term === m.term));
          check(c.sandbox?.engine === "workflow" && c.flow?.deadline === c.sandbox.expires);
          clear();
          m.criteria = c.criteria.map(text);
          m.tasks = plan(c.tasks);
          m.sandbox = c.sandbox;
          m.flow = c.flow;
          for (const t of m.tasks) {
            if (m.flow?.plan.tasks.find(step=>step.id===t.id)?.confirmBeforeRun===true) {
              t.state="blocked"; t.needsConfirmation=true;
              t.question="Proceed with this task under the existing plan and limits?";
            }
          }
          delete m.savedScript;
          m.revision = text(c.revision);
          m.state = "running";
          break;
        case "flow_result": {
          check(m.flow && m.state === "running" && task?.state === "active" && task.job === c.job);
          const passed =
            c.proofs.length === 2 &&
            c.proofs[0].role === "validate" &&
            c.proofs[1].role === "review" &&
            c.proofs.every(
              (p: any) => p.task === task.id && p.revision === c.revision && p.status === "passed",
            );
          check(passed || !c.delta.length);
          this.action(m, c.job, "active", passed ? "done" : "failed");
          m.flow.proof.push(...c.proofs);
          if (passed) {
            m.flow.changes.push(...c.delta);
            task.state = "done";
            task.evidence = "Check and read-only review passed for " + text(c.revision);
          } else if (c.retry && task.attempts < 3) {
            task.state = "pending";
            delete task.job;
          } else {
            task.state = "blocked";
            task.question = task.id + " · " + text(c.reason);
          }
          break;
        }
        case "flow_question":
          check(m.flow&&m.state==="running"&&m.tasks.some(t=>t.needsConfirmation)&&
            !m.tasks.some(t=>t.state==="active"||t.state==="queued"));
          m.flow.waitingConfirmation=true;
          m.state="waiting_owner";m.reason="An approved task is waiting for your decision.";
          m.resumeWhen="Confirm the named task before the plan expires.";
          break;
        case "flow_continue":
          check(m.flow&&m.state==="waiting_owner"&&m.flow.deadline>Date.now()&&
            m.sandbox?.check===c.planHash&&m.revision===c.revision&&task?.state==="blocked"&&task.needsConfirmation&&
            task.deps.every(d=>m.tasks.some(parent=>parent.id===d&&parent.state==="done"))&&
            m.flow.waitingConfirmation===true);
          delete m.flow.waitingConfirmation;
          task.decision="Continue under approved scope";
          task.state="pending";delete task.needsConfirmation;delete task.question;
          m.state="running";clear();
          break;
        case "flow_wait":
          check(m.flow && !m.approval && ["running", "verifying"].includes(m.state));
          m.flow.proof.push(...c.proofs);
          this.db
            .prepare(
              "UPDATE mission_actions SET state='failed' WHERE mission=? AND state IN ('active','queued')",
            )
            .run(m.id);
          for (const item of m.tasks) if (["active", "queued"].includes(item.state)) item.state = "blocked";
          m.reason = text(c.reason);
          m.resumeWhen = "Review evidence and create a corrected draft";
          m.state = "waiting_owner";
          break;
        case "plan":
          check(m.state === "draft" && !m.proposal);
          clear();
          if (c.criteria !== undefined) {
            check(Array.isArray(c.criteria) && c.criteria.length <= 100);
            m.criteria = c.criteria.map(text);
          }
          if (c.revision !== undefined) m.revision = text(c.revision);
          check(
            m.criteria.length && m.revision !== "unresolved",
            "Provide acceptance criteria and a base revision",
          );
          if (c.sandbox) m.sandbox = c.sandbox;
          m.tasks = plan(c.tasks);
          m.state = "planned";
          break;
        case "start":
          check(m.state === "planned");
          m.state = "running";
          break;
        case "dispatch":
          check(
            m.state === "running" &&
              task?.state === "pending" &&
              task.deps.every((d) => m.tasks.some((t) => t.id === d && t.state === "done")),
          );
          task.job = this.queue(m, task);
          task.state = "queued";
          task.attempts++;
          break;
        case "block":
          check(m.state === "running" && task?.state === "pending");
          task.state = "blocked";
          task.question = text(c.reason);
          if (m.tasks.every((t) => t.state === "done" || t.state === "blocked")) {
            m.state = "waiting_owner";
            m.reason = task.question;
            m.resumeWhen = "Answer blocked task";
          }
          break;
        case "answer":
          check(!m.flow);
          check(["running", "waiting_owner"].includes(m.state) && task?.state === "blocked");
          task.decision = text(c.decision);
          task.state = "pending";
          if (!m.tasks.some((t) => t.state === "uncertain")) {
            m.state = "running";
            clear();
          }
          break;
        case "result":
        case "reconcile": {
          const uncertain = c.op === "reconcile";
          check(
            uncertain
              ? m.state === "waiting_owner"
              : ["running", "paused", "waiting_owner", "waiting_resources"].includes(m.state),
          );
          const t = m.tasks.find((t) => t.job === c.job);
          const retry = uncertain && c.outcome === "not_run";
          if (uncertain) check(retry || c.outcome === "done");
          check(t || (retry && m.verification === c.job));
          this.action(m, c.job, uncertain ? "uncertain" : "active", retry ? "not_run" : "done");
          if (t) {
            if (retry) {
              t.state = "pending";
              delete t.job;
            } else {
              t.evidence = text(c.evidence);
              t.state = "done";
            }
          } else {
            delete m.verification;
            delete m.candidate;
          }
          if (uncertain && !m.tasks.some((t) => t.state === "uncertain")) {
            m.state = "running";
            clear();
          }
          break;
        }
        case "verify":
          check(
            m.state === "running" &&
              m.tasks.length &&
              m.tasks.every((t) => t.state === "done" && t.evidence),
          );
          m.candidate = text(c.candidate);
          m.verification = this.queue(m);
          m.state = "verifying";
          break;
        case "verified":
          check(m.state === "verifying" && c.job === m.verification && m.candidate === c.candidate);
          check(Array.isArray(c.evidence) && c.evidence.length === m.criteria.length);
          m.evidence = c.evidence.map(text);
          this.action(m, c.job, "active", "done");
          if (m.flow) {
            check(
              c.proofs?.length ===
                m.tasks.length * 2 +
                  1 +
                  (m.flow.plan.kind === "self" ? 2 : 0) +
                  (m.flow.team ? m.tasks.length + 1 : 0) &&
                (m.flow.plan.kind !== "self" ||
                  ["baseline regression", "candidate regression"].every((role, i) => {
                    const p = c.proofs[m.tasks.length * 2 + 1 + i];
                    return p?.role === role && p.baseRevision === m.revision && !!p.fingerprint;
                  })) &&
                (!m.flow.team ||
                  (m.flow.requests?.includes("review") &&
                    [...m.tasks.map((t) => t.id), "project"].every((id, i) => {
                      const p = c.proofs[c.proofs.length - m.tasks.length - 1 + i];
                      return p?.role === "AI review" && p.task === id;
                    }))) &&
                c.proofs.every((p: any) => p.status === "passed" && p.revision === m.candidate),
            );
            m.flow.proof.push(...c.proofs);
          }
          if (m.sandbox) m.patch = c.patch;
          m.state = "ready_for_review";
          break;
        case "begin_import":
          check(
            m.sandbox &&
              m.sandbox.expires > Date.now() &&
              m.state === "ready_for_review" &&
              m.candidate === c.candidate &&
              m.evidence?.length &&
              m.patch?.length,
          );
          m.approval = c.request;
          m.verification = this.queue(m);
          this.action(m, m.verification, "queued", "active");
          m.state = "verifying";
          break;
        case "imported":
          check(m.sandbox && m.state === "verifying" && m.approval && m.approval === c.approval);
          this.action(m, m.verification!, "active", "done");
          m.folder = text(c.folder);
          m.state = "complete";
          break;
        case "approve":
          check(!m.sandbox);
          check(m.state === "ready_for_review" && m.candidate === c.candidate && m.evidence?.length);
          m.approval = c.request;
          m.state = "complete";
          break;
        case "leave_quota_wait":
          check(m.state === "waiting_resources" && m.returnToDraft);
          clear();
          m.state = "draft";
          m.reason = "Offline edits available. Groq quota checks still apply.";
          break;
        case "quota_wait":
          check(Number.isSafeInteger(c.until) && c.until > 0 && c.until <= 8640000000000000);
          if (m.state === "running") {
            check(m.sandbox?.engine === "pi" && m.tasks.length === 1 && m.tasks[0].state === "active");
            this.action(m, m.tasks[0].job!, "active", "limited");
            m.tasks = [];
            delete m.sandbox;
          } else check(m.state === "draft");
          // Never persist the one-shot approval or replay the outbound request on wake.
          m.state = "waiting_resources";
          m.returnToDraft = true;
          m.wakeAt = c.until;
          m.reason = "Groq quota wait until " + new Date(c.until).toISOString();
          m.resumeWhen = "Return to draft for a new preview and approval";
          break;
        case "wait":
          check(m.state === "running" && Number.isSafeInteger(c.until) && c.until > Date.now());
          m.state = "waiting_resources";
          m.wakeAt = c.until;
          m.reason = text(c.reason);
          m.resumeWhen = "Recheck resources at deadline";
          break;
        case "wake":
          check(m.state === "waiting_resources" && m.wakeAt !== undefined && m.wakeAt <= c.now);
          m.state = m.returnToDraft ? "draft" : "running";
          clear();
          if (m.state === "draft") m.reason = "Quota wait ended. Preview and approve again to retry.";
          break;
        case "pause":
          check(m.state !== "paused");
          m.priorWait = { reason: m.reason, resumeWhen: m.resumeWhen };
          m.pausedFrom = m.state;
          m.state = "paused";
          m.reason = "Owner pause";
          m.resumeWhen = "Explicit resume";
          break;
        case "resume":
          check(m.state === "paused" && m.pausedFrom);
          m.state = m.pausedFrom;
          delete m.pausedFrom;
          m.reason = m.priorWait?.reason;
          m.resumeWhen = m.priorWait?.resumeWhen;
          delete m.priorWait;
          break;
        case "fail":
        case "cancel":
          delete m.savedScript;
          m.state = c.op === "fail" ? "failed" : "cancelled";
          clear();
          delete m.pausedFrom;
          delete m.priorWait;
          for (const task of m.tasks) if (task.state !== "done") task.state = "revoked";
          m.reason = text(c.reason ?? (c.op === "fail" ? "Execution failed" : "Owner stop"));
          m.resumeWhen = "Terminal";
          this.db
            .prepare(
              "UPDATE mission_actions SET state='revoked' WHERE mission=? AND state IN ('queued','active','uncertain')",
            )
            .run(id);
          break;
        default:
          throw new Error("Unknown command");
      }
      // A blocked prerequisite also blocks its transitive dependents. Wait only
      // when no independent work remains and no claimed task can still progress.
      if (
        !m.flow &&
        m.state === "running" &&
        m.tasks.some((t) => t.state === "blocked") &&
        !m.tasks.some(
          (t) =>
            t.state === "active" ||
            t.state === "queued" ||
            (t.state === "pending" &&
              t.deps.every((dep) => m.tasks.some((d) => d.id === dep && d.state === "done"))),
        )
      ) {
        m.state = "waiting_owner";
        m.reason = m.tasks.find((t) => t.state === "blocked")?.question;
        m.resumeWhen = "Answer blocked task";
      }
      // An already claimed independent check can finish during a transfer.
      // Never let a late acknowledgement move a reviewed mission backwards.
      if (m.leadership?.pending && !["draft", "planned", "running", "verifying"].includes(m.state)) {
        delete m.leadership.pending;
      }
      return this.save(m, c);
    });
  }
  recover() {
    this.atomic(() => {
      for (const row of this.db
        .prepare(
          "SELECT id FROM missions WHERE json_extract(checkpoint,'$.leadership.pending') IS NOT NULL",
        )
        .all()) {
        const m = this.read(String(row.id)),
          lead = m.leadership!;
        if (!["specialist", "return"].includes(lead.pending!.cause)) lead.blocked = true;
        delete lead.pending;
        this.save(m, { id: m.id, op: "lead_interrupted", request: randomUUID(), digest: digest(m) });
      }
      // Old workflows have no durable job lease. Preserve the original history and
      // quarantine an actionable reference instead of reissuing the last command.
      for (const row of this.db
        .prepare(
          `SELECT * FROM orchestrations
        WHERE status IN ('planning','ready','running','reviewing','awaiting_approval')
        AND NOT EXISTS (SELECT 1 FROM missions WHERE missions.id='legacy:'||orchestrations.id)`,
        )
        .all()) {
        const id = "legacy:" + row.id;
        this.save(
          {
            id,
            objective: String(row.goal),
            revision: String(row.base_commit || "unresolved"),
            criteria: [],
            policy: {
              legacyId: row.id,
              projectId: row.project_id,
              priorStatus: row.status,
              priorApproval: row.approval_status,
            },
            budget: 0,
            term: 1,
            version: 0,
            state: "waiting_owner",
            tasks: [],
            reason: "Previous orchestration requires inspection",
            resumeWhen: "Review prior history and start a new draft",
            updated: 0,
          },
          { id, request: randomUUID(), op: "legacy_recovery" },
        );
      }
      this.db
        .prepare(
          "UPDATE task_runs SET status='failed', error='Interrupted before service restart', end_time=? WHERE status='running'",
        )
        .run(Date.now());
      for (const row of this.db
        .prepare("SELECT DISTINCT mission FROM mission_actions WHERE state='active'")
        .all()) {
        const m = this.read(String(row.mission));
        // A probe and its model request form a single non-replayable authorization.
        if (
          m.flow?.team &&
          !m.approval &&
          (m.flow.requests?.includes("review") ||
            (m.flow.requests?.includes("alternate") &&
              m.tasks.some((t) => t.state === "active" && t.attempts === 3)))
        ) {
          this.db
            .prepare("UPDATE mission_actions SET state='uncertain' WHERE mission=? AND state='active'")
            .run(m.id);
          for (const t of m.tasks) if (t.state === "active") t.state = "uncertain";
          m.state = "waiting_owner";
          m.reason =
            "Interrupted provider request. Check usage and start a new draft. No request replayed.";
          m.resumeWhen = "Inspect quota and evidence";
          m.flow.proof.push({
            role: "interrupted AI request",
            task: "project",
            revision: m.candidate ?? m.revision,
            status: "unverified",
            attempt: 1,
          });
          this.save(m, { id: m.id, op: "flow_interrupted", request: randomUUID() });
          continue;
        }
        // Only pure offline guests can replay. Imports and provider calls stay quarantined.
        if (m.flow && !m.approval && m.sandbox?.engine === "workflow" && ++m.flow.interruptions <= 2) {
          this.db
            .prepare("UPDATE mission_actions SET state='queued' WHERE mission=? AND state='active'")
            .run(m.id);
          for (const task of m.tasks) if (task.state === "active") task.state = "queued";
          this.save(m, { id: m.id, op: "flow_recovery", request: randomUUID() });
          continue;
        }
        this.db
          .prepare("UPDATE mission_actions SET state='uncertain' WHERE mission=? AND state='active'")
          .run(m.id);
        for (const t of m.tasks) if (t.state === "active") t.state = "uncertain";
        const wait = { reason: "Interrupted action", resumeWhen: "Reconcile by action ID before retry" };
        if (m.state === "paused") {
          m.pausedFrom = "waiting_owner";
          m.priorWait = wait;
        } else {
          m.state = "waiting_owner";
          Object.assign(m, wait);
        }
        delete m.wakeAt;
        this.save(m, { op: "recovery", id: m.id, request: randomUUID() });
      }
    });
  }
  tick(now = Date.now()) {
    for (const row of this.db
      .prepare("SELECT id FROM missions WHERE json_extract(checkpoint,'$.leadership.pending.expires')<=?")
      .all(now)) {
      const m = this.read(String(row.id)),
        change = m.leadership!.pending!;
      const restored = this.leadEvent(m, "lead_reject", change);
      if (!["specialist", "return"].includes(change.cause)) this.leadEvent(restored, "lead_wait");
    }
    // Move due reminders to the same durable outbox as mission status changes.
    const due = this.db
      .prepare("SELECT id,title FROM reminders WHERE status='pending' AND trigger_at<=?")
      .all(now);
    if (due.length)
      this.atomic(() => {
        for (const item of due) {
          const changed = this.db
            .prepare("UPDATE reminders SET status='fired' WHERE id=? AND status='pending'")
            .run(item.id);
          if (changed.changes)
            this.db
              .prepare("INSERT INTO mission_events(request,mission,kind,payload,created) VALUES(?,?,?,?,?)")
              .run(
                randomUUID(),
                "reminder:" + item.id,
                "reminder",
                JSON.stringify({ title: item.title }),
                now,
              );
        }
      });
    for (const row of this.db
      .prepare("SELECT id FROM missions WHERE state='waiting_resources' AND wake_at<=?")
      .all(now))
      this.command({ id: String(row.id), op: "wake", request: randomUUID(), now });
    return this.db
      .prepare(
        "SELECT a.id,a.mission FROM mission_actions a JOIN missions m ON a.mission=m.id WHERE a.state='queued' AND m.state IN ('running','verifying') AND json_extract(m.checkpoint,'$.leadership.pending') IS NULL AND coalesce(json_extract(m.checkpoint,'$.leadership.blocked'),0)=0 ORDER BY a.updated",
      )
      .all();
  }
}
