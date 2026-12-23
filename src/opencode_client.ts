/**
 * JARVIS OpenCode Local Client
 * 
 * Communicates strictly with the local OpenCode daemon via official HTTP REST & SSE.
 * Dynamic discovery via service.json (port and credentials are never hard-coded).
 * Implements bounded timeouts, robust service resolution, canonical prompt protocol,
 * strict model/agent switching, and real agent/model discovery.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawn } from "node:child_process";
import { Logger } from "./logger.ts";
import { compareSemver, findOpenCodeCli, type OpenCodeModelProfile } from "./config.ts";

export interface ServiceInfo {
  url: string;
  pid: number;
  version: string;
  password?: string;
}

export interface OpenCodeHealth {
  ok: boolean;
  url?: string;
  version?: string;
  pid?: number;
  error?: string;
}

export interface OpenCodeModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export interface OpenCodeModelInfo {
  id: string;
  modelID: string;
  providerID: string;
  name: string;
  family?: string;
  capabilities?: {
    tools?: boolean;
    input?: string[];
    output?: string[];
  };
  variants?: any[];
  status?: string;
  enabled?: boolean;
  cost?: any[];
  limit?: {
    context?: number;
    output?: number;
  };
}

/**
 * Reusable helper to validate whether a model catalog entry supports a requested variant.
 * Implements strict variant semantics:
 * - No variant requested or "default" -> true
 * - Model explicitly supports arbitrary variants -> true
 * - Model has no declared variants -> false (for non-default variant)
 * - Declared variant in catalog -> true
 * - Undeclared variant -> false
 */
export function modelSupportsVariant(model: any, variant?: string): boolean {
  if (!variant || variant === "default") {
    return true;
  }
  if (model?.supportsArbitraryVariants === true) {
    return true;
  }
  const variants = model?.variants;
  if (!variants || !Array.isArray(variants) || variants.length === 0) {
    return false;
  }
  for (const v of variants) {
    if (v === "*") return true;
    if (typeof v === "string") {
      if (v.toLowerCase() === variant.toLowerCase()) return true;
    } else if (v && typeof v === "object" && typeof v.id === "string") {
      if (v.id.toLowerCase() === variant.toLowerCase()) return true;
    }
  }
  return false;
}

export type ModelCostTier = "FREE" | "PAID" | "UNKNOWN";

export interface ModelCostClassification {
  tier: ModelCostTier;
  label: string;
  description: string;
}

/**
 * Classifies model cost from actual OpenCode catalog metadata.
 * Does NOT assume opencode provider is always free or cloud is always paid.
 * Returns UNKNOWN / "Cost information unavailable" when metadata is insufficient.
 */
export function getModelCostTier(model: any): ModelCostClassification {
  if (!model) {
    return { tier: "UNKNOWN", label: "Unknown", description: "Cost information unavailable" };
  }

  // 1. Explicit cost / pricing in metadata
  const cost = model.cost || model.pricing;
  if (cost && typeof cost === "object") {
    const inputCost = typeof cost.input === "number"
      ? cost.input
      : (typeof cost.prompt === "number" ? cost.prompt : (typeof cost.read === "number" ? cost.read : undefined));
    const outputCost = typeof cost.output === "number"
      ? cost.output
      : (typeof cost.completion === "number" ? cost.completion : (typeof cost.write === "number" ? cost.write : undefined));

    if (inputCost === 0 && (outputCost === 0 || outputCost === undefined)) {
      return { tier: "FREE", label: "Free", description: "Zero-cost model" };
    }
    if ((inputCost !== undefined && inputCost > 0) || (outputCost !== undefined && outputCost > 0)) {
      return { tier: "PAID", label: "Paid", description: "Usage billed per token" };
    }
  }

  // 2. Explicit boolean free flag
  if (typeof model.free === "boolean") {
    return model.free
      ? { tier: "FREE", label: "Free", description: "Free Tier" }
      : { tier: "PAID", label: "Paid", description: "Paid model" };
  }

  // 3. Explicit tier string in metadata
  if (typeof model.tier === "string") {
    const t = model.tier.toLowerCase();
    if (t === "free") return { tier: "FREE", label: "Free", description: "Free Tier" };
    if (t === "paid" || t === "premium" || t === "pro") return { tier: "PAID", label: "Paid", description: "Paid model" };
  }

  // 4. Upstream tags in catalog
  if (Array.isArray(model.tags)) {
    const tagsLower = model.tags.map((tag: any) => String(tag).toLowerCase());
    if (tagsLower.includes("free")) {
      return { tier: "FREE", label: "Free", description: "Free Tier" };
    }
    if (tagsLower.includes("paid") || tagsLower.includes("commercial")) {
      return { tier: "PAID", label: "Paid", description: "Paid model" };
    }
  }

  // 5. Default when OpenCode does not provide enough info:
  // Show "Cost information unavailable" - do not invent pricing or assume free/local.
  return { tier: "UNKNOWN", label: "Unknown", description: "Cost information unavailable" };
}

/**
 * Reusable helper to validate a configured model profile against the live OpenCode catalog.
 * Validates catalog availability, model existence, and variant support.
 */
export async function validateModelProfileAgainstCatalog(
  client: OpenCodeClient,
  profile: OpenCodeModelProfile,
  profileName: "FAST" | "AGENT"
): Promise<{ ok: boolean; error?: string; model?: OpenCodeModelInfo }> {
  let catalog: OpenCodeModelInfo[];
  try {
    catalog = await client.listModels();
  } catch (err: any) {
    return {
      ok: false,
      error: `Failed to load OpenCode model catalog for ${profileName} model validation: ${err.message}`,
    };
  }

  if (catalog.length === 0) {
    return {
      ok: false,
      error: `OpenCode model catalog is empty. Cannot execute ${profileName} request.`,
    };
  }

  const match = catalog.find(
    (m) =>
      m.providerID === profile.providerID &&
      (m.id === profile.modelID || m.modelID === profile.modelID)
  );

  if (!match) {
    return {
      ok: false,
      error: `Configured ${profileName} model "${profile.providerID}/${profile.modelID}" is not available in OpenCode catalog (${catalog.length} models installed).`,
    };
  }

  if (profile.variant && !modelSupportsVariant(match, profile.variant)) {
    return {
      ok: false,
      error: `Variant "${profile.variant}" is not supported for ${profileName} model "${profile.providerID}/${profile.modelID}".`,
    };
  }

  return { ok: true, model: match };
}

export interface OpenCodeAgentInfo {
  id: string;
  name: string;
  description?: string;
  mode: "primary" | "subagent" | "all" | string;
  hidden?: boolean;
  disabled?: boolean;
  tools?: string[];
  permissions?: any;
  model?: OpenCodeModelRef;
}

export interface PromptSessionRequest {
  text: string;
  files?: any[];
  agents?: any[];
  delivery?: "steer" | "queue";
  resume?: boolean;
}

export interface SendMessageOptions {
  model?: OpenCodeModelRef;
  agent?: string;
  files?: any[];
  delivery?: "steer" | "queue";
  resume?: boolean;
}

export interface RequestOptions {
  method?: string;
  body?: any;
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type OpenCodeStreamEvent =
  | { type: "token"; text: string }
  | { type: "progress"; message: string }
  | { type: "tool_activity"; tool: string; status: "started" | "running" | "completed" }
  | { type: "permission_request"; requestId: string; sessionId: string; action: string; details?: string; resources?: string[] }
  | { type: "done"; fullText: string }
  | { type: "error"; error: string };

export class OpenCodeError extends Error {
  public status: number;
  public code?: string;
  public details?: any;

  constructor(message: string, status: number = 500, code?: string, details?: any) {
    super(message);
    this.name = "OpenCodeError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export class OpenCodeClient {
  private serviceFile: string;
  private logger: Logger;
  private serviceInfo: ServiceInfo | null = null;
  public connectTimeoutMs: number;
  public spawnIfDown: boolean;
  private disableGlobalDiscovery: boolean;
  public legacyProtocolMode: boolean = false;
  private promptSchema?: { service: string; flat: Promise<boolean> };

  private async expectsFlatPrompt(): Promise<boolean> {
    if (this.legacyProtocolMode) return true;
    const info = this.serviceInfo || await this.resolveService();
    if (!info) return false;
    const service = [info.url, info.pid, info.version].join("|");
    if (this.promptSchema?.service !== service) {
      const flat = this.request("/openapi.json", { timeoutMs: this.connectTimeoutMs })
        .then(spec => {
          const route = spec?.paths?.["/api/session/{sessionID}/prompt"]?.post;
          const schema = route?.requestBody?.content?.["application/json"]?.schema;
          return Array.isArray(schema?.required) && schema.required.includes("text");
        }).catch(() => false);
      this.promptSchema = { service, flat };
    }
    return this.promptSchema.flat;
  }
  private repliedPermissions: Set<string> = new Set<string>();

  constructor(
    serviceFileOrOptions?: string | {
      serviceFile?: string;
      connectTimeoutMs?: number;
      spawnIfDown?: boolean;
      cliPath?: string;
      disableGlobalDiscovery?: boolean;
      legacyProtocolMode?: boolean;
    },
    logger?: Logger,
    options?: {
      connectTimeoutMs?: number;
      spawnIfDown?: boolean;
      cliPath?: string;
      disableGlobalDiscovery?: boolean;
      legacyProtocolMode?: boolean;
    }
  ) {
    if (typeof serviceFileOrOptions === "object" && serviceFileOrOptions !== null) {
      this.serviceFile = serviceFileOrOptions.serviceFile || "";
      this.connectTimeoutMs = serviceFileOrOptions.connectTimeoutMs ?? 5000;
      this.spawnIfDown = serviceFileOrOptions.spawnIfDown ?? true;
      this.cliPath = serviceFileOrOptions.cliPath;
      this.disableGlobalDiscovery = Boolean(serviceFileOrOptions.disableGlobalDiscovery);
      this.legacyProtocolMode = Boolean(
        serviceFileOrOptions.legacyProtocolMode ||
        process.env.OPENCODE_LEGACY_PROTOCOL_MODE === "true"
      );
    } else {
      this.serviceFile = typeof serviceFileOrOptions === "string" ? serviceFileOrOptions : "";
      this.connectTimeoutMs = options?.connectTimeoutMs ?? 5000;
      this.spawnIfDown = options?.spawnIfDown ?? true;
      this.cliPath = options?.cliPath;
      this.disableGlobalDiscovery = Boolean(options?.disableGlobalDiscovery);
      this.legacyProtocolMode = Boolean(
        options?.legacyProtocolMode ||
        process.env.OPENCODE_LEGACY_PROTOCOL_MODE === "true"
      );
    }

    const log = logger || new Logger("OpenCodeClient", "info");
    this.logger = log.forComponent("OpenCodeClient");
  }

  public getServiceInfo(): ServiceInfo | null {
    return this.serviceInfo;
  }

  public setServiceInfo(info: ServiceInfo | null): void {
    this.serviceInfo = info;
  }

  /**
   * Search known local paths for the OpenCode CLI executable using semver resolution.
   */
  public findCliExecutable(): string | null {
    if (this.cliPath && fs.existsSync(this.cliPath)) {
      return this.cliPath;
    }
    const detected = findOpenCodeCli();
    return detected || null;
  }

  /**
   * Robust service resolution that never retains a stale dead service entry.
   * 1. Explicit configured service file if it exists and is healthy.
   * 2. Standard OpenCode shared service registration (~/.local/state/opencode/service.json).
   * 3. Revalidates the endpoint after discovery.
   * 4. If a discovered service is unhealthy, invalidates cached serviceInfo.
   * 5. Does not edit or delete OpenCode's service files.
   */
  public async resolveService(): Promise<ServiceInfo | null> {
    const candidates: string[] = [];

    // 1. Explicit configured service file
    if (this.serviceFile) {
      candidates.push(this.serviceFile);
    }

    // 2. Standard shared service registration path (unless global discovery disabled for testing)
    if (!this.disableGlobalDiscovery) {
      const sharedPath = path.join(os.homedir(), ".local", "state", "opencode", "service.json");
      if (!candidates.includes(sharedPath)) {
        candidates.push(sharedPath);
      }

      // Secondary fallback path
      const fallbackPath = path.join(os.homedir(), ".config", "opencode", "service.json");
      if (!candidates.includes(fallbackPath)) {
        candidates.push(fallbackPath);
      }
    }

    for (const candidate of candidates) {
      if (candidate && fs.existsSync(candidate)) {
        try {
          const raw = fs.readFileSync(candidate, "utf-8");
          const parsed = JSON.parse(raw);
          if (parsed && parsed.url) {
            const tempInfo: ServiceInfo = {
              url: parsed.url,
              pid: parsed.pid,
              version: parsed.version,
              password: parsed.password,
            };

            // Revalidate endpoint after discovery
            const isAlive = await this.testEndpointAlive(tempInfo);
            if (isAlive) {
              this.serviceInfo = tempInfo;
              this.logger.debug(`Resolved live OpenCode service at ${this.serviceInfo.url} (PID: ${this.serviceInfo.pid})`);
              return this.serviceInfo;
            } else {
              this.logger.debug(`Candidate service file ${candidate} pointed to dead endpoint ${tempInfo.url}, ignoring stale entry.`);
            }
          }
        } catch (err: any) {
          this.logger.debug(`Failed reading candidate service file ${candidate}:`, { error: err.message });
        }
      }
    }

    // Invalidate stale cached service info
    this.serviceInfo = null;
    return null;
  }

  /**
   * Discover service without throwing (backward compatibility for synchronous call sites).
   */
  public discoverService(): ServiceInfo | null {
    if (this.serviceInfo) return this.serviceInfo;

    const candidates = [
      this.serviceFile,
      path.join(os.homedir(), ".local", "state", "opencode", "service.json"),
      path.join(os.homedir(), ".config", "opencode", "service.json"),
    ];

    for (const candidate of candidates) {
      if (candidate && fs.existsSync(candidate)) {
        try {
          const raw = fs.readFileSync(candidate, "utf-8");
          const parsed = JSON.parse(raw);
          if (parsed && parsed.url) {
            this.serviceInfo = {
              url: parsed.url,
              pid: parsed.pid,
              version: parsed.version,
              password: parsed.password,
            };
            return this.serviceInfo;
          }
        } catch {}
      }
    }

    return null;
  }

  private async testEndpointAlive(info: ServiceInfo): Promise<boolean> {
    const controller = new AbortController();
    const timeout = Math.min(this.connectTimeoutMs, 2000);
    const timer = setTimeout(() => controller.abort(new Error("Alive check timeout")), timeout);

    try {
      const headers: Record<string, string> = { Accept: "application/json" };
      if (info.password) {
        headers["Authorization"] = `Basic ${Buffer.from(`opencode:${info.password}`).toString("base64")}`;
      }

      // Try supported /api/health endpoint first (Requirement 8)
      try {
        const resp = await fetch(`${info.url}/api/health`, {
          method: "GET",
          headers,
          signal: controller.signal,
        });
        if (resp.ok) return true;
        // If 404 (endpoint not supported in this OpenCode version), fallback to /api/info
        if (resp.status !== 404) return false;
      } catch (err: any) {
        if (controller.signal.aborted) return false;
        return false;
      }

      // Fallback to /api/info
      const infoResp = await fetch(`${info.url}/api/info`, {
        method: "GET",
        headers,
        signal: controller.signal,
      });
      return infoResp.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private getAuthHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Accept": "application/json",
    };

    if (this.serviceInfo?.password) {
      const basic = Buffer.from(`opencode:${this.serviceInfo.password}`).toString("base64");
      headers["Authorization"] = `Basic ${basic}`;
    }

    return headers;
  }

  /**
   * Bounded HTTP request helper with timeout, authentication, cancellation, and typed error handling.
   */
  public async request<T = any>(endpoint: string, options: RequestOptions = {}): Promise<T> {
    if (!this.serviceInfo) {
      await this.resolveService();
    }
    if (!this.serviceInfo) {
      throw new OpenCodeError("OpenCode service not available", 503, "ServiceUnavailable");
    }

    const timeoutMs = options.timeoutMs ?? this.connectTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`OpenCode request to ${endpoint} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    let abortCleanup: (() => void) | null = null;
    if (options.signal) {
      if (options.signal.aborted) {
        clearTimeout(timer);
        throw options.signal.reason || new Error("Request aborted");
      }
      const onExternalAbort = () => {
        clearTimeout(timer);
        controller.abort(options.signal?.reason);
      };
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
      abortCleanup = () => options.signal?.removeEventListener("abort", onExternalAbort);
    }

    const url = endpoint.startsWith("http") ? endpoint : `${this.serviceInfo.url}${endpoint}`;
    const headers = { ...this.getAuthHeaders(), ...(options.headers || {}) };
    let body = options.body;
    if (body !== undefined && typeof body !== "string") {
      body = JSON.stringify(body);
    }

    try {
      this.logger.debug(`HTTP ${options.method || "GET"} ${endpoint}`);
      const resp = await fetch(url, {
        method: options.method || "GET",
        headers,
        body,
        signal: controller.signal,
      });

      if (resp.status === 204) {
        return undefined as unknown as T;
      }

      const text = await resp.text();
      let data: any;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = text;
      }

      if (!resp.ok) {
        const errorMsg = data?.message || (typeof data === "string" ? data : `HTTP ${resp.status} ${resp.statusText}`);
        throw new OpenCodeError(errorMsg, resp.status, data?._tag || data?.error, data);
      }

      return (data?.data !== undefined && !endpoint.includes("/prompt")) ? data.data : data;
    } catch (err: any) {
      if (controller.signal.aborted) {
        const reason = controller.signal.reason;
        const msg = reason?.message || String(reason) || `Request timed out after ${timeoutMs}ms`;
        throw new OpenCodeError(msg, 408, "TimeoutError");
      }
      if (err instanceof OpenCodeError) throw err;
      throw new OpenCodeError(`OpenCode request failed: ${err.message}`, 502, "NetworkError", { cause: err });
    } finally {
      clearTimeout(timer);
      if (abortCleanup) abortCleanup();
    }
  }

  /**
   * Ensures OpenCode daemon is running respecting config.opencode.spawnIfDown.
   */
  public async ensureDaemonRunning(): Promise<boolean> {
    const current = await this.health();
    if (current.ok) return true;

    // Respect spawnIfDown configuration
    if (!this.spawnIfDown) {
      this.logger.debug("OpenCode daemon is down and spawnIfDown=false; will not spawn daemon.");
      return false;
    }

    const cliPath = this.findCliExecutable();
    if (!cliPath) {
      this.logger.warn("OpenCode daemon is not running and OpenCode CLI executable could not be located.");
      return false;
    }

    this.logger.info(`Starting OpenCode background service via ${cliPath}...`);

    // 1. Prefer OpenCode supported service lifecycle: opencode service start
    let serviceStarted = false;
    try {
      const child = spawn(cliPath, ["service", "start"], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
      serviceStarted = true;
    } catch (err: any) {
      this.logger.debug(`'service start' failed: ${err.message}; trying 'serve --service' fallback`);
    }

    if (!serviceStarted) {
      try {
        const fallback = spawn(cliPath, ["serve", "--service"], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        });
        fallback.unref();
      } catch (err: any) {
        this.logger.warn(`Could not spawn OpenCode service: ${err.message}`);
        return false;
      }
    }

    // Wait for service registration and verify health
    const maxWaitMs = 6000;
    const intervalMs = 300;
    const startTime = Date.now();

    while (Date.now() - startTime < maxWaitMs) {
      await new Promise((r) => setTimeout(r, intervalMs));
      const resolved = await this.resolveService();
      if (resolved) {
        const h = await this.health();
        if (h.ok) {
          this.logger.info(`OpenCode daemon ready at ${h.url} (PID: ${h.pid})`);
          return true;
        }
      }
    }

    this.logger.warn(`OpenCode daemon failed to become healthy within ${maxWaitMs}ms.`);
    return false;
  }

  /**
   * Check connection to OpenCode daemon and fetch system info.
   */
  public async health(): Promise<OpenCodeHealth> {
    if (!this.serviceInfo) {
      await this.resolveService();
    }
    if (!this.serviceInfo) {
      return { ok: false, error: "OpenCode service not found or dead. Is OpenCode running?" };
    }

    // 1. Try supported /api/health endpoint first (Requirement 8)
    let tryInfoFallback = false;
    try {
      const healthData = await this.request<any>("/api/health", {
        method: "GET",
        timeoutMs: this.connectTimeoutMs,
      });
      if (this.serviceInfo && healthData?.version) {
        this.serviceInfo.version = healthData.version;
      }
      return {
        ok: true,
        url: this.serviceInfo.url,
        version: healthData?.version || this.serviceInfo.version,
        pid: healthData?.pid || this.serviceInfo.pid,
      };
    } catch (err: any) {
      if (err.status === 404) {
        // Endpoint unavailable in this OpenCode build, fallback to /api/info
        tryInfoFallback = true;
      } else {
        // Server unhealthy or network error
        this.serviceInfo = null;
        return {
          ok: false,
          error: `Could not connect to OpenCode daemon: ${err.message}`,
        };
      }
    }

    // 2. Fallback to /api/info
    if (tryInfoFallback) {
      try {
        const info = await this.request<any>("/api/info", {
          method: "GET",
          timeoutMs: this.connectTimeoutMs,
        });
        if (this.serviceInfo && info?.version) {
          this.serviceInfo.version = info.version;
        }
        return {
          ok: true,
          url: this.serviceInfo.url,
          version: info?.version || this.serviceInfo.version,
          pid: info?.pid || this.serviceInfo.pid,
        };
      } catch (err: any) {
        this.serviceInfo = null;
        return {
          ok: false,
          error: `Could not connect to OpenCode daemon: ${err.message}`,
        };
      }
    }

    return { ok: false, error: "Health check failed" };
  }

  /**
   * List available models configured in OpenCode.
   */
  public async listModels(retries = 2): Promise<OpenCodeModelInfo[]> {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const json = await this.request<any>("/api/model", {
          method: "GET",
          timeoutMs: this.connectTimeoutMs,
        });
        const items = Array.isArray(json) ? json : (json?.data || []);
        if (items.length > 0 || attempt === retries) {
          return items.map((m: any) => ({
            id: m.id || m.modelID,
            modelID: m.modelID || m.id,
            providerID: m.providerID,
            name: m.name || m.id,
            family: m.family,
            capabilities: m.capabilities,
            variants: m.variants,
            status: m.status,
            enabled: m.enabled,
            cost: m.cost,
            limit: m.limit,
          }));
        }
      } catch (err: any) {
        if (attempt === retries) throw err;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    return [];
  }

  /**
   * Retrieve registered agents from OpenCode.
   * Exposes only usable primary agents by default (mode === "primary" && !hidden && !disabled).
   */
  public async listAgents(options: { primaryOnly?: boolean } = { primaryOnly: true }): Promise<OpenCodeAgentInfo[]> {
    const json = await this.request<any>("/api/agent", {
      method: "GET",
      timeoutMs: this.connectTimeoutMs,
    });
    const items: any[] = Array.isArray(json) ? json : (json?.data || []);
    let agents: OpenCodeAgentInfo[] = items.map((a: any) => ({
      id: a.id,
      name: a.name || a.id,
      description: a.description,
      mode: a.mode || "primary",
      hidden: Boolean(a.hidden),
      disabled: Boolean(a.disabled),
      tools: a.tools,
      permissions: a.permissions,
      model: a.model,
    }));

    if (options.primaryOnly) {
      agents = agents.filter((a) => (a.mode === "primary" || a.mode === "all") && !a.hidden && !a.disabled);
    }
    return agents;
  }

  /**
   * Retrieve the system default model configured in OpenCode.
   */
  public async getDefaultModel(): Promise<OpenCodeModelInfo | null> {
    try {
      const data = await this.request<any>("/api/model/default", {
        method: "GET",
        timeoutMs: this.connectTimeoutMs,
      });
      if (!data || !data.id) return null;
      return {
        id: data.id || data.modelID,
        modelID: data.modelID || data.id,
        providerID: data.providerID,
        name: data.name || data.id,
        family: data.family,
        capabilities: data.capabilities,
        variants: data.variants,
      };
    } catch {
      return null;
    }
  }

  /**
   * Create a new session in OpenCode with optional model profile and agent.
   */
  public async createSession(options?: {
    title?: string;
    agent?: string;
    model?: OpenCodeModelRef;
  }): Promise<any> {
    const payload: Record<string, any> = {};
    if (options?.title) payload.title = options.title;
    if (options?.agent) payload.agent = options.agent;
    if (options?.model) {
      payload.model = {
        providerID: options.model.providerID,
        id: options.model.id,
        variant: options.model.variant || "default",
      };
    }

    return this.request("/api/session", {
      method: "POST",
      body: payload,
      timeoutMs: this.connectTimeoutMs,
    });
  }

  /**
   * Switch the model used by an existing OpenCode session.
   * Expects HTTP 204. Throws typed OpenCodeError on failure.
   */
  public async switchSessionModel(sessionId: string, model: OpenCodeModelRef): Promise<void> {
    const targetVariant = model.variant || "default";
    try {
      await this.request(`/api/session/${sessionId}/model`, {
        method: "POST",
        body: {
          model: {
            providerID: model.providerID,
            id: model.id,
            variant: targetVariant,
          },
        },
        timeoutMs: this.connectTimeoutMs,
      });
    } catch (err: any) {
      throw new OpenCodeError(
        `Failed to switch session ${sessionId} to model ${model.providerID}/${model.id} (variant: ${targetVariant}): ${err.message}`,
        err.status || 500,
        "ModelSwitchError",
        { providerID: model.providerID, modelID: model.id, variant: targetVariant, status: err.status, message: err.message }
      );
    }

    // Verify session state actually updated on OpenCode (Requirement 14 & Part 1 Req 5)
    try {
      const sessionData = await this.getSession(sessionId);
      const actual = sessionData?.model || sessionData?.data?.model;
      if (actual) {
        const actualProvider = actual.providerID;
        const actualId = actual.id || actual.modelID;
        const actualVariant = actual.variant;
        const expectedVariant = targetVariant;

        const providerMismatch = actualProvider !== model.providerID;
        const idMismatch = actualId !== model.id;
        const variantMismatch = actualVariant !== undefined && actualVariant !== expectedVariant;

        if (providerMismatch || idMismatch || variantMismatch) {
          throw new OpenCodeError(
            `Model switch verification failed for session ${sessionId}: expected ${model.providerID}/${model.id} (variant: ${expectedVariant}), but session reported ${actualProvider}/${actualId}${actualVariant !== undefined ? ` (variant: ${actualVariant})` : ""}`,
            500,
            "ModelSwitchVerificationError",
            { expected: { ...model, variant: expectedVariant }, actual }
          );
        }
      }
    } catch (verifyErr: any) {
      if (verifyErr instanceof OpenCodeError && verifyErr.code === "ModelSwitchVerificationError") {
        throw verifyErr;
      }
      throw new OpenCodeError(
        `Failed to verify model switch on session ${sessionId}: ${verifyErr.message}`,
        verifyErr.status || 500,
        "ModelSwitchVerificationError"
      );
    }
  }

  /**
   * Switch the active agent used by an existing OpenCode session.
   * Expects HTTP 204 and verifies resulting session state.
   */
  public async switchSessionAgent(sessionId: string, agent: string): Promise<void> {
    try {
      await this.request(`/api/session/${sessionId}/agent`, {
        method: "POST",
        body: { agent },
        timeoutMs: this.connectTimeoutMs,
      });
    } catch (err: any) {
      throw new OpenCodeError(
        `Failed to switch session ${sessionId} to agent '${agent}': ${err.message}`,
        err.status || 500,
        "AgentSwitchError",
        { agent, status: err.status, message: err.message }
      );
    }

    // Verify session state actually updated on OpenCode (Requirement 14)
    try {
      const sessionData = await this.getSession(sessionId);
      const actualAgent = sessionData?.agent || sessionData?.data?.agent;
      if (actualAgent && actualAgent !== agent) {
        throw new OpenCodeError(
          `Agent switch verification failed for session ${sessionId}: expected '${agent}', but session reported '${actualAgent}'`,
          500,
          "AgentSwitchVerificationError",
          { expected: agent, actual: actualAgent }
        );
      }
    } catch (verifyErr: any) {
      if (verifyErr instanceof OpenCodeError && verifyErr.code === "AgentSwitchVerificationError") {
        throw verifyErr;
      }
      throw new OpenCodeError(
        `Failed to verify agent switch on session ${sessionId}: ${verifyErr.message}`,
        verifyErr.status || 500,
        "AgentSwitchVerificationError"
      );
    }
  }

  /**
   * Get an existing session by ID.
   */
  public async getSession(sessionId: string): Promise<any> {
    return this.request(`/api/session/${sessionId}`, {
      method: "GET",
      timeoutMs: this.connectTimeoutMs,
    });
  }

  /**
   * List existing sessions.
   */
  public async listSessions(): Promise<any[]> {
    return this.request(`/api/session`, {
      method: "GET",
      timeoutMs: this.connectTimeoutMs,
    });
  }

  /**
   * Delete an existing session.
   */
  public async deleteSession(sessionId: string): Promise<boolean> {
    try {
      await this.request(`/api/session/${sessionId}`, {
        method: "DELETE",
        timeoutMs: this.connectTimeoutMs,
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Canonical prompt method conforming strictly to OpenCode v2 protocol.
   * Sends only documented fields: { prompt: { text, files, agents }, delivery, resume }.
   */
  public async promptSession(sessionId: string, req: PromptSessionRequest, options: RequestOptions = {}): Promise<any> {
    if (await this.expectsFlatPrompt()) {
      const legacyPayload: Record<string, any> = {
        text: req.text,
        delivery: req.delivery || "steer",
      };
      if (req.files && req.files.length > 0) legacyPayload.files = req.files;
      if (req.agents && req.agents.length > 0) legacyPayload.agents = req.agents;
      if (req.resume !== undefined) legacyPayload.resume = req.resume;
      return await this.request(`/api/session/${sessionId}/prompt`, {
        method: "POST",
        body: legacyPayload,
        timeoutMs: options.timeoutMs ?? this.connectTimeoutMs,
        signal: options.signal,
      });
    }

    const promptObj: Record<string, any> = {
      text: req.text,
    };
    if (req.files && req.files.length > 0) promptObj.files = req.files;
    if (req.agents && req.agents.length > 0) promptObj.agents = req.agents;

    const payload: Record<string, any> = {
      prompt: promptObj,
    };
    if (req.delivery) payload.delivery = req.delivery;
    if (req.resume !== undefined) payload.resume = req.resume;

    return await this.request(`/api/session/${sessionId}/prompt`, {
      method: "POST",
      body: payload,
      timeoutMs: options.timeoutMs ?? this.connectTimeoutMs,
      signal: options.signal,
    });
  }

  public async sendPrompt(sessionId: string, prompt: string, options?: RequestOptions): Promise<any> {
    return this.promptSession(sessionId, { text: prompt }, options);
  }

  public async sendMessage(sessionId: string, prompt: string, options?: SendMessageOptions & RequestOptions): Promise<any> {
    if (options?.model) {
      await this.switchSessionModel(sessionId, options.model);
    }
    if (options?.agent) {
      await this.switchSessionAgent(sessionId, options.agent);
    }
    return this.promptSession(
      sessionId,
      {
        text: prompt,
        files: options?.files,
        delivery: options?.delivery,
        resume: options?.resume,
      },
      options
    );
  }

  /**
   * Interrupt a running session task.
   */
  public async interruptSession(sessionId: string): Promise<boolean> {
    try {
      await this.request(`/api/session/${sessionId}/interrupt`, {
        method: "POST",
        timeoutMs: this.connectTimeoutMs,
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Retrieve messages for a session.
   */
  public async getMessages(sessionId: string): Promise<any[]> {
    return this.request(`/api/session/${sessionId}/message`, {
      method: "GET",
      timeoutMs: this.connectTimeoutMs,
    });
  }

  /**
   * Retrieve diff for a session.
   */
  public async getDiff(sessionId: string): Promise<any> {
    return this.request(`/api/session/${sessionId}/diff`, {
      method: "GET",
      timeoutMs: this.connectTimeoutMs,
    });
  }

  /**
   * List pending permission requests for a session.
   */
  public async getSessionPermissions(sessionId: string): Promise<any[]> {
    try {
      const json = await this.request(`/api/session/${sessionId}/permission`, {
        method: "GET",
        timeoutMs: this.connectTimeoutMs,
      });
      return Array.isArray(json) ? json : (json?.data || []);
    } catch {
      return [];
    }
  }

  /**
   * Reply to a pending permission request in an OpenCode session.
   * Conforms strictly to OpenCode v2 permission protocol: { reply, message }.
   * No 'decision' field is transmitted.
   */
  public async replyPermission(
    sessionId: string,
    requestId: string,
    reply: "once" | "always" | "reject",
    message?: string
  ): Promise<void> {
    const permKey = `${sessionId}:${requestId}`;
    if (this.repliedPermissions.has(permKey)) {
      this.logger.debug(`Ignoring duplicate permission reply for ${permKey}`);
      return;
    }
    this.repliedPermissions.add(permKey);

    const body: Record<string, any> = {
      reply,
    };
    if (message) body.message = message;

    try {
      await this.request(`/api/session/${sessionId}/permission/${requestId}/reply`, {
        method: "POST",
        body,
        timeoutMs: this.connectTimeoutMs,
      });
    } catch (err: any) {
      throw new OpenCodeError(
        `Failed to reply to permission request ${requestId}: ${err.message}`,
        err.status || 500,
        "PermissionReplyError",
        { sessionId, requestId, reply, status: err.status }
      );
    }
  }

  /**
   * Subscribe to the OpenCode SSE event stream with complete lifecycle management.
   * Internal AbortController links to external signal. Unsubscribe always aborts.
   * Reader cancelled in finally.
   */
  public async subscribeEvents(
    onEvent: (event: { event: string; data: any; id?: string }) => void,
    externalSignal?: AbortSignal
  ): Promise<() => void> {
    if (!this.serviceInfo) await this.resolveService();
    if (!this.serviceInfo) throw new OpenCodeError("OpenCode service not available", 503, "ServiceUnavailable");

    const headers = this.getAuthHeaders();
    headers["Accept"] = "text/event-stream";

    const internalController = new AbortController();
    const onExternalAbort = () => internalController.abort(externalSignal?.reason);

    if (externalSignal) {
      if (externalSignal.aborted) {
        internalController.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const connectTimer = setTimeout(() => {
      internalController.abort(new OpenCodeError(`SSE connection establishment timed out after ${this.connectTimeoutMs}ms`, 408, "TimeoutError"));
    }, this.connectTimeoutMs);

    let resp: Response;
    try {
      resp = await fetch(`${this.serviceInfo.url}/api/event`, {
        method: "GET",
        headers,
        signal: internalController.signal,
      });
    } catch (err: any) {
      clearTimeout(connectTimer);
      if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
      throw err;
    } finally {
      clearTimeout(connectTimer);
    }

    if (!resp.ok || !resp.body) {
      if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
      throw new OpenCodeError(`Failed to subscribe to events: HTTP ${resp.status}`, resp.status, "SSEConnectionError");
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let currentEvent = "message";
    let currentId = "";
    let dataLines: string[] = [];

    const processLine = (rawLine: string) => {
      let line = rawLine;
      if (line.endsWith("\r")) line = line.slice(0, -1);

      if (line === "") {
        if (dataLines.length > 0) {
          const combined = dataLines.join("\n");
          try {
            const parsed = JSON.parse(combined);
            onEvent({ event: currentEvent, data: parsed, id: currentId || undefined });
          } catch {
            onEvent({ event: currentEvent, data: combined, id: currentId || undefined });
          }
          dataLines = [];
          currentEvent = "message";
          currentId = "";
        }
      } else if (line.startsWith("event:")) {
        const val = line.substring(6);
        currentEvent = val.startsWith(" ") ? val.substring(1) : val;
      } else if (line.startsWith("id:")) {
        const val = line.substring(3);
        currentId = val.startsWith(" ") ? val.substring(1) : val;
      } else if (line.startsWith("data:")) {
        const val = line.substring(5);
        dataLines.push(val.startsWith(" ") ? val.substring(1) : val);
      }
    };

    (async () => {
      try {
        while (!internalController.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) {
            if (buffer.length > 0) {
              const remainingLines = buffer.split("\n");
              buffer = "";
              for (const l of remainingLines) {
                processLine(l);
              }
            }
            if (dataLines.length > 0) {
              const combined = dataLines.join("\n");
              try {
                onEvent({ event: currentEvent, data: JSON.parse(combined), id: currentId || undefined });
              } catch {
                onEvent({ event: currentEvent, data: combined, id: currentId || undefined });
              }
              dataLines = [];
            }
            break;
          }

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";

          for (const line of lines) {
            processLine(line);
          }
        }
      } catch (err: any) {
        if (!internalController.signal.aborted) {
          this.logger.debug("Event stream disconnected:", { error: err.message });
        }
      } finally {
        try {
          await reader.cancel().catch(() => {});
        } catch {}
        if (externalSignal) {
          externalSignal.removeEventListener("abort", onExternalAbort);
        }
      }
    })();

    return () => {
      if (!internalController.signal.aborted) {
        internalController.abort();
      }
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    };
  }

  /**
   * Dispatches a prompt to an OpenCode session and yields incremental text and progress tokens over SSE.
   * Implements strict model/agent switching, state machine execution tracking, inactivity timeout,
   * permission event routing, and clean stream termination without fabricating output.
   */
  public async *executePromptStream(
    sessionId: string,
    prompt: string,
    options?: {
      model?: OpenCodeModelRef;
      agent?: string;
      signal?: AbortSignal;
    }
  ): AsyncIterable<OpenCodeStreamEvent> {
    if (options?.signal?.aborted) {
      yield { type: "error", error: "Execution cancelled before start" };
      return;
    }

    const health = await this.health();
    if (!health.ok) {
      yield { type: "error", error: `OpenCode daemon unreachable: ${health.error || "Cannot connect"}` };
      return;
    }

    // 1. Strict model switch: failure aborts execution immediately
    if (options?.model) {
      try {
        await this.switchSessionModel(sessionId, options.model);
      } catch (err: any) {
        yield { type: "error", error: err.message };
        return;
      }
    }

    // 2. Strict agent switch: failure aborts execution immediately
    if (options?.agent) {
      try {
        await this.switchSessionAgent(sessionId, options.agent);
      } catch (err: any) {
        yield { type: "error", error: err.message };
        return;
      }
    }

    // 3. Execution State Machine: idle -> dispatching -> running -> streaming -> completed/failed
    type StreamState = "idle" | "dispatching" | "running" | "streaming" | "completed" | "failed" | "cancelled" | "timed_out";
    let state: StreamState = "idle";

    const eventQueue: OpenCodeStreamEvent[] = [];
    let accumulatedText = "";
    let executionError: string | null = null;
    let wakeQueue: (() => void) | null = null;
    let lastActivityTime = Date.now();

    const pushEvent = (ev: OpenCodeStreamEvent) => {
      eventQueue.push(ev);
      if (wakeQueue) {
        wakeQueue();
        wakeQueue = null;
      }
    };

    let unsubscribeSSE: (() => void) | null = null;
    let sseActive = false;

    try {
      unsubscribeSSE = await this.subscribeEvents((raw) => {
        const d = raw.data;
        if (!d || typeof d !== "object") return;

        const evSessionId = d.data?.sessionID || d.data?.sessionId || d.sessionId || d.sessionID;
        if (evSessionId && evSessionId !== sessionId) {
          return;
        }

        lastActivityTime = Date.now();
        const evType = String(d.type || raw.event || "").toLowerCase();

        // Incremental Text Tokens
        if (evType === "session.text.delta") {
          state = "streaming";
          const delta = d.data?.delta || d.data?.text;
          this.logger.debug(`[executePromptStream SSE] received text.delta: "${delta}"`);
          if (delta && typeof delta === "string") {
            accumulatedText += delta;
            pushEvent({ type: "token", text: delta });
          }
        } else if (evType === "session.text.ended") {
          const full = d.data?.text;
          if (full && typeof full === "string" && !accumulatedText) {
            accumulatedText = full;
          }
        }
        // Step and Tool Progress
        else if (evType.includes("step.started") || evType.includes("inbox.delivered")) {
          if (state === "dispatching") state = "running";
          pushEvent({ type: "progress", message: "Processing request..." });
        } else if (evType.includes("tool") || d.data?.tool || d.tool || d.call?.name) {
          state = "running";
          const tName = d.data?.tool || d.tool || d.data?.name || d.name || "Tool";
          pushEvent({ type: "tool_activity", tool: tName, status: "running" });
        }
        // Single authoritative permission request event: dispatched to core handler
        else if (evType.includes("permission")) {
          const reqId = d.data?.id || d.data?.requestID || d.id;
          const act = d.data?.action || d.data?.tool || "Tool execution";
          if (reqId) {
            pushEvent({
              type: "permission_request",
              requestId: reqId,
              sessionId,
              action: act,
              details: d.data?.details || d.data?.reason,
              resources: d.data?.resources,
            });
          }
        }
        // Completion or Failure
        else if (evType === "session.execution.succeeded") {
          state = "completed";
          if (accumulatedText) {
            pushEvent({ type: "done", fullText: accumulatedText });
          }
        } else if (evType === "session.execution.failed") {
          state = "failed";
          const errMsg = d.data?.error?.message || "OpenCode execution failed";
          executionError = errMsg;
          pushEvent({ type: "error", error: errMsg });
        }
      }, options?.signal);
      sseActive = true;
    } catch (err: any) {
      this.logger.warn("SSE subscription unavailable; initiating immediate message polling fallback:", err);
      sseActive = false;
    }

    // Track baseline messages before sending prompt to prevent duplicates during polling
    let initialMessageCount = 0;
    try {
      const initialMsgs = await this.getMessages(sessionId);
      initialMessageCount = Array.isArray(initialMsgs) ? initialMsgs.length : 0;
    } catch {}

    // Bounded message polling fallback loop (Part 1 Req 3 & 4)
    let pollingInterval: NodeJS.Timeout | null = null;
    const emittedPermissions = new Set<string>();

    if (!sseActive) {
      this.logger.info(`Starting bounded message & permission polling fallback loop for session ${sessionId}`);
      let lastPolledTextLength = 0;
      const pollFreqMs = 250;

      pollingInterval = setInterval(async () => {
        if (state === "completed" || state === "failed" || state === "cancelled" || state === "timed_out") {
          if (pollingInterval) {
            clearInterval(pollingInterval);
            pollingInterval = null;
          }
          return;
        }

        if (options?.signal?.aborted) {
          state = "cancelled";
          pushEvent({ type: "error", error: "Execution cancelled by user" });
          if (pollingInterval) {
            clearInterval(pollingInterval);
            pollingInterval = null;
          }
          return;
        }

        // 1. Poll for pending permission requests during polling fallback
        try {
          const perms = await this.getSessionPermissions(sessionId);
          if (Array.isArray(perms) && perms.length > 0) {
            for (const p of perms) {
              const pId = p.id || p.requestID || p.data?.id;
              if (pId && !emittedPermissions.has(pId)) {
                emittedPermissions.add(pId);
                lastActivityTime = Date.now();
                pushEvent({
                  type: "permission_request",
                  requestId: pId,
                  sessionId,
                  action: p.action || p.tool || "Tool execution",
                  details: p.details || p.reason || `Permission required for ${p.action || "action"}`,
                  resources: p.resources,
                });
              }
            }
          }
        } catch (permErr: any) {
          this.logger.debug(`Polling permissions error for session ${sessionId}:`, permErr);
        }

        // 2. Poll for message updates, token streaming, and completion evidence
        try {
          const msgs = await this.getMessages(sessionId);
          if (Array.isArray(msgs) && msgs.length > initialMessageCount) {
            const newAssistantMsgs = msgs
              .slice(initialMessageCount)
              .filter((m: any) => m.type === "assistant" || m.role === "assistant");

            for (const aMsg of newAssistantMsgs) {
              lastActivityTime = Date.now();
              let text = "";
              if (typeof aMsg.content === "string") {
                text = aMsg.content;
              } else if (Array.isArray(aMsg.content)) {
                text = aMsg.content
                  .filter((p: any) => p && (p.type === "text" || (!p.type && typeof p.text === "string")))
                  .map((p: any) => p.text || "")
                  .join("");
              } else if (typeof aMsg.text === "string") {
                text = aMsg.text;
              }

              if (text.length > lastPolledTextLength) {
                state = "streaming";
                const delta = text.slice(lastPolledTextLength);
                lastPolledTextLength = text.length;
                accumulatedText = text;
                pushEvent({ type: "token", text: delta });
              }

              // Tool progress indication in polled messages
              const toolCalls = aMsg.toolCalls || aMsg.tool_calls || aMsg.calls;
              if (Array.isArray(toolCalls) && toolCalls.length > 0) {
                for (const tc of toolCalls) {
                  const tName = tc.name || tc.tool || "Tool";
                  pushEvent({ type: "tool_activity", tool: tName, status: tc.status || "running" });
                }
              }

              // Failure evidence
              if (aMsg.status === "failed" || aMsg.status === "error" || aMsg.error) {
                state = "failed";
                const errStr = aMsg.error?.message || (typeof aMsg.error === "string" ? aMsg.error : "OpenCode execution failed");
                executionError = errStr;
                pushEvent({ type: "error", error: errStr });
                if (pollingInterval) {
                  clearInterval(pollingInterval);
                  pollingInterval = null;
                }
                break;
              }

              // Genuine completion evidence (never complete prematurely!)
              const isFinished =
                aMsg.status === "completed" ||
                aMsg.status === "finished" ||
                Boolean(aMsg.completed) ||
                Boolean(aMsg.time?.completed) ||
                Boolean(aMsg.finishReason) ||
                Boolean(aMsg.finish_reason);

              if (isFinished) {
                state = "completed";
                pushEvent({ type: "done", fullText: accumulatedText });
                if (pollingInterval) {
                  clearInterval(pollingInterval);
                  pollingInterval = null;
                }
                break;
              }
            }
          }
        } catch (pollErr: any) {
          this.logger.debug(`Polling message check error for session ${sessionId}:`, pollErr);
        }
      }, pollFreqMs);
    }

    try {
      // 4. Send canonical prompt
      state = "dispatching";
      const promptPromise = this.promptSession(sessionId, { text: prompt }, { signal: options?.signal });
      promptPromise
        .then(() => {
          if (state === "dispatching") state = "running";
          this.logger.debug(`Prompt accepted by OpenCode session ${sessionId}; awaiting stream or polling completion evidence.`);
        })
        .catch((err) => {
          executionError = err.message;
          state = "failed";
          pushEvent({ type: "error", error: `Prompt dispatch failed: ${err.message}` });
        });

      // 5. Stream events until completed, failed, or timed out
      const inactivityTimeoutMs = 180000; // 3-minute inactivity window for deep tool runs

      while (
        (state !== "completed" && state !== "failed" && state !== "cancelled" && state !== "timed_out") ||
        eventQueue.length > 0
      ) {
        if (options?.signal?.aborted) {
          state = "cancelled";
          yield { type: "error", error: "Execution cancelled by user" };
          return;
        }

        while (eventQueue.length > 0) {
          lastActivityTime = Date.now();
          const ev = eventQueue.shift()!;
          yield ev;
          if (ev.type === "done" || ev.type === "error") {
            return;
          }
        }

        if (state === "completed" && eventQueue.length === 0) {
          break;
        }

        if (Date.now() - lastActivityTime > inactivityTimeoutMs) {
          state = "timed_out";
          yield { type: "error", error: "Request timed out awaiting OpenCode response (inactivity timeout)" };
          return;
        }

        await new Promise<void>((resolve) => {
          wakeQueue = resolve;
          setTimeout(resolve, 50);
        });
      }

      await promptPromise.catch(() => {});

      // 6. Terminal Handling: If completed without streamed tokens, retrieve message directly
      if (!accumulatedText && !executionError && state !== "failed" && state !== "cancelled") {
        try {
          const msgs = await this.getMessages(sessionId);
          const assistantMsg = [...msgs].reverse().find((m: any) => m.type === "assistant" || m.role === "assistant");
          if (assistantMsg) {
            let extracted = "";
            if (Array.isArray(assistantMsg.content)) {
              extracted = assistantMsg.content
                .filter((p: any) => p && (p.type === "text" || (!p.type && typeof p.text === "string")))
                .map((p: any) => p.text || "")
                .join("").trim();
            } else if (typeof assistantMsg.content === "string") {
              extracted = assistantMsg.content.trim();
            }
            if (extracted) {
              accumulatedText = extracted;
              yield { type: "token", text: extracted };
            }
          }
        } catch (err: any) {
          this.logger.debug("Failed message retrieval fallback:", err);
        }
      }

      if (!executionError && state !== "failed" && state !== "cancelled") {
        yield { type: "done", fullText: accumulatedText };
      }
    } finally {
      if (pollingInterval) {
        clearInterval(pollingInterval);
        pollingInterval = null;
      }
      if (unsubscribeSSE) unsubscribeSSE();
      if (options?.signal?.aborted && state !== "completed") {
        await this.interruptSession(sessionId);
      }
    }
  }
}
