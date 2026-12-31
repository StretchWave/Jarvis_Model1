import { rejectHostExecution } from "../sandbox/policy.ts";
import path from "node:path";
import os from "node:os";
import { promises as fs } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ChatInput, ChatEvent, ModelProvider } from "./provider.ts";

const exec = promisify(execFile);
const cliHome = process.env.T3CODE_HOME || path.join(os.homedir(), ".deepai-code");
const launcherDir = path.join(os.homedir(), ".deepai-code", "bin");
const protocolHeaders = { "x-t3-orchestration-protocol": "2" };
const defaultModel = { instanceId: "deepai-deepseek", model: '["deepai","deepseek-v4.1-flash"]' };

interface CatalogProvider {
  instanceId: string;
  enabled: boolean;
  status: string;
  auth?: { status: string };
  models?: {
    slug: string;
    name: string;
    isDefault?: boolean;
    contextWindow?: number;
    theosPerRequest?: string | number;
    capabilities?: Record<string, unknown>;
  }[];
  usageLimits?: { checkedAt: string; windows: { usedPercent: number; resetsAt?: string }[] };
}

export function availableCodex(providers: CatalogProvider[], now = Date.now()) {
  const codex = providers.find(p => p.instanceId === "codex" && p.enabled && p.status === "ready" && p.auth?.status === "authenticated");
  const limits = codex?.usageLimits;
  if (!limits?.windows?.length) return;
  const age = now - Date.parse(limits.checkedAt);
  if (!Number.isFinite(age) || age < -60000 || age > 3600000) return;
  const remaining = limits.windows.map(w => {
    if (!Number.isFinite(w.usedPercent) || w.usedPercent < 0 || w.usedPercent > 100 || (w.resetsAt && !(Date.parse(w.resetsAt) > now))) return 0;
    return 100 - w.usedPercent;
  });
  const percent = Math.min(...remaining);
  const model = codex?.models?.find(m => m.isDefault) || codex?.models?.[0];
  if (model && percent > 20) return { selection: { instanceId: "codex", model: model.slug }, percent };
}

function cliCommand(args: string[]) {
  // The Windows shim forwards its arguments through cmd. Only fixed application
  // arguments go here. Prompts, paths and model IDs travel over authenticated RPC.
  return process.platform === "win32"
    ? { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/c", "deepai.cmd", ...args] }
    : { file: path.join(launcherDir, "deepai"), args };
}

interface Connection { url: string; token: string; expires: number }
interface Message { id: string; runId: string; role: string; text: string }
interface Run { id: string; userMessageId: string; status: string; failure?: { message?: string } }
interface Projection {
  thread: { interactionMode: string };
  messages: Message[];
  runs: Run[];
  runtimeRequests: { status: string; kind: string; runId?: string }[];
  attempts: { runId: string; failure?: { message?: string } }[];
}

export class DeepAICodeProvider implements ModelProvider {
  readonly name = "DeepAI Code";
  readonly selection: typeof defaultModel;
  private workspace: string;
  private connection?: Connection;
  private connecting?: Promise<Connection>;
  private busy = new Set<string>();
  private adaptiveCoding: boolean;

  constructor(workspace: string, selection = defaultModel, adaptiveCoding = selection === defaultModel) {
    this.workspace = path.resolve(workspace);
    this.selection = selection;
    this.adaptiveCoding = adaptiveCoding;
  }

  private async runtimeUrl(): Promise<string | undefined> {
    try {
      const file = path.join(cliHome, "userdata", "server-runtime.json");
      const { port, pid } = JSON.parse(await fs.readFile(file, "utf8"));
      if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(pid) || pid <= 0) return;
      process.kill(pid, 0);
      const url = "http://127.0.0.1:" + port;
      // A live DeepAI server requires a credential on this route.
      const res = await fetch(url + "/api/auth/websocket-ticket", { method: "POST", signal: AbortSignal.timeout(1200), redirect: "error" });
      await res.body?.cancel();
      if (res.status === 401 || res.status === 403) return url;
    } catch { /* The CLI may still be starting. */ }
  }

  private async connect(): Promise<Connection> {
    let url = await this.runtimeUrl();
    if (!url) {
      const cmd = cliCommand(["start", "--no-browser", "--host", "127.0.0.1"]);
      await fs.access(path.join(launcherDir, process.platform === "win32" ? "deepai.cmd" : "deepai"));
      const child = spawn(cmd.file, cmd.args, { cwd: launcherDir, detached: true, stdio: "ignore", windowsHide: true });
      await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
      child.unref();
      for (let i = 0; i < 30 && !url; i++) { await delay(400); url = await this.runtimeUrl(); }
    }
    if (!url) throw new Error("Open DeepAI Code and sign in, then try again.");
    const cmd = cliCommand(["auth", "session", "issue", "--scope", "orchestration:read", "--scope", "orchestration:operate", "--ttl", "1h", "--label", "JARVIS", "--token-only"]);
    let token: string;
    try {
      const result = await exec(cmd.file, cmd.args, { cwd: launcherDir, windowsHide: true, timeout: 15000 });
      token = result.stdout.trim();
    } catch { throw new Error("DeepAI Code could not issue a JARVIS session. Check the local CLI and your sign-in."); }
    if (!token || /\s/.test(token)) throw new Error("DeepAI Code returned an invalid session credential.");
    return this.connection = { url, token, expires: Date.now() + 55 * 60000 };
  }

  private async credentials() {
    if (this.connection && Date.now() < this.connection.expires) return this.connection;
    this.connecting ??= this.connect().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private async http(route: string, method = "GET", signal?: AbortSignal) {
    const connection = await this.credentials();
    const timeout = AbortSignal.timeout(10000);
    try {
      const res = await fetch(connection.url + route, {
        method, headers: { ...protocolHeaders, Authorization: "Bearer " + connection.token },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: "error",
      });
      if (res.status === 401) this.connection = undefined;
      return res;
    } catch (err) { if (!signal?.aborted) this.connection = undefined; throw err; }
  }

  private async rpc(method: string, payload: unknown, signal?: AbortSignal): Promise<any> {
    const response = await this.http("/api/auth/websocket-ticket", "POST", signal);
    if (!response.ok) throw new Error("DeepAI Code authentication failed (HTTP " + response.status + ").");
    const { ticket } = await response.json();
    const endpoint = new URL("/ws", response.url);
    endpoint.protocol = "ws:";
    endpoint.searchParams.set("orchestrationProtocol", "2");
    endpoint.searchParams.set("wsTicket", ticket);
    const timeout = AbortSignal.timeout(30000);
    const stop = signal ? AbortSignal.any([timeout, signal]) : timeout;
    stop.throwIfAborted();
    const socket = new WebSocket(endpoint);
    try {
      return await new Promise((resolve, reject) => {
        const abort = () => reject(stop.reason);
        stop.addEventListener("abort", abort, { once: true });
        socket.onopen = () => socket.send(JSON.stringify({ _tag: "Request", id: "1", tag: method, payload, headers: [] }));
        socket.onerror = () => reject(new Error("Could not connect to the DeepAI Code server."));
        socket.onclose = () => { stop.removeEventListener("abort", abort); reject(new Error("DeepAI Code closed the connection.")); };
        socket.onmessage = event => {
          try {
            const data = JSON.parse(event.data);
            for (const frame of Array.isArray(data) ? data : [data]) {
              if (frame._tag === "Ping") socket.send(JSON.stringify({ _tag: "Pong" }));
              if (frame._tag !== "Exit" || String(frame.requestId) !== "1") continue;
              if (frame.exit?._tag === "Success") resolve(frame.exit.value);
              else reject(new Error(frame.exit?.cause?.[0]?.error?.message || "DeepAI Code rejected " + method + "."));
            }
          } catch (err) { reject(err); }
        };
      });
    } finally { socket.close(); }
  }

  async inspect() {
    const config = await this.rpc("server.getConfig", {});
    const provider = config.providers.find((p: any) => p.instanceId === this.selection.instanceId);
    const model = provider?.models?.find((m: any) => m.slug === this.selection.model);
    const ok = !!model && provider.enabled && ["ready", "warning"].includes(provider.status) && provider.auth?.status !== "unauthenticated";
    return { ok, name: this.name, model: model?.name || this.selection.model, codexRemaining: this.adaptiveCoding ? availableCodex(config.providers)?.percent : undefined, error: ok ? undefined : provider?.message || "Selected DeepAI model is unavailable." };
  }

  async getProviderCatalog(signal?: AbortSignal): Promise<CatalogProvider[]> {
    const config = await this.rpc("server.getConfig", {}, signal);
    return Array.isArray(config?.providers) ? config.providers : [];
  }

  getLauncherPath(): string {
    return path.join(launcherDir, process.platform === "win32" ? "deepai.cmd" : "deepai");
  }

  async interruptThread(threadId: string, runId: string, reason = "Cancelled by JARVIS"): Promise<void> {
    await this.dispatch("run.interrupt", { threadId, runId, reason });
  }

  async *chatWithSelection(
    input: ChatInput,
    selectionOverride?: { instanceId: string; model: string },
    signal?: AbortSignal
  ): AsyncIterable<ChatEvent> {
    rejectHostExecution();
    if (!selectionOverride) {
      yield* this.chat(input, signal);
      return;
    }
    const workspace = path.resolve(input.workspace || this.workspace);
    const selection = selectionOverride;
    const prompt = input.messages.at(-1)?.content || "";
    const threadKey = [workspace, input.sessionId || randomUUID(), selection.instanceId, selection.model];
    const threadId = "jarvis-" + createHash("sha256").update(JSON.stringify(threadKey)).digest("hex").slice(0, 32);
    if (this.busy.has(threadId)) { yield { type: "error", error: "A response is already running in this conversation." }; return; }
    this.busy.add(threadId);
    const messageId = randomUUID();
    let dispatched = false;
    let finished = false;
    let run: Run | undefined;
    try {
      const mode = input.agent ? "default" : "plan";
      const previous = await this.projection(threadId, signal);
      const message = { messageId, text: prompt, attachments: [] };
      if (!prompt.trim()) throw new Error("A prompt is required.");
      if (previous) {
        if (previous.runs.some(r => ["preparing", "starting", "running", "waiting", "queued"].includes(r.status))) {
          throw new Error("Finish the active turn in DeepAI Code before sending another.");
        }
        if (previous.thread.interactionMode !== mode) {
          await this.dispatch("thread.interaction-mode.set", { threadId, interactionMode: mode }, signal);
        }
        signal?.throwIfAborted();
        dispatched = true;
        await this.dispatch("message.dispatch", { threadId, ...message, createdBy: "user", creationSource: "server", modelSelection: selection, dispatchMode: { type: "start_immediately" } });
      } else {
        const projectId = await this.project(workspace, signal);
        signal?.throwIfAborted();
        dispatched = true;
        await this.rpc("orchestration.launchThread", { threadId, projectId, commandId: randomUUID(), title: prompt.slice(0, 80) || "JARVIS", generateTitle: false, workspaceStrategy: { type: "root" }, modelSelection: selection, runtimeMode: "approval-required", interactionMode: mode, initialMessage: message });
      }
      let emitted = "";
      let waiting = false;
      const timeout = AbortSignal.timeout(10 * 60000);
      const stop = signal ? AbortSignal.any([timeout, signal]) : timeout;
      while (true) {
        const state = await this.projection(threadId, stop);
        if (!state) throw new Error("The DeepAI conversation disappeared.");
        run = state.runs.find(r => r.userMessageId === messageId);
        if (run) {
          const answer = state.messages.filter(m => m.runId === run!.id && m.role === "assistant").map(m => m.text).join("\n\n");
          if (answer.length > emitted.length && answer.startsWith(emitted)) {
            yield { type: "token", text: answer.slice(emitted.length) };
            emitted = answer;
          }
          if (run.status === "completed") {
            finished = true;
            if (!answer) throw new Error("DeepAI completed the turn without a text reply.");
            yield { type: "done", fullText: answer };
            return;
          }
          if (["interrupted", "failed", "cancelled", "rolled_back"].includes(run.status)) {
            finished = true;
            throw new Error(run.failure?.message || state.attempts.find(a => a.runId === run!.id)?.failure?.message || "DeepAI run " + run.status);
          }
          const needsInput = state.runtimeRequests.some(request => request.status === "pending" && (!request.runId || request.runId === run?.id));
          if (needsInput && !waiting) yield { type: "progress", text: "DeepAI Code is waiting for your approval or input. Review the request in DeepAI Code." };
          waiting = needsInput;
        }
        await delay(450, undefined, { signal: stop });
      }
    } catch (err) {
      if (!signal?.aborted) yield { type: "error", error: err instanceof Error ? err.message : "DeepAI Code failed." };
    } finally {
      try {
        if (dispatched && !finished) {
          run ??= (await this.projection(threadId))?.runs.find(r => r.userMessageId === messageId);
          if (run) await this.dispatch("run.interrupt", { threadId, runId: run.id, reason: "JARVIS stopped the response" });
        }
      } catch {}
      this.busy.delete(threadId);
    }
  }

  async health() { try { return (await this.inspect()).ok; } catch { return false; } }

  private async projection(threadId: string, signal?: AbortSignal): Promise<Projection | null> {
    const res = await this.http("/api/orchestration/threads/" + encodeURIComponent(threadId), "GET", signal);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error("Could not read the DeepAI conversation (HTTP " + res.status + ").");
    return (await res.json()).projection;
  }

  private dispatch(type: string, fields: Record<string, unknown>, signal?: AbortSignal) {
    return this.rpc("orchestration.dispatchCommand", { type, commandId: randomUUID(), ...fields }, signal);
  }

  private async project(workspace: string, signal?: AbortSignal): Promise<string> {
    const res = await this.http("/api/orchestration/shell", "GET", signal);
    if (!res.ok) throw new Error("Could not read DeepAI projects (HTTP " + res.status + ").");
    const { projects } = await res.json();
    const existing = projects.find((p: any) => path.relative(workspace, p.workspaceRoot) === "");
    if (existing) return existing.id;
    const projectId = "jarvis-" + createHash("sha256").update(workspace).digest("hex").slice(0, 32);
    try { await this.rpc("projects.mutate", { type: "project.create", commandId: randomUUID(), projectId, title: "JARVIS · " + path.basename(workspace), workspaceRoot: workspace }, signal); }
    catch (err) {
      // Another JARVIS window may have registered this workspace concurrently.
      const retry = await this.http("/api/orchestration/shell", "GET", signal);
      if (retry.ok && (await retry.json()).projects.some((p: any) => p.id === projectId)) return projectId;
      throw err;
    }
    return projectId;
  }

  async *chat(input: ChatInput, signal?: AbortSignal): AsyncIterable<ChatEvent> {
    rejectHostExecution();
    const workspace = path.resolve(input.workspace || this.workspace);
    let selection = this.selection;
    const prompt = input.messages.at(-1)?.content || "";
    const task = input.codingFollowup ? input.messages.filter(m => m.role === "user").slice(-2).map(m => m.content).join("\n") : prompt;
    if (input.agent && this.adaptiveCoding && /\b(refactor|debug|migrat\w*|code review|repository|multi[- ]file|across files|failing tests?|test suite|inspect (?:this|my|the) (?:repo|project))\b/i.test(task)) {
      const catalog = await this.rpc("server.getConfig", {}, signal);
      const codex = availableCodex(catalog.providers);
      if (codex) {
        selection = codex.selection;
        yield { type: "progress", provider: "Codex", text: "Assigned to Codex · " + codex.percent + "% remaining in its tightest reported usage window." };
      }
    }
    if (input.agent && selection === this.selection) yield { type: "progress", provider: this.name, text: "Assigned to DeepAI Code · " + selection.instanceId };
    const threadKey = [workspace, input.sessionId || randomUUID()];
    if (selection.instanceId !== this.selection.instanceId) threadKey.push(selection.instanceId);
    const threadId = "jarvis-" + createHash("sha256").update(JSON.stringify(threadKey)).digest("hex").slice(0, 32);
    if (this.busy.has(threadId)) { yield { type: "error", error: "A response is already running in this conversation." }; return; }
    this.busy.add(threadId);
    const messageId = randomUUID();
    let dispatched = false;
    let finished = false;
    let run: Run | undefined;
    try {
      const mode = input.agent ? "default" : "plan";
      const previous = await this.projection(threadId, signal);
      const recent = input.messages.filter(m => m.role !== "system");
      const lastAnswer = previous?.messages.findLast(m => m.role === "assistant")?.text.trim();
      const lastSeen = recent.findLastIndex(m => m.role === "assistant" && m.content.trim() === lastAnswer);
      const missing = lastSeen < 0 ? recent : recent.slice(lastSeen + 1);
      const text = previous && missing.length < 2 ? prompt : (previous ? missing : input.messages).map(m => m.role + ": " + m.content).join("\n\n");
      if (!text) throw new Error("A prompt is required.");
      const message = { messageId, text, attachments: [] };
      if (previous) {
        if (previous.runs.some(r => ["preparing", "starting", "running", "waiting", "queued"].includes(r.status))) throw new Error("Finish the active turn in DeepAI Code before sending another.");
        if (previous.thread.interactionMode !== mode) await this.dispatch("thread.interaction-mode.set", { threadId, interactionMode: mode }, signal);
        signal?.throwIfAborted();
        dispatched = true;
        await this.dispatch("message.dispatch", { threadId, ...message, createdBy: "user", creationSource: "server", modelSelection: selection, dispatchMode: { type: "start_immediately" } });
      } else {
        const projectId = await this.project(workspace, signal);
        signal?.throwIfAborted();
        dispatched = true;
        await this.rpc("orchestration.launchThread", { threadId, projectId, commandId: randomUUID(), title: input.messages.at(-1)?.content.slice(0, 80) || "JARVIS", generateTitle: false, workspaceStrategy: { type: "root" }, modelSelection: selection, runtimeMode: "approval-required", interactionMode: mode, initialMessage: message });
      }
      let emitted = "";
      let waiting = false;
      const timeout = AbortSignal.timeout(10 * 60000);
      const stop = signal ? AbortSignal.any([timeout, signal]) : timeout;
      while (true) {
        const state = await this.projection(threadId, stop);
        if (!state) throw new Error("The DeepAI conversation disappeared.");
        run = state.runs.find(r => r.userMessageId === messageId);
        if (run) {
          const answer = state.messages.filter(m => m.runId === run!.id && m.role === "assistant").map(m => m.text).join("\n\n");
          if (answer.length > emitted.length && answer.startsWith(emitted)) {
            yield { type: "token", text: answer.slice(emitted.length) };
            emitted = answer;
          }
          if (run.status === "completed") {
            finished = true;
            if (!answer) throw new Error("DeepAI completed the turn without a text reply.");
            yield { type: "done", fullText: answer };
            return;
          }
          if (["interrupted", "failed", "cancelled", "rolled_back"].includes(run.status)) {
            finished = true;
            throw new Error(run.failure?.message || state.attempts.find(a => a.runId === run!.id)?.failure?.message || "DeepAI run " + run.status);
          }
          const needsInput = state.runtimeRequests.some(request => request.status === "pending" && (!request.runId || request.runId === run?.id));
          if (needsInput && !waiting) yield { type: "progress", text: "DeepAI Code is waiting for your approval or input. Review the request in DeepAI Code." };
          waiting = needsInput;
        }
        await delay(450, undefined, { signal: stop });
      }
    } catch (err) {
      if (!signal?.aborted) yield { type: "error", error: err instanceof Error ? err.message : "DeepAI Code failed." };
    } finally {
      try {
        if (dispatched && !finished) {
          run ??= (await this.projection(threadId))?.runs.find(r => r.userMessageId === messageId);
          if (run) await this.dispatch("run.interrupt", { threadId, runId: run.id, reason: "JARVIS stopped the response" });
        }
      } catch { /* A disconnected server may have already ended the run. */ }
      this.busy.delete(threadId);
    }
  }
}
