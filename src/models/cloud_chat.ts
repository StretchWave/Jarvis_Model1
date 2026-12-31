import {budget,ordered} from "../router/cloud_budget.ts";
/**
 * Cloud Conversational Chat Provider (FAST Path)
 *
 * Replaces local llama.cpp / Qwen GGUF inference with free-tier cloud inference
 * reusing OpenAICompatibleProvider across a configurable fallback chain:
 *   1. Groq openai/gpt-oss-120b
 *   2. Groq qwen/qwen3.8-27b
 *   3. Groq openai/gpt-oss-20b
 *   4. NVIDIA NIM nvidia/nemotron-3.5-lightning-30b-a3b
 *
 * Enforces free-only policy (never falls back to paid credentials/providers),
 * handles HTTP 429 cooldowns and Retry-After, and tracks token usage in SQLite.
 */

import type { CloudChatConfig, CloudModelEndpointConfig } from "../config.ts";
import type { Database } from "../database.ts";
import type { Logger } from "../logger.ts";
import type { CredentialStore } from "../security/credentials.ts";
import { OpenAICompatibleProvider, type ChatEvent, type ChatInput, type ModelProvider } from "./provider.ts";

export class CloudChatProvider implements ModelProvider {
  public readonly name: string;
  private config: CloudChatConfig;
  private creds: CredentialStore;
  private db: Database;
  private logger: Logger;
  private cooldowns = new Map<string, number>();

  constructor(config: CloudChatConfig, creds: CredentialStore, db: Database, logger: Logger) {
    this.config = config;
    this.creds = creds;
    this.db = db;
    this.logger = logger.forComponent("CloudChat");
    this.name = `${config.primary.provider}/${config.primary.model}`;
  }

  public updateConfig(config: CloudChatConfig): void {
    this.config = config;
  }

  private getCandidates(): CloudModelEndpointConfig[] {
    const all = [this.config.primary, ...this.config.fallbacks];
    const seen = new Set<string>();
    return all.filter((ep) => {
      if (ep.freeTier !== true) return false;
      const key = `${ep.provider}:${ep.model}:${ep.baseURL}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  public hasAnyConfiguredCredential(): boolean {
    return this.getCandidates().some((ep) => this.creds.hasProviderKey(ep.apiKeyEnv));
  }

  public async health(): Promise<boolean> {
    if (!this.config.enabled) return false;
    return this.hasAnyConfiguredCredential();
  }

  private endpointKey(ep: CloudModelEndpointConfig): string {
    return `${ep.provider}:${ep.model}`;
  }

  public async *chat(input: ChatInput, signal?: AbortSignal): AsyncIterable<ChatEvent> {
    if (!this.config.enabled) {
      yield { type: "error", error: "Cloud chat is disabled in configuration." };
      return;
    }

    const now = Date.now();
    const candidates = ordered(this.db.usage,this.getCandidates(),name=>this.creds.get(name),"chat",Buffer.byteLength(JSON.stringify(input.messages))+(input.maxTokens??1024));
    const errors: string[] = [];

    for (let i = 0; i < candidates.length; i++) {
      signal?.throwIfAborted();
      const ep = candidates[i];
      const id = this.endpointKey(ep);
      const cooldownUntil = this.cooldowns.get(id) || 0;
      if (cooldownUntil > now) {
        errors.push(`${ep.provider}/${ep.model}: cooling down for ${Math.ceil((cooldownUntil - now) / 1000)}s`);
        continue;
      }

      const apiKey = this.creds.get(ep.apiKeyEnv);
      if (!apiKey) {
        errors.push(`${ep.provider}/${ep.model}: missing ${ep.apiKeyEnv}`);
        continue;
      }

      const provider = new OpenAICompatibleProvider(
        {
          budget:budget(this.db.usage,ep,apiKey,"chat"),
          model: ep.model,
          baseURL: ep.baseURL,
          apiKey,
          apiKeyEnv: ep.apiKeyEnv,
          allowEnvFallback: false,
          httpsOnly: true,
          reasoningEffort: ep.reasoningEffort,
          reasoningFormat: ep.reasoningFormat,
          name: `${ep.provider}/${ep.model}`,
          timeoutMs: input.timeoutMs ?? 25000,
        },
        this.logger
      );

      let emittedToken = false;
      let retryNext = false;
      let lastError = "";

      for await (const ev of provider.chat(
        {
          ...input,
          maxTokens: input.maxTokens ?? 1024,
          onUsage: (usage, rateLimit) => {
            this.db.addProviderUsage({
              providerId: ep.provider,
              modelId: ep.model,
              promptTokens: usage.promptTokens,
              completionTokens: usage.completionTokens,
              totalTokens: usage.totalTokens,
              cooldownUntil: rateLimit?.retryAfterMs ? Date.now() + rateLimit.retryAfterMs : undefined,
            });
            input.onUsage?.(usage, rateLimit);
          },
        },
        signal
      )) {
        if (ev.type === "token") {
          emittedToken = true;
          yield ev;
        } else if (ev.type === "tool_call") {
          if (!ev.usage) {
            this.db.addProviderUsage({ providerId: ep.provider, modelId: ep.model });
          }
          yield ev;
          return;
        } else if (ev.type === "done") {
          if (!ev.usage) {
            this.db.addProviderUsage({ providerId: ep.provider, modelId: ep.model });
          }
          yield ev;
          return;
        } else if (ev.type === "error") {
          lastError = ev.error || "Unknown cloud chat error";
          const isRateLimited = /HTTP 429/i.test(lastError);
          if (isRateLimited) {
            const retryMs = ev.rateLimit?.retryAfterMs ?? 60_000;
            this.cooldowns.set(id, Date.now() + retryMs);
            this.db.addProviderUsage({
              providerId: ep.provider,
              modelId: ep.model,
              rateLimitHit: true,
              cooldownUntil: Date.now() + retryMs,
            });
          } else if (/HTTP (401|403|404|400|5\d\d)|timed out/i.test(lastError)) {
            this.cooldowns.set(id, Date.now() + (/HTTP (401|403)/i.test(lastError) ? 120_000 : 20_000));
          }
          if (!emittedToken) {
            retryNext = true;
            errors.push(`${ep.provider}/${ep.model}: ${lastError}`);
          } else {
            yield ev;
            return;
          }
        }
      }

      if (!retryNext && signal?.aborted) return;
      if (!retryNext && !emittedToken && lastError) {
        errors.push(`${ep.provider}/${ep.model}: ${lastError}`);
      }
    }

    const needsConfirm = errors.some((e) => /Verify free model access/i.test(e));
    yield {
      type: "error",
      error: needsConfirm
        ? "Confirm free-tier access first: open Team (or Settings → Keys) and click Confirm free access."
        : errors.length
          ? `No free cloud chat provider could respond (${errors.join("; ")}).`
          : "No free cloud chat provider is configured. Set GROQ_API_KEY or NVIDIA_API_KEY.",
    };
  }
}
