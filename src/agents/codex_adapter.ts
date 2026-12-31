import { rejectHostExecution } from "../sandbox/policy.ts";
/**
 * Codex CLI Coding-Agent Adapter
 *
 * Uses only verified `codex.exe` CLI subcommands and flags inspected locally:
 *   - `codex login status`
 *   - `codex exec --json -C <dir> -s <read-only|workspace-write> [-m <model>] --output-last-message <file> -`
 *   - `codex exec resume <sessionId> ...`
 *
 * Reads only the `model = "..."` setting from ~/.codex/config.toml (never credentials).
 * Leaves quota as unknown unless supplied by an external verified report (e.g. DeepAI).
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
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

let cachedCodexExe: { value?: string; checkedAt: number } | undefined;

export async function findCodexBinary(): Promise<string | undefined> {
  if (cachedCodexExe && Date.now() - cachedCodexExe.checkedAt < 60_000) {
    return cachedCodexExe.value;
  }

  let found: string | undefined;
  if (process.env.CODEX_CLI_PATH && existsSync(process.env.CODEX_CLI_PATH)) {
    found = process.env.CODEX_CLI_PATH;
  } else if (process.platform === "win32") {
    try {
      const ps = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const { stdout } = await execFileAsync(
        ps,
        ["-NoProfile", "-NonInteractive", "-Command", "(Get-AppxPackage OpenAI.Codex | Select-Object -First 1 -ExpandProperty InstallLocation)"],
        { windowsHide: true, timeout: 6000 }
      );
      const loc = stdout.trim();
      if (loc) {
        const candidate = path.join(loc, "app", "resources", "codex.exe");
        if (existsSync(candidate)) found = candidate;
      }
    } catch {
      // Package not installed or query unavailable
    }
  }

  cachedCodexExe = { value: found, checkedAt: Date.now() };
  return found;
}

function readConfiguredCodexModel(): string | undefined {
  try {
    const cfg = path.join(os.homedir(), ".codex", "config.toml");
    if (!existsSync(cfg)) return undefined;
    const text = readFileSync(cfg, "utf-8");
    const match = text.match(/^\s*model\s*=\s*"([^"]+)"/m);
    return match?.[1]?.trim() || undefined;
  } catch {
    return undefined;
  }
}

export class CodexAdapter implements CodingAgentAdapter {
  public readonly stationId = "codex" as const;
  public readonly displayName = "Codex";
  public readonly automationMode = "automated" as const;

  private activeProcs = new Map<string, ChildProcess>();
  private results = new Map<string, AgentTaskResult>();
  private capabilities: AgentCapability[];
  private externalQuotaProvider?: () => Promise<QuotaInfo | undefined>;

  constructor(options?: {
    capabilities?: AgentCapability[];
    externalQuotaProvider?: () => Promise<QuotaInfo | undefined>;
  }) {
    this.capabilities = options?.capabilities || [
      "code_edit",
      "code_review",
      "debugging",
      "refactoring",
      "testing",
      "backend",
      "shell",
      "git",
      "reasoning",
    ];
    this.externalQuotaProvider = options?.externalQuotaProvider;
  }

  public getCapabilities(): AgentCapability[] {
    return [...this.capabilities];
  }

  public async detectInstallation(): Promise<InstallationStatus> {
    const bin = await findCodexBinary();
    if (!bin) {
      return { installed: false, details: "Codex CLI executable not found." };
    }
    try {
      const { stdout } = await execFileAsync(bin, ["--version"], { windowsHide: true, timeout: 6000 });
      return { installed: true, executablePath: bin, version: stdout.trim() || undefined };
    } catch {
      return { installed: true, executablePath: bin };
    }
  }

  public async checkAuth(): Promise<AuthStatus> {
    const bin = await findCodexBinary();
    if (!bin) return { status: "unknown", details: "Codex CLI not installed." };
    try {
      const { stdout, stderr } = await execFileAsync(bin, ["login", "status"], { windowsHide: true, timeout: 8000 });
      const combined = `${stdout}\n${stderr}`.trim();
      if (/^logged in\b/im.test(combined)) {
        return { status: "authenticated", details: combined.split(/\r?\n/)[0] };
      }
      if (/not logged in|logged out/i.test(combined)) {
        return { status: "unauthenticated", details: combined.split(/\r?\n/)[0] };
      }
      return { status: "unknown", details: combined.slice(0, 120) };
    } catch (err: any) {
      const out = `${err?.stdout || ""}\n${err?.stderr || ""}`.trim();
      if (/^logged in\b/im.test(out)) return { status: "authenticated", details: out.split(/\r?\n/)[0] };
      if (/not logged in|logged out/i.test(out)) return { status: "unauthenticated", details: out.split(/\r?\n/)[0] };
      return { status: "unknown", details: err?.message || "Could not verify Codex login status." };
    }
  }

  public async getQuota(): Promise<QuotaInfo> {
    if (this.externalQuotaProvider) {
      const q = await this.externalQuotaProvider().catch(() => undefined);
      if (q) return q;
    }
    return {
      known: false,
      remainingPct: null,
      note: "Codex CLI does not report remaining quota directly.",
    };
  }

  public async discoverModels(signal?: AbortSignal): Promise<DiscoveredModel[]> {
    const bin = await findCodexBinary();
    if (!bin) return [];
    signal?.throwIfAborted();
    const configuredModel = readConfiguredCodexModel();
    const quota = await this.getQuota();
    if (!configuredModel) {
      // Do not invent model IDs when config.toml does not specify one
      return [
        {
          stationId: this.stationId,
          providerId: "openai-codex",
          modelId: "default",
          displayName: "Codex CLI (configured default)",
          capabilities: this.getCapabilities(),
          costTier: "subscription", // Authenticated ChatGPT/Codex allowance, not pay-per-token API key
          quota,
        },
      ];
    }
    return [
      {
        stationId: this.stationId,
        providerId: "openai-codex",
        modelId: configuredModel,
        displayName: `Codex · ${configuredModel}`,
        capabilities: this.getCapabilities(),
        costTier: "subscription",
        quota,
      },
    ];
  }

  public async *executeTask(req: AgentTaskRequest, signal?: AbortSignal): AsyncIterable<AgentTaskEvent> {
    rejectHostExecution();
    const bin = await findCodexBinary();
    if (!bin) {
      yield { type: "error", error: "Codex CLI is unavailable." };
      return;
    }

    const runRef = req.runRef || `codex_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const outFile = path.join(os.tmpdir(), `jarvis-${runRef}.last.txt`);
    const sandbox = req.readOnly ? "read-only" : "workspace-write";
    const args: string[] = ["exec"];
    if (req.sessionRef) {
      args.push("resume", req.sessionRef);
    }
    args.push("--json", "-C", req.workspace, "-s", sandbox, "-o", outFile);
    if (req.modelId && req.modelId !== "default") {
      args.push("-m", req.modelId);
    }
    args.push("-");

    yield { type: "progress", message: `Running Codex (${sandbox} sandbox)…` };

    const child = spawn(bin, args, {
      cwd: req.workspace,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.activeProcs.set(runRef, child);

    const onAbort = () => {
      try {
        child.kill();
      } catch {}
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    let stderrText = "";
    let threadId: string | undefined = req.sessionRef;
    let streamedText = "";
    let spawnError = "";

    child.stderr?.on("data", (c) => {
      if (stderrText.length < 4000) stderrText += c.toString();
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(req.prompt, "utf-8");

    const exitPromise = new Promise<number | null>((resolve) => {
      child.once("exit", (code) => resolve(code));
      child.once("error", (err) => {
        spawnError = err.message;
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
          if (ev.thread_id && typeof ev.thread_id === "string") {
            threadId = ev.thread_id;
          }
          if (ev.type === "item.completed" && ev.item?.type === "agent_message" && typeof ev.item.text === "string") {
            streamedText += (streamedText ? "\n\n" : "") + ev.item.text;
            yield { type: "token", text: ev.item.text };
          } else if (ev.type === "item.started" && ev.item?.type === "command_execution") {
            yield { type: "tool", name: "shell", status: "started", details: String(ev.item.command || "").slice(0, 100) };
          } else if (ev.type === "item.completed" && ev.item?.type === "command_execution") {
            yield { type: "tool", name: "shell", status: "completed" };
          } else if (ev.type === "turn.failed" && ev.error?.message) {
            spawnError = ev.error.message;
          }
        }
      }

      const code = await exitPromise;
      let fileOutput = "";
      try {
        if (existsSync(outFile)) fileOutput = readFileSync(outFile, "utf-8").trim();
      } catch {}

      if (signal?.aborted) {
        this.results.set(runRef, { runRef, status: "cancelled", sessionRef: threadId });
        return;
      }

      const finalText = fileOutput || streamedText.trim();
      if (spawnError || (code !== 0 && !finalText)) {
        const msg = spawnError || stderrText.trim() || `Codex exited with code ${code}`;
        this.results.set(runRef, { runRef, status: "failed", error: msg, sessionRef: threadId });
        yield { type: "error", error: msg };
        return;
      }

      this.results.set(runRef, { runRef, status: "completed", outputText: finalText, sessionRef: threadId });
      yield { type: "done", fullText: finalText || "Codex task completed.", sessionRef: threadId };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.activeProcs.delete(runRef);
      try {
        if (existsSync(outFile)) rmSync(outFile, { force: true });
      } catch {}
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
