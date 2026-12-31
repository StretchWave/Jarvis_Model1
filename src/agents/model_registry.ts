import type {QuotaInfo} from "./types.ts";
/**
 * Persistent Intelligent Model & Station Registry
 *
 * Manages discovery caching, SQLite persistence, quota/cooldown tracking,
 * and historical outcome metrics (overall + per task category) across all
 * coding-agent adapters.
 *
 * Refreshes discovery asynchronously so routing never blocks waiting for CLIs,
 * and never re-queries provider availability during an active task.
 */

import { randomUUID } from "node:crypto";
import type { AgentStationRecord, Database, ModelRegistryRecord } from "../database.ts";
import type { Logger } from "../logger.ts";
import type { RouterCandidateSummary } from "../router/cloud_intelligence.ts";
import {
  buildModelRegistryId,
  type AgentCapability,
  type AvailabilityState,
  type CodingAgentAdapter,
  type StationId,
} from "./types.ts";

export interface CategoryPerf {
  runs: number;
  successes: number;
  avgLatencyMs: number;
}

export interface RegisteredModelView {
  id: string;
  stationId: StationId;
  providerId: string;
  modelId: string;
  displayName: string;
  capabilities: AgentCapability[];
  authStatus: "authenticated" | "unauthenticated" | "unknown";
  availabilityStatus: AvailabilityState;
  costTier: "free" | "subscription" | "paid" | "unknown";
  remainingQuotaPct: number | null;
  quotaCheckedAt: number | null;
  quotaResetsAt: number | null;
  cooldownUntil: number | null;
  lastSuccessAt: number | null;
  avgLatencyMs: number | null;
  successRate: number | null;
  totalRuns: number;
  successRuns: number;
  categoryPerf: Record<string, CategoryPerf>;
  updatedAt: number;
}

export interface RegisteredStationView {
  id: StationId;
  displayName: string;
  automationMode: "automated" | "read_only" | "manual_only";
  installed: boolean;
  executablePath?: string;
  authStatus: "authenticated" | "unauthenticated" | "unknown";
  availabilityStatus: AvailabilityState;
  capabilities: AgentCapability[];
  quota: { known: boolean; remainingPct: number | null; note?: string; resetsAt?: string } | null;
  details?: string;
  lastCheckedAt: number;
  models: RegisteredModelView[];
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return (JSON.parse(raw) ?? fallback) as T;
  } catch {
    return fallback;
  }
}

export class ModelRegistry {
  private db: Database;
  private logger: Logger;
  private adapters = new Map<StationId, CodingAgentAdapter>();
  private activeTaskCounts = new Map<string, number>();
  private discoveryTtlMs: number;
  private refreshPromise?: Promise<void>;
  private lastRefreshAt = 0;
  private closed = false;

  constructor(db: Database, logger: Logger, opts?: { discoveryTtlMs?: number }) {
    this.db = db;
    this.logger = logger.forComponent("ModelRegistry");
    this.discoveryTtlMs = opts?.discoveryTtlMs ?? 60_000;
  }

  public close(): void {
    this.closed = true;
  }

  public registerAdapter(adapter: CodingAgentAdapter): void {
    this.adapters.set(adapter.stationId, adapter);
  }

  public getAdapter(stationId: StationId): CodingAgentAdapter | undefined {
    return this.adapters.get(stationId);
  }

  public listAdapters(): CodingAgentAdapter[] {
    return Array.from(this.adapters.values());
  }

  public getActiveTaskCount(stationId: string, modelId?: string): number {
    if (modelId) {
      return this.activeTaskCounts.get(`${stationId}:${modelId}`) || 0;
    }
    let total = 0;
    for (const [k, v] of this.activeTaskCounts.entries()) {
      if (k.startsWith(`${stationId}:`)) total += v;
    }
    return total;
  }

  public markTaskStarted(stationId: string, modelId: string): void {
    const key = `${stationId}:${modelId}`;
    this.activeTaskCounts.set(key, (this.activeTaskCounts.get(key) || 0) + 1);
  }

  public markTaskFinished(stationId: string, modelId: string): void {
    const key = `${stationId}:${modelId}`;
    const next = Math.max(0, (this.activeTaskCounts.get(key) || 0) - 1);
    if (next === 0) this.activeTaskCounts.delete(key);
    else this.activeTaskCounts.set(key, next);
  }

  /**
   * Non-blocking background refresh if cache TTL expired.
   */
  public triggerBackgroundRefresh(force: boolean = false): void {
    if (this.closed) return;
    if (!force && this.lastRefreshAt > 0 && Date.now() - this.lastRefreshAt < this.discoveryTtlMs) {
      return;
    }
    if (this.refreshPromise) return;
    this.refreshPromise = this.refreshAll().then(() => undefined).catch((err) => {
      if (this.closed || /database is not open/i.test(err?.message || "")) return;
      this.logger.warn(`Background discovery failed: ${err?.message || err}`);
    }).finally(() => {
      this.refreshPromise = undefined;
    });
  }

  public async refreshAll(signal?: AbortSignal): Promise<RegisteredStationView[]> {
    if (this.closed) return [];
    const now = Date.now();
    const tasks = this.listAdapters().map((adapter) => this.refreshStation(adapter, now, signal));
    await Promise.allSettled(tasks);
    this.lastRefreshAt = Date.now();
    return this.closed ? [] : this.getStations();
  }

  private async refreshStation(adapter: CodingAgentAdapter, now: number, signal?: AbortSignal): Promise<void> {
    if (this.closed) return;
    try {
      const install = await adapter.detectInstallation();
      if (this.closed) return;
      let auth: { status: "authenticated" | "unauthenticated" | "unknown"; details?: string } = { status: "unknown" };
      let quota: { known: boolean; remainingPct: number | null; note?: string; resetsAt?: string; checkedAt?: string } | null = null;
      let models = [] as Awaited<ReturnType<CodingAgentAdapter["discoverModels"]>>;

      if (install.installed && adapter.automationMode !== "manual_only") {
        [auth, quota, models] = await Promise.all([
          adapter.checkAuth().catch(() => ({ status: "unknown" as const, details: "Auth check failed" })),
          adapter.getQuota(signal).catch(() => ({ known: false, remainingPct: null, note: "Quota check failed" })),
          adapter.discoverModels(signal).catch(() => []),
        ]);
      } else if (install.installed && adapter.automationMode === "manual_only") {
        auth = { status: "unknown", details: "Manual-only desktop app" };
        quota = { known: false, remainingPct: null, note: "Not exposed by manual-only app" };
      }

      let availability: AvailabilityState = "unavailable";
      if (adapter.automationMode === "manual_only") {
        availability = install.installed ? "manual_only" : "unavailable";
      } else if (install.installed && auth.status === "authenticated" && models.length > 0) {
        availability = "available";
      } else if (install.installed && (auth.status === "unknown" || models.length > 0)) {
        availability = models.length > 0 ? "available" : "degraded";
      }

      if (this.closed) return;
      const stationRec: AgentStationRecord = {
        id: adapter.stationId,
        display_name: adapter.displayName,
        automation_mode: adapter.automationMode,
        installed: install.installed ? 1 : 0,
        executable_path: install.executablePath ?? null,
        auth_status: auth.status,
        availability_status: availability,
        capabilities_json: JSON.stringify(adapter.getCapabilities()),
        quota_json: quota ? JSON.stringify(quota) : null,
        details: install.details || auth.details || null,
        last_checked_at: now,
      };
      this.db.upsertAgentStation(stationRec);

      const seenIds = new Set<string>();
      for (const m of models) {
        const regId = buildModelRegistryId(adapter.stationId, m.providerId, m.modelId);
        seenIds.add(regId);
        const existing = this.db.getModelRegistry(regId);
        const modelQuota = m.quota ?? quota;
        const remainingPct =
          modelQuota && modelQuota.known && typeof modelQuota.remainingPct === "number" && Number.isFinite(modelQuota.remainingPct)
            ? modelQuota.remainingPct
            : null;

        const usageBlob: Record<string, any> = { ...modelQuota, priceObservedAt:now, priceSource:"catalog" };
        if (m.metadata && typeof m.metadata.contextWindow === "number") {
          usageBlob.contextWindow = m.metadata.contextWindow;
        }
        if (m.metadata && m.metadata.theosPerRequest !== undefined) {
          usageBlob.theosPerRequest = m.metadata.theosPerRequest;
        }

        this.db.upsertModelRegistry({
          id: regId,
          station_id: adapter.stationId,
          provider_id: m.providerId,
          model_id: m.modelId,
          display_name: m.displayName,
          capabilities_json: JSON.stringify(m.capabilities),
          auth_status: auth.status,
          availability_status: auth.status === "unauthenticated" ? "unavailable" : "available",
          cost_tier: m.costTier,
          usage_limits_json: Object.keys(usageBlob).length ? JSON.stringify(usageBlob) : existing?.usage_limits_json ?? null,
          remaining_quota_pct: remainingPct,
          quota_checked_at: modelQuota?.checkedAt ? Date.parse(modelQuota.checkedAt) || now : existing?.quota_checked_at ?? null,
          quota_resets_at: modelQuota?.resetsAt ? Date.parse(modelQuota.resetsAt) || null : existing?.quota_resets_at ?? null,
          cooldown_until: existing?.cooldown_until ?? null,
          last_success_at: existing?.last_success_at ?? null,
          avg_latency_ms: existing?.avg_latency_ms ?? null,
          total_runs: existing?.total_runs ?? 0,
          success_runs: existing?.success_runs ?? 0,
          category_perf_json: existing?.category_perf_json ?? "{}",
          updated_at: now,
        });
      }

      // Mark previously registered models from this station unavailable if no longer discovered
      for (const prev of this.db.listModelRegistry(adapter.stationId)) {
        if (!seenIds.has(prev.id)) {
          this.db.upsertModelRegistry({
            ...prev,
            availability_status: adapter.automationMode === "manual_only" ? "manual_only" : "unavailable",
            auth_status: auth.status,
            updated_at: now,
          });
        }
      }
    } catch (err: any) {
      if (this.closed || /database is not open/i.test(err?.message || "")) return;
      this.logger.warn(`Failed refreshing station ${adapter.stationId}: ${err?.message || err}`);
    }
  }

  public recordOutcome(params: {
    stationId: StationId;
    providerId: string;
    modelId: string;
    taskCategory: string;
    success: boolean;
    latencyMs: number;
    error?: string;
    cooldownMs?: number;
  }): void {
    const regId = buildModelRegistryId(params.stationId, params.providerId, params.modelId);
    const now = Date.now();
    const existing = this.db.getModelRegistry(regId);

    this.db.recordModelOutcome({
      id: `mo_${randomUUID().slice(0, 12)}`,
      model_registry_id: regId,
      station_id: params.stationId,
      task_category: params.taskCategory,
      success: params.success ? 1 : 0,
      latency_ms: params.latencyMs,
      error: params.error ?? null,
      created_at: now,
    });

    const totalRuns = (existing?.total_runs ?? 0) + 1;
    const successRuns = (existing?.success_runs ?? 0) + (params.success ? 1 : 0);
    const prevAvg = existing?.avg_latency_ms ?? params.latencyMs;
    const avgLatency = existing?.total_runs ? (prevAvg * existing.total_runs + params.latencyMs) / totalRuns : params.latencyMs;

    const categoryPerf = parseJson<Record<string, CategoryPerf>>(existing?.category_perf_json, {});
    const cat = categoryPerf[params.taskCategory] || { runs: 0, successes: 0, avgLatencyMs: 0 };
    const nextCatRuns = cat.runs + 1;
    categoryPerf[params.taskCategory] = {
      runs: nextCatRuns,
      successes: cat.successes + (params.success ? 1 : 0),
      avgLatencyMs: cat.runs ? (cat.avgLatencyMs * cat.runs + params.latencyMs) / nextCatRuns : params.latencyMs,
    };

    const nextCooldown =
      params.cooldownMs && params.cooldownMs > 0 ? Math.max(existing?.cooldown_until ?? 0, now + params.cooldownMs) : existing?.cooldown_until ?? null;

    this.db.upsertModelRegistry({
      id: regId,
      station_id: params.stationId,
      provider_id: params.providerId,
      model_id: params.modelId,
      display_name: existing?.display_name ?? params.modelId,
      capabilities_json: existing?.capabilities_json ?? JSON.stringify(this.getAdapter(params.stationId)?.getCapabilities() || []),
      auth_status: existing?.auth_status ?? "unknown",
      availability_status: existing?.availability_status ?? "available",
      cost_tier: existing?.cost_tier ?? "unknown",
      usage_limits_json: existing?.usage_limits_json ?? null,
      remaining_quota_pct: existing?.remaining_quota_pct ?? null,
      quota_checked_at: existing?.quota_checked_at ?? null,
      quota_resets_at: existing?.quota_resets_at ?? null,
      cooldown_until: nextCooldown,
      last_success_at: params.success ? now : existing?.last_success_at ?? null,
      avg_latency_ms: avgLatency,
      total_runs: totalRuns,
      success_runs: successRuns,
      category_perf_json: JSON.stringify(categoryPerf),
      updated_at: existing?.updated_at??now,
    });
  }

  public setCooldown(stationId: StationId, providerId: string, modelId: string, durationMs: number): void {
    const regId = buildModelRegistryId(stationId, providerId, modelId);
    const existing = this.db.getModelRegistry(regId);
    if (!existing) return;
    this.db.upsertModelRegistry({
      ...existing,
      cooldown_until: Math.max(existing.cooldown_until??0, Date.now()+durationMs),
    });
  }

  public upsertManualModelEntry(rec: ModelRegistryRecord): void {
    this.db.upsertModelRegistry(rec);
  }

  private mapModel(r: ModelRegistryRecord): RegisteredModelView {
    return {
      id: r.id,
      stationId: r.station_id as StationId,
      providerId: r.provider_id,
      modelId: r.model_id,
      displayName: r.display_name,
      capabilities: parseJson<AgentCapability[]>(r.capabilities_json, []),
      authStatus: r.auth_status,
      availabilityStatus: r.availability_status,
      costTier: ["codex", "antigravity"].includes(r.station_id) && r.cost_tier === "free" ? "subscription" : r.cost_tier,
      remainingQuotaPct: typeof r.remaining_quota_pct === "number" ? r.remaining_quota_pct : null,
      quotaCheckedAt: r.quota_checked_at ?? null,
      quotaResetsAt: r.quota_resets_at ?? null,
      cooldownUntil: r.cooldown_until ?? null,
      lastSuccessAt: r.last_success_at ?? null,
      avgLatencyMs: r.avg_latency_ms ?? null,
      successRate: r.total_runs > 0 ? r.success_runs / r.total_runs : null,
      totalRuns: r.total_runs,
      successRuns: r.success_runs,
      categoryPerf: parseJson<Record<string, CategoryPerf>>(r.category_perf_json, {}),
      updatedAt: r.updated_at,
    };
  }

  public getModels(stationId?: StationId): RegisteredModelView[] {
    return this.db.listModelRegistry(stationId).map((r) => this.mapModel(r));
  }

  public getStations(): RegisteredStationView[] {
    const stationRows = this.db.listAgentStations();
    const modelRows = this.getModels();
    const modelsByStation = new Map<string, RegisteredModelView[]>();
    for (const m of modelRows) {
      const list = modelsByStation.get(m.stationId) || [];
      list.push(m);
      modelsByStation.set(m.stationId, list);
    }

    const result: RegisteredStationView[] = stationRows.map((s) => ({
      id: s.id as StationId,
      displayName: s.display_name,
      automationMode: s.automation_mode,
      installed: Boolean(s.installed),
      executablePath: s.executable_path ?? undefined,
      authStatus: s.auth_status,
      availabilityStatus: s.availability_status,
      capabilities: parseJson<AgentCapability[]>(s.capabilities_json, []),
      quota: parseJson(s.quota_json, null),
      details: s.details ?? undefined,
      lastCheckedAt: s.last_checked_at,
      models: modelsByStation.get(s.id) || [],
    }));

    // Ensure every registered adapter appears even before first discovery completes
    for (const adapter of this.listAdapters()) {
      if (!result.some((r) => r.id === adapter.stationId)) {
        result.push({
          id: adapter.stationId,
          displayName: adapter.displayName,
          automationMode: adapter.automationMode,
          installed: false,
          authStatus: "unknown",
          availabilityStatus: adapter.automationMode === "manual_only" ? "manual_only" : "unavailable",
          capabilities: adapter.getCapabilities(),
          quota: { known: false, remainingPct: null, note: "Pending discovery" },
          lastCheckedAt: 0,
          models: [],
        });
      }
    }

    return result.sort((a, b) => a.displayName.localeCompare(b.displayName));
  }

  public buildEligibleCandidates(opts: {
    requiredCapabilities?: AgentCapability[];
    freeOnly?: boolean;
    allowSubscription?: boolean;
    strictFreeDeepAI?: boolean;
    allowedStations?: string[];
    reserveQuotaPct?: number;
    readOnly?: boolean;
  }): RegisteredModelView[] {
    const now = Date.now();
    const reserve = opts.reserveQuotaPct ?? 20;
    const reqCaps = opts.requiredCapabilities || [];
    const allowedSet =
      opts.allowedStations && opts.allowedStations.length > 0 ? new Set(opts.allowedStations) : null;

    return this.getModels().filter((m) => {
      const adapter = this.getAdapter(m.stationId);
      if (!adapter || adapter.automationMode === "manual_only") return false;
      if (allowedSet && !allowedSet.has(m.stationId)) return false;
      if (m.availabilityStatus !== "available") return false;
      const record=this.db.getModelRegistry(m.id);
      const metadata=parseJson<QuotaInfo & {priceObservedAt?:number}>(record?.usage_limits_json??null,{known:false,remainingPct:null});
      const priceAt=metadata.priceObservedAt??record?.updated_at;
      if(!priceAt||priceAt>now||now-priceAt>this.discoveryTtlMs)return false;
      if(metadata.windows?.some(w=>!Number.isFinite(w.remainingPct)||w.remainingPct<=Math.max(20,reserve)||
        (w.resetsAt!==undefined && !(Date.parse(w.resetsAt)>now))))return false;
      if (m.authStatus !== "authenticated") return false;
      if (m.cooldownUntil && m.cooldownUntil > now) return false;
      // Stale legacy rows must not turn included subscriptions into free models.
      const subscriptionAllowed =
        opts.allowSubscription === true &&
        m.costTier === "subscription" &&
        ["codex", "antigravity"].includes(m.stationId);
      if (m.costTier !== "free" && !subscriptionAllowed) return false;
      if (["codex", "antigravity"].includes(m.stationId) && !subscriptionAllowed) return false;
      if (m.remainingQuotaPct !== null && (
        !m.quotaCheckedAt || m.quotaCheckedAt > now || now - m.quotaCheckedAt >= 120000 ||
        (m.quotaResetsAt != null && m.quotaResetsAt <= now) ||
        m.remainingQuotaPct <= Math.max(reserve,20)
      )) return false;

      // Check required capabilities
      if (reqCaps.length > 0 && !reqCaps.every((cap) => m.capabilities.includes(cap))) {
        return false;
      }
      if (!opts.readOnly && m.capabilities.length > 0 && m.capabilities.includes("read_only") && !m.capabilities.includes("code_edit")) {
        return false;
      }
      return true;
    });
  }

  public toRouterSummaries(models: RegisteredModelView[]): RouterCandidateSummary[] {
    return models.map((m) => {
      const usageMeta = this.db.getModelRegistry(m.id)?.usage_limits_json;
      const parsedMeta = parseJson<Record<string, any>>(usageMeta, {});
      const tierMatch = `${m.modelId} ${m.displayName}`.match(/\b(xhigh|high|medium|low|mini|flash|nano|lite)\b/i);
      return {
        stationId: m.stationId,
        modelId: m.modelId,
        providerId: m.providerId,
        capabilities: m.capabilities,
        costTier: m.costTier,
        remainingQuotaPct: m.remainingQuotaPct,
        successRate: m.successRate,
        avgLatencyMs: m.avgLatencyMs,
        activeTasks: this.getActiveTaskCount(m.stationId, m.modelId),
        contextWindow: typeof parsedMeta.contextWindow === "number" ? parsedMeta.contextWindow : undefined,
        reasoningTier: tierMatch ? tierMatch[1].toLowerCase() : undefined,
      };
    });
  }
}
