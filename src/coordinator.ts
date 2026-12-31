import { createHash, randomUUID } from "node:crypto";
import type { Mission, MissionStore } from "./missions.ts";
import type { Route, UsageLedger } from "./router/usage.ts";

export type Stage =
  | "planning"
  | "assignment"
  | "repair"
  | "reassignment"
  | "task_review"
  | "project_review";
export type Cause = "specialist" | "return" | "quota" | "timeout" | "invalid" | "unavailable" | "initial";
export type Transfer = {
  nonce: string;
  from: string;
  target: string;
  term: number;
  phase: Stage;
  cause: Cause;
  expires: number;
  checkpoint: string;
  pool: string;
  price: string;
  model: string;
  transport: string;
  availableScore: number;
  priceUntil: number;
  benefit: "context" | "expertise" | "recovery" | "restore";
  until: "phase_end" | "mission_end";
};
export type Leadership = {
  current: string;
  pool: string;
  pin?: string;
  pending?: Transfer;
  last?: Transfer;
  blocked?: boolean;
  previous?: string;
  stage?: Stage;
  visited?: string[];
  switches?: number;
  failures?: number;
  next?: string;
  qualifiedUntil?: number;
};
export type Candidate = {
  id: string;
  route: Route;
  stages: Stage[];
  // This is a trusted transport, never a callback provided by a model.
  acknowledge: (packet: Packet, signal: AbortSignal) => Promise<unknown>;
};
export type Packet = {
  nonce: string;
  checkpoint: string;
  phase: Stage;
  tasks: number;
  active: number;
  evidence: number;
  questions: number;
  next: string;
};
type Request = {
  id: string;
  version: number;
  term: number;
  lead: string;
  cause: Cause;
  target?: string;
  benefit?: "context" | "expertise";
  until?: "phase_end" | "mission_end";
  signal?: AbortSignal;
};
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const pool = (r: Route) => hash([r.provider, r.account, r.pool]);
export const currentLead = (m: Mission) => m.leadership?.current ?? "groq";
export function stage(m: Mission): Stage {
  if (m.state === "draft") return "planning";
  if (m.state === "verifying") return "project_review";
  if (m.tasks.some((t) => t.state === "pending" && t.attempts > 1)) return "reassignment";
  if (m.tasks.some((t) => t.state === "pending" && t.attempts)) return "repair";
  if (m.tasks.some((t) => t.state === "done")) return "task_review";
  return "assignment";
}
function next(m: Mission) {
  if (m.state === "draft") return "propose_plan";
  if (m.state === "verifying") return "await_independent_review";
  if (m.tasks.every((t) => t.state === "done")) return "request_review";
  if (
    m.tasks.some(
      (t) =>
        t.state === "pending" && t.deps.every((d) => m.tasks.some((x) => x.id === d && x.state === "done")),
    )
  )
    return "recommend_assignment";
  return "await_results";
}
export function packet(m: Mission, nonce: string): Packet {
  // The journal retains the full checkpoint. Only an opaque reference and counts leave the service.
  const checkpoint = hash([
    nonce,
    m.id,
    m.term,
    m.version,
    m.objective,
    m.policy,
    m.revision,
    m.criteria,
    m.budget,
    m.tasks,
    m.sandbox,
    m.candidate,
    m.patch?.map(([name]) => name),
    m.verification,
    m.evidence,
    m.approval,
    next(m),
  ]);
  return {
    nonce,
    checkpoint,
    phase: stage(m),
    tasks: m.tasks.length,
    active:
      m.tasks.filter((t) => t.state === "active" || t.state === "queued").length + Number(!!m.verification),
    questions: m.tasks.filter((t) => t.question && !t.decision).length,
    evidence: m.tasks.filter((t) => t.evidence).length,
    next: next(m),
  };
}
export function validAck(raw: unknown, p: Packet) {
  if (!raw || typeof raw !== "object") return false;
  const a = raw as Record<string, unknown>;
  return (
    Object.keys(a).sort().join(",") === "checkpoint,next,nonce,order,review,tools" &&
    a.nonce === p.nonce &&
    a.checkpoint === p.checkpoint &&
    a.next === p.next &&
    a.tools === "none" &&
    a.review === "pending" &&
    JSON.stringify(a.order) === '["base","build","test"]'
  );
}
export function digest(m: Mission) {
  const l = m.leadership;
  return {
    lead: currentLead(m),
    model: l?.last?.model,
    term: m.term,
    status: l?.pending
      ? "checking"
      : l?.blocked
        ? "waiting"
        : l?.qualifiedUntil && l.qualifiedUntil > Date.now()
          ? "qualified"
          : "unverified",
    phase: stage(m),
    reason: l?.pending?.cause ?? l?.last?.cause,
    previous: l?.last?.from,
    pin: l?.pin,
  };
}
export class Coordinator {
  private store: MissionStore;
  private usage: UsageLedger;
  constructor(store: MissionStore, usage: UsageLedger) {
    this.store = store;
    this.usage = usage;
  }
  // Bind the trusted caller's lease separately from the untrusted recommendation.
  async decide(
    lease: Pick<Request, "id" | "lead" | "term" | "version">,
    raw: unknown,
    candidates: Candidate[],
    primary: Route,
    signal?: AbortSignal,
  ) {
    if (!raw || typeof raw !== "object") throw Error("Invalid recommendation");
    const r = raw as Record<string, unknown>;
    const { id, lead, term, version } = lease;
    if (
      r.action === "handoff" &&
      typeof r.target === "string" &&
      (r.benefit === "context" || r.benefit === "expertise") &&
      (r.until === "phase_end" || r.until === "mission_end")
    ) {
      return this.transfer(
        {
          id,
          lead,
          term,
          version,
          cause: "specialist",
          signal,
          target: r.target,
          benefit: r.benefit,
          until: r.until,
        },
        candidates,
        primary,
      );
    }
    if (r.action === "return")
      return this.transfer({ id, lead, term, version, cause: "return" }, candidates, primary);
    if (typeof r.action !== "string") throw Error("Invalid recommendation");
    return this.store.recommend(
      id,
      lead,
      term,
      version,
      r.action,
      typeof r.task === "string" ? r.task : undefined,
    );
  }
  async transfer(req: Request, candidates: Candidate[], primary: Route) {
    let m = this.store.read(req.id);
    if (
      req.version !== m.version ||
      req.lead !== currentLead(m) ||
      req.term !== m.term ||
      m.leadership?.pending
    )
      throw Error("Stale coordinator");
    if (!["draft", "planned", "running", "verifying"].includes(m.state) || m.approval)
      throw Error("Unavailable checkpoint");
    if (
      !["initial", "quota", "unavailable", "invalid", "timeout", "specialist", "return"].includes(req.cause)
    )
      throw Error("Unknown transfer");
    const phase = stage(m),
      l = m.leadership;
    const voluntary = req.cause === "specialist" || req.cause === "return";
    if (voluntary && (!l?.qualifiedUntil || l.qualifiedUntil <= Date.now() || l.blocked))
      throw Error("Lead unavailable");
    if (
      req.cause === "specialist" &&
      (!req.target ||
        !["expertise", "context"].includes(req.benefit ?? "") ||
        !["mission_end", "phase_end"].includes(req.until ?? ""))
    )
      throw Error("Missing handoff scope");
    if (req.cause === "return" && (!l?.previous || l.last?.until !== "phase_end" || l.last.phase === phase))
      throw Error("Return condition not met");
    if (voluntary && l?.stage === phase && (l.switches ?? 0) >= 2) throw Error("Phase handoff limit");
    if (req.cause === "timeout" || req.cause === "invalid") {
      if (!l?.failures) return this.store.leadEvent(m, "lead_failure");
    }
    const demand = {
      role: "coordinate",
      tokens: 2048,
      hard: true,
      capabilities: ["coordinate"],
      allowUnknownFree: true,
    };
    const outgoing = l?.pool || pool(primary);
    const qualified = candidates.filter((c) => {
      const r = c.route;
      if (
        !/^[a-zA-Z0-9._:/-]{1,160}$/.test(c.id) ||
        !c.stages.includes(phase) ||
        r.context < 4096 ||
        (r.price !== "zero" && r.price !== "metered-free")
      )
        return false;
      if (
        l?.pin &&
        (l.pin !== c.id ||
          (l.last && (l.last.model !== r.model || l.pool !== pool(r) || l.last.transport !== r.cli)))
      )
        return false;
      if (req.cause === "initial") return c.id === req.lead || pool(r) !== outgoing;
      if (req.cause === "return") return c.id === l?.previous;
      if (c.id === req.lead) return false;
      if (voluntary) return c.id === req.target && !(l?.stage === phase && l.visited?.includes(c.id));
      return pool(r) !== outgoing;
    });
    const ranked = this.usage
      .rank(
        qualified.map((c) => c.route),
        demand,
      )
      .filter((x) => Number.isFinite(x.score))
      .sort((a, b) => {
        const priority = (r: Route) =>
          req.cause === "initial" && qualified.some((c) => c.route === r && c.id === req.lead)
            ? 0
            : r.cli === "cloud"
              ? 2
              : 1;
        return priority(a.route) - priority(b.route);
      });
    const tried = new Set<string>();
    for (const row of ranked) {
      const c = qualified.find((x) => x.route === row.route)!;
      if (tried.size >= 3 || req.signal?.aborted) break;
      if (tried.has(pool(c.route))) continue;
      tried.add(pool(c.route));
      const p = packet(m, randomUUID());
      const handoff: Transfer = {
        nonce: p.nonce,
        checkpoint: p.checkpoint,
        term: m.term,
        phase,
        from: req.lead,
        target: c.id,
        cause: req.cause,
        pool: pool(c.route),
        price: c.route.price,
        model: c.route.model,
        transport: c.route.cli,
        availableScore: row.score,
        priceUntil: c.route.expires,
        expires: Date.now() + 15000,
        benefit: req.cause === "return" ? "restore" : (req.benefit ?? "recovery"),
        until: req.until ?? "mission_end",
      };
      m = this.store.leadEvent(m, "lead_begin", handoff);
      const timeout = AbortSignal.timeout(14000);
      const signal = req.signal ? AbortSignal.any([timeout, req.signal]) : timeout;
      let ok = false;
      try {
        const ack = await Promise.race([
          c.acknowledge({ ...p }, signal),
          new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(Error("Expired")), { once: true }),
          ),
        ]);
        ok =
          !signal.aborted &&
          validAck(ack, p) &&
          Number.isFinite(this.usage.rank([c.route], demand)[0].score);
      } catch {
        /* Never persist raw transport errors or provider output. */
      }
      const latest = this.store.read(m.id);
      if (latest.leadership?.pending?.nonce !== p.nonce) return latest;
      if (latest.version !== m.version || signal.aborted || handoff.expires <= Date.now()) ok = false;
      const changed = latest.version !== m.version;
      m = this.store.leadEvent(latest, ok ? "lead_commit" : "lead_reject", handoff, p.next);
      if (ok) return m;
      if (changed || req.signal?.aborted) break;
    }
    if (voluntary) return m;
    return this.store.leadEvent(m, "lead_wait");
  }
}
