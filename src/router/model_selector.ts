/**
 * Intelligent Model & Station Selector
 *
 * Combines deterministic filtering and configurable weighted scoring with
 * cloud-intelligence routing (Groq GPT-OSS 120B default) when a request is
 * ambiguous, complex, or may require multi-agent orchestration.
 *
 * Default weights (configurable):
 *   - Historical success rate: 35%
 *   - Task suitability: 25%
 *   - Remaining quota: 20%
 *   - Execution latency: 15%
 *   - Cost: 5%
 *
 * Excludes unavailable, unauthenticated, manual-only, cooldown-active,
 * quota-depleted, paid (when freeOnly), and capability-missing models before scoring.
 * Never fabricates unknown quota percentages or hardcodes station stereotypes.
 */

import type { OrchestrationConfig, ScoringWeightsConfig } from "../config.ts";
import type { ModelRegistry, RegisteredModelView } from "../agents/model_registry.ts";
import type { AgentCapability, StationId } from "../agents/types.ts";
import type {
  AgentExecutionMode,
  CloudIntelligenceRouter,
  IntelligentRoutingOutput,
  TaskCategory,
  TaskComplexity,
} from "./cloud_intelligence.ts";

export interface SelectionRequest {
  userRequest: string;
  taskCategory?: TaskCategory;
  requiredCapabilities?: AgentCapability[];
  readOnly?: boolean;
  explicitStation?: StationId;
  projectName?: string;
  technologies?: string[];
  activeWorkload?: number;
  forceDeterministic?: boolean;
}

export interface ScoredCandidate {
  model: RegisteredModelView;
  totalScore: number;
  breakdown: {
    successRate: number;
    taskSuitability: number;
    remainingQuota: number;
    latency: number;
    cost: number;
  };
}

export interface ModelSelectionResult {
  ok: boolean;
  selected?: RegisteredModelView;
  executionMode: AgentExecutionMode;
  taskCategory: TaskCategory;
  complexity: TaskComplexity;
  requiredCapabilities: AgentCapability[];
  reason: string;
  source: "manual" | "explicit" | "deterministic" | "cloud_router" | "cloud_cache";
  alternatives: Array<{ stationId: string; modelId: string; reason: string }>;
  recommendDecomposition: boolean;
  requiresPlanning: boolean;
  requiresApproval: boolean;
  routerLatencyMs?: number;
  error?: string;
}

export function inferTaskProfile(
  userRequest: string,
  opts?: { readOnly?: boolean; taskCategory?: TaskCategory; requiredCapabilities?: AgentCapability[] }
): {
  taskCategory: TaskCategory;
  complexity: TaskComplexity;
  requiredCapabilities: AgentCapability[];
  ambiguous: boolean;
  suggestOrchestration: boolean;
} {
  const lower = userRequest.toLowerCase();
  const caps = new Set<AgentCapability>(opts?.requiredCapabilities || []);
  let taskCategory: TaskCategory = opts?.taskCategory || "code_edit";
  let complexity: TaskComplexity = "simple";
  let suggestOrchestration = false;

  if (opts?.readOnly) {
    caps.add("read_only");
  }

  if (!opts?.taskCategory) {
    if (/\b(review|audit|inspect|evaluate|assess)\b/.test(lower) && opts?.readOnly) {
      taskCategory = "code_review";
      caps.add("code_review");
    } else if (/\b(plan|architect|system design|roadmap|breakdown)\b/.test(lower)) {
      taskCategory = /\b(architect|system design)\b/.test(lower) ? "architecture" : "planning";
      caps.add("planning");
    } else if (/\b(debug|bug|crash|error|stack trace|failing tests?|fix the failure)\b/.test(lower)) {
      taskCategory = "debugging";
      caps.add("debugging");
    } else if (/\b(refactor|restructure|clean up|decouple|migrate)\b/.test(lower)) {
      taskCategory = "refactoring";
      caps.add("refactoring");
    } else if (/\b(unit test|integration test|test suite|write tests|add tests)\b/.test(lower)) {
      taskCategory = "testing";
      caps.add("testing");
    } else if (/\b(ui|css|html|component|frontend|layout|responsive|modal|page)\b/.test(lower)) {
      taskCategory = "frontend";
      caps.add("frontend");
    } else if (/\b(api|endpoint|server|database|sql|schema|backend|auth)\b/.test(lower)) {
      taskCategory = "backend";
      caps.add("backend");
    } else if (/\b(doc|readme|documentation|comment)\b/.test(lower)) {
      taskCategory = "documentation";
    }
  }

  if (!opts?.readOnly && taskCategory !== "code_review" && taskCategory !== "planning" && taskCategory !== "architecture") {
    caps.add("code_edit");
  }

  // Detect complex / multi-module project requests warranting orchestrated execution
  const multiSignals = [
    /\b(multi[- ]agent|parallel|orchestrat\w*|decompose)\b/,
    /\b(across (?:the )?(?:entire )?(?:repo|repository|codebase|project))\b/,
    /\b(end[- ]to[- ]end|full[- ]stack|multiple modules|multiple files|frontend and backend)\b/,
    /\b(upgrade|overhaul|rebuild|migrate)\b.*\b(and|plus|,)\b.*\b(and|tests?|ui|api|database|schema)\b/,
    /\bimplement\b.*\b(and|plus)\b.*\b(tests?|ui|api|auth|database|migration)\b/,
  ];
  const signalCount = multiSignals.filter((re) => re.test(lower)).length;

  if (signalCount >= 2 || (userRequest.length > 260 && signalCount >= 1)) {
    complexity = "project";
    suggestOrchestration = true;
    taskCategory = "multi_agent_project";
  } else if (signalCount === 1 || /\b(refactor|migrate|architect|multi[- ]file|debug)\b/.test(lower)) {
    complexity = "complex";
  } else if (/\b(implement|create|build|add|update|fix)\b/.test(lower) && userRequest.length > 80) {
    complexity = "moderate";
  }

  const ambiguous =
    complexity === "complex" ||
    complexity === "project" ||
    /\b(and|also|then)\b.*\b(and|also|then)\b/.test(lower);

  return {
    taskCategory,
    complexity,
    requiredCapabilities: Array.from(caps),
    ambiguous,
    suggestOrchestration,
  };
}

export function scoreModelCandidate(
  model: RegisteredModelView,
  opts: {
    taskCategory: TaskCategory;
    requiredCapabilities: AgentCapability[];
    weights: ScoringWeightsConfig;
    stationPreferences: Record<string, number>;
    latencyRange: { min: number; max: number };
  }
): ScoredCandidate {
  const { taskCategory, requiredCapabilities, weights, stationPreferences, latencyRange } = opts;

  // 1. Historical success rate (use category-specific stats when available with smoothing)
  const cat = model.categoryPerf[taskCategory];
  const totalSuccess = cat && cat.runs >= 2 ? (cat.successes + 1) / (cat.runs + 2) : model.totalRuns > 0 ? (model.successRuns + 1) / (model.totalRuns + 2) : 0.6;

  // 2. Task suitability: capability match ratio + user-configurable station preference (no hardcoded stereotypes)
  const matchedCaps = requiredCapabilities.length
    ? requiredCapabilities.filter((c) => model.capabilities.includes(c)).length / requiredCapabilities.length
    : 0.7;
  const prefRaw = stationPreferences[model.stationId];
  const prefBoost = typeof prefRaw === "number" && Number.isFinite(prefRaw) ? Math.max(0, Math.min(1, prefRaw)) : 0.5;
  const taskSuitability = matchedCaps * 0.75 + prefBoost * 0.25;

  // 3. Remaining quota: known percentage normalized 0..1; unknown stays neutral 0.5 (never fabricated)
  const remainingQuota = model.remainingQuotaPct !== null ? Math.max(0, Math.min(1, model.remainingQuotaPct / 100)) : 0.5;

  // 4. Latency: lower is better relative to eligible pool; unknown stays neutral 0.5
  let latency = 0.5;
  if (model.avgLatencyMs !== null && Number.isFinite(model.avgLatencyMs)) {
    const span = Math.max(1, latencyRange.max - latencyRange.min);
    latency = latencyRange.max === latencyRange.min ? 0.7 : 1 - (model.avgLatencyMs - latencyRange.min) / span;
    latency = Math.max(0, Math.min(1, latency));
  }

  // 5. Cost: free > unknown > paid
  const cost = model.costTier === "free" ? 1 : model.costTier === "unknown" ? 0.5 : 0;

  const weightSum =
    weights.successRate + weights.taskSuitability + weights.remainingQuota + weights.latency + weights.cost || 1;

  const totalScore =
    (totalSuccess * weights.successRate +
      taskSuitability * weights.taskSuitability +
      remainingQuota * weights.remainingQuota +
      latency * weights.latency +
      cost * weights.cost) /
    weightSum;

  return {
    model,
    totalScore,
    breakdown: {
      successRate: Number(totalSuccess.toFixed(3)),
      taskSuitability: Number(taskSuitability.toFixed(3)),
      remainingQuota: Number(remainingQuota.toFixed(3)),
      latency: Number(latency.toFixed(3)),
      cost: Number(cost.toFixed(3)),
    },
  };
}

export class IntelligentModelSelector {
  private registry: ModelRegistry;
  private cloudRouter: CloudIntelligenceRouter;
  private weights: ScoringWeightsConfig;
  private freeOnly: boolean;
  private reserveQuotaPct: number;
  private orchestrationConfig: OrchestrationConfig;

  constructor(params: {
    registry: ModelRegistry;
    cloudRouter: CloudIntelligenceRouter;
    weights: ScoringWeightsConfig;
    freeOnly: boolean;
    reserveQuotaPct: number;
    orchestrationConfig: OrchestrationConfig;
  }) {
    this.registry = params.registry;
    this.cloudRouter = params.cloudRouter;
    this.weights = params.weights;
    this.freeOnly = params.freeOnly;
    this.reserveQuotaPct = params.reserveQuotaPct;
    this.orchestrationConfig = params.orchestrationConfig;
  }

  public updateSettings(params: {
    weights?: ScoringWeightsConfig;
    freeOnly?: boolean;
    reserveQuotaPct?: number;
    orchestrationConfig?: OrchestrationConfig;
  }): void {
    if (params.weights) this.weights = params.weights;
    if (params.freeOnly !== undefined) this.freeOnly = params.freeOnly;
    if (params.reserveQuotaPct !== undefined) this.reserveQuotaPct = params.reserveQuotaPct;
    if (params.orchestrationConfig) this.orchestrationConfig = params.orchestrationConfig;
  }

  public rankCandidates(
    candidates: RegisteredModelView[],
    taskCategory: TaskCategory,
    requiredCapabilities: AgentCapability[]
  ): ScoredCandidate[] {
    const knownLatencies = candidates.map((c) => c.avgLatencyMs).filter((v): v is number => v !== null && Number.isFinite(v));
    const latencyRange = knownLatencies.length
      ? { min: Math.min(...knownLatencies), max: Math.max(...knownLatencies) }
      : { min: 0, max: 1 };

    return candidates
      .map((model) =>
        scoreModelCandidate(model, {
          taskCategory,
          requiredCapabilities,
          weights: this.weights,
          stationPreferences: this.orchestrationConfig.stationPreferences || {},
          latencyRange,
        })
      )
      .sort((a, b) => b.totalScore - a.totalScore);
  }

  public async select(req: SelectionRequest, signal?: AbortSignal): Promise<ModelSelectionResult> {
    const profile = inferTaskProfile(req.userRequest, {
      readOnly: req.readOnly,
      taskCategory: req.taskCategory,
      requiredCapabilities: req.requiredCapabilities,
    });

    // 1. Honor manual override if configured and eligible
    if (!req.explicitStation && this.orchestrationConfig.mode === "manual" && this.orchestrationConfig.manualSelection) {
      const { stationId, modelId } = this.orchestrationConfig.manualSelection;
      const eligibleAll = this.registry.buildEligibleCandidates({
        requiredCapabilities: profile.requiredCapabilities,
        freeOnly: this.freeOnly,
        allowSubscription: this.orchestrationConfig.allowSubscriptionStations === true,
        strictFreeDeepAI: this.orchestrationConfig.strictFreeDeepAI,
        allowedStations: this.orchestrationConfig.allowedStations,
        reserveQuotaPct: this.reserveQuotaPct,
        readOnly: req.readOnly,
      });
      const match = eligibleAll.find((m) => m.stationId === stationId && m.modelId === modelId);
      if (match) {
        return {
          ok: true,
          selected: match,
          executionMode:
            profile.suggestOrchestration && this.orchestrationConfig.automatic
              ? "orchestrated"
              : req.readOnly
                ? "review"
                : "single_agent",
          taskCategory: profile.taskCategory,
          complexity: profile.complexity,
          requiredCapabilities: profile.requiredCapabilities,
          reason: `Manual override selected ${match.stationId}/${match.modelId}`,
          source: "manual",
          alternatives: [],
          recommendDecomposition: profile.suggestOrchestration,
          requiresPlanning: profile.suggestOrchestration || profile.taskCategory === "planning",
          requiresApproval: profile.suggestOrchestration,
        };
      }
      return {
        ok: false,
        executionMode: req.readOnly ? "review" : "single_agent",
        taskCategory: profile.taskCategory,
        complexity: profile.complexity,
        requiredCapabilities: profile.requiredCapabilities,
        reason: `Manual override ${stationId}/${modelId} is currently unavailable or blocked by policy.`,
        source: "manual",
        alternatives: [],
        recommendDecomposition: false,
        requiresPlanning: false,
        requiresApproval: false,
        error: `Manual override ${stationId}/${modelId} is unavailable.`,
      };
    }

    // 2. Build eligible candidate list (excludes unavailable, unauth, cooldown, depleted, paid if freeOnly, missing caps)
    let eligible = this.registry.buildEligibleCandidates({
      requiredCapabilities: profile.requiredCapabilities,
      freeOnly: this.freeOnly,
      allowSubscription: this.orchestrationConfig.allowSubscriptionStations === true,
      strictFreeDeepAI: this.orchestrationConfig.strictFreeDeepAI,
      allowedStations: req.explicitStation ? undefined : this.orchestrationConfig.allowedStations,
      reserveQuotaPct: this.reserveQuotaPct,
      readOnly: req.readOnly,
    });

    // Explicit stations still need every requested capability.
    if (req.explicitStation) {
      eligible = eligible.filter((m) => m.stationId === req.explicitStation);
    }

    if (eligible.length === 0) {
      return {
        ok: false,
        executionMode: req.readOnly ? "review" : "single_agent",
        taskCategory: profile.taskCategory,
        complexity: profile.complexity,
        requiredCapabilities: profile.requiredCapabilities,
        reason: "No eligible authenticated coding-agent models are currently available.",
        source: "deterministic",
        alternatives: [],
        recommendDecomposition: false,
        requiresPlanning: false,
        requiresApproval: false,
        error: "No eligible models available.",
      };
    }

    const ranked = this.rankCandidates(eligible, profile.taskCategory, profile.requiredCapabilities);

    // 3. Explicit station request or single candidate or forceDeterministic -> deterministic choice without LLM call
    if (req.explicitStation || eligible.length === 1 || req.forceDeterministic || !profile.ambiguous) {
      const best = ranked[0];
      const execMode: AgentExecutionMode =
        profile.suggestOrchestration && this.orchestrationConfig.automatic && !req.readOnly
          ? "orchestrated"
          : req.readOnly
            ? "review"
            : "single_agent";
      return {
        ok: true,
        selected: best.model,
        executionMode: execMode,
        taskCategory: profile.taskCategory,
        complexity: profile.complexity,
        requiredCapabilities: profile.requiredCapabilities,
        reason: req.explicitStation
          ? `Explicitly assigned to ${best.model.stationId}/${best.model.modelId}`
          : `Deterministic score ${(best.totalScore * 100).toFixed(0)}/100 for ${profile.taskCategory}`,
        source: req.explicitStation ? "explicit" : "deterministic",
        alternatives: ranked.slice(1, 4).map((r) => ({
          stationId: r.model.stationId,
          modelId: r.model.modelId,
          reason: `Score ${(r.totalScore * 100).toFixed(0)}/100`,
        })),
        recommendDecomposition: profile.suggestOrchestration,
        requiresPlanning: profile.suggestOrchestration || profile.taskCategory === "planning" || profile.taskCategory === "architecture",
        requiresApproval: profile.suggestOrchestration,
      };
    }

    // 4. Ambiguous / complex / multi-module task -> invoke Cloud Intelligence Router (bounded deadline, free-only)
    if (this.cloudRouter.hasEligibleProvider()) {
      const summaries = this.registry.toRouterSummaries(ranked.slice(0, 20).map((r) => r.model));
      const cloudRes = await this.cloudRouter.route(
        {
          userRequest: req.userRequest,
          projectName: req.projectName,
          technologies: req.technologies,
          candidates: summaries,
          activeWorkload: req.activeWorkload ?? 0,
        },
        signal
      );

      if (cloudRes.ok && cloudRes.decision) {
        const d: IntelligentRoutingOutput = cloudRes.decision;
        const chosen = eligible.find((m) => m.stationId === d.selectedStationId && m.modelId === d.selectedModelId);
        if (chosen) {
          const execMode: AgentExecutionMode =
            d.executionMode === "orchestrated" && (!this.orchestrationConfig.automatic || req.readOnly)
              ? req.readOnly
                ? "review"
                : "single_agent"
              : d.executionMode;
          return {
            ok: true,
            selected: chosen,
            executionMode: execMode,
            taskCategory: d.taskCategory,
            complexity: d.complexity,
            requiredCapabilities: d.requiredCapabilities as AgentCapability[],
            reason: d.reason,
            source: cloudRes.source === "cache" ? "cloud_cache" : "cloud_router",
            alternatives: d.alternatives,
            recommendDecomposition: d.recommendDecomposition,
            requiresPlanning: d.requiresPlanning,
            requiresApproval: d.requiresApproval,
            routerLatencyMs: cloudRes.latencyMs,
          };
        }
      }
    }

    // 5. Safe deterministic fallback if cloud router unavailable, unconfigured, rate-limited, or timed out
    const best = ranked[0];
    return {
      ok: true,
      selected: best.model,
      executionMode:
        profile.suggestOrchestration && this.orchestrationConfig.automatic && !req.readOnly
          ? "orchestrated"
          : req.readOnly
            ? "review"
            : "single_agent",
      taskCategory: profile.taskCategory,
      complexity: profile.complexity,
      requiredCapabilities: profile.requiredCapabilities,
      reason: `Fallback deterministic selection (${(best.totalScore * 100).toFixed(0)}/100) — cloud router unavailable or timed out.`,
      source: "deterministic",
      alternatives: ranked.slice(1, 4).map((r) => ({
        stationId: r.model.stationId,
        modelId: r.model.modelId,
        reason: `Score ${(r.totalScore * 100).toFixed(0)}/100`,
      })),
      recommendDecomposition: profile.suggestOrchestration,
      requiresPlanning: profile.suggestOrchestration || profile.taskCategory === "planning",
      requiresApproval: profile.suggestOrchestration,
    };
  }
}
