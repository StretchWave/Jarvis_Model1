import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "../logger.ts";
import { OpenAICompatibleProvider, type ChatEvent, type ChatInput, type ModelProvider } from "./provider.ts";

const localDir = path.join(process.env.LOCALAPPDATA || os.homedir(), "Jarvis", "local-chat");
const runtime = path.join(localDir, "runtime", "llama-server.exe");
const reducedRefusalWeights = path.join(localDir, "Qwen2.5-1.5B-Instruct-abliterated-Q4_K_M.gguf");
const originalWeights = path.join(localDir, "qwen2.5-1.5b-instruct-q4_k_m.gguf");

async function freePort(): Promise<number> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      server.close(err => err ? reject(err) : resolve(port));
    });
  });
}

export class LocalChat implements ModelProvider {
  private readonly weights = existsSync(reducedRefusalWeights) ? reducedRefusalWeights : originalWeights;
  readonly name = this.weights === reducedRefusalWeights ? "Qwen2.5 1.5B Abliterated · local CPU" : "Qwen2.5 1.5B · local CPU";
  private logger: Logger;
  private child?: ChildProcess;
  private starting?: Promise<OpenAICompatibleProvider>;
  private idle?: NodeJS.Timeout;
  private active = 0;
  private closed = false;

  constructor(logger: Logger) { this.logger = logger; }
  static installed() { return existsSync(runtime) && (existsSync(reducedRefusalWeights) || existsSync(originalWeights)); }
  async health() { return existsSync(runtime) && existsSync(this.weights); }

  private async start() {
    const port = await freePort();
    if (this.closed) throw new Error("JARVIS is closing.");
    const key = randomUUID();
    const baseURL = "http://127.0.0.1:" + port + "/v1";
    const model = "jarvis-local";
    const child = spawn(runtime, [
      "--model", this.weights, "--alias", model, "--host", "127.0.0.1", "--port", String(port),
      "--api-key", key, "--threads", "2", "--threads-batch", "2", "--gpu-layers", "0",
      "--prio", "-1", "--poll", "0", "--poll-batch", "0", "--ctx-size", "4096", "--parallel", "1",
      "--no-warmup", "--no-webui", "--offline", "--sleep-idle-seconds", "15",
    ], { cwd: path.dirname(runtime), windowsHide: true, stdio: "ignore" });
    this.child = child;
    const reset = () => {
      if (this.child === child) { this.child = undefined; this.starting = undefined; }
    };
    child.once("exit", reset);
    try {
      await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
      os.setPriority(child.pid!, os.constants.priority.PRIORITY_LOW);
      const deadline = Date.now() + 30000;
      while (Date.now() < deadline && child.exitCode === null && !child.killed) {
        try {
          const response = await fetch(baseURL + "/models", { headers: { Authorization: "Bearer " + key }, signal: AbortSignal.timeout(500) });
          if (response.ok && (await response.json()).data?.some((m: { id: string }) => m.id === model)) {
            return new OpenAICompatibleProvider({ baseURL, apiKey: key, model, name: this.name }, this.logger);
          }
          await response.body?.cancel().catch(() => {});
        } catch { /* The worker is loading the model. */ }
        await delay(100);
      }
      throw new Error("The local chat worker could not load the model.");
    } catch (err) { child.kill(); reset(); throw err; }
  }

  async *chat(input: ChatInput, signal?: AbortSignal): AsyncIterable<ChatEvent> {
    signal?.throwIfAborted();
    clearTimeout(this.idle);
    this.active++;
    try {
      this.starting ??= this.start().catch(err => { this.starting = undefined; throw err; });
      const provider = await this.starting;
      signal?.throwIfAborted();
      yield* provider.chat({ ...input, maxTokens: input.maxTokens ?? 2048 }, signal);
    } catch (err) {
      if (!signal?.aborted) yield { type: "error", error: err instanceof Error ? err.message : String(err) };
    } finally {
      if (--this.active === 0) this.idle = setTimeout(() => this.stop(), 10000).unref();
    }
  }

  private stop() {
    this.child?.kill();
    this.child = undefined;
    this.starting = undefined;
  }

  close() { this.closed = true; clearTimeout(this.idle); this.stop(); }
}
