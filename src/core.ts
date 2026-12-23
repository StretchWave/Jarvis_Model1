/**
 * JARVIS Central Controller Core
 * 
 * Orchestrates all 4 Execution Paths:
 * 1. DIRECT: Deterministic OS/PC tools (zero LLM overhead)
 * 2. SEARCH: Independent web search & source extraction
 * 3. FAST: Configurable conversational LLM
 * 4. AGENT: Deep reasoning & coding with local OpenCode
 */

import path from "node:path";
import { mkdirSync } from "node:fs";
import { loadConfig, saveConfig, compareSemver, type JarvisConfig } from "./config.ts";
import { Logger, rootLogger } from "./logger.ts";
import { Database } from "./database.ts";
import { Router, topicRequest, type RoutingDecision } from "./router.ts";
import { OpenCodeClient, type OpenCodeModelRef, modelSupportsVariant } from "./opencode_client.ts";
import { SessionManager } from "./session_manager.ts";
import { MemoryManager } from "./memory/memory_manager.ts";
import { PermissionManager, type PermissionCheckResult } from "./permissions.ts";
import { DirectTools } from "./tools/direct_tools.ts";
import { WebSearchEngine, type SearchResult } from "./search.ts";
import { type ModelProvider } from "./models/provider.ts";
import { DeepAICodeProvider } from "./models/deepai_code.ts";
import { LocalChat } from "./models/local_chat.ts";
import { AntigravityReview } from "./models/antigravity.ts";
import { createModelExecutor } from "./models/factory.ts";
import { AgentDispatcher, type AgentEvent } from "./agent/agent_dispatcher.ts";
import { VoiceService } from "./voice/voice_service.ts";
import { ConversationContextManager } from "./context/conversation_context.ts";
import { SkillRegistry } from "./skills/registry.ts";
import { RunInspector, type TaskRun, type RecoveryResult } from "./inspector/run_inspector.ts";
import { getSystemPrompt, classifyConcisionLevel, sanitizeResponseForPersona } from "./personality.ts";
import { ArtifactManager } from "./artifacts/artifact_manager.ts";
import { ProactivePulse } from "./proactive/pulse.ts";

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
  public readonly deepai?: DeepAICodeProvider;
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

  constructor(customConfigPath?: string) {
    this.configPath = customConfigPath || path.resolve(process.cwd(), "jarvis.config.json");
    this.config = loadConfig(customConfigPath);
    this.logger = new Logger("JarvisCore", this.config.logging.level, this.config.logging.format);
    this.db = new Database(this.config.databasePath, this.logger);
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
      enabled: this.config.proactivePulse?.enabled ?? false,
      intervalMs: this.config.proactivePulse?.intervalMs,
    });

    const root = this.config.deepai?.workspaceRoot;
    const workspace = root ? path.resolve(path.dirname(this.configPath), root) : path.join(this.config.dataDir, "deepai-workspace");
    this.antigravity = new AntigravityReview(this.config.modelGateway === "deepai-code" ? workspace : path.dirname(this.configPath));
    if (this.config.modelGateway === "deepai-code") {
      if (!root) mkdirSync(workspace, { recursive: true });
      this.deepai = new DeepAICodeProvider(workspace, this.config.deepai?.selection, this.config.deepai?.adaptiveCoding);
    }
    this.fastModel = this.deepai && LocalChat.installed() && this.config.localChat !== false
      ? new LocalChat(this.logger) : this.deepai || createModelExecutor({
      config: this.config,
      client: this.opencode,
      sessionMgr: this.sessionMgr,
      profileType: "fast",
      logger: this.logger,
    });
  }

  public async initialize(): Promise<void> {
    this.logger.info(`Initializing JARVIS Core v${this.config.version}...`);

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

      // 1. Validate configured OpenCode model profiles
      try {
        const availableModels = await this.opencode.listModels();
        const fastTarget = `${this.config.models.fast.providerID}/${this.config.models.fast.modelID}`;
        const agentTarget = `${this.config.models.agent.providerID}/${this.config.models.agent.modelID}`;

        const hasFast = availableModels.some((m) => `${m.providerID}/${m.id}` === fastTarget || m.id === this.config.models.fast.modelID);
        const hasAgent = availableModels.some((m) => `${m.providerID}/${m.id}` === agentTarget || m.id === this.config.models.agent.modelID);

        if (hasFast) {
          this.logger.info(`Verified FAST model profile: ${fastTarget}`);
        } else {
          this.logger.warn(`Configured FAST model '${fastTarget}' not found in OpenCode catalog (${availableModels.length} models available).`);
        }

        if (hasAgent) {
          this.logger.info(`Verified AGENT model profile: ${agentTarget}`);
        } else {
          this.logger.warn(`Configured AGENT model '${agentTarget}' not found in OpenCode catalog.`);
        }
      } catch (err: any) {
        this.logger.warn("OpenCode model catalog check failed:", { error: err.message });
      }

      // 2. Validate configured OpenCode agent profile
      try {
        const availableAgents = await this.opencode.listAgents({ primaryOnly: true });
        const targetAgent = this.config.models.agent.agentID || "build";
        const hasAgentId = availableAgents.some((a) => a.id === targetAgent);

        if (hasAgentId) {
          this.logger.info(`Verified AGENT primary agent: ${targetAgent}`);
        } else {
          this.logger.warn(`Configured primary agent '${targetAgent}' not found in OpenCode agents catalog (${availableAgents.map((a) => a.id).join(", ")}).`);
        }
      } catch (err: any) {
        this.logger.warn("OpenCode agent catalog check failed:", { error: err.message });
      }

      // 3. Reconcile active session model/agent state across startup (Requirements 10 & 14)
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
            this.logger.info(`Reconciling session model from ${currentModel ? `${currentModel.providerID}/${currentModel.id}` : "none"} to ${targetModel.providerID}/${targetModel.id}...`);
            try {
              await this.opencode.switchSessionModel(ocSessionId, targetModel);
              this.logger.info(`Session model successfully reconciled to ${targetModel.providerID}/${targetModel.id}`);
            } catch (switchErr: any) {
              this.logger.error(`Startup model reconciliation failed for session ${ocSessionId}: ${switchErr.message}`);
            }
          } else {
            this.logger.info(`Session model already aligned with configured FAST model (${targetModel.providerID}/${targetModel.id})`);
          }

          const targetAgent = this.config.models.agent.agentID || "build";
          if (currentAgent !== targetAgent) {
            this.logger.info(`Reconciling session agent from "${currentAgent}" to "${targetAgent}"...`);
            try {
              await this.opencode.switchSessionAgent(ocSessionId, targetAgent);
              this.logger.info(`Session agent successfully reconciled to "${targetAgent}"`);
            } catch (agentErr: any) {
              this.logger.error(`Startup agent reconciliation failed for session ${ocSessionId}: ${agentErr.message}`);
            }
          } else {
            this.logger.info(`Session agent already aligned with configured AGENT agent ("${targetAgent}")`);
          }
        }
      } catch (err: any) {
        this.logger.error(`Startup session reconciliation failed: ${err.message}`);
      }
    } else {
      // Diagnostic human-readable error reporting (Requirement 19)
      if (!cliFound) {
        this.logger.error("OpenCode is not installed on this system or the CLI executable could not be resolved. Please install OpenCode or configure OPENCODE_CLI_PATH.");
      } else if (!daemonStarted && this.config.opencode.spawnIfDown) {
        this.logger.error(`OpenCode daemon failed to start via ${cliFound}. Please run 'opencode service start' or 'npm run daemon:opencode' manually.`);
      } else {
        this.logger.warn(`OpenCode daemon not currently connected: ${ocHealth.error}`);
      }
    }
  }

  public updateModels(
    models: { fast?: any; agent?: any; agentWeight?: number; creativityWeight?: number },
    persist: boolean = true
  ): void {
    if (!persist) {
      return;
    }
    if (models.fast) {
      this.config.models.fast = { ...this.config.models.fast, ...models.fast };
      this.fastModel = this.deepai ? this.fastModel : createModelExecutor({
        config: this.config,
        client: this.opencode,
        sessionMgr: this.sessionMgr,
        profileType: "fast",
        logger: this.logger,
      });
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
      this.logger.info(`Updated active AGENT model to ${this.config.models.agent.providerID}/${this.config.models.agent.modelID} (agent: ${this.config.models.agent.agentID || "build"})`);
    }
    if (typeof models.agentWeight === "number") {
      this.config.models.agentWeight = models.agentWeight;
      this.router.setAgentWeight(models.agentWeight);
      this.logger.info(`Updated router agent weight to ${models.agentWeight}`);
    }

    try {
      saveConfig(this.config, this.configPath);
      this.logger.info(`Persisted configuration to ${this.configPath}`);
    } catch (err: any) {
      this.logger.error(`Failed to persist configuration to ${this.configPath}: ${err.message}`);
      throw err;
    }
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

    const rejectOnAbort = () => { this.confirmAction(jarvisRequestId, "reject"); };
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

    let dec: "once" | "always" | "reject";
    if (typeof decision === "boolean") {
      dec = decision ? "once" : "reject";
    } else {
      dec = decision;
    }

    this.pendingPermissions.delete(pending.jarvisRequestId);
    pending.resolve(dec);

    if (pending.opencodeSessionId && pending.opencodeRequestId) {
      this.opencode.replyPermission(pending.opencodeSessionId, pending.opencodeRequestId, dec).catch((err) => {
        this.logger.warn(`Failed sending OpenCode permission reply for ${pending.opencodeRequestId}:`, err);
      });
    }
    return true;
  }

  private async waitForConfirmation(requestId: string, timeoutMs: number = 30000): Promise<boolean> {
    const { promise } = this.requestConfirmation({
      sessionId: "direct",
      action: requestId,
      details: `Permission requested for direct action ${requestId}`,
      timeoutMs,
    });
    const decision = await promise;
    return decision !== "reject";
  }

  /**
   * Main interaction pipeline: Routes input and executes through the appropriate path.
   */
  public async *processInput(
    userInput: string,
    sessionId?: string,
    projectId?: string,
    signal?: AbortSignal,
    webSearch = false
  ): AsyncIterable<JarvisEvent> {
    const raw = userInput.trim();
    if (!raw) return;

    // 1. Get or create active session
    const session = sessionId ? this.db.getSession(sessionId) || (await this.sessionMgr.getOrCreateActiveSession("general", projectId)) : await this.sessionMgr.getOrCreateActiveSession("general", projectId);
    if (projectId || session.project_id) {
      this.contextMgr.setProject(session.id, projectId || session.project_id);
    }

    // 2. Intelligent Directive Processing (Memory & Tasks)
    signal?.throwIfAborted();
    const directive = webSearch ? {} : this.memoryMgr.processDirectives(raw, projectId || session.project_id);
    const acknowledgement = directive.storedMemory ? `Remembered: ${directive.storedMemory.content}`
      : directive.createdTask ? `Added to Tasks: ${directive.createdTask.title}` : null;

    // 3. Routing
    let decision: RoutingDecision = acknowledgement
      ? { route: "DIRECT", confidence: 1, reason: "Saved a local workspace directive", latencyMs: 0 }
      : this.router.route(raw);
    if (webSearch && decision.route !== "SEARCH") decision = { ...decision, route: "SEARCH", searchQuery: raw, reason: "Web search selected" };
    const recent = this.db.getRecentConversationTurns(session.id, 2);
    if ((decision.route === "FAST" || (decision.route === "SEARCH" && decision.reason !== "Explicit web search prefix")) && recent.at(-1)?.content === topicRequest && recent.at(-1)?.route === "SEARCH") {
      decision = { ...decision, route: "SEARCH", searchQuery: raw, google: this.router.route(recent[0].content).google, reason: "Search topic supplied" };
    }
    const codingFollowup = decision.route === "FAST" && /^(?:please )?(?:continue|go ahead|do it|apply (?:it|that|the (?:fix|patch|change))|try again|run them|fix it)[.!]?$/i.test(raw)
      && this.db.getRecentConversationTurns(session.id, 1)[0]?.route === "AGENT";
    if (codingFollowup) decision = { ...decision, route: "AGENT", reason: "Continuing the previous coding task" };
    yield {
      type: "route",
      route: decision.route,
      reason: decision.reason,
      latencyMs: decision.latencyMs,
    };
    if (decision.route === "AGENT" && decision.reviewOnly && this.deepai &&
        (this.config.deepai?.adaptiveCoding ?? !this.config.deepai?.selection)) {
      yield { type: "progress", message: "Checking review agent availability…" };
      if (await this.antigravity.canReview(signal)) decision.codingStation = "antigravity";
    }

    // 4. Initialize Run Inspector tracking
    const taskRun = this.inspector.startRun({
      sessionId: session.id,
      route: decision.route,
      modelProvider: decision.codingStation ? this.antigravity.name : decision.route === "FAST" ? this.fastModel.name : (decision.route === "AGENT" ? this.deepai?.name || "OpenCode" : undefined),
      initialOperation: `Routing: ${decision.route}`,
    });

    try {
      signal?.throwIfAborted();
      // =====================================================================
      // PATH 1: DIRECT PATH (Deterministic OS/PC operations)
      // =====================================================================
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

        // Permission Check
        const permCheck = this.perms.evaluate(act.type, act.payload);
        if (!permCheck.allowed && permCheck.requiresPrompt) {
          const { requestId: reqId, promise: permPromise } = this.requestConfirmation({
            sessionId: session.id,
            action: act.type,
            details: permCheck.reason,
            signal,
          });

          yield {
            type: "confirm_required",
            action: act.type,
            details: permCheck.reason,
            requestId: reqId,
            allowAlways: false,
          };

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

      // =====================================================================
      // PATH 2: SEARCH PATH (Factual web queries)
      // =====================================================================
      if (decision.route === "SEARCH") {
        this.inspector.updateOperation(taskRun.runId, "Searching the web for fresh information");
        yield { type: "progress", message: "Searching the web for fresh information..." };
        let q = decision.searchQuery ?? raw;
        if (/^(?:(?:for|about) )?(?:it|this|that|this topic|that topic)$/i.test(q)) {
          const prior = recent.find(turn => turn.role === "user");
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
        const cleanedAnswer = decision.google ? ["Google results", "https://www.google.com/search?q=" + encodeURIComponent(q), "Web lookup · DuckDuckGo / Wikipedia", summary].join("\n\n") : summary;

        this.inspector.recordToolEvent(taskRun.runId, "web_search", "completed", q);
        this.contextMgr.addTurn(session.id, "user", raw, "SEARCH");
        const links = searchRes.sources.map(source => source.url).filter(url => /^https?:\/\//i.test(url));
        const transcript = links.length ? [cleanedAnswer, "Sources", ...links].join("\n\n") : cleanedAnswer;
        this.contextMgr.addTurn(session.id, "assistant", transcript, "SEARCH");
        this.inspector.completeRun(taskRun.runId, cleanedAnswer);

        yield { type: "token", text: cleanedAnswer };
        yield { type: "done", fullText: cleanedAnswer, sources: searchRes.sources };
        return;
      }

      // =====================================================================
      // PATH 3: FAST PATH (Conversations, definitions, small talk)
      // =====================================================================
      if (decision.route === "FAST" || (decision.route === "AGENT" && (this.deepai || decision.codingStation))) {
        const operation = decision.route === "AGENT" ? "Selecting a coding agent" : "Preparing " + this.fastModel.name;
        this.inspector.updateOperation(taskRun.runId, operation);
        yield { type: "progress", message: operation };
        let fullText = "";

        const concisionLevel = classifyConcisionLevel(raw, { route: decision.route });
        const chatMessages = this.contextMgr.buildPromptMessages(raw, session.id, {
          systemPrompt: getSystemPrompt(this.config.personality.userTitle, this.config.personality.conciseByDefault, concisionLevel),
          maxTurns: 6,
          activeProject: projectId || session.project_id,
        });

        const executor = decision.codingStation ? this.antigravity : decision.route === "AGENT" ? this.deepai! : this.fastModel;
        for await (const ev of executor.chat({
          messages: chatMessages,
          agent: decision.route === "AGENT",
          codingFollowup,
          workspace: (projectId || session.project_id) ? this.memoryMgr.getProject((projectId || session.project_id)!)?.path : undefined,
          sessionId: session.id,
          projectId: projectId || session.project_id,
        }, signal)) {
          if (ev.type === "progress") {
            if (ev.text) this.inspector.recordToolEvent(taskRun.runId, "provider", "running", ev.text);
            yield { type: "progress", message: ev.text || "Working…", provider: ev.provider };
          }
          else if (ev.type === "token" && ev.text) {
            fullText += ev.text;
            yield { type: "token", text: ev.text };
          } else if (ev.type === "done") {
            // Brevity is set in the prompt. Keep the answer intact once the user has seen it.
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

      // =====================================================================
      // PATH 4: AGENT PATH (Deep reasoning, OpenCode coding & project tools)
      // =====================================================================
      if (decision.route === "AGENT") {
        let agentFinalText = "";

        for await (const ev of this.agentDispatcher.executeTask(raw, session.id, projectId, signal)) {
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
    if (this.fastModel instanceof LocalChat) this.fastModel.close();
    this.logger.info("Shutting down JARVIS Core.");
    this.pulse.stop();
    this.voice.interrupt();
    if (this.voice.neuralProvider && (this.voice.neuralProvider as any).shutdown) {
      await (this.voice.neuralProvider as any).shutdown().catch(() => {});
    }
    this.db.close();
  }
}
