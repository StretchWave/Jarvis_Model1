import { rejectHostExecution } from "../sandbox/policy.ts";
/**
 * DeepAI Code Coding-Agent Adapter
 *
 * Supports both:
 *   1. Direct headless CLI transport (`deepai chat -p --output-format stream-json
 *      --model <id> --mode auto|plan|full-access [--resume <threadId>]`), spawned
 *      directly via the underlying Electron/Node binary parsed from `deepai.cmd`
 *      (`ELECTRON_RUN_AS_NODE=1`, `shell: false`) to eliminate cmd.exe escaping risk.
 *   2. Existing local RPC gateway transport (fallback or when `transport: "rpc"`).
 *
 * Free-tier pricing is derived STRICTLY from `theosPerRequest`:
 *   - numeric `0`  -> "free"
 *   - numeric `>0` -> "paid"
 *   - missing/NaN  -> "unknown"
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { availableCodex, DeepAICodeProvider } from "../models/deepai_code.ts";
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

export function classifyDeepAICostTier(model: { theosPerRequest?: string | number }): CostTier {
  const raw = model.theosPerRequest;
  if (raw === undefined || raw === null) return "unknown";
  const str = String(raw).trim();
  if (!str) return "unknown";
  const num = Number(str);
  if (!Number.isFinite(num) || num < 0) return "unknown";
  return num === 0 ? "free" : "paid";
}

export function resolveDeepAICliEntry(launcherPath: string): { exe: string; binMjs: string; home: string } | undefined {
  const home = process.env.T3CODE_HOME || path.join(os.homedir(), ".deepai-code");
  if (!existsSync(launcherPath)) return undefined;
  try {
    if (process.platform === "win32" && /\.cmd$/i.test(launcherPath)) {
      const content = readFileSync(launcherPath, "utf-8");
      const match = content.match(/^"([^"]+\.exe)"\s+"([^"]+\.mjs)"/im);
      if (match && existsSync(match[1])) {
        const asarIdx = match[2].toLowerCase().indexOf(".asar" + path.sep);
        const targetToCheck = asarIdx >= 0 ? match[2].slice(0, asarIdx + 5) : match[2];
        if (existsSync(targetToCheck)) {
          return { exe: match[1], binMjs: match[2], home };
        }
      }
    }
  } catch {}
  return undefined;
}

export class DeepAICodeAdapter implements CodingAgentAdapter {
  public readonly stationId = "deepai-code" as const;
  public readonly displayName = "DeepAI Code";
  public readonly automationMode = "automated" as const;

  private provider: DeepAICodeProvider;
  private results = new Map<string, AgentTaskResult>();
  private activeProcs = new Map<string, ChildProcess>();
  private capabilities: AgentCapability[];
  private transport: "cli" | "rpc";

  constructor(provider: DeepAICodeProvider, capabilities?: AgentCapability[], transport: "cli" | "rpc" = "cli") {
    this.provider = provider;
    this.transport = transport;
    this.capabilities = capabilities || [
      "code_edit",
      "code_review",
      "planning",
      "debugging",
      "refactoring",
      "testing",
      "frontend",
      "backend",
      "reasoning",
    ];
  }

  public setTransport(transport: "cli" | "rpc"): void {
    this.transport = transport;
  }

  public getCapabilities(): AgentCapability[] {
    return [...this.capabilities];
  }

  public async detectInstallation(): Promise<InstallationStatus> {
    const launcher = this.provider.getLauncherPath();
    if (existsSync(launcher)) {
      const entry = resolveDeepAICliEntry(launcher);
      return {
        installed: true,
        executablePath: launcher,
        details: entry ? "DeepAI Code CLI detected (direct stream-json transport ready)." : "DeepAI Code CLI launcher detected.",
      };
    }
    return { installed: false, details: "DeepAI Code CLI launcher not found." };
  }

  public async checkAuth(): Promise<AuthStatus> {
    try {
      const info = await this.provider.inspect();
      return info.ok
        ? { status: "authenticated", details: `Ready (${info.model})` }
        : { status: "unauthenticated", details: info.error || "Sign in to DeepAI Code." };
    } catch (err: any) {
      return { status: "unknown", details: err?.message || "DeepAI Code server unreachable." };
    }
  }

  public async getQuota(signal?: AbortSignal): Promise<QuotaInfo> {
    try {
      const providers = await this.provider.getProviderCatalog(signal);
      const codex = availableCodex(providers);
      if (codex) {
        return {
          known: true,
          remainingPct: codex.percent,
          checkedAt: new Date().toISOString(),
          note: "Codex window reported by DeepAI Code gateway",
        };
      }
      return { known: false, remainingPct: null, note: "DeepAI Code does not report remaining quota for this model." };
    } catch {
      return { known: false, remainingPct: null, note: "DeepAI Code server unreachable." };
    }
  }

  public async getCodexQuota(signal?: AbortSignal): Promise<QuotaInfo | undefined> {
    try {
      const providers = await this.provider.getProviderCatalog(signal);
      const codex = providers.find((p) => p.instanceId === "codex");
      const limits = codex?.usageLimits;
      if (!limits?.windows?.length) return undefined;
      const age = Date.now() - Date.parse(limits.checkedAt);
      if (!Number.isFinite(age) || age < -60000 || age > 3600000) return undefined;
      const windows = limits.windows
        .filter((w) => Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100 && (!w.resetsAt || Date.parse(w.resetsAt) > Date.now()))
        .map((w, i) => ({
          label: `Window ${i + 1}`,
          remainingPct: 100 - w.usedPercent,
          resetsAt: w.resetsAt,
        }));
      if (windows.length!==limits.windows.length) return undefined;
      return {
        known: true,
        remainingPct: Math.min(...windows.map((w) => w.remainingPct)),
        checkedAt: limits.checkedAt,
        windows,
        note: "Reported via DeepAI Code catalog",
      };
    } catch {
      return undefined;
    }
  }

  public async discoverModels(signal?: AbortSignal): Promise<DiscoveredModel[]> {
    try {
      const providers = await this.provider.getProviderCatalog(signal);
      const models: DiscoveredModel[] = [];
      for (const p of providers) {
        if (!p.enabled || !["ready", "warning"].includes(p.status) || p.auth?.status === "unauthenticated") continue;
        const providerQuota: QuotaInfo =
          p.instanceId === "codex"
            ? (await this.getCodexQuota(signal)) || { known: false, remainingPct: null, note: "Quota unavailable or expired" }
            : { known: false, remainingPct: null, note: "Not reported by DeepAI Code" };

        for (const m of p.models || []) {
          const costTier = p.instanceId==="codex" ? "subscription" : classifyDeepAICostTier(m);
          models.push({
            stationId: this.stationId,
            providerId: p.instanceId,
            modelId: `${p.instanceId}::${m.slug}`,
            displayName: `${m.name || m.slug} (${p.instanceId})`,
            capabilities: this.getCapabilities(),
            costTier,
            quota: providerQuota,
            metadata: {
              ...(typeof m.contextWindow === "number" ? { contextWindow: m.contextWindow } : {}),
              ...(m.theosPerRequest !== undefined ? { theosPerRequest: String(m.theosPerRequest) } : {}),
            },
          });
        }
      }
      return models;
    } catch {
      return [];
    }
  }

  private formatCliModelArg(modelId?: string): string | undefined {
    if (!modelId) return undefined;
    if (modelId.includes("::")) {
      const [instanceId, slug] = modelId.split("::", 2);
      if (slug && instanceId === "deepai") return slug;
      if (instanceId && slug) return `${instanceId}/${slug}`;
    }
    return modelId;
  }

  private async *executeTaskViaCli(
    entry: { exe: string; binMjs: string; home: string },
    req: AgentTaskRequest,
    runRef: string,
    signal?: AbortSignal
  ): AsyncIterable<AgentTaskEvent> {
    const mode = req.readOnly ? "plan" : req.elevated ? "full-access" : "auto";
    const modelArg = this.formatCliModelArg(req.modelId);
    // Pass the actual prompt directly via -p (shell: false prevents injection).
    // Never write words like "piped input" into -p: weaker models may search disk for files named *piped*.
    const useStdin = req.prompt.length > 24_000;
    const promptArg = useStdin ? "Execute the task below." : req.prompt;
    const args = [
      entry.binMjs,
      "chat",
      "-p",
      promptArg,
      "--output-format",
      "stream-json",
      "--mode",
      mode,
    ];
    if (modelArg) args.push("--model", modelArg);
    if (req.sessionRef) args.push("--resume", req.sessionRef);

    yield {
      type: "progress",
      message: `Running DeepAI CLI in ${mode} mode${modelArg ? ` (${modelArg})` : ""}…`,
    };

    const child = spawn(entry.exe, args, {
      cwd: req.workspace,
      shell: false,
      windowsHide: true,
      stdio: [useStdin ? "pipe" : "ignore", "pipe", "pipe"],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", T3CODE_HOME: entry.home },
    });
    this.activeProcs.set(runRef, child);

    const timeoutMs = Math.max(30_000, Math.min(900_000, req.timeoutMs ?? 300_000));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch {}
    }, timeoutMs);
    const onAbort = () => {
      try { child.kill(); } catch {}
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    if (useStdin) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(req.prompt);
    }

    let stderrText = "";
    child.stderr?.on("data", (chunk) => {
      if (stderrText.length < 4000) stderrText += chunk.toString();
    });

    let threadId: string | undefined = req.sessionRef;
    let assembled = "";
    let resultText = "";
    let failedError = "";
    let lastMessageId: string | undefined;
    let sawToolSinceText = false;

    const exitPromise = new Promise<number | null>((resolve) => {
      child.once("exit", (code) => resolve(code));
      child.once("error", (err) => {
        failedError = err.message;
        resolve(-1);
      });
    });

    try {
      if (child.stdout) {
        const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
        for await (const line of rl) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let ev: any;
          try {
            ev = JSON.parse(trimmed);
          } catch {
            continue;
          }
          if (ev.threadId && typeof ev.threadId === "string") threadId = ev.threadId;
          if (ev.type === "tool_start") {
            sawToolSinceText = true;
            yield { type: "tool", name: ev.tool || "tool", status: "started", details: ev.subject };
          } else if (ev.type === "tool_end") {
            sawToolSinceText = true;
            yield { type: "tool", name: ev.tool || "tool", status: "completed", details: ev.subject };
          } else if (ev.type === "message_delta" && typeof ev.text === "string" && ev.text) {
            const msgId = typeof ev.messageId === "string" ? ev.messageId : undefined;
            const needsBreak =
              assembled.length > 0 &&
              !assembled.endsWith("\n\n") &&
              (sawToolSinceText || (msgId && lastMessageId && msgId !== lastMessageId));
            if (needsBreak) {
              const sep = assembled.endsWith("\n") ? "\n" : "\n\n";
              assembled += sep;
              yield { type: "token", text: sep };
            }
            if (msgId) lastMessageId = msgId;
            sawToolSinceText = false;
            assembled += ev.text;
            yield { type: "token", text: ev.text };
          } else if (ev.type === "result") {
            if (typeof ev.result === "string") resultText = ev.result;
            if (ev.status && ev.status !== "completed") {
              failedError = ev.error || ev.result || `DeepAI CLI returned status ${ev.status}`;
            }
          } else if (ev.type === "error") {
            failedError = ev.error || ev.message || "DeepAI CLI error";
          }
        }
      }

      const code = await exitPromise;
      if (signal?.aborted) {
        this.results.set(runRef, { runRef, status: "cancelled", sessionRef: threadId });
        return;
      }
      if (timedOut) {
        const msg = `DeepAI CLI timed out after ${Math.round(timeoutMs / 1000)}s.`;
        this.results.set(runRef, { runRef, status: "failed", error: msg, sessionRef: threadId });
        yield { type: "error", error: msg };
        return;
      }
      const finalOut = (assembled || resultText).trim();
      if (failedError || (code !== 0 && !finalOut)) {
        const rawErr = failedError || stderrText.trim() || `DeepAI CLI exited with code ${code}`;
        const msg = /asked for permission|needs someone at the terminal/i.test(rawErr)
          ? `${rawErr} (Attempted in headless '${mode}' mode; run interactively in 'deepai chat' or approve the action manually.)`
          : rawErr;
        this.results.set(runRef, { runRef, status: "failed", error: msg, sessionRef: threadId });
        yield { type: "error", error: msg };
        return;
      }
      this.results.set(runRef, { runRef, status: "completed", outputText: finalOut, sessionRef: threadId });
      yield { type: "done", fullText: finalOut, sessionRef: threadId };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      this.activeProcs.delete(runRef);
    }
  }

  public async *executeTask(req: AgentTaskRequest, signal?: AbortSignal): AsyncIterable<AgentTaskEvent> {
    rejectHostExecution();
    const runRef = req.runRef || `deepai_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    if (this.transport === "cli") {
      const entry = resolveDeepAICliEntry(this.provider.getLauncherPath());
      if (entry) {
        yield* this.executeTaskViaCli(entry, req, runRef, signal);
        return;
      }
    }

    let selection: { instanceId: string; model: string } | undefined;
    if (req.modelId && req.modelId.includes("::")) {
      const [instanceId, model] = req.modelId.split("::", 2);
      if (instanceId && model) selection = { instanceId, model };
    }

    let fullText = "";
    try {
      for await (const ev of this.provider.chatWithSelection(
        {
          messages: [{ role: "user", content: req.prompt }],
          agent: !req.readOnly,
          codingFollowup: req.codingFollowup,
          workspace: req.workspace,
          sessionId: req.sessionRef || req.jarvisSessionId,
          projectId: req.projectId,
        },
        selection,
        signal
      )) {
        if (ev.type === "progress") {
          yield { type: "progress", message: ev.text || "Working in DeepAI Code…" };
        } else if (ev.type === "token" && ev.text) {
          fullText += ev.text;
          yield { type: "token", text: ev.text };
        } else if (ev.type === "done") {
          const ans = ev.fullText || fullText;
          this.results.set(runRef, { runRef, status: "completed", outputText: ans });
          yield { type: "done", fullText: ans };
          return;
        } else if (ev.type === "error") {
          this.results.set(runRef, { runRef, status: "failed", error: ev.error });
          yield { type: "error", error: ev.error || "DeepAI Code execution failed." };
          return;
        }
      }
    } catch (err: any) {
      if (signal?.aborted) {
        this.results.set(runRef, { runRef, status: "cancelled" });
        return;
      }
      this.results.set(runRef, { runRef, status: "failed", error: err?.message });
      yield { type: "error", error: err?.message || "DeepAI Code execution failed." };
    }
  }

  public async *resumeSession(sessionRef: string, req: AgentTaskRequest, signal?: AbortSignal): AsyncIterable<AgentTaskEvent> {
    yield* this.executeTask({ ...req, sessionRef }, signal);
  }

  public async cancel(runRef: string): Promise<void> {
    const proc = this.activeProcs.get(runRef);
    if (proc) {
      try { proc.kill(); } catch {}
      this.activeProcs.delete(runRef);
    }
  }

  public async collectResult(runRef: string): Promise<AgentTaskResult | null> {
    return this.results.get(runRef) || null;
  }
}
