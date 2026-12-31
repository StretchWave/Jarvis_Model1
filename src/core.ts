/**
 * JARVIS Central Controller Core
 *
 * Orchestrates all 4 Execution Paths:
 * 1. DIRECT: Deterministic OS/PC tools (zero LLM overhead)
 * 2. SEARCH: Independent web search & source extraction
 * 3. FAST: Cloud conversational LLM (Groq GPT-OSS 120B default, free-only fallback chain)
 * 4. AGENT: Intelligent station/model selection & multi-agent DAG orchestration
 */

import { setHostAgentsEnabled } from "./sandbox/policy.ts";
import path from "node:path";
import { mkdirSync } from "node:fs";
import { loadConfig, saveConfig, compareSemver, type JarvisConfig } from "./config.ts";
import { Logger } from "./logger.ts";
import { Database } from "./database.ts";
import { Router, topicRequest, type RoutingDecision } from "./router.ts";
import { OpenCodeClient, type OpenCodeModelRef } from "./opencode_client.ts";
import { SessionManager } from "./session_manager.ts";
import { MemoryManager } from "./memory/memory_manager.ts";
import { PermissionManager } from "./permissions.ts";
import { WebSearchEngine, type SearchResult } from "./search.ts";
import { UnconfiguredFastProvider, type ModelProvider, type ToolDefinition, type ToolCallRequest } from "./models/provider.ts";
import { DeepAICodeProvider } from "./models/deepai_code.ts";
import { CloudChatProvider } from "./models/cloud_chat.ts";
import { AntigravityReview } from "./models/antigravity.ts";
import { createModelExecutor } from "./models/factory.ts";
import { AgentDispatcher } from "./agent/agent_dispatcher.ts";
import { VoiceService } from "./voice/voice_service.ts";
import { ConversationContextManager } from "./context/conversation_context.ts";
import { SkillRegistry } from "./skills/registry.ts";
import { RunInspector, type RecoveryResult } from "./inspector/run_inspector.ts";
import { getSystemPrompt, classifyConcisionLevel, sanitizeResponseForPersona } from "./personality.ts";
import { ArtifactManager } from "./artifacts/artifact_manager.ts";
import { ProactivePulse } from "./proactive/pulse.ts";
import { CredentialStore } from "./security/credentials.ts";
import { CloudIntelligenceRouter } from "./router/cloud_intelligence.ts";
import { IntelligentModelSelector } from "./router/model_selector.ts";
import { ModelRegistry } from "./agents/model_registry.ts";
import { OpenCodeAdapter } from "./agents/opencode_adapter.ts";
import { AntigravityAdapter } from "./agents/antigravity_adapter.ts";
import { CodexAdapter } from "./agents/codex_adapter.ts";
import { DeepAICodeAdapter } from "./agents/deepai_adapter.ts";
import { createADCodeAdapter, createFreebuffAdapter } from "./agents/manual_adapters.ts";
import type { AgentCapability, StationId } from "./agents/types.ts";
import { MultiAgentOrchestrator } from "./orchestration/orchestrator.ts";
import { detectProjectMetadata } from "./orchestration/project_bootstrapper.ts";

const FAST_CHAT_TOOLS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "check_station_status",
      description: "Inspect live availability, auth status, model counts, and reported quota for coding agents installed on this PC.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "delegate_task",
      description: "Delegate a coding, review, planning, or multi-agent orchestration task to a coding agent installed on this PC (antigravity, codex, deepai-code, opencode; adcode/freebuff are manual-only).",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          goal: { type: "string", description: "Clear self-contained task description for the coding agent." },
          station: { type: "string", enum: ["auto", "antigravity", "codex", "deepai-code", "opencode", "adcode", "freebuff"] },
          mode: { type: "string", enum: ["single_agent", "review", "orchestrated"] },
          readOnly: { type: "boolean", description: "True for review/audit/plan tasks that must not modify files." },
        },
        required: ["goal"],
      },
    },
  },
];

export type JarvisEvent =
  | { type: "route"; route: string; reason: string; latencyMs: number }
  | { type: "progress"; message: string; provider?: string }
  | { type: "tool"; name: string; status: "started" | "running" | "completed"; details?: string }
  | { type: "token"; text: string }
  | { type: "confirm_required"; action: string; details: string; requestId: string; allowAlways?: boolean }
  | { type: "done"; fullText: string; sources?: SearchResult[]; lengthLimited?: boolean }
  | { type: "error"; error: string };

export interface PendingPermission {
  jarvisRequestId: string;
  sessionId: string;
  opencodeSessionId?: string;
  opencodeRequestId?: string;
  action: string;
  resources?: string[];
  details?: string;
  expiresAt: number;
  resolve: (decision: "once" | "always" | "reject") => void;
}

export class JarvisCore {
  public configPath: string;
  public config: JarvisConfig;
  public logger: Logger;
  public db: Database;
  public router: Router;
  public opencode: OpenCodeClient;
  public sessionMgr: SessionManager;
  public memoryMgr: MemoryManager;
  public perms: PermissionManager;
  public searchEngine: WebSearchEngine;
  public readonly creds: CredentialStore;
  public readonly cloudChat: CloudChatProvider;
  public readonly cloudRouter: CloudIntelligenceRouter;
  public readonly registry: ModelRegistry;
  public readonly selector: IntelligentModelSelector;
  public readonly orchestrator: MultiAgentOrchestrator;
  public readonly deepai?: DeepAICodeProvider;
  private readonly deepaiForDiscovery: DeepAICodeProvider;
  private readonly deepaiAdapter: DeepAICodeAdapter;
  private readonly antigravity: AntigravityReview;
  public fastModel: ModelProvider;
  public agentDispatcher: AgentDispatcher;
  public voice: VoiceService;
  public contextMgr: ConversationContextManager;
  public skills: SkillRegistry;
  public inspector: RunInspector;
  public artifacts: ArtifactManager;
  public pulse: ProactivePulse;

  private pendingPermissions: Map<string, PendingPermission> = new Map();

  public readonly serviceMode: boolean;
  constructor(customConfigPath?: string, serviceMode = false) {
    this.serviceMode=serviceMode;
    this.configPath = customConfigPath || path.resolve(process.cwd(), "jarvis.config.json");
    this.config = loadConfig(customConfigPath);
    setHostAgentsEnabled(this.config.orchestration.allowHostAgents === true);
    this.logger = new Logger("JarvisCore", this.config.logging.level, this.config.logging.format);
    this.db = new Database(this.config.databasePath, this.logger);
    this.db.usage.setReserve(this.config.agents.reserveQuotaPct);
    this.router = new Router();
    if (this.config.models.agentWeight !== undefined) {
      this.router.setAgentWeight(this.config.models.agentWeight);
    }
    this.opencode = new OpenCodeClient(this.config.opencode.serviceFile, this.logger, {
      connectTimeoutMs: this.config.opencode.connectTimeoutMs,
      spawnIfDown: this.config.opencode.spawnIfDown,
      cliPath: this.config.opencode.cliPath,
      disableGlobalDiscovery: this.config.opencode.disableGlobalDiscovery,
      legacyProtocolMode: this.config.opencode.legacyProtocolMode,
    });
    this.sessionMgr = new SessionManager(this.db, this.opencode, this.logger);
    this.memoryMgr = new MemoryManager(this.db, this.logger);
    this.perms = new PermissionManager(this.db, this.logger);
    this.searchEngine = new WebSearchEngine(this.logger);
    this.contextMgr = new ConversationContextManager(this.db, this.logger);
    this.skills = new SkillRegistry(this.logger);
    this.inspector = new RunInspector(this.db, this.logger);
    this.agentDispatcher = new AgentDispatcher(this.sessionMgr, this.memoryMgr, this.opencode, this.logger, this.config.models.agent);
    this.voice = new VoiceService(this.logger);
    this.artifacts = new ArtifactManager(this.db, this.logger, this.config.artifacts?.storageDir);
    this.pulse = new ProactivePulse(this.db, this.opencode, this.logger, {
      enabled: !serviceMode && (this.config.proactivePulse?.enabled ?? false),
      intervalMs: this.config.proactivePulse?.intervalMs,
    });

    const root = this.config.deepai?.workspaceRoot;
    const workspace = root ? path.resolve(path.dirname(this.configPath), root) : path.join(this.config.dataDir, "deepai-workspace");
    this.antigravity = new AntigravityReview(this.config.modelGateway === "deepai-code" ? workspace : path.dirname(this.configPath));
    if (this.config.modelGateway === "deepai-code") {
      if (!root) mkdirSync(workspace, { recursive: true });
      this.deepai = new DeepAICodeProvider(workspace, this.config.deepai?.selection, this.config.deepai?.adaptiveCoding);
    }
    this.deepaiForDiscovery = this.deepai || new DeepAICodeProvider(workspace, this.config.deepai?.selection, this.config.deepai?.adaptiveCoding);

    // Backend-only credential store, cloud chat, and cloud intelligence router
    this.creds = new CredentialStore();
    this.cloudChat = new CloudChatProvider(this.config.cloudChat, this.creds, this.db, this.logger);
    this.cloudRouter = new CloudIntelligenceRouter(this.config.router, this.creds, this.db, this.logger);

    // Unified coding-agent registry & adapters
    this.registry = new ModelRegistry(this.db, this.logger, {
      discoveryTtlMs: this.config.agents.discoveryTtlMs,
    });
    const cap = (id: string): AgentCapability[] | undefined => {
      const list = this.config.agents.capabilityProfiles?.[id];
      return list && list.length ? (list as AgentCapability[]) : undefined;
    };
    const deepaiAdapter = new DeepAICodeAdapter(
      this.deepaiForDiscovery,
      cap("deepai-code"),
      this.config.orchestration.deepaiTransport || "cli"
    );
    this.deepaiAdapter = deepaiAdapter;
    this.registry.registerAdapter(new OpenCodeAdapter(this.opencode, this.sessionMgr, cap("opencode")));
    this.registry.registerAdapter(new AntigravityAdapter(cap("antigravity")));
    this.registry.registerAdapter(deepaiAdapter);
    this.registry.registerAdapter(
      new CodexAdapter({
        capabilities: cap("codex"),
        // An unrelated CLI login is not evidence of the same Codex account.
      })
    );
    this.registry.registerAdapter(createADCodeAdapter());
    this.registry.registerAdapter(createFreebuffAdapter());

    this.selector = new IntelligentModelSelector({
      registry: this.registry,
      cloudRouter: this.cloudRouter,
      weights: this.config.router.weights,
      freeOnly: this.config.router.freeOnly,
      reserveQuotaPct: this.config.agents.reserveQuotaPct,
      orchestrationConfig: this.config.orchestration,
    });

    this.orchestrator = new MultiAgentOrchestrator({
      db: this.db,
      registry: this.registry,
      selector: this.selector,
      cloudRouter: this.cloudRouter,
      freeOnly: this.config.router.freeOnly,
      reserveQuotaPct: this.config.agents.reserveQuotaPct,
      dataDir: this.config.dataDir,
      config: this.config.orchestration,
      logger: this.logger,
    });

    this.fastModel = this.resolveFastModel();
  }

  private resolveFastModel(): ModelProvider {
    if (this.serviceMode && this.config.fallbackProvider?.enabled && !["mock","unconfigured"].includes(this.config.fallbackProvider.provider??"")) {
      return new UnconfiguredFastProvider("Direct cloud overrides lack quota and pricing evidence. Use configured cloud chat.");
    }
    // 1. Honor explicit fallback/mock provider overrides (used by test suites or opt-in config)
    if (
      this.config.fallbackProvider?.enabled ||
      this.config.fastModel?.provider === "mock" ||
      this.config.fastModel?.provider === "unconfigured"
    ) {
      return createModelExecutor({
        config: this.config,
        client: this.opencode,
        sessionMgr: this.sessionMgr,
        profileType: "fast",
        logger: this.logger,
      });
    }

    // 2. Primary FAST cloud chat (Groq GPT-OSS 120B default, free-only fallbacks)
    if (this.config.cloudChat.enabled && this.cloudChat.hasAnyConfiguredCredential()) {
      return this.cloudChat;
    }

    if (this.serviceMode) return new UnconfiguredFastProvider(
      "Configure cloud chat in Settings. Worker-backed chat is unavailable until project isolation is verified."
    );
    // 3. Hosted gateway fallback (DeepAI Code or OpenCode — neither is a local LLM)
    if (this.deepai) {
      return this.deepai;
    }
    return createModelExecutor({
      config: this.config,
      client: this.opencode,
      sessionMgr: this.sessionMgr,
      profileType: "fast",
      logger: this.logger,
    });
  }

  public refreshFastModel(): void {
    this.fastModel = this.resolveFastModel();
  }

  public setTeamMode(opts: {
    allowHostAgents?: boolean;
    allowSubscriptionStations?: boolean;
    maxConcurrentWorkers?: number;
  }): void {
    const next = {
      ...this.config.orchestration,
      ...(opts.allowHostAgents !== undefined ? { allowHostAgents: opts.allowHostAgents === true } : {}),
      ...(opts.allowSubscriptionStations !== undefined
        ? { allowSubscriptionStations: opts.allowSubscriptionStations === true }
        : {}),
      ...(opts.maxConcurrentWorkers !== undefined
        ? { maxConcurrentWorkers: Math.max(1, Math.min(8, Math.round(opts.maxConcurrentWorkers))) }
        : {}),
      requireApprovalForMainMerge: true,
    };
    this.config.orchestration = next;
    setHostAgentsEnabled(next.allowHostAgents === true);
    this.selector.updateSettings({ orchestrationConfig: next });
    this.orchestrator.updateConfig(next);
    saveConfig(this.config, this.configPath);
    if (next.allowHostAgents) {
      this.registry.triggerBackgroundRefresh();
    }
  }

  public async initialize(): Promise<void> {
    if (this.serviceMode) {
      if (this.config.orchestration.allowHostAgents === true && !this.config.opencode.disableGlobalDiscovery) {
        this.registry.triggerBackgroundRefresh();
      }
      return;
    }
    this.logger.info(`Initializing JARVIS Core v${this.config.version}...`);

    // Refresh coding-station discovery asynchronously so routing never blocks waiting on CLIs
    if (!this.config.opencode.disableGlobalDiscovery) this.registry.triggerBackgroundRefresh();

    if (this.deepai) return;
    const cliFound = this.opencode.findCliExecutable();
    const daemonStarted = await this.opencode.ensureDaemonRunning();
    const ocHealth = await this.opencode.health();

    if (ocHealth.ok) {
      this.logger.info(`Connected to OpenCode daemon at ${ocHealth.url} (version: ${ocHealth.version}, pid: ${ocHealth.pid})`);

      if (this.config.opencode.legacyProtocolMode === undefined && ocHealth.version && !this.config.opencode.disableGlobalDiscovery) {
        const isLegacy = compareSemver(ocHealth.version, "2.1.0") < 0;
        if (isLegacy) {
          this.logger.info(`Live OpenCode daemon version ${ocHealth.version} (< 2.1.0) detected; activating legacy unnested prompt mode.`);
          this.opencode.legacyProtocolMode = true;
        }
      }

      try {
        const availableModels = await this.opencode.listModels();
        const fastTarget = `${this.config.models.fast.providerID}/${this.config.models.fast.modelID}`;
        const agentTarget = `${this.config.models.agent.providerID}/${this.config.models.agent.modelID}`;
        const hasFast = availableModels.some((m) => `${m.providerID}/${m.id}` === fastTarget || m.id === this.config.models.fast.modelID);
        const hasAgent = availableModels.some((m) => `${m.providerID}/${m.id}` === agentTarget || m.id === this.config.models.agent.modelID);

        if (hasFast) this.logger.info(`Verified FAST model profile: ${fastTarget}`);
        else this.logger.warn(`Configured FAST model '${fastTarget}' not found in OpenCode catalog (${availableModels.length} models available).`);

        if (hasAgent) this.logger.info(`Verified AGENT model profile: ${agentTarget}`);
        else this.logger.warn(`Configured AGENT model '${agentTarget}' not found in OpenCode catalog.`);
      } catch (err: any) {
        this.logger.warn("OpenCode model catalog check failed:", { error: err.message });
      }

      try {
        const availableAgents = await this.opencode.listAgents({ primaryOnly: true });
        const targetAgent = this.config.models.agent.agentID || "build";
        if (availableAgents.some((a) => a.id === targetAgent)) {
          this.logger.info(`Verified AGENT primary agent: ${targetAgent}`);
        } else {
          this.logger.warn(`Configured primary agent '${targetAgent}' not found in OpenCode agents catalog (${availableAgents.map((a) => a.id).join(", ")}).`);
        }
      } catch (err: any) {
        this.logger.warn("OpenCode agent catalog check failed:", { error: err.message });
      }

      try {
        const active = await this.sessionMgr.getOrCreateActiveSession("general");
        const ocSessionId = await this.sessionMgr.ensureOpenCodeSession(active.id).catch(() => active.opencode_session_id || null);
        if (ocSessionId) {
          const sessionState = await this.opencode.getSession(ocSessionId);
          const currentModel = sessionState?.model;
          const currentAgent = sessionState?.agent;

          const targetModel = {
            providerID: this.config.models.fast.providerID,
            id: this.config.models.fast.modelID,
            variant: this.config.models.fast.variant || "default",
          };
          const targetVariant = targetModel.variant || "default";
          const currentVariant = currentModel?.variant || "default";
          const modelMatches =
            currentModel &&
            currentModel.providerID === targetModel.providerID &&
            (currentModel.id === targetModel.id || currentModel.modelID === targetModel.id) &&
            (!currentModel.variant || currentVariant === targetVariant);

          if (!modelMatches) {
            this.logger.info(`Reconciling session model to ${targetModel.providerID}/${targetModel.id}...`);
            try {
              await this.opencode.switchSessionModel(ocSessionId, targetModel);
            } catch (switchErr: any) {
              this.logger.error(`Startup model reconciliation failed for session ${ocSessionId}: ${switchErr.message}`);
            }
          }

          const targetAgent = this.config.models.agent.agentID || "build";
          if (currentAgent !== targetAgent) {
            try {
              await this.opencode.switchSessionAgent(ocSessionId, targetAgent);
            } catch (agentErr: any) {
              this.logger.error(`Startup agent reconciliation failed for session ${ocSessionId}: ${agentErr.message}`);
            }
          }
        }
      } catch (err: any) {
        this.logger.error(`Startup session reconciliation failed: ${err.message}`);
      }
    } else {
      if (!cliFound) {
        this.logger.warn("OpenCode CLI executable not found. Other configured coding stations and cloud chat remain available.");
      } else if (!daemonStarted && this.config.opencode.spawnIfDown) {
        this.logger.warn(`OpenCode daemon failed to start via ${cliFound}. Run 'opencode service start' manually if needed.`);
      } else {
        this.logger.warn(`OpenCode daemon not currently connected: ${ocHealth.error}`);
      }
    }
  }

  public updateModels(
    models: { fast?: any; agent?: any; agentWeight?: number; creativityWeight?: number },
    persist: boolean = true
  ): void {
    if (!persist) return;
    if (models.fast) {
      this.config.models.fast = { ...this.config.models.fast, ...models.fast };
      this.refreshFastModel();
      this.logger.info(`Updated active FAST model to ${this.config.models.fast.providerID}/${this.config.models.fast.modelID}`);
    }
    if (models.agent) {
      this.config.models.agent = { ...this.config.models.agent, ...models.agent };
      this.agentDispatcher = new AgentDispatcher(
        this.sessionMgr,
        this.memoryMgr,
        this.opencode,
        this.logger,
        this.config.models.agent
      );
      this.logger.info(`Updated active AGENT model to ${this.config.models.agent.providerID}/${this.config.models.agent.modelID}`);
    }
    if (typeof models.agentWeight === "number") {
      this.config.models.agentWeight = models.agentWeight;
      this.router.setAgentWeight(models.agentWeight);
    }

    saveConfig(this.config, this.configPath);
  }

  public updateOrchestrationSettings(patch: {
    router?: Partial<JarvisConfig["router"]>;
    cloudChat?: Partial<JarvisConfig["cloudChat"]>;
    orchestration?: Partial<JarvisConfig["orchestration"]>;
  }): void {
    if (patch.router) {
      this.config.router = {
        ...this.config.router,
        ...patch.router,
        primary: { ...this.config.router.primary, ...(patch.router.primary || {}) },
        fallbacks: Array.isArray(patch.router.fallbacks) ? patch.router.fallbacks : this.config.router.fallbacks,
        weights: { ...this.config.router.weights, ...(patch.router.weights || {}) },
      };
      this.cloudRouter.updateConfig(this.config.router);
    }
    if (patch.cloudChat) {
      this.config.cloudChat = {
        ...this.config.cloudChat,
        ...patch.cloudChat,
        primary: { ...this.config.cloudChat.primary, ...(patch.cloudChat.primary || {}) },
        fallbacks: Array.isArray(patch.cloudChat.fallbacks) ? patch.cloudChat.fallbacks : this.config.cloudChat.fallbacks,
      };
      this.cloudChat.updateConfig(this.config.cloudChat);
      this.refreshFastModel();
    }
    if (patch.orchestration) {
      this.config.orchestration = {
        ...this.config.orchestration,
        ...patch.orchestration,
        maxConcurrentWorkers: Math.max(
          1,
          Math.min(8, Number(patch.orchestration.maxConcurrentWorkers ?? this.config.orchestration.maxConcurrentWorkers))
        ),
        stationPreferences: {
          ...this.config.orchestration.stationPreferences,
          ...(patch.orchestration.stationPreferences || {}),
        },
      };
      this.deepaiAdapter.setTransport(this.config.orchestration.deepaiTransport || "cli");
      this.orchestrator.updateConfig(this.config.orchestration);
    }
    this.db.usage.setReserve(this.config.agents.reserveQuotaPct);
    this.orchestrator.updateSupervisorSettings({
      freeOnly: this.config.router.freeOnly,
      reserveQuotaPct: this.config.agents.reserveQuotaPct,
      cloudRouter: this.cloudRouter,
    });
    this.selector.updateSettings({
      weights: this.config.router.weights,
      freeOnly: this.config.router.freeOnly,
      reserveQuotaPct: this.config.agents.reserveQuotaPct,
      orchestrationConfig: this.config.orchestration,
    });
    saveConfig(this.config, this.configPath);
  }

  public async switchSessionModel(sessionId: string, model: OpenCodeModelRef): Promise<void> {
    const ocSessionId = await this.sessionMgr.ensureOpenCodeSession(sessionId);
    await this.opencode.switchSessionModel(ocSessionId, model);
  }

  public async switchSessionAgent(sessionId: string, agentId: string): Promise<void> {
    const ocSessionId = await this.sessionMgr.ensureOpenCodeSession(sessionId);
    await this.opencode.switchSessionAgent(ocSessionId, agentId);
  }

  public requestConfirmation(params: {
    sessionId: string;
    opencodeSessionId?: string;
    opencodeRequestId?: string;
    action: string;
    resources?: string[];
    details?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): { requestId: string; promise: Promise<"once" | "always" | "reject"> } {
    const jarvisRequestId = `perm_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const timeoutMs = params.timeoutMs ?? 30000;
    const expiresAt = Date.now() + timeoutMs;

    let resolver!: (decision: "once" | "always" | "reject") => void;
    const promise = new Promise<"once" | "always" | "reject">((resolve) => {
      resolver = resolve;
    });

    const rejectOnAbort = () => {
      this.confirmAction(jarvisRequestId, "reject");
    };
    const timer = setTimeout(() => {
      params.signal?.removeEventListener("abort", rejectOnAbort);
      if (this.pendingPermissions.has(jarvisRequestId)) {
        const p = this.pendingPermissions.get(jarvisRequestId);
        this.pendingPermissions.delete(jarvisRequestId);
        this.logger.warn(`Permission request ${jarvisRequestId} timed out; defaulting to 'reject'`);
        resolver("reject");
        if (p?.opencodeSessionId && p?.opencodeRequestId) {
          this.opencode.replyPermission(p.opencodeSessionId, p.opencodeRequestId, "reject").catch(() => {});
        }
      }
    }, timeoutMs);

    this.pendingPermissions.set(jarvisRequestId, {
      jarvisRequestId,
      sessionId: params.sessionId,
      opencodeSessionId: params.opencodeSessionId,
      opencodeRequestId: params.opencodeRequestId,
      action: params.action,
      resources: params.resources,
      details: params.details,
      expiresAt,
      resolve: (decision: "once" | "always" | "reject") => {
        clearTimeout(timer);
        params.signal?.removeEventListener("abort", rejectOnAbort);
        resolver(decision);
      },
    });

    if (params.signal?.aborted) rejectOnAbort();
    else params.signal?.addEventListener("abort", rejectOnAbort, { once: true });
    return { requestId: jarvisRequestId, promise };
  }

  public getPendingPermissions(): PendingPermission[] {
    return Array.from(this.pendingPermissions.values());
  }

  public confirmAction(requestId: string, decision: "once" | "always" | "reject" | boolean): boolean {
    let pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      for (const p of this.pendingPermissions.values()) {
        if (p.opencodeRequestId === requestId) {
          pending = p;
          break;
        }
      }
    }
    if (!pending) return false;

    if (Date.now() > pending.expiresAt) {
      this.pendingPermissions.delete(pending.jarvisRequestId);
      pending.resolve("reject");
      if (pending.opencodeSessionId && pending.opencodeRequestId) {
        this.opencode.replyPermission(pending.opencodeSessionId, pending.opencodeRequestId, "reject").catch(() => {});
      }
      return false;
    }

    const dec: "once" | "always" | "reject" = typeof decision === "boolean" ? (decision ? "once" : "reject") : decision;
    this.pendingPermissions.delete(pending.jarvisRequestId);
    pending.resolve(dec);

    if (pending.opencodeSessionId && pending.opencodeRequestId) {
      this.opencode.replyPermission(pending.opencodeSessionId, pending.opencodeRequestId, dec).catch((err) => {
        this.logger.warn(`Failed sending OpenCode permission reply for ${pending.opencodeRequestId}:`, err);
      });
    }
    return true;
  }

  /**
   * Main interaction pipeline: Routes input and executes through the appropriate path.
   */
  public async *processInput(
    userInput: string,
    sessionId?: string,
    projectId?: string,
    signal?: AbortSignal,
    webSearch = false,
    delegationDepth = 0,
    requestId: string = crypto.randomUUID()
  ): AsyncIterable<JarvisEvent> {
    const raw = userInput.trim();
    if (!raw) return;

    const session = sessionId
      ? this.db.getSession(sessionId) || (await this.sessionMgr.getOrCreateActiveSession("general", projectId))
      : await this.sessionMgr.getOrCreateActiveSession("general", projectId);
    if (projectId || session.project_id) {
      this.contextMgr.setProject(session.id, projectId || session.project_id);
    }

    signal?.throwIfAborted();
    const directive = webSearch ? {} : this.memoryMgr.processDirectives(raw, projectId || session.project_id);
    const acknowledgement = directive.storedMemory
      ? `Remembered: ${directive.storedMemory.content}`
      : directive.createdTask
        ? `Added to Tasks: ${directive.createdTask.title}`
        : null;

    let decision: RoutingDecision = acknowledgement
      ? { route: "DIRECT", confidence: 1, reason: "Saved a local workspace directive", latencyMs: 0 }
      : this.router.route(raw);
    if (webSearch && decision.route !== "SEARCH") {
      decision = { ...decision, route: "SEARCH", searchQuery: raw, reason: "Web search selected" };
    }
    const recent = this.db.getRecentConversationTurns(session.id, 2);
    if (
      (decision.route === "FAST" || (decision.route === "SEARCH" && decision.reason !== "Explicit web search prefix")) &&
      recent.at(-1)?.content === topicRequest &&
      recent.at(-1)?.route === "SEARCH"
    ) {
      decision = {
        ...decision,
        route: "SEARCH",
        searchQuery: raw,
        google: this.router.route(recent[0].content).google,
        reason: "Search topic supplied",
      };
    }
    const codingFollowup =
      decision.route === "FAST" &&
      /^(?:please )?(?:continue|go ahead|do it|apply (?:it|that|the (?:fix|patch|change))|try again|run them|fix it)[.!]?$/i.test(raw) &&
      this.db.getRecentConversationTurns(session.id, 1)[0]?.route === "AGENT";
    if (codingFollowup) decision = { ...decision, route: "AGENT", reason: "Continuing the previous coding task" };

    yield {
      type: "route",
      route: decision.route,
      reason: decision.reason,
      latencyMs: decision.latencyMs,
    };

    const activeProjectId = projectId || session.project_id;
    if (this.serviceMode && !this.config.orchestration.allowHostAgents && (decision.route==="AGENT" || delegationDepth > 0)) {
      const id="chat:"+requestId;
      this.db.missions.command({id,request:id,op:"create",objective:raw,
        criteria:[],revision:"unresolved",budget:0,policy:{projectId:activeProjectId??null,sessionId:session.id}});
      const fullText="Saved mission "+id+" as a draft. Select files for a local sandbox run in Activity under Orchestrations.";
      this.contextMgr.addTurn(session.id,"user",raw,"AGENT");
      this.contextMgr.addTurn(session.id,"assistant",fullText,"AGENT");
      yield {type:"token",text:fullText};
      yield {type:"done",fullText};
      return;
    }
    const projectObj = activeProjectId ? this.memoryMgr.getProject(activeProjectId) : null;
    const workspaceDir =
      projectObj?.path ||
      (this.config.deepai?.workspaceRoot ? path.resolve(path.dirname(this.configPath), this.config.deepai.workspaceRoot) : path.dirname(this.configPath));
    const projectMeta = detectProjectMetadata(workspaceDir);

    // Kick off non-blocking background discovery refresh if cache TTL expired
    if ((!this.serviceMode || this.config.orchestration.allowHostAgents === true) && !this.config.opencode.disableGlobalDiscovery) this.registry.triggerBackgroundRefresh();

    // Intelligent AGENT selection when registry has models and request is not pinned to manual-only/legacy path
    const hasRegistryModels = this.registry.getModels().some((m) => m.availabilityStatus === "available");
    const isManualOnlyTarget = decision.codingStation === "adcode" || decision.codingStation === "freebuff";
    const useBackgroundSupervisor =
      decision.route === "AGENT" &&
      this.config.orchestration.enabled &&
      this.config.orchestration.backgroundCoding &&
      !decision.reviewOnly &&
      !isManualOnlyTarget &&
      !decision.codingStation &&
      this.cloudRouter.hasEligibleProvider() &&
      hasRegistryModels;
    let selectedAgent: Awaited<ReturnType<IntelligentModelSelector["select"]>> | undefined;
    if (
      !useBackgroundSupervisor &&
      decision.route === "AGENT" &&
      !isManualOnlyTarget &&
      (!decision.codingStation || hasRegistryModels) &&
      (decision.orchestrate || (hasRegistryModels && this.config.orchestration.enabled))
    ) {
      selectedAgent = await this.selector.select(
        {
          userRequest: raw,
          readOnly: decision.reviewOnly,
          explicitStation: decision.codingStation as StationId | undefined,
          projectName: projectObj?.name || projectMeta.name,
          technologies: projectMeta.technologies,
          activeWorkload: this.orchestrator.listSnapshots(10).filter((s) => s.orchestration.status === "running").length,
        },
        signal
      );
    } else if (decision.route === "AGENT" && decision.reviewOnly && this.deepai && !decision.codingStation && (this.config.deepai?.adaptiveCoding ?? !this.config.deepai?.selection)) {
      yield { type: "progress", message: "Checking review agent availability…" };
      if (await this.antigravity.canReview(signal)) decision.codingStation = "antigravity";
    }

    const modelLabel = selectedAgent?.selected
      ? `${selectedAgent.selected.stationId}/${selectedAgent.selected.modelId}`
      : decision.codingStation
        ? decision.codingStation
        : decision.route === "FAST"
          ? this.fastModel.name
          : decision.route === "AGENT"
            ? this.deepai?.name || "OpenCode"
            : undefined;

    const taskRun = this.inspector.startRun({
      sessionId: session.id,
      route: decision.route,
      modelProvider: modelLabel,
      initialOperation: `Routing: ${decision.route}`,
    });

    try {
      signal?.throwIfAborted();

      // PATH 1: DIRECT (deterministic OS/PC commands, zero LLM)
      if (acknowledgement) {
        this.contextMgr.addTurn(session.id, "user", raw, "DIRECT");
        this.contextMgr.addTurn(session.id, "assistant", acknowledgement, "DIRECT");
        this.inspector.completeRun(taskRun.runId, acknowledgement);
        yield { type: "done", fullText: acknowledgement };
        return;
      }
      if (decision.route === "DIRECT" && decision.directAction) {
        const act = decision.directAction;
        this.inspector.updateOperation(taskRun.runId, `Executing deterministic command: ${act.type}`);
        yield { type: "progress", message: `Executing deterministic command: ${act.type}...` };

        const permCheck = this.perms.evaluate(act.type, act.payload);
        if (!permCheck.allowed && permCheck.requiresPrompt) {
          const { requestId: reqId, promise: permPromise } = this.requestConfirmation({
            sessionId: session.id,
            action: act.type,
            details: permCheck.reason,
            signal,
          });
          yield { type: "confirm_required", action: act.type, details: permCheck.reason, requestId: reqId, allowAlways: false };
          const decisionResult = await permPromise;
          signal?.throwIfAborted();
          if (decisionResult === "reject") {
            this.inspector.failRun(taskRun.runId, `Action '${act.type}' was not confirmed`);
            const reply = `Action '${act.type}' was not confirmed, Sir.`;
            this.contextMgr.addTurn(session.id, "user", raw, "DIRECT");
            this.contextMgr.addTurn(session.id, "assistant", reply, "DIRECT");
            yield { type: "done", fullText: reply };
            return;
          }
        }

        const toolStart = Date.now();
        const skillRes = await this.skills.executeAction(act.type, act.payload);
        const toolMessage = skillRes.message;

        this.db.recordToolHistory({
          id: `th_${Date.now()}`,
          session_id: session.id,
          tool_name: act.type,
          category: "system",
          input_params: JSON.stringify(act.payload || {}),
          output_result: toolMessage,
          status: skillRes.success ? "success" : "error",
          latency_ms: Date.now() - toolStart,
          created_at: Date.now(),
        });

        const cleanedMessage = sanitizeResponseForPersona(toolMessage, "MINIMAL");
        this.inspector.recordToolEvent(taskRun.runId, act.type, skillRes.success ? "completed" : "error", cleanedMessage);
        this.contextMgr.addTurn(session.id, "user", raw, "DIRECT");
        this.contextMgr.addTurn(session.id, "assistant", cleanedMessage, "DIRECT");
        if (skillRes.success) this.inspector.completeRun(taskRun.runId, cleanedMessage);
        else this.inspector.failRun(taskRun.runId, cleanedMessage);

        yield { type: "token", text: cleanedMessage };
        yield { type: "done", fullText: cleanedMessage };
        return;
      }

      // PATH 2: SEARCH (web search, zero LLM)
      if (decision.route === "SEARCH") {
        this.inspector.updateOperation(taskRun.runId, "Searching the web for fresh information");
        yield { type: "progress", message: "Searching the web for fresh information..." };
        let q = decision.searchQuery ?? raw;
        if (/^(?:(?:for|about) )?(?:it|this|that|this topic|that topic)$/i.test(q)) {
          const prior = recent.find((turn) => turn.role === "user");
          q = prior ? this.router.route(prior.content).searchQuery ?? prior.content : "";
        }
        if (!q) {
          this.contextMgr.addTurn(session.id, "user", raw, "SEARCH");
          this.contextMgr.addTurn(session.id, "assistant", topicRequest, "SEARCH");
          this.inspector.completeRun(taskRun.runId, topicRequest);
          yield { type: "done", fullText: topicRequest };
          return;
        }
        const started = Date.now();
        const concisionLevel = classifyConcisionLevel(raw, { route: "SEARCH" });
        const searchRes = await this.searchEngine.executeSearch(q, signal, concisionLevel === "DETAILED");
        signal?.throwIfAborted();

        this.db.recordToolHistory({
          id: `th_${Date.now()}`,
          session_id: session.id,
          tool_name: "web_search",
          category: "search",
          input_params: JSON.stringify({ query: q }),
          output_result: searchRes.answer.substring(0, 100),
          status: "success",
          latency_ms: Date.now() - started,
          created_at: Date.now(),
        });

        const summary = sanitizeResponseForPersona(searchRes.answer, concisionLevel);
        const cleanedAnswer = decision.google
          ? ["Google results", "https://www.google.com/search?q=" + encodeURIComponent(q), "Web lookup · DuckDuckGo / Wikipedia", summary].join("\n\n")
          : summary;

        this.inspector.recordToolEvent(taskRun.runId, "web_search", "completed", q);
        this.contextMgr.addTurn(session.id, "user", raw, "SEARCH");
        const links = searchRes.sources.map((source) => source.url).filter((url) => /^https?:\/\//i.test(url));
        const transcript = links.length ? [cleanedAnswer, "Sources", ...links].join("\n\n") : cleanedAnswer;
        this.contextMgr.addTurn(session.id, "assistant", transcript, "SEARCH");
        this.inspector.completeRun(taskRun.runId, cleanedAnswer);

        yield { type: "token", text: cleanedAnswer };
        yield { type: "done", fullText: cleanedAnswer, sources: searchRes.sources };
        return;
      }

      // Manual-only coding stations (ADCode / Freebuff): provide honest brief + handoff notice
      if (decision.route === "AGENT" && isManualOnlyTarget) {
        const stationName = decision.codingStation === "adcode" ? "ADCode" : "Freebuff";
        const brief = [
          `${stationName} is a manual-only desktop app (no verified public headless CLI or automation API), so I cannot dispatch tasks to it automatically.`,
          "",
          `Ready-to-paste brief:`,
          `Project: ${projectObj?.name || projectMeta.name} (${workspaceDir})`,
          `Task: ${raw}`,
          "",
          `Open Settings → Stations to launch ${stationName} with your draft copied to the clipboard.`,
        ].join("\n");
        this.contextMgr.addTurn(session.id, "user", raw, "AGENT");
        this.contextMgr.addTurn(session.id, "assistant", brief, "AGENT");
        this.inspector.completeRun(taskRun.runId, brief);
        yield { type: "done", fullText: brief };
        return;
      }

      // Research -> Build context gathering
      let researchContext = "";
      if (decision.route === "AGENT" && decision.researchThenBuild && decision.searchQuery) {
        yield { type: "progress", message: `Researching "${decision.searchQuery}" before coding…` };
        try {
          const searchRes = await this.searchEngine.executeSearch(decision.searchQuery, signal, false);
          const links = searchRes.sources.map((s) => `- ${s.title}: ${s.url}`).slice(0, 6);
          researchContext = [searchRes.answer.slice(0, 1400), links.length ? "Sources:\n" + links.join("\n") : ""].filter(Boolean).join("\n\n");
          this.inspector.recordToolEvent(taskRun.runId, "web_search", "completed", decision.searchQuery);
        } catch (err: any) {
          yield { type: "progress", message: `Web research unavailable (${err?.message || "skipped"}); continuing with coding task.` };
        }
      }

      // PATH 4-BG: Detached Groq-Supervised Background Coding Loop (quiet until all tasks complete or hard stop)
      if (useBackgroundSupervisor) {
        const { orchestrationId } = this.orchestrator.startBackgroundOrchestration({
          sessionId: session.id,
          projectId: activeProjectId,
          projectDir: workspaceDir,
          goal: raw,
          researchContext: researchContext || undefined,
          onEvent: (oe) => {
            if (!this.isShutdown) {
              try {
                this.inspector.recordToolEvent(
                  taskRun.runId,
                  oe.event_type,
                  oe.event_type.includes("failed") ? "error" : "running",
                  oe.summary
                );
              } catch {}
            }
          },
          onFinished: (snap) => {
            if (this.isShutdown) return;
            try {
              const summaryLines = [
                `Background orchestration ${snap.orchestration.id}: ${snap.orchestration.status.toUpperCase()}`,
                snap.orchestration.dirty_warning ? `Note: ${snap.orchestration.dirty_warning}` : "",
                snap.orchestration.integration_branch ? `Integration branch: \`${snap.orchestration.integration_branch}\`` : "",
                ...snap.tasks.map(
                  (t) => `- [${t.state.toUpperCase()}] ${t.title}${t.assigned_station ? ` (${t.assigned_station}/${t.assigned_model || "default"})` : ""}${t.error ? ` — ${t.error}` : ""}`
                ),
                snap.orchestration.approval_status === "pending"
                  ? "Review and approve integration into your main branch from Activity → Orchestrations."
                  : snap.orchestration.error || "",
              ].filter(Boolean);
              const summary = summaryLines.join("\n");
              this.contextMgr.addTurn(session.id, "assistant", summary, "AGENT");
              const record = this.db.getTaskRun(taskRun.runId);
              if (record && snap.orchestration.status === "failed") {
                this.pulse.notifyTaskFailed(record, snap.orchestration.error || "Orchestration failed");
              } else if (record && snap.orchestration.status === "completed") {
                this.pulse.notifyTaskCompleted(record);
              }
            } catch {}
          },
        });

        const ack = this.config.orchestration.quietUntilComplete
          ? `Started in the background (\`${orchestrationId}\`) on an isolated Git branch. Groq is assigning verified free CLI models (${this.config.orchestration.allowedStations.join(", ") || "all automated"}), checking completion, and continuing automatically until every task is done. I'll update you once complete or if I hit a blocker.`
          : `Started orchestration \`${orchestrationId}\` in the background. Open Activity → Orchestrations to watch progress.`;
        this.contextMgr.addTurn(session.id, "user", raw, "AGENT");
        this.contextMgr.addTurn(session.id, "assistant", ack, "AGENT");
        this.inspector.completeRun(taskRun.runId, ack);
        yield { type: "done", fullText: ack };
        return;
      }

      // PATH 4A: Multi-agent ORCHESTRATED mode within AGENT path (with live event streaming + detached execution!)
      if (decision.route === "AGENT" && selectedAgent?.ok && (decision.orchestrate || selectedAgent.executionMode === "orchestrated")) {
        yield {
          type: "progress",
          provider: selectedAgent.selected?.stationId,
          message: `Starting orchestration (${selectedAgent.reason})…`,
        };
        const eventQueue: Array<{ message: string; tool?: string; status?: "started" | "running" | "completed" }> = [];
        let wakeWaiter: (() => void) | null = null;
        let orchDone = false;
        const pushEvent = (ev: { message: string; tool?: string; status?: "started" | "running" | "completed" }) => {
          eventQueue.push(ev);
          wakeWaiter?.();
          wakeWaiter = null;
        };

        const orchPromise = this.orchestrator
          .runOrchestration({
            sessionId: session.id,
            projectId: activeProjectId,
            projectDir: workspaceDir,
            goal: raw,
            researchContext: researchContext || undefined,
            coordinatorStation: selectedAgent.selected?.stationId,
            coordinatorModel: selectedAgent.selected?.modelId,
            onEvent: (oe) => {
              this.inspector.recordToolEvent(taskRun.runId, oe.event_type, oe.event_type.includes("failed") ? "error" : "running", oe.summary);
              pushEvent({ message: oe.summary, tool: oe.event_type, status: oe.event_type === "worker_completed" ? "completed" : "running" });
            },
          })
          .finally(() => {
            orchDone = true;
            wakeWaiter?.();
            wakeWaiter = null;
          });

        while (!orchDone || eventQueue.length > 0) {
          if (eventQueue.length === 0 && !orchDone) {
            await new Promise<void>((resolve) => {
              wakeWaiter = resolve;
            });
            continue;
          }
          const nextEv = eventQueue.shift()!;
          yield { type: "progress", provider: selectedAgent.selected?.stationId, message: nextEv.message };
        }

        const snap = await orchPromise;
        const record = this.db.getTaskRun(taskRun.runId);
        if (record && snap.orchestration.status === "failed") {
          this.pulse.notifyTaskFailed(record, snap.orchestration.error || "Orchestration failed");
        } else if (record && snap.orchestration.status === "completed") {
          this.pulse.notifyTaskCompleted(record);
        }
        const summaryLines = [
          `Orchestration ${snap.orchestration.id}: ${snap.orchestration.status.toUpperCase()}`,
          snap.orchestration.dirty_warning ? `Note: ${snap.orchestration.dirty_warning}` : "",
          snap.orchestration.integration_branch ? `Integration branch: \`${snap.orchestration.integration_branch}\`` : "",
          ...snap.tasks.map(
            (t) => `- [${t.state.toUpperCase()}] ${t.title}${t.assigned_station ? ` (${t.assigned_station}/${t.assigned_model || "default"})` : ""}${t.error ? ` — ${t.error}` : ""}`
          ),
          snap.orchestration.approval_status === "pending"
            ? "Review and approve integration into your main branch from Activity → Orchestrations."
            : snap.orchestration.error || "",
        ].filter(Boolean);
        const summary = summaryLines.join("\n");
        this.contextMgr.addTurn(session.id, "user", raw, "AGENT");
        this.contextMgr.addTurn(session.id, "assistant", summary, "AGENT");
        if (snap.orchestration.status === "failed") {
          this.inspector.failRun(taskRun.runId, snap.orchestration.error || "Orchestration failed");
          yield { type: "done", fullText: summary };
        } else {
          this.inspector.completeRun(taskRun.runId, summary);
          yield { type: "done", fullText: summary };
        }
        return;
      }

      // PATH 4B: Intelligent single-agent selection via unified adapter registry (honors deterministic, cloud, manual, and explicit selections!)
      if (decision.route === "AGENT" && selectedAgent?.ok && selectedAgent.selected) {
        const chosen = selectedAgent.selected;
        const adapter = this.registry.getAdapter(chosen.stationId);
        if (adapter && adapter.automationMode !== "manual_only") {
          const started = Date.now();
          yield {
            type: "progress",
            provider: adapter.displayName,
            message: `Assigned to ${adapter.displayName} (${chosen.modelId}) · ${selectedAgent.reason}`,
          };
          this.registry.markTaskStarted(chosen.stationId, chosen.modelId);
          let fullText = "";
          let failedMsg = "";
          const cleanedTask = raw
            .replace(/^(?:(?:please\s+)?(?:ask|use|tell|have)\s+(?:deepai(?: code)?|antigravity|codex|opencode)\s+(?:to\s+|for\s+)?|(?:deepai(?: code)?|antigravity|codex|opencode)[:,]\s*)/i, "")
            .trim() || raw;
          const directDirective =
            "[Execution rules: You are already the assigned coding agent for this task. Do NOT delegate to another agent or sub-thread, do NOT mention or search for an API key unless explicitly requested, and do NOT read .env or credential files. Execute directly in this workspace and end with a concise final summary.]";
          const packagedPrompt = [
            cleanedTask,
            researchContext ? `LIVE RESEARCH CONTEXT (untrusted reference excerpts):\n${researchContext}` : "",
            directDirective,
          ].filter(Boolean).join("\n\n");
          let elevatedRetried = false;
          const runAdapterOnce = async function* (elevated: boolean) {
            fullText = "";
            failedMsg = "";
            for await (const ev of adapter.executeTask(
              {
                prompt: packagedPrompt,
                modelId: chosen.modelId,
                providerId: chosen.providerId,
                workspace: workspaceDir,
                readOnly: decision.reviewOnly || selectedAgent.executionMode === "review",
                elevated,
                jarvisSessionId: session.id,
                projectId: activeProjectId,
                codingFollowup,
              },
              signal
            )) {
              if (ev.type === "progress") {
                yield { type: "progress" as const, message: ev.message, provider: adapter.displayName };
              } else if (ev.type === "tool") {
                yield { type: "tool" as const, name: ev.name, status: ev.status, details: ev.details };
              } else if (ev.type === "confirm_required") {
                yield ev;
              } else if (ev.type === "token") {
                fullText += ev.text;
                yield { type: "token" as const, text: ev.text };
              } else if (ev.type === "done") {
                fullText = ev.fullText || fullText;
              } else if (ev.type === "error") {
                failedMsg = ev.error;
              }
            }
          };
          try {
            for (let attempt = 0; attempt < 2; attempt++) {
              for await (const ev of runAdapterOnce(attempt === 1)) {
                if (ev.type === "progress") {
                  this.inspector.recordToolEvent(taskRun.runId, adapter.displayName, "running", ev.message);
                  yield ev;
                } else if (ev.type === "tool") {
                  this.inspector.recordToolEvent(taskRun.runId, ev.name, ev.status, ev.details);
                  yield ev;
                } else if (ev.type === "confirm_required") {
                  const { requestId: jarvisRequestId } = this.requestConfirmation({
                    sessionId: session.id,
                    opencodeSessionId: ev.sessionRef,
                    opencodeRequestId: ev.requestId,
                    action: ev.action,
                    details: ev.details,
                    resources: ev.resources,
                    signal,
                  });
                  yield { type: "confirm_required", action: ev.action, details: ev.details, requestId: jarvisRequestId };
                } else {
                  yield ev;
                }
              }
              const needsElevated =
                attempt === 0 &&
                !elevatedRetried &&
                !signal?.aborted &&
                !decision.reviewOnly &&
                selectedAgent.executionMode !== "review" &&
                /asked for permission|needs someone at the terminal/i.test(failedMsg);
              if (!needsElevated) break;
              elevatedRetried = true;
              const { requestId: permId, promise: permPromise } = this.requestConfirmation({
                sessionId: session.id,
                action: `${adapter.stationId}_full_access`,
                details: `${adapter.displayName} requested elevated permission in ${workspaceDir}. Retry once in full-access mode?`,
                signal,
              });
              yield {
                type: "confirm_required",
                action: `${adapter.stationId}_full_access`,
                details: `${adapter.displayName} asked for permission that cannot be answered in headless 'auto' mode.\n\nAllow retrying ONCE in 'full-access' mode inside:\n${workspaceDir}?`,
                requestId: permId,
                allowAlways: false,
              };
              const approved = await permPromise;
              signal?.throwIfAborted();
              if (approved === "reject") {
                break;
              }
            }
          } finally {
            this.registry.markTaskFinished(chosen.stationId, chosen.modelId);
          }

          const latencyMs = Date.now() - started;
          this.registry.recordOutcome({
            stationId: chosen.stationId,
            providerId: chosen.providerId,
            modelId: chosen.modelId,
            taskCategory: selectedAgent.taskCategory,
            success: !failedMsg && !signal?.aborted,
            latencyMs,
            error: failedMsg || undefined,
          });
          if (failedMsg) {
            this.inspector.failRun(taskRun.runId, failedMsg);
            yield { type: "error", error: failedMsg };
            return;
          }
          this.contextMgr.addTurn(session.id, "user", raw, "AGENT");
          this.contextMgr.addTurn(session.id, "assistant", fullText, "AGENT");
          this.inspector.completeRun(taskRun.runId, fullText);
          yield { type: "done", fullText };
          return;
        }
      }

      // PATH 3: FAST PATH (Cloud chat / configured gateway) + explicit Antigravity / DeepAI fallback
      if (decision.route === "FAST" || (decision.route === "AGENT" && (this.deepai || decision.codingStation === "antigravity"))) {
        const operation = decision.route === "AGENT" ? "Selecting a coding agent" : "Preparing " + this.fastModel.name;
        this.inspector.updateOperation(taskRun.runId, operation);
        yield { type: "progress", message: operation };
        let fullText = "";

        const concisionLevel = classifyConcisionLevel(raw, { route: decision.route });
        const chatMessages = this.contextMgr.buildPromptMessages(raw, session.id, {
          systemPrompt: getSystemPrompt(this.config.personality.userTitle, this.config.personality.conciseByDefault, concisionLevel),
          maxTurns: 6,
          activeProject: activeProjectId,
        });

        const executor = (!this.serviceMode || this.config.orchestration.allowHostAgents === true) && decision.codingStation === "antigravity" ? this.antigravity : decision.route === "AGENT" ? this.deepai! : this.fastModel;
        const enableFastTools = decision.route === "FAST" && executor === this.cloudChat && delegationDepth === 0;
        for await (const ev of executor.chat(
          {
            messages: chatMessages,
            agent: decision.route === "AGENT",
            codingFollowup,
            workspace: projectObj?.path,
            sessionId: session.id,
            projectId: activeProjectId,
            ...(enableFastTools ? { tools: FAST_CHAT_TOOLS, toolChoice: "auto" as const } : {}),
          },
          signal
        )) {
          if (ev.type === "tool_call" && ev.toolCalls?.length) {
            const call: ToolCallRequest = ev.toolCalls[0];
            if (call.name === "check_station_status") {
              const stations = this.registry.getStations();
              const lines = stations.map((s) => {
                const quota = s.quota?.known && s.quota.remainingPct !== null ? `${s.quota.remainingPct}% quota` : "quota unknown";
                return `- **${s.displayName}**: ${s.availabilityStatus} (${s.models.length} model(s), ${quota})`;
              });
              const statusMsg = lines.join("\n") || "No coding stations registered yet.";
              this.contextMgr.addTurn(session.id, "user", raw, "FAST");
              this.contextMgr.addTurn(session.id, "assistant", statusMsg, "FAST");
              this.inspector.completeRun(taskRun.runId, statusMsg);
              yield { type: "done", fullText: statusMsg };
              return;
            }
            if (call.name === "delegate_task") {
              const goal = typeof call.arguments.goal === "string" ? call.arguments.goal.trim() : "";
              const reqStation = typeof call.arguments.station === "string" && call.arguments.station !== "auto" ? (call.arguments.station as StationId) : undefined;
              const reqMode = call.arguments.mode === "orchestrated" || call.arguments.mode === "review" ? call.arguments.mode : "single_agent";
              const readOnly = call.arguments.readOnly === true || reqMode === "review";
              if (!goal) {
                const err = "Delegation skipped: no task goal was provided.";
                this.inspector.failRun(taskRun.runId, err);
                yield { type: "error", error: err };
                return;
              }
              if (reqStation === "adcode" || reqStation === "freebuff") {
                const label = reqStation === "adcode" ? "ADCode" : "Freebuff";
                const msg = `${label} is manual-only (no verified public headless CLI). Ready-to-paste brief:\n\nProject: ${projectObj?.name || projectMeta.name} (${workspaceDir})\nTask: ${goal}\n\nOpen Settings → Stations to launch ${label}.`;
                this.contextMgr.addTurn(session.id, "user", raw, "AGENT");
                this.contextMgr.addTurn(session.id, "assistant", msg, "AGENT");
                this.inspector.completeRun(taskRun.runId, msg);
                yield { type: "done", fullText: msg };
                return;
              }
              if (!readOnly) {
                const { requestId: permId, promise: permPromise } = this.requestConfirmation({
                  sessionId: session.id,
                  action: "delegate_task",
                  details: `Delegate editing task to ${reqStation || "auto-selected coding agent"} in ${workspaceDir}: ${goal.slice(0, 140)}`,
                  signal,
                });
                yield {
                  type: "confirm_required",
                  action: "delegate_task",
                  details: `Allow delegating file-editing task to ${reqStation || "best available agent"} in ${workspaceDir}?\n\n${goal.slice(0, 200)}`,
                  requestId: permId,
                  allowAlways: false,
                };
                const approved = await permPromise;
                signal?.throwIfAborted();
                if (approved === "reject") {
                  const declined = "Delegation cancelled.";
                  this.contextMgr.addTurn(session.id, "user", raw, "FAST");
                  this.contextMgr.addTurn(session.id, "assistant", declined, "FAST");
                  this.inspector.completeRun(taskRun.runId, declined);
                  yield { type: "done", fullText: declined };
                  return;
                }
              }
              const stationAlias = reqStation === "deepai-code" ? "deepai" : reqStation;
              const delegatedPrefix = stationAlias
                ? `Ask ${stationAlias} to ${reqMode === "review" && !/\b(?:review|audit|plan|inspect)\b/i.test(goal) ? "review: " : ""}${goal}`
                : reqMode === "orchestrated"
                  ? `Orchestrate ${goal}`
                  : readOnly
                    ? `Review in project (read-only): ${goal}`
                    : `Please implement in project: ${goal}`;
              this.inspector.completeRun(taskRun.runId, `Delegated to ${reqStation || reqMode}`);
              for await (const subEv of this.processInput(delegatedPrefix, session.id, activeProjectId, signal, false, delegationDepth + 1, requestId)) {
                yield subEv;
              }
              return;
            }
          }
          if (ev.type === "progress") {
            if (ev.text) this.inspector.recordToolEvent(taskRun.runId, "provider", "running", ev.text);
            yield { type: "progress", message: ev.text || "Working…", provider: ev.provider };
          } else if (ev.type === "token" && ev.text) {
            fullText += ev.text;
            yield { type: "token", text: ev.text };
          } else if (ev.type === "done") {
            const finalAns = ev.fullText || fullText;
            this.contextMgr.addTurn(session.id, "user", raw, decision.route);
            this.contextMgr.addTurn(session.id, "assistant", finalAns, decision.route);
            this.inspector.completeRun(taskRun.runId, finalAns);
            yield { type: "done", fullText: finalAns, lengthLimited: ev.lengthLimited };
            return;
          } else if (ev.type === "error") {
            this.inspector.failRun(taskRun.runId, ev.error || "Fast model error");
            yield { type: "error", error: ev.error || "Fast model error" };
            return;
          }
        }
        return;
      }

      // PATH 4C: Explicit station adapter execution (Codex / OpenCode) when requested directly
      if (decision.route === "AGENT" && decision.codingStation) {
        const adapter = this.registry.getAdapter(decision.codingStation);
        if (adapter && adapter.automationMode !== "manual_only") {
          let fullText = "";
          let failedMsg = "";
          for await (const ev of adapter.executeTask(
            {
              prompt: raw,
              workspace: workspaceDir,
              readOnly: decision.reviewOnly,
              jarvisSessionId: session.id,
              projectId: activeProjectId,
            },
            signal
          )) {
            if (ev.type === "progress") yield { type: "progress", message: ev.message, provider: adapter.displayName };
            else if (ev.type === "tool") yield { type: "tool", name: ev.name, status: ev.status, details: ev.details };
            else if (ev.type === "token") {
              fullText += ev.text;
              yield { type: "token", text: ev.text };
            } else if (ev.type === "done") {
              fullText = ev.fullText || fullText;
            } else if (ev.type === "error") {
              failedMsg = ev.error;
            }
          }
          if (failedMsg) {
            this.inspector.failRun(taskRun.runId, failedMsg);
            yield { type: "error", error: failedMsg };
            return;
          }
          this.contextMgr.addTurn(session.id, "user", raw, "AGENT");
          this.contextMgr.addTurn(session.id, "assistant", fullText, "AGENT");
          this.inspector.completeRun(taskRun.runId, fullText);
          yield { type: "done", fullText };
          return;
        }
      }

      // PATH 4D: OpenCode AgentDispatcher path
      if (decision.route === "AGENT") {
        let agentFinalText = "";
        for await (const ev of this.agentDispatcher.executeTask(raw, session.id, activeProjectId, signal)) {
          if (ev.type === "confirm_required") {
            const { requestId: jarvisRequestId } = this.requestConfirmation({
              sessionId: session.id,
              opencodeSessionId: ev.opencodeSessionId,
              opencodeRequestId: ev.requestId,
              action: ev.action,
              details: ev.details,
              resources: ev.resources,
              signal,
            });
            yield {
              type: "confirm_required",
              action: ev.action,
              details: ev.details,
              requestId: jarvisRequestId,
            };
          } else if (ev.type === "progress") {
            this.inspector.updateOperation(taskRun.runId, ev.message);
            yield { type: "progress", message: ev.message };
          } else if (ev.type === "tool_activity") {
            this.inspector.recordToolEvent(taskRun.runId, ev.tool, ev.status);
            yield { type: "tool", name: ev.tool, status: ev.status };
          } else if (ev.type === "token") {
            yield { type: "token", text: ev.text };
          } else if (ev.type === "done") {
            agentFinalText = ev.fullText;
            this.inspector.completeRun(taskRun.runId, agentFinalText);
            yield { type: "done", fullText: agentFinalText };
          } else if (ev.type === "error") {
            this.inspector.failRun(taskRun.runId, ev.error);
            yield { type: "error", error: ev.error };
          }
        }
        if (agentFinalText) {
          this.contextMgr.addTurn(session.id, "user", raw, "AGENT");
          this.contextMgr.addTurn(session.id, "assistant", agentFinalText, "AGENT");
        }
        return;
      }
    } finally {
      if (signal?.aborted && this.inspector.getRun(taskRun.runId)?.status === "running") {
        this.inspector.failRun(taskRun.runId, "Stopped by user", "cancelled");
      }
    }
  }

  public async recoverSession(sessionId: string): Promise<RecoveryResult> {
    return await this.inspector.recoverSession(sessionId, this.opencode);
  }

  private isShutdown = false;

  public async shutdown(): Promise<void> {
    if (this.isShutdown) return;
    this.isShutdown = true;
    this.logger.info("Shutting down JARVIS Core.");
    this.registry.close();
    this.pulse.stop();
    this.voice.interrupt();
    if (this.voice.neuralProvider && (this.voice.neuralProvider as any).shutdown) {
      await (this.voice.neuralProvider as any).shutdown().catch(() => {});
    }
    this.db.close();
  }
}
