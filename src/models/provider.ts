import { rejectHostExecution } from "../sandbox/policy.ts";
/**
 * JARVIS Model Abstraction Layer
 *
 * Provides unified interfaces for FAST, Router, and AGENT model providers:
 * - ModelProvider: Unified streaming chat interface
 * - OpenAICompatibleProvider: Cloud OpenAI-compatible endpoint with structured output,
 *   reasoning parameters, HTTPS enforcement, rate-limit metadata, Retry-After, and cancellation
 * - UnconfiguredFastProvider: Explicit error reporter when no valid model credentials are provided
 * - MockFastProvider: Explicit development and test provider (never the production default)
 * - OpenCodeProvider / OpenCodeModelProvider: Hosted-model gateway via local OpenCode daemon
 */

import { Logger } from "../logger.ts";
import { OpenCodeClient, validateModelProfileAgainstCatalog } from "../opencode_client.ts";
import { type OpenCodeModelProfile } from "../config.ts";
import { type SessionManager } from "../session_manager.ts";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ReasoningFormat = "parsed" | "raw" | "hidden";

export type StructuredResponseFormat =
  | { type: "json_object" }
  | {
      type: "json_schema";
      json_schema: {
        name: string;
        strict?: boolean;
        schema: Record<string, unknown>;
      };
    };

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface RateLimitMeta {
  remainingRequests?: number;
  remainingTokens?: number;
  resetRequests?: string;
  resetTokens?: string;
  retryAfterMs?: number;
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolCallRequest {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatInput {
  agent?: boolean;
  codingFollowup?: boolean;
  workspace?: string;
  messages: ChatMessage[];
  sessionId?: string;
  projectId?: string;
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
  reasoningFormat?: ReasoningFormat;
  responseFormat?: StructuredResponseFormat;
  tools?: ToolDefinition[];
  toolChoice?: "auto" | "none";
  timeoutMs?: number;
  onUsage?: (usage: TokenUsage, rateLimit?: RateLimitMeta) => void;
}

export type ChatEventType = "token" | "done" | "error" | "progress" | "tool_call";

export interface ChatEvent {
  type: ChatEventType;
  text?: string;
  fullText?: string;
  error?: string;
  lengthLimited?: boolean;
  provider?: string;
  toolCalls?: ToolCallRequest[];
  usage?: TokenUsage;
  rateLimit?: RateLimitMeta;
}

export interface ModelProvider {
  readonly name: string;
  chat(input: ChatInput, signal?: AbortSignal): AsyncIterable<ChatEvent>;
  health(): Promise<boolean>;
}

export interface CompletionResult {
  text: string;
  reasoning?: string;
  usage?: TokenUsage;
  finishReason?: string;
  latencyMs: number;
  rateLimit?: RateLimitMeta;
  model: string;
}

export class ProviderHttpError extends Error {
  public readonly status: number;
  public readonly retryAfterMs?: number;
  public readonly rateLimit?: RateLimitMeta;
  public readonly bodySnippet: string;

  constructor(
    message: string,
    status: number,
    opts?: { retryAfterMs?: number; rateLimit?: RateLimitMeta; bodySnippet?: string }
  ) {
    super(message);
    this.name = "ProviderHttpError";
    this.status = status;
    this.retryAfterMs = opts?.retryAfterMs;
    this.rateLimit = opts?.rateLimit;
    this.bodySnippet = opts?.bodySnippet || "";
  }
}

export type FastModelProvider = ModelProvider;
export type AgentModelProvider = ModelProvider;

/**
 * Common preset HTTPS base URLs for cloud OpenAI-compatible providers.
 * Local CPU LLM inference options (Ollama / LM Studio) have been removed.
 */
export const PRESET_BASE_URLS: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  groq: "https://api.groq.com/openai/v1",
  nvidia: "https://integrate.api.nvidia.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  deepseek: "https://api.deepseek.com/v1",
  mistral: "https://api.mistral.ai/v1",
  together: "https://api.together.xyz/v1",
};

/**
 * Parse Retry-After header (seconds or HTTP-date) into milliseconds.
 */
export function parseRetryAfterMs(headerValue: string | null, nowMs: number = Date.now()): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.ceil(secs * 1000);
    }
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return undefined;
}

export function extractRateLimitMeta(headers: Headers): RateLimitMeta | undefined {
  const parseNum = (v: string | null): number | undefined => {
    if (!v) return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const remainingRequests = parseNum(headers.get("x-ratelimit-remaining-requests"));
  const remainingTokens = parseNum(headers.get("x-ratelimit-remaining-tokens"));
  const resetRequests = headers.get("x-ratelimit-reset-requests") || undefined;
  const resetTokens = headers.get("x-ratelimit-reset-tokens") || undefined;
  const retryAfterMs = parseRetryAfterMs(headers.get("retry-after"));

  if (
    remainingRequests === undefined &&
    remainingTokens === undefined &&
    !resetRequests &&
    !resetTokens &&
    retryAfterMs === undefined
  ) {
    return undefined;
  }

  return { remainingRequests, remainingTokens, resetRequests, resetTokens, retryAfterMs };
}

function normalizeUsage(raw: any): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  if (raw.total_tokens==null && ((raw.prompt_tokens??raw.input_tokens)==null || (raw.completion_tokens??raw.output_tokens)==null)) return undefined;
  const promptTokens = Number(raw.prompt_tokens ?? raw.input_tokens ?? 0);
  const completionTokens = Number(raw.completion_tokens ?? raw.output_tokens ?? 0);
  const totalTokens = Number(raw.total_tokens ?? promptTokens + completionTokens);
  if (!Number.isFinite(totalTokens) || totalTokens < 0) return undefined;
  return {
    promptTokens: Number.isFinite(promptTokens) ? promptTokens : 0,
    completionTokens: Number.isFinite(completionTokens) ? completionTokens : 0,
    totalTokens,
  };
}

/**
 * Unconfigured Model Provider.
 * Emits an explicit configuration error rather than fabricating canned answers.
 */
export class UnconfiguredFastProvider implements ModelProvider {
  public readonly name = "UnconfiguredFastProvider";
  private reason: string;

  constructor(reason?: string) {
    this.reason =
      reason ||
      "Cloud chat model is not configured. Set GROQ_API_KEY (or NVIDIA_API_KEY) to enable free cloud inference.";
  }

  public async health(): Promise<boolean> {
    return false;
  }

  public async *chat(input: ChatInput, signal?: AbortSignal): AsyncIterable<ChatEvent> {
    yield { type: "error", error: this.reason };
  }
}

/**
 * Built-in mock fast provider for offline development and testing.
 * MUST only be used when explicitly selected in dev/test configuration.
 */
export class MockFastProvider implements ModelProvider {
  public readonly name = "MockFastProvider";
  public readonly isDevMock = true;

  public async health(): Promise<boolean> {
    return true;
  }

  public async *chat(input: ChatInput, signal?: AbortSignal): AsyncIterable<ChatEvent> {
    const lastMsg = input.messages[input.messages.length - 1]?.content.toLowerCase() || "";
    const priorContent = input.messages.map((m) => m.content.toLowerCase()).join(" ");

    let reply = "I am at your service, Sir. How may I assist you today?";

    if ((lastMsg.includes("good enough") || lastMsg.includes("is it good")) && priorContent.includes("mimo")) {
      reply =
        "Regarding MiMo for Jarvis, Sir: While MiMo offers competitive lightweight latency, we should evaluate its context window and tool-calling consistency before deploying it as your primary driver.";
    } else if (lastMsg.includes("what are you doing")) {
      reply = "Monitoring system diagnostics and standing by for your instructions, Sir.";
    } else if (lastMsg.includes("tell me a joke")) {
      reply = "Why do programmers prefer dark mode? Because light attracts bugs, Sir.";
    } else if (lastMsg.includes("tcp") && lastMsg.includes("udp")) {
      reply =
        "TCP is a connection-oriented protocol that guarantees delivery, error checking, and order of packets. UDP is connectionless, prioritizing speed and low latency over reliability, Sir.";
    } else if (lastMsg.includes("who are you") || lastMsg.includes("your name")) {
      reply = "I am JARVIS, your personal artificial intelligence assistant.";
    } else if (lastMsg.includes("thank")) {
      reply = "You are most welcome, Sir. Let me know if you need anything else.";
    } else if (lastMsg.includes("hello") || lastMsg.includes("hey jarvis") || lastMsg.includes("hi")) {
      reply = "Good day, Sir. All systems are operational.";
    } else {
      reply = `Understood, Sir. Regarding "${input.messages[input.messages.length - 1]?.content}": I am ready to assist.`;
    }

    const words = reply.split(" ");
    let accumulated = "";

    for (let i = 0; i < words.length; i++) {
      if (signal?.aborted) return;
      const piece = (i === 0 ? "" : " ") + words[i];
      accumulated += piece;
      yield { type: "token", text: piece };
      await new Promise((r) => setTimeout(r, 15));
    }

    yield { type: "done", fullText: accumulated };
  }
}

type CallBudget = ReturnType<typeof import("../router/cloud_budget.ts").budget>;
export interface OpenAICompatibleOptions {
  budget?:CallBudget;
  model: string;
  baseURL?: string;
  apiKeyEnv?: string;
  apiKey?: string;
  credentialLookup?: () => string | undefined;
  /**
   * When false, never falls back to legacy FAST_MODEL_API_KEY or OPENAI_API_KEY.
   * Default true only for explicit legacy single-provider compatibility.
   */
  allowEnvFallback?: boolean;
  /** Enforce HTTPS for non-loopback endpoints (defaults to true). */
  httpsOnly?: boolean;
  headers?: Record<string, string>;
  name?: string;
  reasoningEffort?: ReasoningEffort;
  reasoningFormat?: ReasoningFormat;
  responseFormat?: StructuredResponseFormat;
  timeoutMs?: number;
}

/**
 * Generic OpenAI-Compatible Cloud Model Provider.
 * Works with Groq, NVIDIA NIM, OpenAI, OpenRouter, Mistral, DeepSeek, Together, etc.
 * Supports structured JSON output, provider-specific reasoning parameters,
 * HTTPS enforcement, cancellation, bounded timeouts, HTTP 429 + Retry-After, and usage tracking.
 */
export class OpenAICompatibleProvider implements ModelProvider {
  public readonly name: string;
  public readonly model: string;
  public readonly baseURL: string;
  private apiKey?: string;
  private apiKeyEnv?: string;
  private credentialLookup?: () => string | undefined;
  private allowEnvFallback: boolean;
  private httpsOnly: boolean;
  private customHeaders: Record<string, string>;
  private defaultReasoningEffort?: ReasoningEffort;
  private defaultReasoningFormat?: ReasoningFormat;
  private defaultResponseFormat?: StructuredResponseFormat;
  private defaultTimeoutMs?: number;
  private logger: Logger;

  private budget?:CallBudget;
  constructor(options: OpenAICompatibleOptions, logger: Logger) {
    this.budget=options.budget;
    this.model = options.model;
    this.apiKey = options.apiKey;
    this.apiKeyEnv = options.apiKeyEnv;
    this.credentialLookup = options.credentialLookup;
    this.allowEnvFallback = options.allowEnvFallback ?? false;
    this.httpsOnly = options.httpsOnly ?? true;
    this.customHeaders = options.headers || {};
    this.defaultReasoningEffort = options.reasoningEffort;
    this.defaultReasoningFormat = options.reasoningFormat;
    this.defaultResponseFormat = options.responseFormat;
    this.defaultTimeoutMs = options.timeoutMs;

    let rawBase = options.baseURL || "https://api.groq.com/openai/v1";
    if (PRESET_BASE_URLS[rawBase.toLowerCase()]) {
      rawBase = PRESET_BASE_URLS[rawBase.toLowerCase()];
    }
    let base = rawBase.replace(/\/+$/, "");
    if (base.endsWith("/chat/completions")) {
      base = base.substring(0, base.length - "/chat/completions".length);
    }
    this.baseURL = base;
    this.name = options.name || `OpenAICompatible(${this.model})`;
    this.logger = logger.forComponent("OpenAICompatibleProvider");
  }

  public resolveApiKey(): string | undefined {
    if (this.apiKey) return this.apiKey;
    if (this.credentialLookup) {
      const val = this.credentialLookup();
      if (val) return val;
    }
    if (this.apiKeyEnv && process.env[this.apiKeyEnv]) {
      return process.env[this.apiKeyEnv];
    }
    if (this.allowEnvFallback) {
      return process.env.FAST_MODEL_API_KEY || process.env.OPENAI_API_KEY;
    }
    return undefined;
  }

  public isLocalEndpoint(): boolean {
    try {
      const parsed = new URL(this.baseURL);
      return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(parsed.hostname.toLowerCase());
    } catch {
      return false;
    }
  }

  private assertAllowedEndpoint(): void {
    let parsed: URL;
    try {
      parsed = new URL(this.baseURL);
    } catch {
      throw new Error(`Invalid provider baseURL: ${this.baseURL}`);
    }
    if (this.httpsOnly && parsed.protocol !== "https:" && !this.isLocalEndpoint()) {
      throw new Error(`Refusing insecure non-HTTPS cloud endpoint: ${parsed.origin}`);
    }
  }

  private buildRequestBody(input: ChatInput, stream: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: input.messages,
      temperature: input.temperature ?? (input.responseFormat || this.defaultResponseFormat ? 0 : 0.7),
      max_tokens: input.maxTokens ?? 512,
      stream,
    };

    const effort = input.reasoningEffort ?? this.defaultReasoningEffort;
    if (effort) {
      body.reasoning_effort = effort;
    }
    const format = input.reasoningFormat ?? this.defaultReasoningFormat;
    if (format) {
      body.reasoning_format = format;
    }
    const responseFormat = input.responseFormat ?? this.defaultResponseFormat;
    if (responseFormat) {
      body.response_format = responseFormat;
    }
    if (input.tools && input.tools.length > 0) {
      body.tools = input.tools;
      body.tool_choice = input.toolChoice ?? "auto";
    }
    if (stream && !this.isLocalEndpoint()) {
      body.stream_options = { include_usage: true };
    }
    return body;
  }

  public async health(): Promise<boolean> {
    try {
      this.assertAllowedEndpoint();
    } catch {
      return false;
    }
    const key = this.resolveApiKey();
    if (!key && !this.isLocalEndpoint()) {
      return false;
    }

    try {
      const resp = await fetch(`${this.baseURL}/models`, {
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        signal: AbortSignal.timeout(3000),
      });
      await resp.body?.cancel().catch(() => {});
      return resp.ok;
    } catch {
      return false;
    }
  }

  /**
   * Non-streaming completion supporting structured JSON output, reasoning parameters,
   * bounded deadline, cancellation, Retry-After extraction, and token usage accounting.
   */
  public async complete(input: ChatInput, signal?: AbortSignal): Promise<CompletionResult> {
    this.assertAllowedEndpoint();
    const key = this.resolveApiKey();
    if (!key && !this.isLocalEndpoint()) {
      throw new ProviderHttpError(
        `API key missing for ${this.name}. Configure ${this.apiKeyEnv || "provider API key"}.`,
        401
      );
    }

    const url = `${this.baseURL}/chat/completions`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...this.customHeaders,
    };
    if (key) headers.Authorization = `Bearer ${key}`;

    const timeoutMs = input.timeoutMs ?? this.defaultTimeoutMs ?? 15000;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const started = Date.now();

    const body=JSON.stringify(this.buildRequestBody(input,false));
    combinedSignal?.throwIfAborted();
    const ticket=this.budget?.(Buffer.byteLength(body)+(input.maxTokens??512));
    try {
      const resp = await fetch(url, {
        method: "POST",redirect:"error",
        headers,
        body,
        signal: combinedSignal,
      });

      ticket?.headers(resp);
      const rateLimit = extractRateLimitMeta(resp.headers);
      if (!resp.ok) {
        const text = (await resp.text().catch(() => "")).slice(0, 400);
        throw new ProviderHttpError(`Cloud Model HTTP ${resp.status}: ${text}`, resp.status, {
          retryAfterMs: rateLimit?.retryAfterMs,
          rateLimit,
          bodySnippet: text,
        });
      }

      const payload = await resp.json();
      const choice = payload?.choices?.[0];
      const message = choice?.message;
      const text = typeof message?.content === "string" ? message.content : "";
      const reasoning = typeof message?.reasoning === "string" ? message.reasoning : undefined;
      if(ticket && payload?.model && payload.model!==this.model)throw Error("Provider returned a different model");
      const usage = normalizeUsage(payload?.usage);
      ticket?.end(true,usage?.totalTokens);
      if (usage && input.onUsage) {
        input.onUsage(usage, rateLimit);
      }

      return {
        text,
        reasoning,
        usage,
        finishReason: choice?.finish_reason,
        latencyMs: Date.now() - started,
        rateLimit,
        model: payload?.model || this.model,
      };
    } finally {
      ticket?.end(false);
    }
  }

  public async *chat(input: ChatInput, signal?: AbortSignal): AsyncIterable<ChatEvent> {
    try {
      this.assertAllowedEndpoint();
    } catch (err: any) {
      yield { type: "error", error: err.message };
      return;
    }

    const key = this.resolveApiKey();
    if (!key && !this.isLocalEndpoint()) {
      yield {
        type: "error",
        error: `Cloud model is not configured. Please set ${this.apiKeyEnv || "GROQ_API_KEY"} in environment or Settings.`,
      };
      return;
    }

    const url = `${this.baseURL}/chat/completions`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...this.customHeaders,
    };
    if (key) {
      headers.Authorization = `Bearer ${key}`;
    }

    const idle = new AbortController();
    const idleTimeoutMs = input.timeoutMs ?? this.defaultTimeoutMs ?? 120000;
    let timer: NodeJS.Timeout;
    const resetDeadline = () => {
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(new DOMException("Model stopped responding", "TimeoutError")), idleTimeoutMs).unref();
    };
    resetDeadline();
    let ticket:ReturnType<CallBudget>|undefined;

    try {
      signal?.throwIfAborted();
      const body=JSON.stringify(this.buildRequestBody(input,true));
      ticket=this.budget?.(Buffer.byteLength(body)+(input.maxTokens??512));
      const resp = await fetch(url, {
        method: "POST",redirect:"error",
        headers,
        body,
        signal: signal ? AbortSignal.any([signal, idle.signal]) : idle.signal,
      });

      ticket?.headers(resp);
      const rateLimit = extractRateLimitMeta(resp.headers);

      if (!resp.ok) {
        const text = (await resp.text().catch(() => "")).slice(0, 400);
        const retryHint = rateLimit?.retryAfterMs ? ` (retry after ${Math.ceil(rateLimit.retryAfterMs / 1000)}s)` : "";
        yield {
          type: "error",
          error: `Cloud Model HTTP ${resp.status}${retryHint}: ${text}`,
          rateLimit,
        };
        return;
      }

      if (!resp.body) {
        yield { type: "error", error: "No response body received from model endpoint" };
        return;
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";
      let accumulated = "";
      let finishReason: string | undefined;
      let endMarker = false;
      let usage: TokenUsage | undefined;
      const toolCallAccum = new Map<number, { id: string; name: string; args: string }>();

      while (true) {
        const { done, value } = await reader.read();
        resetDeadline();
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = done ? "" : lines.pop() || "";

        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data) continue;
          if (data === "[DONE]") {
            endMarker = true;
            break;
          }
          const frame = JSON.parse(data);
          if(ticket && frame.model && frame.model!==this.model)throw Error("Provider returned a different model");
          if (frame.error) throw new Error(frame.error.message || "Model stream reported an error.");
          if (frame.usage) {
            const parsedUsage = normalizeUsage(frame.usage);
            if (parsedUsage) usage = parsedUsage;
          }
          const choice = frame.choices?.[0];
          const delta = choice?.delta?.content;
          if (typeof delta === "string" && delta) {
            accumulated += delta;
            yield { type: "token", text: delta };
          }
          if (Array.isArray(choice?.delta?.tool_calls)) {
            for (const tc of choice.delta.tool_calls) {
              const idx = typeof tc.index === "number" ? tc.index : 0;
              const entry = toolCallAccum.get(idx) || { id: "", name: "", args: "" };
              if (tc.id) entry.id = tc.id;
              if (tc.function?.name) entry.name += tc.function.name;
              if (tc.function?.arguments) entry.args += tc.function.arguments;
              toolCallAccum.set(idx, entry);
            }
          }
          if (choice?.finish_reason) finishReason = choice.finish_reason;
        }
        if (done || endMarker) break;
      }
      if (!endMarker && !finishReason) throw new Error("The model disconnected before it finished the reply.");
      if (toolCallAccum.size > 0) {
        const parsedCalls: ToolCallRequest[] = [];
        for (const entry of toolCallAccum.values()) {
          if (!entry.name) continue;
          let parsedArgs: Record<string, unknown> = {};
          try {
            const rawArgs = JSON.parse(entry.args || "{}");
            if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
              parsedArgs = rawArgs as Record<string, unknown>;
            }
          } catch {}
          parsedCalls.push({ id: entry.id || `tc_${Date.now()}`, name: entry.name, arguments: parsedArgs });
        }
        if (parsedCalls.length > 0) {
          ticket?.end(true,usage?.totalTokens);
          if (usage && input.onUsage) input.onUsage(usage, rateLimit);
          yield { type: "tool_call", toolCalls: parsedCalls, usage, rateLimit };
          return;
        }
      }
      if (finishReason && !["length", "stop"].includes(finishReason)) {
        throw new Error("The model ended the reply (" + finishReason + ").");
      }
      if (!accumulated) throw new Error("The model returned an empty reply.");
      ticket?.end(true,usage?.totalTokens);
      if (usage && input.onUsage) input.onUsage(usage, rateLimit);
      yield { type: "done", fullText: accumulated, lengthLimited: finishReason === "length", usage, rateLimit };
    } catch (err: any) {
      if (signal?.aborted) return;
      if (err.name === "TimeoutError") {
        yield { type: "error", error: "Model request timed out." };
      } else {
        yield { type: "error", error: err.message };
      }
    } finally {
      ticket?.end(false);
      clearTimeout(timer!);
      idle.abort();
    }
  }
}

/**
 * Helper to safely extract readable assistant text from OpenCode message structure.
 */
export function extractAssistantText(messages: any[]): string {
  if (!Array.isArray(messages) || messages.length === 0) {
    return "OpenCode task completed, Sir.";
  }

  const assistantMsgs = messages.filter(
    (m: any) => m.type === "assistant" || m.role === "assistant" || m.sender === "assistant"
  );
  const target = assistantMsgs.length > 0 ? assistantMsgs[assistantMsgs.length - 1] : messages[messages.length - 1];

  if (Array.isArray(target.content)) {
    const textParts = target.content
      .filter((part: any) => (part.type === "text" || !part.type) && typeof (part.text || part.content) === "string")
      .map((part: any) => part.text || part.content);

    if (textParts.length > 0) {
      return textParts.join("\n\n").trim();
    }
  }

  if (typeof target.content === "string" && target.content.trim().length > 0) {
    return target.content.trim();
  }

  if (typeof target.text === "string" && target.text.trim().length > 0) {
    return target.text.trim();
  }

  return "Task completed in OpenCode, Sir.";
}

/**
 * OpenCode Model Provider.
 * Connects to the local OpenCode gateway daemon and extracts genuine assistant output.
 */
export class OpenCodeProvider implements ModelProvider {
  public readonly name = "OpenCodeLocalProvider";
  private client: OpenCodeClient;
  private logger: Logger;

  constructor(client: OpenCodeClient, logger: Logger) {
    this.client = client;
    this.logger = logger.forComponent("OpenCodeProvider");
  }

  public async health(): Promise<boolean> {
    const h = await this.client.health();
    return h.ok;
  }

  public extractAssistantText(messages: any[]): string {
    return extractAssistantText(messages);
  }

  public async *chat(input: ChatInput, signal?: AbortSignal): AsyncIterable<ChatEvent> {
    rejectHostExecution();
    const userPrompt = input.messages[input.messages.length - 1]?.content || "";
    try {
      const session = await this.client.createSession({ title: "Jarvis Agent Task" });
      await this.client.sendPrompt(session.id, userPrompt);
      const messages = await this.client.getMessages(session.id);
      const replyText = this.extractAssistantText(messages);

      const words = replyText.split(" ");
      for (let i = 0; i < words.length; i++) {
        if (signal?.aborted) return;
        const part = (i === 0 ? "" : " ") + words[i];
        yield { type: "token", text: part };
        await new Promise((r) => setTimeout(r, 10));
      }

      yield { type: "done", fullText: replyText };
    } catch (err: any) {
      yield { type: "error", error: err.message };
    }
  }
}

export interface OpenCodeModelProviderOptions {
  client: OpenCodeClient;
  sessionMgr?: SessionManager;
  modelProfile: OpenCodeModelProfile;
  name?: string;
}

/**
 * OpenCode Unified Model Provider.
 * Routes hosted model calls through the local OpenCode gateway daemon.
 */
export class OpenCodeModelProvider implements ModelProvider {
  public readonly name: string;
  private client: OpenCodeClient;
  private sessionMgr?: SessionManager;
  private modelProfile: OpenCodeModelProfile;
  private logger: Logger;

  constructor(options: OpenCodeModelProviderOptions, logger: Logger) {
    this.client = options.client;
    this.sessionMgr = options.sessionMgr;
    this.modelProfile = options.modelProfile;
    this.name = options.name || `OpenCode(${this.modelProfile.providerID}/${this.modelProfile.modelID})`;
    this.logger = logger.forComponent("OpenCodeModelProvider");
  }

  public async health(): Promise<boolean> {
    const h = await this.client.health();
    return h.ok;
  }

  public async *chat(input: ChatInput, signal?: AbortSignal): AsyncIterable<ChatEvent> {
    rejectHostExecution();
    const health = await this.client.health();
    if (!health.ok) {
      yield {
        type: "error",
        error: `OpenCode daemon unreachable: ${health.error || "Cannot connect to OpenCode"}`,
      };
      return;
    }

    const validation = await validateModelProfileAgainstCatalog(this.client, this.modelProfile, "FAST");
    if (!validation.ok) {
      yield {
        type: "error",
        error: validation.error || "FAST model validation failed",
      };
      return;
    }

    let ocSessionId: string;
    let shouldCleanup = false;

    if (this.sessionMgr) {
      try {
        ocSessionId = await this.sessionMgr.getOpenCodeSessionForContext(input.sessionId, input.projectId);
      } catch (err: any) {
        yield { type: "error", error: `Failed to acquire OpenCode session: ${err.message}` };
        return;
      }
    } else {
      try {
        const ses = await this.client.createSession({
          title: "Jarvis OpenCode Session",
          model: {
            providerID: this.modelProfile.providerID,
            id: this.modelProfile.modelID,
            variant: this.modelProfile.variant,
          },
        });
        ocSessionId = ses.id;
        shouldCleanup = true;
      } catch (err: any) {
        yield { type: "error", error: `Failed to create OpenCode session: ${err.message}` };
        return;
      }
    }

    const lastUserMsg = [...input.messages].reverse().find((m) => m.role === "user");
    let promptText = lastUserMsg?.content || "";
    if (!promptText.trim()) {
      yield { type: "done", fullText: "" };
      return;
    }

    try {
      const existingMsgs = await this.client.getMessages(ocSessionId);
      if (existingMsgs.length === 0) {
        const sysMsg = input.messages.find((m) => m.role === "system");
        if (sysMsg && sysMsg.content) {
          promptText = `[Context: ${sysMsg.content.trim()}]\n\n${promptText}`;
        }
      }
    } catch {
      // Non-critical check
    }

    try {
      for await (const ev of this.client.executePromptStream(ocSessionId, promptText, {
        model: {
          providerID: this.modelProfile.providerID,
          id: this.modelProfile.modelID,
          variant: this.modelProfile.variant || "default",
        },
        signal,
      })) {
        if (ev.type === "token") {
          yield { type: "token", text: ev.text };
        } else if (ev.type === "done") {
          yield { type: "done", fullText: ev.fullText };
        } else if (ev.type === "error") {
          yield { type: "error", error: ev.error };
        }
      }
    } catch (err: any) {
      yield { type: "error", error: `OpenCode execution failed: ${err.message}` };
    } finally {
      if (shouldCleanup) {
        this.client.deleteSession(ocSessionId).catch(() => {});
      }
    }
  }
}
