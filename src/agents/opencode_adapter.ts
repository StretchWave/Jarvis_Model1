import { rejectHostExecution } from "../sandbox/policy.ts";
/**
 * OpenCode Coding-Agent Adapter
 *
 * Wraps the existing OpenCodeClient gateway without duplicating protocol code.
 * Registers each available model individually (OpenCode is a coding station
 * exposing multiple independently selectable hosted models).
 */

import { getModelCostTier, type OpenCodeClient } from "../opencode_client.ts";
import { findOpenCodeCli } from "../config.ts";
import type { SessionManager } from "../session_manager.ts";
import type {
  AgentCapability,
  AgentTaskEvent,
  AgentTaskRequest,
  AgentTaskResult,
  AuthStatus,
  CodingAgentAdapter,
  CostTier,
  DiscoveredModel,
  InstallationStatus,
  QuotaInfo,
} from "./types.ts";

export class OpenCodeAdapter implements CodingAgentAdapter {
  public readonly stationId = "opencode" as const;
  public readonly displayName = "OpenCode";
  public readonly automationMode = "automated" as const;

  private client: OpenCodeClient;
  private sessionMgr?: SessionManager;
  private activeSessions = new Map<string, string>();
  private results = new Map<string, AgentTaskResult>();
  private capabilities: AgentCapability[];

  constructor(client: OpenCodeClient, sessionMgr?: SessionManager, capabilities?: AgentCapability[]) {
    this.client = client;
    this.sessionMgr = sessionMgr;
    this.capabilities = capabilities || [
      "code_edit",
      "code_review",
      "planning",
      "debugging",
      "refactoring",
      "testing",
      "frontend",
      "backend",
      "shell",
      "git",
      "reasoning",
    ];
  }

  public getCapabilities(): AgentCapability[] {
    return [...this.capabilities];
  }

  public async detectInstallation(): Promise<InstallationStatus> {
    const cli = this.client.findCliExecutable() || findOpenCodeCli();
    const health = await this.client.health().catch(() => ({ ok: false, error: "unreachable" } as any));
    if (cli || health.ok) {
      return {
        installed: true,
        executablePath: cli,
        version: health.version,
        details: health.ok ? `Daemon online at ${health.url}` : "CLI installed (daemon offline)",
      };
    }
    return { installed: false, details: "OpenCode CLI/daemon not found." };
  }

  public async checkAuth(): Promise<AuthStatus> {
    const health = await this.client.health().catch(() => ({ ok: false, error: "Daemon offline" } as any));
    if (!health.ok) {
      return { status: "unknown", details: health.error || "OpenCode daemon is offline." };
    }
    try {
      const models = await this.client.listModels(0);
      return models.length > 0
        ? { status: "authenticated", details: `${models.length} model(s) exposed by daemon` }
        : { status: "unauthenticated", details: "Daemon online but no models exposed." };
    } catch (err: any) {
      return { status: "unknown", details: err?.message || "Could not inspect OpenCode catalog." };
    }
  }

  public async getQuota(): Promise<QuotaInfo> {
    return {
      known: false,
      remainingPct: null,
      note: "OpenCode gateway does not expose remaining quota percentages.",
    };
  }

  public async discoverModels(): Promise<DiscoveredModel[]> {
    const health = await this.client.health().catch(() => ({ ok: false } as any));
    if (!health.ok) return [];
    try {
      const catalog = await this.client.listModels(0);
      return catalog.map((m) => {
        const tierObj = getModelCostTier(m);
        const costTier: CostTier =
          tierObj.tier === "FREE" ? "free" : tierObj.tier === "PAID" ? "paid" : "unknown";
        const modelId = `${m.providerID}/${m.id || m.modelID}`;
        return {
          stationId: this.stationId,
          providerId: m.providerID,
          modelId,
          displayName: m.name || modelId,
          capabilities: this.getCapabilities(),
          costTier,
          quota: { known: false, remainingPct: null, note: "Not reported by OpenCode" },
        };
      });
    } catch {
      return [];
    }
  }

  public async *executeTask(req: AgentTaskRequest, signal?: AbortSignal): AsyncIterable<AgentTaskEvent> {
    rejectHostExecution();
    const health = await this.client.health();
    if (!health.ok) {
      yield { type: "error", error: `OpenCode daemon unreachable: ${health.error || "offline"}` };
      return;
    }

    const runRef = req.runRef || `oc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    let ocSessionId = req.sessionRef;
    let modelRef: { providerID: string; id: string; variant?: string } | undefined;

    if (req.modelId) {
      const slash = req.modelId.indexOf("/");
      if (slash > 0) {
        modelRef = {
          providerID: req.providerId || req.modelId.slice(0, slash),
          id: req.modelId.slice(slash + 1),
          variant: "default",
        };
      } else if (req.providerId) {
        modelRef = { providerID: req.providerId, id: req.modelId, variant: "default" };
      }
    }

    try {
      if (!ocSessionId) {
        if (this.sessionMgr && req.jarvisSessionId && !req.readOnly) {
          ocSessionId = await this.sessionMgr.ensureOpenCodeSession(req.jarvisSessionId);
        } else {
          const ses = await this.client.createSession({
            title: `JARVIS: ${req.prompt.slice(0, 60)}`,
            model: modelRef,
          });
          ocSessionId = ses.id;
        }
      }
      this.activeSessions.set(runRef, ocSessionId);

      const agent = req.readOnly ? "plan" : "build";
      let fullText = "";

      for await (const ev of this.client.executePromptStream(ocSessionId, req.prompt, {
        model: modelRef,
        agent,
        signal,
      })) {
        if (ev.type === "permission_request") {
          yield {
            type: "confirm_required",
            action: ev.action,
            details: ev.details || `Permission required for ${ev.action}`,
            requestId: ev.requestId,
            sessionRef: ocSessionId,
            resources: ev.resources,
          };
        } else if (ev.type === "progress") {
          yield { type: "progress", message: ev.message, sessionRef: ocSessionId };
        } else if (ev.type === "tool_activity") {
          yield { type: "tool", name: ev.tool, status: ev.status };
        } else if (ev.type === "token") {
          fullText += ev.text;
          yield { type: "token", text: ev.text };
        } else if (ev.type === "done") {
          const ans = ev.fullText || fullText;
          this.results.set(runRef, { runRef, status: "completed", outputText: ans, sessionRef: ocSessionId });
          yield { type: "done", fullText: ans, sessionRef: ocSessionId };
          return;
        } else if (ev.type === "error") {
          this.results.set(runRef, { runRef, status: "failed", error: ev.error, sessionRef: ocSessionId });
          yield { type: "error", error: ev.error };
          return;
        }
      }

      if (signal?.aborted) {
        this.results.set(runRef, { runRef, status: "cancelled", sessionRef: ocSessionId });
        return;
      }
      this.results.set(runRef, { runRef, status: "completed", outputText: fullText, sessionRef: ocSessionId });
      yield { type: "done", fullText, sessionRef: ocSessionId };
    } catch (err: any) {
      if (signal?.aborted) {
        this.results.set(runRef, { runRef, status: "cancelled", sessionRef: ocSessionId });
        return;
      }
      this.results.set(runRef, { runRef, status: "failed", error: err?.message, sessionRef: ocSessionId });
      yield { type: "error", error: err?.message || "OpenCode execution failed." };
    } finally {
      this.activeSessions.delete(runRef);
    }
  }

  public async *resumeSession(sessionRef: string, req: AgentTaskRequest, signal?: AbortSignal): AsyncIterable<AgentTaskEvent> {
    yield* this.executeTask({ ...req, sessionRef }, signal);
  }

  public async cancel(runRef: string): Promise<void> {
    const ocSessionId = this.activeSessions.get(runRef);
    if (ocSessionId) {
      await this.client.interruptSession(ocSessionId).catch(() => {});
      this.activeSessions.delete(runRef);
    }
  }

  public async collectResult(runRef: string): Promise<AgentTaskResult | null> {
    return this.results.get(runRef) || null;
  }
}
