import { rejectHostExecution } from "../sandbox/policy.ts";
/**
 * Antigravity Coding-Agent Adapter
 *
 * Uses only verified `agy.exe` CLI subcommands and flags:
 *   - `agy models`
 *   - `agy usage --json`
 *   - `agy --mode plan|accept-edits|auto --sandbox --disable-slash-commands
 *          --input-format stream-json --output-format stream-json [--model <id>]
 *          [--conversation <id>] --print-timeout <dur>`
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import { reviewAllowance } from "../models/antigravity.ts";
import type {
  AgentCapability,
  AgentTaskEvent,
  AgentTaskRequest,
  AgentTaskResult,
  AuthStatus,
  CodingAgentAdapter,
  DiscoveredModel,
  InstallationStatus,
  QuotaInfo,
} from "./types.ts";

const execFileAsync = promisify(execFile);

export function findAntigravityBinary(): string | undefined {
  const homeBin = path.join(os.homedir(), ".gemini", "bin", process.platform === "win32" ? "agy.exe" : "agy");
  if (existsSync(homeBin)) return homeBin;
  if (process.platform === "win32") {
    const sysBin = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "agy.exe");
    if (existsSync(sysBin)) return sysBin;
  }
  return undefined;
}

export function parseAgyModelsOutput(stdout: string): Array<{ id: string; name: string }> {
  const models: Array<{ id: string; name: string }> = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^fetching /i.test(trimmed)) continue;
    const parts = trimmed.split("\t");
    if (parts.length >= 2 && parts[0].trim()) {
      models.push({ id: parts[0].trim(), name: parts[1].trim() });
    }
  }
  return models;
}

export class AntigravityAdapter implements CodingAgentAdapter {
  public readonly stationId = "antigravity" as const;
  public readonly displayName = "Antigravity";
  public readonly automationMode = "automated" as const;

  private activeProcs = new Map<string, ChildProcess>();
  private results = new Map<string, AgentTaskResult>();
  private cachedQuota?: { info: QuotaInfo; expiresAt: number };
  private capabilities: AgentCapability[];

  constructor(customCapabilities?: AgentCapability[]) {
    this.capabilities = customCapabilities || [
      "code_edit",
      "code_review",
      "planning",
      "architecture",
      "reasoning",
      "read_only",
    ];
  }

  public getCapabilities(): AgentCapability[] {
    return [...this.capabilities];
  }

  public async detectInstallation(): Promise<InstallationStatus> {
    const bin = findAntigravityBinary();
    if (!bin) {
      return { installed: false, details: "Antigravity CLI (agy) not found." };
    }
    try {
      const { stdout } = await execFileAsync(bin, ["--version"], { windowsHide: true, timeout: 5000 });
      return { installed: true, executablePath: bin, version: stdout.trim() || undefined };
    } catch {
      return { installed: true, executablePath: bin };
    }
  }

  public async checkAuth(): Promise<AuthStatus> {
    const bin = findAntigravityBinary();
    if (!bin) return { status: "unknown", details: "CLI not installed." };
    try {
      const { stdout } = await execFileAsync(bin, ["models"], { windowsHide: true, timeout: 12000 });
      const models = parseAgyModelsOutput(stdout);
      return models.length > 0
        ? { status: "authenticated", details: `${models.length} model(s) accessible` }
        : { status: "unauthenticated", details: "No models returned; check sign-in." };
    } catch (err: any) {
      return { status: "unknown", details: err?.message || "Could not verify Antigravity sign-in." };
    }
  }

  public async getQuota(signal?: AbortSignal): Promise<QuotaInfo> {
    if (this.cachedQuota && this.cachedQuota.expiresAt > Date.now()) {
      return this.cachedQuota.info;
    }
    const bin = findAntigravityBinary();
    if (!bin) {
      return { known: false, remainingPct: null, note: "CLI not installed" };
    }
    try {
      const { stdout } = await execFileAsync(bin, ["usage", "--json"], {
        timeout: 15000,
        windowsHide: true,
        signal,
      });
      const report = JSON.parse(stdout);
      if (report.status === "SUCCESS" && typeof report.response === "string") {
        const allowance = reviewAllowance(report.response);
        if (allowance) {
          const info: QuotaInfo = {
            known: true,
            remainingPct: allowance.remaining,
            checkedAt: new Date().toISOString(),
            resetsAt: new Date(allowance.reset).toISOString(),
            windows: allowance.windows,
          };
          this.cachedQuota = { info, expiresAt: Math.min(allowance.expires, Date.now() + 120_000) };
          return info;
        }
      }
      return { known: false, remainingPct: null, note: "Usage windows unavailable or expired" };
    } catch (err: any) {
      if (signal?.aborted) throw err;
      return { known: false, remainingPct: null, note: "Could not read Antigravity usage" };
    }
  }

  public async discoverModels(signal?: AbortSignal): Promise<DiscoveredModel[]> {
    const bin = findAntigravityBinary();
    if (!bin) return [];
    try {
      const [{ stdout }, quota] = await Promise.all([
        execFileAsync(bin, ["models"], { windowsHide: true, timeout: 15000, signal }),
        this.getQuota(signal).catch(() => ({ known: false, remainingPct: null } as QuotaInfo)),
      ]);
      const parsed = parseAgyModelsOutput(stdout);
      return parsed.map((m) => ({
        stationId: this.stationId,
        providerId: "antigravity",
        modelId: m.id,
        displayName: m.name,
        capabilities: this.getCapabilities(),
        costTier: "subscription", // Uses existing authenticated Antigravity allowance, not direct billed API
        quota,
      }));
    } catch (err: any) {
      if (signal?.aborted) throw err;
      return [];
    }
  }

  public async *executeTask(req: AgentTaskRequest, signal?: AbortSignal): AsyncIterable<AgentTaskEvent> {
    rejectHostExecution();
    const bin = findAntigravityBinary();
    if (!bin) {
      yield { type: "error", error: "Antigravity CLI (agy) is unavailable." };
      return;
    }

    const mode = req.readOnly ? "plan" : "accept-edits";
    const timeoutSec = Math.max(30, Math.min(600, Math.ceil((req.timeoutMs ?? 180_000) / 1000)));
    const args = [
      "--mode",
      mode,
      "--sandbox",
      "--disable-slash-commands",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--print-timeout",
      `${timeoutSec}s`,
    ];
    if (req.modelId) {
      args.push("--model", req.modelId);
    }
    if (req.sessionRef) {
      args.push("--conversation", req.sessionRef);
    }

    yield {
      type: "progress",
      message: req.readOnly
        ? `Running Antigravity in sandboxed plan mode${req.modelId ? ` (${req.modelId})` : ""}…`
        : `Running Antigravity in sandboxed ${mode} mode${req.modelId ? ` (${req.modelId})` : ""}…`,
    };

    const child = spawn(bin, args, {
      cwd: req.workspace,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const runRef = req.runRef || `agy_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    this.activeProcs.set(runRef, child);

    const onAbort = () => {
      try {
        child.kill();
      } catch {}
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    let conversationId: string | undefined = req.sessionRef;
    let finalResponse = "";
    let failedError = "";
    let stderrText = "";

    child.stderr?.on("data", (chunk) => {
      if (stderrText.length < 4000) stderrText += chunk.toString();
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify({ event: "user", message: { content: req.prompt } }) + "\n");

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
          if (ev.conversationId && typeof ev.conversationId === "string") {
            conversationId = ev.conversationId;
          }
          if (ev.event === "delta" && typeof ev.text === "string" && ev.text) {
            finalResponse += ev.text;
            yield { type: "token", text: ev.text };
          } else if (ev.event === "result" && ev.result) {
            if (ev.result.conversationId) conversationId = ev.result.conversationId;
            if (ev.result.status === "SUCCESS" && typeof ev.result.response === "string") {
              finalResponse = ev.result.response.trim();
            } else if (ev.result.status && ev.result.status !== "SUCCESS") {
              failedError = ev.result.error || ev.result.response || `Antigravity returned ${ev.result.status}`;
            }
          }
        }
      }

      const code = await exitPromise;
      if (signal?.aborted) {
        this.results.set(runRef, { runRef, status: "cancelled", sessionRef: conversationId });
        return;
      }
      if (failedError || (code !== 0 && !finalResponse)) {
        const msg = failedError || stderrText.trim() || `Antigravity exited with code ${code}`;
        this.results.set(runRef, { runRef, status: "failed", error: msg, sessionRef: conversationId });
        yield { type: "error", error: msg };
        return;
      }
      if (!finalResponse) {
        const msg = "Antigravity finished without returning a response.";
        this.results.set(runRef, { runRef, status: "failed", error: msg, sessionRef: conversationId });
        yield { type: "error", error: msg };
        return;
      }

      this.results.set(runRef, {
        runRef,
        status: "completed",
        outputText: finalResponse,
        sessionRef: conversationId,
      });
      yield { type: "done", fullText: finalResponse, sessionRef: conversationId };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.activeProcs.delete(runRef);
    }
  }

  public async *resumeSession(sessionRef: string, req: AgentTaskRequest, signal?: AbortSignal): AsyncIterable<AgentTaskEvent> {
    yield* this.executeTask({ ...req, sessionRef }, signal);
  }

  public async cancel(runRef: string): Promise<void> {
    const proc = this.activeProcs.get(runRef);
    if (proc) {
      try {
        proc.kill();
      } catch {}
      this.activeProcs.delete(runRef);
    }
  }

  public async collectResult(runRef: string): Promise<AgentTaskResult | null> {
    return this.results.get(runRef) || null;
  }
}
