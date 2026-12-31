import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { ReasoningEffort, ReasoningFormat } from "./models/provider.ts";

export interface OpenCodeModelProfile {
  providerID: string;
  modelID: string;
  variant?: string;
  agentID?: string;
  temperature?: number;
  weight?: number;
}

export interface JarvisModelsConfig {
  fast: OpenCodeModelProfile;
  agent: OpenCodeModelProfile;
  agentWeight?: number;
  creativityWeight?: number;
}

export interface FallbackProviderConfig {
  enabled: boolean;
  provider?: "openai-compatible" | "mock" | string;
  model?: string;
  baseURL?: string;
  apiKeyEnv?: string;
  apiKey?: string;
  headers?: Record<string, string>;
}

export interface CloudModelEndpointConfig {
  provider: string;
  baseURL: string;
  model: string;
  apiKeyEnv: string;
  reasoningEffort?: ReasoningEffort;
  reasoningFormat?: ReasoningFormat;
  freeTier?: boolean;
  quotaPool?: string;
  contextWindow?: number;
}

export interface ScoringWeightsConfig {
  successRate: number;
  taskSuitability: number;
  remainingQuota: number;
  latency: number;
  cost: number;
}

export interface CloudRouterConfig {
  enabled: boolean;
  primary: CloudModelEndpointConfig;
  fallbacks: CloudModelEndpointConfig[];
  deadlineMs: number;
  freeOnly: boolean;
  cacheTtlMs: number;
  weights: ScoringWeightsConfig;
}

export interface CloudChatConfig {
  enabled: boolean;
  primary: CloudModelEndpointConfig;
  fallbacks: CloudModelEndpointConfig[];
  freeOnly: boolean;
}

export interface OrchestrationConfig {
  enabled: boolean;
  automatic: boolean;
  /** Explicit owner opt-in to run installed coding CLIs on the host (Git worktrees, not OS containers). */
  allowHostAgents?: boolean;
  /** Explicit owner opt-in to include authenticated subscription CLIs (Codex / Antigravity) with 20% reserve. */
  allowSubscriptionStations?: boolean;
  mode: "auto" | "manual";
  manualSelection?: { stationId: string; modelId: string };
  maxConcurrentWorkers: number;
  requireApprovalForMainMerge: boolean;
  stationPreferences: Record<string, number>;
  /** Detach coding/orchestration requests so chat stays responsive while work runs in background. */
  backgroundCoding: boolean;
  /** Suppress intermediate worker updates and notify only on full completion or hard stop. */
  quietUntilComplete: boolean;
  /** Automated CLI station IDs Groq is permitted to assign tasks to. Empty array = all automated stations. */
  allowedStations: string[];
  /** Strictly allow only DeepAI models with explicit theosPerRequest === 0 when freeOnly is enabled. */
  strictFreeDeepAI: boolean;
  /** Preferred execution transport for DeepAI Code ("cli" via `deepai chat -p` or legacy "rpc"). */
  deepaiTransport: "cli" | "rpc";
  /** Generous timeout (ms) for Groq project planning & completion verification (big projects favor thoroughness). */
  supervisorTimeoutMs: number;
  /** Reasoning effort for Groq project planning & verification (quick chat remains low). */
  supervisorReasoningEffort: ReasoningEffort;
  /** Maximum automated continuation/resume turns per task before stopping and alerting user. */
  maxContinuationTurnsPerTask: number;
  /** Maximum total verification/follow-up rounds across the whole orchestration. */
  maxGlobalRounds: number;
  /** Stop if identical diff/validation hash repeats this many times in a row (anti-loop guard). */
  maxNoProgressRepeats: number;
}

export interface AgentsConfig {
  discoveryTtlMs: number;
  reserveQuotaPct: number;
  capabilityProfiles: Record<string, string[]>;
}

export interface JarvisConfig {
  modelGateway?: "opencode" | "deepai-code";
  deepai?: { workspaceRoot?: string; selection?: { instanceId: string; model: string }; adaptiveCoding?: boolean };
  version: string;
  port: number;
  host: string;
  dataDir: string;
  databasePath: string;
  opencode: {
    serviceFile: string;
    cliPath?: string;
    spawnIfDown: boolean;
    connectTimeoutMs: number;
    disableGlobalDiscovery?: boolean;
    legacyProtocolMode?: boolean;
  };
  models: JarvisModelsConfig;
  router: CloudRouterConfig;
  cloudChat: CloudChatConfig;
  orchestration: OrchestrationConfig;
  agents: AgentsConfig;
  fallbackProvider?: FallbackProviderConfig;
  fastModel?: any; // Retained for backward-compatibility with older tests
  agentModel?: {
    provider: "opencode";
    defaultModel?: string;
  };
  logging: {
    level: "debug" | "info" | "warn" | "error";
    format: "pretty" | "json";
  };
  personality: {
    name: string;
    userTitle: string;
    conciseByDefault: boolean;
  };
  artifacts?: {
    storageDir?: string;
  };
  proactivePulse?: {
    enabled: boolean;
    intervalMs?: number;
  };
}

export const DEFAULT_SCORING_WEIGHTS: ScoringWeightsConfig = {
  successRate: 0.35,
  taskSuitability: 0.25,
  remainingQuota: 0.20,
  latency: 0.15,
  cost: 0.05,
};

export function getDefaultCloudEndpoints(): {
  primary: CloudModelEndpointConfig;
  fallbacks: CloudModelEndpointConfig[];
} {
  return {
    primary: {
      provider: "groq",
      baseURL: "https://api.groq.com/openai/v1",
      model: "openai/gpt-oss-120b",
      apiKeyEnv: "GROQ_API_KEY",
      reasoningEffort: "low",
      freeTier: true,
    },
    fallbacks: [
      {
        provider: "groq",
        baseURL: "https://api.groq.com/openai/v1",
        model: "qwen/qwen3.8-27b",
        apiKeyEnv: "GROQ_API_KEY",
        reasoningEffort: "low",
        freeTier: true,
      },
      {
        provider: "groq",
        baseURL: "https://api.groq.com/openai/v1",
        model: "openai/gpt-oss-20b",
        apiKeyEnv: "GROQ_API_KEY",
        reasoningEffort: "low",
        freeTier: true,
      },
      {
        provider: "nvidia",
        baseURL: "https://integrate.api.nvidia.com/v1",
        model: "nvidia/nemotron-3.5-lightning-30b-a3b",
        apiKeyEnv: "NVIDIA_API_KEY",
        freeTier: true,
      },
    ],
  };
}

export function parseSemver(v: string): [number, number, number] {
  const cleaned = v.replace(/^[v^~]/, "").trim();
  const parts = cleaned.split(".").map((p) => parseInt(p, 10) || 0);
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

export function compareSemver(a: string, b: string): number {
  const [a1, a2, a3] = parseSemver(a);
  const [b1, b2, b3] = parseSemver(b);
  if (a1 !== b1) return a1 - b1;
  if (a2 !== b2) return a2 - b2;
  return a3 - b3;
}

export function findOpenCodeCli(home: string = os.homedir()): string | undefined {
  if (process.env.OPENCODE_CLI_PATH && fs.existsSync(process.env.OPENCODE_CLI_PATH)) {
    return process.env.OPENCODE_CLI_PATH;
  }
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  const cliBase = path.join(appData, "ai.opencode.desktop", "cli");
  if (fs.existsSync(cliBase)) {
    try {
      const dirs = fs.readdirSync(cliBase).filter((d) => {
        try {
          return fs.statSync(path.join(cliBase, d)).isDirectory();
        } catch {
          return false;
        }
      });
      dirs.sort(compareSemver);
      if (dirs.length > 0) {
        const highest = dirs[dirs.length - 1];
        const exe = path.join(cliBase, highest, "opencode-cli.exe");
        if (fs.existsSync(exe)) return exe;
      }
    } catch {}
  }
  const localPrograms = path.join(home, "AppData", "Local", "Programs", "@opencodedesktop", "resources", "opencode-cli.exe");
  if (fs.existsSync(localPrograms)) return localPrograms;

  return undefined;
}

export function getDefaultConfig(): JarvisConfig {
  const home = os.homedir();
  const defaultDataDir = path.join(process.cwd(), ".jarvis_data");

  const defaultStateFile = path.join(home, ".local", "state", "opencode", "service.json");
  const fallbackStateFile = path.join(home, ".config", "opencode", "service.json");
  const chosenServiceFile = fs.existsSync(defaultStateFile) ? defaultStateFile : fallbackStateFile;
  const detectedCli = findOpenCodeCli(home);
  const cloudDefaults = getDefaultCloudEndpoints();

  return {
    version: "1.0.0",
    modelGateway: process.env.JARVIS_MODEL_GATEWAY === "deepai-code" ? "deepai-code" : "opencode",
    port: 31415,
    host: "127.0.0.1",
    dataDir: defaultDataDir,
    databasePath: path.join(defaultDataDir, "jarvis.db"),
    opencode: {
      serviceFile: chosenServiceFile,
      cliPath: detectedCli,
      spawnIfDown: true,
      connectTimeoutMs: 5000,
      legacyProtocolMode:
        process.env.OPENCODE_LEGACY_PROTOCOL_MODE !== undefined
          ? process.env.OPENCODE_LEGACY_PROTOCOL_MODE === "true"
          : undefined,
    },
    models: {
      fast: {
        providerID: process.env.JARVIS_FAST_PROVIDER_ID || "opencode",
        modelID: process.env.JARVIS_FAST_MODEL_ID || "mimo-v2.6-flash-free",
        variant: "default",
      },
      agent: {
        providerID: process.env.JARVIS_AGENT_PROVIDER_ID || "opencode",
        modelID: process.env.JARVIS_AGENT_MODEL_ID || "mimo-v2.6-flash-free",
        variant: "default",
        agentID: process.env.JARVIS_AGENT_ID || "build",
      },
      agentWeight: 0.5,
      creativityWeight: 0.7,
    },
    router: {
      enabled: true,
      primary: { ...cloudDefaults.primary },
      fallbacks: cloudDefaults.fallbacks.map((f) => ({ ...f })),
      deadlineMs: 8500,
      freeOnly: true,
      cacheTtlMs: 300000,
      weights: { ...DEFAULT_SCORING_WEIGHTS },
    },
    cloudChat: {
      enabled: true,
      primary: { ...cloudDefaults.primary, reasoningFormat: "hidden" },
      fallbacks: cloudDefaults.fallbacks.map((f) => ({ ...f })),
      freeOnly: true,
    },
    orchestration: {
      enabled: true,
      automatic: true,
      allowHostAgents: false,
      allowSubscriptionStations: false,
      mode: "auto",
      maxConcurrentWorkers: 4,
      requireApprovalForMainMerge: true,
      stationPreferences: {},
      backgroundCoding: true,
      quietUntilComplete: true,
      allowedStations: [],
      strictFreeDeepAI: true,
      deepaiTransport: "cli",
      supervisorTimeoutMs: 60000,
      supervisorReasoningEffort: "medium",
      maxContinuationTurnsPerTask: 5,
      maxGlobalRounds: 10,
      maxNoProgressRepeats: 2,
    },
    agents: {
      discoveryTtlMs: 60000,
      reserveQuotaPct: 20,
      capabilityProfiles: {
        opencode: ["code_edit", "code_review", "planning", "debugging", "refactoring", "testing", "frontend", "backend", "shell", "git", "reasoning"],
        "deepai-code": ["code_edit", "code_review", "planning", "debugging", "refactoring", "testing", "frontend", "backend", "reasoning"],
        antigravity: ["code_edit", "code_review", "planning", "architecture", "reasoning", "read_only"],
        codex: ["code_edit", "code_review", "debugging", "refactoring", "testing", "backend", "shell", "git", "reasoning"],
        adcode: [],
        freebuff: [],
      },
    },
    fallbackProvider:
      process.env.JARVIS_FAST_PROVIDER === "mock"
        ? {
            enabled: true,
            provider: "mock",
            model: "mock-fast",
          }
        : {
            enabled: false,
          },
    fastModel:
      process.env.JARVIS_FAST_PROVIDER === "mock"
        ? {
            provider: "mock",
            model: "mock-fast",
          }
        : {
            provider: "openai-compatible",
            model: "openai/gpt-oss-120b",
            baseURL: "https://api.groq.com/openai/v1",
            apiKeyEnv: "GROQ_API_KEY",
          },
    agentModel: {
      provider: "opencode",
    },
    logging: {
      level: "info",
      format: "pretty",
    },
    personality: {
      name: "JARVIS",
      userTitle: "Sir",
      conciseByDefault: true,
    },
    artifacts: {
      storageDir: path.join(defaultDataDir, "artifacts"),
    },
    proactivePulse: {
      enabled: false,
      intervalMs: 60000,
    },
  };
}

export function loadConfig(configPath?: string): JarvisConfig {
  const defaults = getDefaultConfig();
  const targetPath = configPath || path.join(process.cwd(), "jarvis.config.json");

  if (fs.existsSync(targetPath)) {
    try {
      const raw = fs.readFileSync(targetPath, "utf-8");
      const userCfg = JSON.parse(raw);

      // Migrate obsolete localChat flag cleanly without losing unrelated settings
      const { localChat: _removedLocalChat, ...migratedCfg } = userCfg || {};

      function mergePrimary(base: CloudModelEndpointConfig, custom?: Partial<CloudModelEndpointConfig>) {
        const merged = { ...base, ...custom };
        if (custom && custom.freeTier === undefined &&
            (merged.provider !== base.provider || merged.model !== base.model ||
             merged.baseURL !== base.baseURL || merged.apiKeyEnv !== base.apiKeyEnv)) {
          merged.freeTier = false;
        }
        return merged;
      }

      const loaded: JarvisConfig = {
        ...defaults,
        ...migratedCfg,
        opencode: {
          ...defaults.opencode,
          ...(migratedCfg.opencode || {}),
          legacyProtocolMode:
            migratedCfg.opencode?.legacyProtocolMode !== undefined
              ? Boolean(migratedCfg.opencode.legacyProtocolMode)
              : process.env.OPENCODE_LEGACY_PROTOCOL_MODE !== undefined
                ? process.env.OPENCODE_LEGACY_PROTOCOL_MODE === "true"
                : undefined,
        },
        models: {
          fast: { ...defaults.models.fast, ...(migratedCfg.models?.fast || {}) },
          agent: { ...defaults.models.agent, ...(migratedCfg.models?.agent || {}) },
          agentWeight: migratedCfg.models?.agentWeight !== undefined ? migratedCfg.models.agentWeight : defaults.models.agentWeight,
          creativityWeight:
            migratedCfg.models?.creativityWeight !== undefined ? migratedCfg.models.creativityWeight : defaults.models.creativityWeight,
        },
        router: {
          ...defaults.router,
          ...(migratedCfg.router || {}),
          primary: mergePrimary(defaults.router.primary, migratedCfg.router?.primary),
          fallbacks: Array.isArray(migratedCfg.router?.fallbacks)
            ? migratedCfg.router.fallbacks
            : defaults.router.fallbacks,
          weights: { ...defaults.router.weights, ...(migratedCfg.router?.weights || {}) },
        },
        cloudChat: {
          ...defaults.cloudChat,
          ...(migratedCfg.cloudChat || {}),
          primary: mergePrimary(defaults.cloudChat.primary, migratedCfg.cloudChat?.primary),
          fallbacks: Array.isArray(migratedCfg.cloudChat?.fallbacks)
            ? migratedCfg.cloudChat.fallbacks
            : defaults.cloudChat.fallbacks,
        },
        orchestration: {
          ...defaults.orchestration,
          ...(migratedCfg.orchestration || {}),
          allowHostAgents: migratedCfg.orchestration?.allowHostAgents === true,
          allowSubscriptionStations: migratedCfg.orchestration?.allowSubscriptionStations === true,
          maxConcurrentWorkers: Math.max(
            1,
            Math.min(8, Number(migratedCfg.orchestration?.maxConcurrentWorkers ?? defaults.orchestration.maxConcurrentWorkers))
          ),
          allowedStations: Array.isArray(migratedCfg.orchestration?.allowedStations)
            ? migratedCfg.orchestration.allowedStations.filter((s: unknown) => typeof s === "string")
            : defaults.orchestration.allowedStations,
          supervisorTimeoutMs: Math.max(
            10000,
            Math.min(180000, Number(migratedCfg.orchestration?.supervisorTimeoutMs ?? defaults.orchestration.supervisorTimeoutMs))
          ),
          maxContinuationTurnsPerTask: Math.max(
            0,
            Math.min(12, Number(migratedCfg.orchestration?.maxContinuationTurnsPerTask ?? defaults.orchestration.maxContinuationTurnsPerTask))
          ),
          maxGlobalRounds: Math.max(
            1,
            Math.min(30, Number(migratedCfg.orchestration?.maxGlobalRounds ?? defaults.orchestration.maxGlobalRounds))
          ),
          maxNoProgressRepeats: Math.max(
            1,
            Math.min(5, Number(migratedCfg.orchestration?.maxNoProgressRepeats ?? defaults.orchestration.maxNoProgressRepeats))
          ),
          stationPreferences: {
            ...defaults.orchestration.stationPreferences,
            ...(migratedCfg.orchestration?.stationPreferences || {}),
          },
        },
        agents: {
          ...defaults.agents,
          ...(migratedCfg.agents || {}),
          capabilityProfiles: {
            ...defaults.agents.capabilityProfiles,
            ...(migratedCfg.agents?.capabilityProfiles || {}),
          },
        },
        fallbackProvider: { ...defaults.fallbackProvider, ...(migratedCfg.fallbackProvider || {}) },
        logging: { ...defaults.logging, ...(migratedCfg.logging || {}) },
        personality: { ...defaults.personality, ...(migratedCfg.personality || {}) },
        artifacts: { ...defaults.artifacts, ...(migratedCfg.artifacts || {}) },
        proactivePulse: { ...defaults.proactivePulse, ...(migratedCfg.proactivePulse || {}) },
      };

      // Compatibility: if user config provided fastModel (e.g. tests or legacy config)
      if (migratedCfg.fastModel) {
        loaded.fastModel = migratedCfg.fastModel;
        if (
          !migratedCfg.fallbackProvider &&
          (migratedCfg.fastModel.provider === "mock" ||
            migratedCfg.fastModel.provider === "openai-compatible" ||
            migratedCfg.fastModel.provider === "unconfigured")
        ) {
          loaded.fallbackProvider = {
            enabled: true,
            provider: migratedCfg.fastModel.provider,
            model: migratedCfg.fastModel.model,
            baseURL: migratedCfg.fastModel.baseURL,
            apiKeyEnv: migratedCfg.fastModel.apiKeyEnv,
            apiKey: migratedCfg.fastModel.apiKey,
          };
        }
      }

      return loaded;
    } catch (err) {
      console.warn(`[Config] Failed to parse ${targetPath}, using defaults:`, err);
    }
  }

  return defaults;
}

/**
 * Persist configuration changes to disk with atomic write semantics.
 * Preserves unrelated configuration entries, strips obsolete localChat,
 * and never writes API secrets.
 */
export function saveConfig(config: JarvisConfig, configPath?: string): void {
  const targetPath = configPath || path.join(process.cwd(), "jarvis.config.json");
  let existing: Record<string, any> = {};

  if (fs.existsSync(targetPath)) {
    const raw = fs.readFileSync(targetPath, "utf-8").trim();
    if (raw.length > 0) {
      try {
        existing = JSON.parse(raw);
        if (typeof existing !== "object" || existing === null || Array.isArray(existing)) {
          throw new Error("Configuration root must be a JSON object");
        }
      } catch (parseErr: any) {
        const corruptBackupPath = `${targetPath}.corrupt.bak.${Date.now()}`;
        try {
          fs.writeFileSync(corruptBackupPath, raw, "utf-8");
        } catch {}
        throw new Error(
          `Refusing to overwrite malformed configuration file at ${targetPath}: ${parseErr.message}. A recovery backup was saved to ${corruptBackupPath}`
        );
      }
    }
  }

  // Strip obsolete localChat setting during migration
  delete existing.localChat;

  const updated: Record<string, any> = {
    ...existing,
    models: {
      ...(existing.models || {}),
      fast: {
        providerID: config.models.fast.providerID,
        modelID: config.models.fast.modelID,
        variant: config.models.fast.variant || "default",
      },
      agent: {
        providerID: config.models.agent.providerID,
        modelID: config.models.agent.modelID,
        variant: config.models.agent.variant || "default",
        agentID: config.models.agent.agentID || "build",
      },
      ...(config.models.agentWeight !== undefined ? { agentWeight: config.models.agentWeight } : {}),
    },
    router: {
      enabled: config.router.enabled,
      primary: {
        provider: config.router.primary.provider,
        baseURL: config.router.primary.baseURL,
        model: config.router.primary.model,
        apiKeyEnv: config.router.primary.apiKeyEnv,
        ...(config.router.primary.reasoningEffort ? { reasoningEffort: config.router.primary.reasoningEffort } : {}),
        ...(config.router.primary.reasoningFormat ? { reasoningFormat: config.router.primary.reasoningFormat } : {}),
        freeTier: config.router.primary.freeTier === true,
        quotaPool: config.router.primary.quotaPool, contextWindow: config.router.primary.contextWindow,
      },
      fallbacks: config.router.fallbacks.map((f) => ({
        provider: f.provider,
        baseURL: f.baseURL,
        model: f.model,
        apiKeyEnv: f.apiKeyEnv,
        ...(f.reasoningEffort ? { reasoningEffort: f.reasoningEffort } : {}),
        ...(f.reasoningFormat ? { reasoningFormat: f.reasoningFormat } : {}),
        freeTier: f.freeTier === true,
        quotaPool: f.quotaPool, contextWindow: f.contextWindow,
      })),
      deadlineMs: config.router.deadlineMs,
      freeOnly: config.router.freeOnly,
      cacheTtlMs: config.router.cacheTtlMs,
      weights: { ...config.router.weights },
    },
    cloudChat: {
      enabled: config.cloudChat.enabled,
      primary: {
        provider: config.cloudChat.primary.provider,
        baseURL: config.cloudChat.primary.baseURL,
        model: config.cloudChat.primary.model,
        apiKeyEnv: config.cloudChat.primary.apiKeyEnv,
        ...(config.cloudChat.primary.reasoningEffort ? { reasoningEffort: config.cloudChat.primary.reasoningEffort } : {}),
        ...(config.cloudChat.primary.reasoningFormat ? { reasoningFormat: config.cloudChat.primary.reasoningFormat } : {}),
        freeTier: config.cloudChat.primary.freeTier === true,
        quotaPool: config.cloudChat.primary.quotaPool, contextWindow: config.cloudChat.primary.contextWindow,
      },
      fallbacks: config.cloudChat.fallbacks.map((f) => ({
        provider: f.provider,
        baseURL: f.baseURL,
        model: f.model,
        apiKeyEnv: f.apiKeyEnv,
        ...(f.reasoningEffort ? { reasoningEffort: f.reasoningEffort } : {}),
        ...(f.reasoningFormat ? { reasoningFormat: f.reasoningFormat } : {}),
        freeTier: f.freeTier === true,
        quotaPool: f.quotaPool, contextWindow: f.contextWindow,
      })),
      freeOnly: config.cloudChat.freeOnly,
    },
    orchestration: {
      enabled: config.orchestration.enabled,
      automatic: config.orchestration.automatic,
      allowHostAgents: config.orchestration.allowHostAgents === true,
      allowSubscriptionStations: config.orchestration.allowSubscriptionStations === true,
      mode: config.orchestration.mode,
      ...(config.orchestration.manualSelection ? { manualSelection: config.orchestration.manualSelection } : {}),
      maxConcurrentWorkers: config.orchestration.maxConcurrentWorkers,
      requireApprovalForMainMerge: config.orchestration.requireApprovalForMainMerge,
      stationPreferences: { ...config.orchestration.stationPreferences },
      backgroundCoding: config.orchestration.backgroundCoding,
      quietUntilComplete: config.orchestration.quietUntilComplete,
      allowedStations: [...config.orchestration.allowedStations],
      strictFreeDeepAI: config.orchestration.strictFreeDeepAI,
      deepaiTransport: config.orchestration.deepaiTransport,
      supervisorTimeoutMs: config.orchestration.supervisorTimeoutMs,
      supervisorReasoningEffort: config.orchestration.supervisorReasoningEffort,
      maxContinuationTurnsPerTask: config.orchestration.maxContinuationTurnsPerTask,
      maxGlobalRounds: config.orchestration.maxGlobalRounds,
      maxNoProgressRepeats: config.orchestration.maxNoProgressRepeats,
    },
  };

  const tmpPath = `${targetPath}.tmp.${Date.now()}.${Math.random().toString(36).substring(2, 7)}`;
  fs.writeFileSync(tmpPath, JSON.stringify(updated, null, 2), "utf-8");
  fs.renameSync(tmpPath, targetPath);
}
