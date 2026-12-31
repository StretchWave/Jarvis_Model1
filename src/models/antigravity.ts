import { rejectHostExecution } from "../sandbox/policy.ts";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ChatEvent, ChatInput, ModelProvider } from "./provider.ts";

const run = promisify(execFile);
const binary = path.join(os.homedir(), ".gemini", "bin", process.platform === "win32" ? "agy.exe" : "agy");

export function reviewAllowance(report: string, now = Date.now()) {
  const windows = report.split(/\r?\n/).filter(line => /^Gemini Models\t/i.test(line));
  if (!windows.length) return;
  const observed = [];
  let remaining = 100;
  let expires = now + 120000;
  for (const line of windows) {
    const [, label, percent, reset] = line.trim().split("\t");
    if (!/^\d{1,3}%$/.test(percent || "")) return;
    const value = Number(percent.slice(0, -1));
    const deadline = Date.parse(reset);
    if (value > 100 || !(deadline > now)) return;
    observed.push({label,remainingPct:value,resetsAt:new Date(deadline).toISOString()});
    remaining = Math.min(remaining, value);
    expires = Math.min(expires, deadline);
  }
  return { remaining, expires, windows:observed, reset:Math.min(...observed.map(w=>Date.parse(w.resetsAt))) };
}

export class AntigravityReview implements ModelProvider {
  readonly name = "Antigravity · plan mode";
  private workspace: string;
  private allowance?: { remaining: number; expires: number };

  constructor(workspace: string) { this.workspace = workspace; }
  async health() { return existsSync(binary); }

  async canReview(signal?: AbortSignal) {
    if (!await this.health()) return false;
    if (!this.allowance || this.allowance.expires <= Date.now()) {
      try {
        const { stdout } = await run(binary, ["usage", "--json"], { cwd: this.workspace, timeout: 15000, windowsHide: true, signal });
        const report = JSON.parse(stdout);
        this.allowance = report.status === "SUCCESS" ? reviewAllowance(report.response) : undefined;
      } catch { signal?.throwIfAborted(); return false; }
    }
    return (this.allowance?.remaining ?? 0) > 20;
  }

  async *chat(input: ChatInput, signal?: AbortSignal): AsyncIterable<ChatEvent> {
    rejectHostExecution();
    if (!await this.health()) {
      yield { type: "error", error: "The Antigravity CLI is unavailable. Open Antigravity from Coding stations." };
      return;
    }
    yield { type: "progress", provider: "Antigravity", text: "Reviewing with Antigravity in plan mode…" };
    const prompt = input.messages.map(m => m.role + ": " + m.content).join("\n\n");
    try {
      const job = run(binary, ["--mode", "plan", "--sandbox", "--disable-slash-commands",
        "--input-format", "stream-json", "--output-format", "stream-json", "--print-timeout", "2m"],
      { cwd: input.workspace || this.workspace, windowsHide: true, maxBuffer: 4 * 1024 * 1024, timeout: 135000, signal });
      job.child.stdin?.on("error", () => { /* The process exit reports launch or sign-in failures. */ });
      job.child.stdin?.end(JSON.stringify({ event: "user", message: { content: prompt } }) + "\n");
      const { stdout } = await job;
      const events = stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
      const result = events.findLast(event => event.event === "result")?.result;
      if (result?.status !== "SUCCESS" || !result.response?.trim()) throw new Error("Incomplete review");
      yield { type: "done", fullText: result.response.trim() };
    } catch {
      if (!signal?.aborted) yield { type: "error", error: "Antigravity could not finish this review. Check its sign-in, usage limits or pending permissions in Coding stations." };
    }
  }
}
