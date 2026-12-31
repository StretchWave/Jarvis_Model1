import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

export type Price = "zero" | "metered-free" | "subscription" | "paid" | "unknown";
export type Unit = "requests" | "tokens";
export type Allowance = {
  name: string;
  unit: Unit;
  limit: number;
  left: number;
  reset?: number;
  observed: number;
  freshUntil: number;
  source: string;
};
export type Route = {
  provider: string;
  account: string;
  pool: string;
  cli: string;
  model: string;
  price: Price;
  source: string;
  checked: number;
  expires: number;
  capabilities: string[];
  context: number;
  authenticated: boolean;
  confined: boolean;
};
export type Demand = {
  role: string;
  tokens: number;
  capabilities: string[];
  hard?: boolean;
  missionId?: string;
  reviewTokens?: number;
  allowSubscription?: boolean;
  allowUnknownFree?: boolean;
  refresh?: boolean;
};
type ReviewHold = { mission: string; tokens: number; until: number; owner: string };
type Pool = {
  reviews?: ReviewHold[];
  windows: Allowance[];
  cooldown: number;
  review?: { tokens: number; until: number; owner: string };
};
type Outcome = {
  status: "success" | "rejected" | "uncertain" | "limited";
  tokens?: number;
  windows?: Allowance[];
  retryMs?: number;
};
type Held = { id: string; pool: string; route: string; role: string; tokens: number; started: number };
const poolKey = (r: Route) => JSON.stringify([r.provider, r.account, r.pool]);
const routeKey = (r: Route) => JSON.stringify([r.provider, r.account, r.cli, r.model, r.pool]);
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const valid = (w: Allowance) =>
  w.name &&
  w.source &&
  ["requests", "tokens"].includes(w.unit) &&
  positive(w.limit) &&
  Number.isSafeInteger(w.left) &&
  w.left >= 0 &&
  w.left <= w.limit &&
  positive(w.observed) &&
  w.freshUntil > w.observed &&
  (!w.reset || w.reset > w.observed);
export class UsageLedger {
  private db: DatabaseSync;
  private reservePct = 20;
  setReserve(percent: number) {
    this.reservePct = Number.isFinite(percent) ? Math.min(100, Math.max(20, percent)) : 20;
  }
  get floorPercent() {
    return this.reservePct;
  }
  private clock: () => number;
  constructor(db: DatabaseSync, clock = Date.now) {
    this.db = db;
    this.clock = clock;
    db.exec(`
   CREATE TABLE IF NOT EXISTS quota_pools(id TEXT PRIMARY KEY,data TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS quota_routes(id TEXT PRIMARY KEY,data TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS quota_calls(id TEXT PRIMARY KEY,pool TEXT NOT NULL,route TEXT NOT NULL,role TEXT NOT NULL,tokens INTEGER NOT NULL,started INTEGER NOT NULL,status TEXT NOT NULL,actual INTEGER,ended INTEGER);
   CREATE INDEX IF NOT EXISTS quota_pending ON quota_calls(pool,status);
   CREATE INDEX IF NOT EXISTS quota_history ON quota_calls(route,role,started);
   CREATE TABLE IF NOT EXISTS quota_validation(call TEXT PRIMARY KEY,passed INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS quota_policy(id TEXT PRIMARY KEY,until_ms INTEGER NOT NULL);
   `);
  }
  recover() {
    const held = this.db.prepare("SELECT id FROM quota_calls WHERE status='held'").all();
    for (const row of held) this.finish(String(row.id), { status: "uncertain", retryMs: 60000 });
  }
  private transaction<T>(fn: () => T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  private pool(id: string): Pool {
    const row = this.db.prepare("SELECT data FROM quota_pools WHERE id=?").get(id);
    const state: Pool = row ? JSON.parse(String(row.data)) : { windows: [], cooldown: 0 };
    // Old reservations have no mission identity. Protect them until expiry.
    if (state.review) {
      state.reviews = [{ ...state.review, mission: "legacy" }];
      delete state.review;
    }
    state.reviews = (state.reviews ?? []).filter((h) => h.until > this.clock());
    return state;
  }
  private save(id: string, p: Pool) {
    this.db.prepare("INSERT OR REPLACE INTO quota_pools VALUES(?,?)").run(id, JSON.stringify(p));
  }
  confirm(id: string, until: number) {
    this.db.prepare("INSERT OR REPLACE INTO quota_policy VALUES(?,?)").run(id, until);
  }
  confirmedUntil(id: string) {
    return Number(this.db.prepare("SELECT until_ms FROM quota_policy WHERE id=?").get(id)?.until_ms ?? 0);
  }
  // A fresh provider reading replaces only the windows it actually reports.
  observe(r: Route, windows: Allowance[]) {
    this.transaction(() => {
      const id = poolKey(r),
        p = this.pool(id);
      for (const w of windows) {
        if (!valid(w) || w.observed > this.clock()) throw Error("Invalid quota window");
        const previous = p.windows.find((v) => v.name === w.name);
        if (previous && previous.observed >= w.observed) continue;
        p.windows = p.windows.filter((v) => v.name !== w.name).concat(w);
      }
      this.save(id, p);
    });
  }
  private inspect(r: Route, d: Demand, now: number) {
    const pool = poolKey(r),
      p = this.pool(pool);
    const reject = (reason: string, until?: number) => ({ route: r, reason, until, score: -Infinity });
    if (!r.authenticated || !r.confined || !r.provider || !r.account || !r.pool || !r.cli || !r.model)
      return reject("Unverified identity or isolation");
    if (!r.source || !positive(r.checked) || r.checked > now || !positive(r.expires) || r.expires <= now)
      return reject("Price evidence expired");
    if (
      !["zero", "metered-free"].includes(r.price) &&
      !(r.price === "subscription" && d.hard && d.allowSubscription)
    )
      return reject("Price excluded");
    if (
      !positive(d.tokens) ||
      !positive(r.context) ||
      d.tokens > r.context ||
      !d.capabilities.every((c) => r.capabilities.includes(c))
    )
      return reject("Insufficient capability or context");
    if (d.reviewTokens !== undefined && !positive(d.reviewTokens))
      return reject("Invalid review allowance");
    if (p.cooldown > now) return reject("Pool cooling down", p.cooldown);
    const pending = this.db
      .prepare(
        "SELECT count(*) AS n,coalesce(sum(tokens),0) AS tokens FROM quota_calls WHERE pool=? AND status='held'",
      )
      .get(pool)!;
    const mission = d.missionId;
    if (d.reviewTokens && !mission) return reject("Missing mission for review");
    const holds = p.reviews!;
    const existing = holds.find((h) => h.mission === mission);
    const others = holds.filter((h) => h.mission !== mission);
    const own = d.role === "review" ? 0 : Math.max(d.reviewTokens ?? 0, existing?.tokens ?? 0);
    const review = others.reduce((sum, h) => sum + h.tokens, own);
    const reviewRequests = others.length + Number(own > 0);
    let headroom = 1;
    if (!p.windows.length) {
      if (
        r.price === "subscription" ||
        (r.price === "metered-free" && (!d.allowUnknownFree || d.reviewTokens))
      )
        return reject("Allowance unknown");
      if (Number(pending.n) > 0) return reject("Unmeasured pool already reserved");
      if (r.price !== "zero") headroom = 0;
    }
    for (const w of p.windows) {
      if (!valid(w) || w.observed > now) return reject("Invalid usage");
      if (w.freshUntil <= now || (w.reset !== undefined && w.reset <= now)) {
        if (!d.refresh || pending.n !== 0 || r.price !== "metered-free") return reject("Refresh usage");
        if (w.reset && w.reset <= now) {
          if (review) return reject("Refresh before reserving review capacity");
          continue;
        }
      }
      const wanted =
        w.unit === "requests"
          ? Number(pending.n) + 1 + reviewRequests
          : Number(pending.tokens) + d.tokens + review;
      if (w.left - wanted < Math.ceil((w.limit * this.reservePct) / 100))
        return reject("Personal or review reserve", w.reset);
      headroom = Math.min(headroom, (w.left - wanted) / w.limit);
    }
    const recent = this.db
      .prepare(
        // A delivered edit is unscored until the separate check returns a verdict.
        `SELECT count(*) AS n,sum(coalesce(passed,status='success')) AS wins,avg(ended-started) AS latency
         FROM (SELECT status,passed,ended,started FROM quota_calls
               LEFT JOIN quota_validation ON call=id
               WHERE route=? AND role=? AND status!='held'
                 AND (role!='edit' OR status!='success' OR passed IS NOT NULL)
               ORDER BY started DESC,quota_calls.rowid DESC LIMIT 30)`,
      )
      .get(routeKey(r), d.role)!;
    const reliability = (Number(recent.wins) + 1) / (Number(recent.n) + 2);
    const speed = 1 / (1 + Number(recent.latency ?? 5000) / 5000);
    const quality = 0.65 * reliability + 0.2 * speed + 0.15 * (1 - d.tokens / r.context);
    const score =
      (r.price === "subscription" ? -2 : 0) +
      (d.hard ? quality * 0.75 + headroom * 0.25 : headroom * 0.95 + quality * 0.05);
    return {
      route: r,
      score,
      reason: d.hard
        ? "Comparable outcomes, retry risk, context and latency"
        : "Free capacity after reservations",
      until: undefined,
    };
  }
  rank(routes: Route[], d: Demand) {
    const now = this.clock();
    return routes.map((r) => this.inspect(r, d, now)).sort((a, b) => b.score - a.score);
  }
  reserve(routes: Route[], d: Demand, id: string = randomUUID()) {
    return this.transaction(() => {
      const ranked = this.rank(routes, d);
      const best = ranked[0];
      if (!best || !Number.isFinite(best.score))
        throw Error(
          ranked
            .map((x) => x.reason + (x.until ? " until " + new Date(x.until).toISOString() : ""))
            .join(", ") || "No route",
        );
      const r = best.route;
      if (d.refresh && r.cli !== "pi") {
        const p = this.pool(poolKey(r));
        if (p.windows.some((w) => w.freshUntil <= this.clock() || (w.reset && w.reset <= this.clock()))) {
          const used = this.db
            .prepare("SELECT 1 FROM quota_calls WHERE pool=? AND started>=? LIMIT 1")
            .get(poolKey(r), r.checked);
          if (used) throw Error("Refresh usage under Settings → Keys.");
        }
      }
      if (d.missionId && (d.reviewTokens || d.role === "review")) {
        const state = this.pool(poolKey(r));
        const old = state.reviews!.find((h) => h.mission === d.missionId);
        state.reviews = state.reviews!.filter((h) => h.mission !== d.missionId);
        if (d.role !== "review")
          state.reviews.push({
            mission: d.missionId,
            tokens: Math.max(old?.tokens ?? 0, d.reviewTokens!),
            until: this.clock() + 30 * 60000,
            owner: old?.owner ?? id,
          });
        this.save(poolKey(r), state);
      }
      const excluded = ranked
        .filter((x) => !Number.isFinite(x.score))
        .map((x) => ({ model: x.route.model, reason: x.reason }));
      this.db
        .prepare("INSERT OR REPLACE INTO quota_routes VALUES(?,?)")
        .run(routeKey(r), JSON.stringify({ ...r, reason: best.reason, excluded }));
      this.db
        .prepare(
          "INSERT INTO quota_calls(id,pool,route,role,tokens,started,status) VALUES(?,?,?,?,?,?,'held')",
        )
        .run(id, poolKey(r), routeKey(r), d.role, d.tokens, this.clock());
      return { id, route: r, reason: best.reason, excluded };
    });
  }
  finish(id: string, out: Outcome) {
    this.transaction(() => {
      const h = this.db.prepare("SELECT * FROM quota_calls WHERE id=? AND status='held'").get(id) as
        | Held
        | undefined;
      if (!h) throw Error("Unknown or already reconciled reservation");
      const now = this.clock(),
        p = this.pool(h.pool);
      if (out.status === "rejected" || out.status === "limited")
        p.reviews = p.reviews!.filter((h) => h.owner !== id);
      const actual = Number.isSafeInteger(out.tokens) && out.tokens! >= 0 ? out.tokens : null;
      const spent = out.status === "rejected" || out.status === "limited" ? 0 : 1;
      for (const w of p.windows) {
        const cost = w.unit === "requests" ? 1 : spent * (actual ?? h.tokens);
        w.left = Math.max(0, w.left - cost);
      }
      for (const w of out.windows ?? []) {
        if (!valid(w) || w.observed > now) continue;
        const prev = p.windows.find((v) => v.name === w.name);
        if (prev && prev.observed > w.observed) continue;
        // Concurrent replies may arrive out of order. Do not restore spent
        // capacity from another request's older provider snapshot.
        if (prev && (!prev.reset || prev.reset > h.started)) w.left = Math.min(prev.left, w.left);
        p.windows = p.windows.filter((v) => v.name !== w.name).concat(w);
      }
      if (out.status === "limited" || out.retryMs)
        p.cooldown = Math.max(p.cooldown, now + (out.retryMs || 60000));
      this.save(h.pool, p);
      this.db
        .prepare("UPDATE quota_calls SET status=?,actual=?,ended=? WHERE id=?")
        .run(out.status, actual, now, id);
    });
  }
  recordValidation(id: string, passed: boolean) {
    const result = this.db
      .prepare(
        "INSERT INTO quota_validation(call,passed) SELECT id,? FROM quota_calls WHERE id=? AND status='success' AND role='edit'",
      )
      .run(Number(passed), id);
    if (!result.changes) throw Error("No completed edit for validation");
  }
  report() {
    const now = this.clock();
    return this.db
      .prepare("SELECT id,data FROM quota_routes")
      .all()
      .map((row) => {
        const r: Route = JSON.parse(String(row.data)),
          pool = poolKey(r),
          p = this.pool(pool);
        const pending = this.db
          .prepare(
            "SELECT count(*) AS requests,sum(tokens) AS tokens FROM quota_calls WHERE pool=? AND status='held'",
          )
          .get(pool);
        const last = this.db
          .prepare(
            "SELECT role,status,actual,ended,passed FROM quota_calls LEFT JOIN quota_validation ON call=id WHERE route=? ORDER BY started DESC,quota_calls.rowid DESC LIMIT 1",
          )
          .get(row.id);
        return {
          ...r,
          pending,
          last,
          reviewTokens: p.reviews!.reduce((sum, h) => sum + h.tokens, 0),
          reviewCount: p.reviews!.length,
          cooldown: p.cooldown > now ? p.cooldown : null,
          windows: p.windows.map((w) => ({
            ...w,
            stale: w.freshUntil <= now || (!!w.reset && w.reset <= now),
          })),
        };
      });
  }
}
