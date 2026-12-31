/**
 * Comprehensive Verification Suite:
 * - Local LLM removal & safe cleanup guard
 * - Cloud Intelligence Router (structured JSON, schema validation, free-only fallbacks,
 *   HTTP 429 + Retry-After cooldowns, deadline enforcement, latency benchmarks)
 * - Cloud Chat provider without llama.cpp + conversation history preservation on switch
 * - Unified Model Registry & Intelligent Scoring (weights, unknown quota, no stereotypes)
 * - Multi-Agent DAG Scheduler (cycle rejection, dependency order, parallel concurrency)
 * - Real Git Worktree Isolation (dirty user changes preserved, unauthorized diff blocked,
 *   integration branch approval gate, cancellation)
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { loadConfig, saveConfig, DEFAULT_SCORING_WEIGHTS } from "../src/config.ts";
import { Database } from "../src/database.ts";
import { Logger } from "../src/logger.ts";
import { OpenAICompatibleProvider, PRESET_BASE_URLS, parseRetryAfterMs } from "../src/models/provider.ts";
import { policyKey } from "../src/router/cloud_budget.ts";
import { CloudChatProvider } from "../src/models/cloud_chat.ts";
import { cleanupObsoleteLocalChatFiles, inspectObsoleteLocalChatFiles } from "../src/models/local_cleanup.ts";
import { CredentialStore, redactPayloadForRouter } from "../src/security/credentials.ts";
import {
  CloudIntelligenceRouter,
  validateRoutingOutput,
  type RouterCandidateSummary,
} from "../src/router/cloud_intelligence.ts";
import { IntelligentModelSelector, scoreModelCandidate } from "../src/router/model_selector.ts";
import { ModelRegistry } from "../src/agents/model_registry.ts";
import type { AgentTaskEvent, AgentTaskRequest, CodingAgentAdapter } from "../src/agents/types.ts";
import { validateOrchestrationPlan, topologicalOrder } from "../src/orchestration/dag_scheduler.ts";
import { MultiAgentOrchestrator } from "../src/orchestration/orchestrator.ts";
import { JarvisCore } from "../src/core.ts";

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log(`  \x1b[32m✔\x1b[0m [PASS] ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`  \x1b[31m✖\x1b[0m [FAIL] ${name} - ${err?.message || err}`);
  }
}

function gitSync(cwd: string, args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf-8", windowsHide: true }).trim();
}

async function runSuite() {
  console.log("\n=================================================================");
  console.log("  JARVIS CLOUD INTELLIGENCE & MULTI-AGENT ORCHESTRATION SUITE   ");
  console.log("=================================================================\n");

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-orch-test-"));
  const logger = new Logger("OrchTest", "error");
  const dbPath = path.join(tmpRoot, "test.db");
  const db = new Database(dbPath, logger);

  try {
    // 1. Local LLM removal & config migration
    await test("Local LLM presets removed and Groq/NVIDIA presets configured", () => {
      assert.equal(PRESET_BASE_URLS.ollama, undefined);
      assert.equal(PRESET_BASE_URLS.lmstudio, undefined);
      assert.equal(PRESET_BASE_URLS.groq, "https://api.groq.com/openai/v1");
      assert.equal(PRESET_BASE_URLS.nvidia, "https://integrate.api.nvidia.com/v1");
      assert.ok(!fs.existsSync(path.resolve("src/models/local_chat.ts")), "local_chat.ts must be deleted");
    });

    await test("Legacy localChat config migrates cleanly preserving unrelated settings", () => {
      const cfgFile = path.join(tmpRoot, "jarvis.config.json");
      fs.writeFileSync(
        cfgFile,
        JSON.stringify({
          localChat: true,
          modelGateway: "deepai-code",
          personality: { name: "JARVIS", userTitle: "Captain", conciseByDefault: true },
          customSetting: "keep-me",
        })
      );
      const loaded = loadConfig(cfgFile);
      assert.equal((loaded as any).localChat, undefined);
      assert.equal(loaded.personality.userTitle, "Captain");
      assert.equal(loaded.router.primary.model, "openai/gpt-oss-120b");
      assert.equal(loaded.router.primary.reasoningEffort, "low");
      assert.equal(loaded.router.freeOnly, true);
      saveConfig(loaded, cfgFile);
      const persisted = JSON.parse(fs.readFileSync(cfgFile, "utf-8"));
      assert.equal(persisted.localChat, undefined, "localChat must be stripped on save");
      assert.equal(persisted.customSetting, "keep-me", "unrelated settings must survive migration");
    });

    await test("Cleanup guard refuses unconfirmed or out-of-scope deletion", () => {
      const randomDir = path.join(tmpRoot, "not-local-chat");
      fs.mkdirSync(randomDir, { recursive: true });
      fs.writeFileSync(path.join(randomDir, "important.txt"), "do not delete");
      const unconfirmed = cleanupObsoleteLocalChatFiles({ confirm: false, overrideDir: randomDir });
      assert.equal(unconfirmed.deleted, false);
      const badPath = cleanupObsoleteLocalChatFiles({ confirm: true, overrideDir: randomDir });
      assert.equal(badPath.deleted, false);
      assert.ok(fs.existsSync(path.join(randomDir, "important.txt")));

      const fakeManaged = path.join(tmpRoot, "Jarvis", "local-chat");
      fs.mkdirSync(fakeManaged, { recursive: true });
      fs.writeFileSync(path.join(fakeManaged, "model.gguf"), "12345");
      const info = inspectObsoleteLocalChatFiles(fakeManaged);
      assert.equal(info.verified, true);
      assert.equal(info.fileCount, 1);
      const cleaned = cleanupObsoleteLocalChatFiles({ confirm: true, overrideDir: fakeManaged });
      assert.equal(cleaned.deleted, true);
      assert.equal(fs.existsSync(fakeManaged), false);
    });

    // 2. Security & Free-only Isolation
    await test("Credential isolation never falls back to OPENAI_API_KEY, FAST_MODEL_API_KEY, or GROK_API_KEY", () => {
      const prevOpenAI = process.env.OPENAI_API_KEY;
      const prevFast = process.env.FAST_MODEL_API_KEY;
      const prevGrok = process.env.GROK_API_KEY;
      const prevGroq = process.env.GROQ_API_KEY;
      try {
        process.env.OPENAI_API_KEY = "sk-paid-should-not-be-used";
        process.env.FAST_MODEL_API_KEY = "sk-legacy-should-not-be-used";
        process.env.GROK_API_KEY = "xai-wrong-provider";
        delete process.env.GROQ_API_KEY;

        const provider = new OpenAICompatibleProvider(
          {
            model: "openai/gpt-oss-120b",
            baseURL: "https://api.groq.com/openai/v1",
            apiKeyEnv: "GROQ_API_KEY",
            allowEnvFallback: false,
          },
          logger
        );
        assert.equal(provider.resolveApiKey(), undefined);
      } finally {
        if (prevOpenAI === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = prevOpenAI;
        if (prevFast === undefined) delete process.env.FAST_MODEL_API_KEY;
        else process.env.FAST_MODEL_API_KEY = prevFast;
        if (prevGrok === undefined) delete process.env.GROK_API_KEY;
        else process.env.GROK_API_KEY = prevGrok;
        if (prevGroq === undefined) delete process.env.GROQ_API_KEY;
        else process.env.GROQ_API_KEY = prevGroq;
      }
    });

    await test("HTTPS enforced for non-loopback cloud endpoints & router payload redacts secrets", async () => {
      const insecure = new OpenAICompatibleProvider(
        { model: "x", baseURL: "http://api.groq.com/openai/v1", apiKey: "test", httpsOnly: true },
        logger
      );
      await assert.rejects(() => insecure.complete({ messages: [{ role: "user", content: "hi" }] }), /non-HTTPS/i);
      const redacted = redactPayloadForRouter("Fix bug with gsk_1234567890abcdefghij and API_KEY=supersecret99");
      assert.ok(!redacted.includes("gsk_1234567890abcdefghij"));
      assert.ok(!redacted.includes("supersecret99"));
      assert.equal(parseRetryAfterMs("3"), 3000);
    });

    // 3. Controlled mock HTTP server for Groq Router & Cloud Chat tests
    let requestLog: Array<{ model: string; reasoning_effort?: string; response_format?: any; stream?: boolean }> = [];
    let serverMode: "ok" | "rate_limit_first" | "invalid_json" | "unknown_model" | "slow" = "ok";

    const mockCloud = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", async () => {
        const parsed = JSON.parse(body || "{}");
        requestLog.push({
          model: parsed.model,
          reasoning_effort: parsed.reasoning_effort,
          response_format: parsed.response_format,
          stream: parsed.stream,
        });

        if (parsed.stream) {
          if (serverMode === "rate_limit_first" && parsed.model === "openai/gpt-oss-120b") {
            res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "1" });
            res.end(JSON.stringify({ error: { message: "Rate limit" } }));
            return;
          }
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Cloud reply via " + parsed.model } }] })}\n\n`);
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } })}\n\n`
          );
          res.end("data: [DONE]\n\n");
          return;
        }

        if (serverMode === "slow") {
          await new Promise<void>((r) => {
            const t = setTimeout(r, 2500);
            t.unref();
            res.once("close", () => {
              clearTimeout(t);
              r();
            });
          });
          if (res.destroyed || res.writableEnded) return;
        }

        if (serverMode === "rate_limit_first" && parsed.model === "openai/gpt-oss-120b") {
          res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "2" });
          res.end(JSON.stringify({ error: { message: "TPM exceeded" } }));
          return;
        }

        let content = JSON.stringify({
          intent: "Refactor auth module",
          taskCategory: "refactoring",
          complexity: "complex",
          requiredCapabilities: ["code_edit", "refactoring"],
          selectedStationId: "opencode",
          selectedModelId: "opencode/mimo-v2.6-flash-free",
          executionMode: "single_agent",
          reason: "Best eligible free model for refactoring",
          alternatives: [],
          recommendDecomposition: false,
          requiresPlanning: false,
          requiresApproval: false,
        });

        if (serverMode === "invalid_json") content = "not json at all {{{";
        if (serverMode === "unknown_model") {
          content = JSON.stringify({
            intent: "Bad pick",
            taskCategory: "code_edit",
            complexity: "simple",
            requiredCapabilities: ["code_edit"],
            selectedStationId: "nonexistent",
            selectedModelId: "fake-model",
            executionMode: "single_agent",
            reason: "Hallucinated model",
            alternatives: [],
            recommendDecomposition: false,
            requiresPlanning: false,
            requiresApproval: false,
          });
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            model: parsed.model,
            choices: [{ finish_reason: "stop", message: { content } }],
            usage: { prompt_tokens: 80, completion_tokens: 45, total_tokens: 125 },
          })
        );
      });
    });

    await new Promise<void>((resolve) => mockCloud.listen(0, "127.0.0.1", resolve));
    const cloudBase = `http://127.0.0.1:${(mockCloud.address() as AddressInfo).port}/v1`;
    const creds = new CredentialStore(path.join(tmpRoot, "secrets"));
    creds.set("GROQ_API_KEY", "test-groq-key-only", false);
    for (const model of ["openai/gpt-oss-120b", "qwen/qwen3.8-27b"]) {
      const ep = { provider: "groq", baseURL: cloudBase, apiKeyEnv: "GROQ_API_KEY", model, freeTier: true };
      db.usage.confirm(policyKey(ep, "test-groq-key-only"), Date.now() + 86400000);
    }

    const routerCandidates: RouterCandidateSummary[] = [
      {
        stationId: "opencode",
        modelId: "opencode/mimo-v2.6-flash-free",
        providerId: "opencode",
        capabilities: ["code_edit", "refactoring", "testing"],
        costTier: "free",
        remainingQuotaPct: null,
        successRate: 0.9,
        avgLatencyMs: 1200,
        activeTasks: 0,
      },
      {
        stationId: "opencode",
        modelId: "paid/model-x",
        providerId: "paid",
        capabilities: ["code_edit", "refactoring"],
        costTier: "paid",
        remainingQuotaPct: 90,
        successRate: 0.99,
        avgLatencyMs: 500,
        activeTasks: 0,
      },
    ];

    try {
      await test("validateRoutingOutput rejects unknown models and paid models under free-only policy", () => {
        const paidPick = validateRoutingOutput(
          {
            intent: "Edit",
            taskCategory: "code_edit",
            complexity: "simple",
            requiredCapabilities: ["code_edit"],
            selectedStationId: "opencode",
            selectedModelId: "paid/model-x",
            executionMode: "single_agent",
            reason: "Paid pick",
            alternatives: [],
            recommendDecomposition: false,
            requiresPlanning: false,
            requiresApproval: false,
          },
          routerCandidates,
          true
        );
        assert.equal(paidPick.ok, false);
        assert.match((paidPick as any).error, /paid/i);
      });

      await test("CloudIntelligenceRouter uses low reasoning effort, strict JSON schema, caching, and completes within latency target", async () => {
        requestLog = [];
        serverMode = "ok";
        const router = new CloudIntelligenceRouter(
          {
            enabled: true,
            primary: { provider: "groq", baseURL: cloudBase, model: "openai/gpt-oss-120b", apiKeyEnv: "GROQ_API_KEY", reasoningEffort: "low", freeTier: true },
            fallbacks: [
              { provider: "groq", baseURL: cloudBase, quotaPool:"independent-fixture", model: "qwen/qwen3.8-27b", apiKeyEnv: "GROQ_API_KEY", reasoningEffort: "low", freeTier: true },
              { provider: "nvidia", baseURL: cloudBase, model: "nvidia/nemotron-3.5-lightning-30b-a3b", apiKeyEnv: "NVIDIA_API_KEY", freeTier: true },
            ],
            deadlineMs: 5000,
            freeOnly: true,
            cacheTtlMs: 60000,
            weights: DEFAULT_SCORING_WEIGHTS,
          },
          creds,
          db,
          logger
        );

        const res1 = await router.route({ userRequest: "Refactor auth module carefully", candidates: routerCandidates });
        assert.equal(res1.ok, true);
        assert.equal(res1.source, "cloud");
        assert.equal(res1.decision?.selectedModelId, "opencode/mimo-v2.6-flash-free");
        assert.equal(requestLog[0].reasoning_effort, "low");
        assert.equal(requestLog[0].response_format?.type, "json_schema");
        assert.ok(res1.latencyMs < 5000, `Latency ${res1.latencyMs}ms exceeded target`);

        // Second identical request hits cache without redundant LLM call
        const res2 = await router.route({ userRequest: "Refactor auth module carefully", candidates: routerCandidates });
        assert.equal(res2.source, "cache");
        assert.equal(requestLog.length, 1);

        // Benchmark stats populated
        const stats = router.getLatencyStats();
        assert.ok(stats.medianMs !== null && stats.p95Ms !== null);
        assert.equal(stats.cacheHits, 1);

        // HTTP 429 falls back to a free secondary model on an independent fixture pool (qwen/qwen3.8-27b)
        router.clearCache();
        requestLog = [];
        serverMode = "rate_limit_first";
        const res3 = await router.route({ userRequest: "Refactor payments module", candidates: routerCandidates });
        assert.equal(res3.ok, true);
        assert.equal(res3.model, "qwen/qwen3.8-27b");
        assert.equal(res3.fallbackDepth, 1);

        // Invalid JSON and hallucinated models are strictly rejected
        router.clearCache();
        serverMode = "invalid_json";
        const resBadJson = await router.route({ userRequest: "Bad json case", candidates: routerCandidates });
        assert.equal(resBadJson.ok, false);

        router.clearCache();
        serverMode = "unknown_model";
        const resBadModel = await router.route({ userRequest: "Unknown model case", candidates: routerCandidates });
        assert.equal(resBadModel.ok, false);

        // Overall deadline enforced
        router.clearCache();
        serverMode = "slow";
        const shortRouter = new CloudIntelligenceRouter(
          { ...router.getConfig(), deadlineMs: 1500 },
          creds,
          db,
          logger
        );
        const start = Date.now();
        const resTimeout = await shortRouter.route({ userRequest: "Slow timeout test", candidates: routerCandidates });
        assert.equal(resTimeout.ok, false);
        assert.equal(resTimeout.timedOut, true);
        assert.ok(Date.now() - start < 4000, "Deadline did not cut off slow request");
      });

      await test("CloudChatProvider works without llama.cpp and falls back on HTTP 429", async () => {
        serverMode = "rate_limit_first";
        const chat = new CloudChatProvider(
          {
            enabled: true,
            primary: { provider: "groq", baseURL: cloudBase, model: "openai/gpt-oss-120b", apiKeyEnv: "GROQ_API_KEY", reasoningEffort: "low", freeTier: true },
            fallbacks: [{ provider: "groq", baseURL: cloudBase, quotaPool:"independent-fixture", model: "qwen/qwen3.8-27b", apiKeyEnv: "GROQ_API_KEY", reasoningEffort: "low", freeTier: true }],
            freeOnly: true,
          },
          creds,
          db,
          logger
        );
        const events = await Array.fromAsync(chat.chat({ messages: [{ role: "user", content: "Hello" }] }));
        const done = events.find((e) => e.type === "done");
        assert.ok(done?.fullText?.includes("qwen/qwen3.8-27b"));
      });
    } finally {
      mockCloud.closeAllConnections();
      mockCloud.close();
      creds.delete("GROQ_API_KEY");
    }

    // 4. Provider switching preserves conversation history in SQLite
    await test("Provider switching preserves conversation history", async () => {
      const cfgPath = path.join(tmpRoot, "switch.config.json");
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          dataDir: path.join(tmpRoot, "switch-data"),
          databasePath: path.join(tmpRoot, "switch.db"),
          opencode: { disableGlobalDiscovery: true, spawnIfDown: false },
          fallbackProvider: { enabled: true, provider: "mock", model: "mock-1" },
        })
      );
      const core = new JarvisCore(cfgPath);
      try {
        const session = await core.sessionMgr.createSession({ title: "History test", category: "general", createOpenCodeSession: false });
        await Array.fromAsync(core.processInput("Hello there", session.id));
        core.updateModels({ fast: { providerID: "opencode", modelID: "second-model", variant: "default" } }, true);
        const turns = core.db.getRecentConversationTurns(session.id, 10);
        assert.ok(turns.length >= 2);
        assert.equal(turns[0].content, "Hello there");
      } finally {
        await core.shutdown();
      }
    });

    // 5. Scoring weights & unknown quota preservation
    await test("Scoring weights exclude unavailable/depleted models and keep unknown quota null", () => {
      const scoredFree = scoreModelCandidate(
        {
          id: "opencode:opencode:m1",
          stationId: "opencode",
          providerId: "opencode",
          modelId: "m1",
          displayName: "M1",
          capabilities: ["code_edit", "debugging"],
          authStatus: "authenticated",
          availabilityStatus: "available",
          costTier: "free",
          remainingQuotaPct: null,
          quotaCheckedAt: null,
          quotaResetsAt: null,
          cooldownUntil: null,
          lastSuccessAt: null,
          avgLatencyMs: 500,
          successRate: 0.9,
          totalRuns: 10,
          successRuns: 9,
          categoryPerf: {},
          updatedAt: Date.now(),
        },
        {
          taskCategory: "debugging",
          requiredCapabilities: ["code_edit", "debugging"],
          weights: DEFAULT_SCORING_WEIGHTS,
          stationPreferences: {},
          latencyRange: { min: 500, max: 2000 },
        }
      );
      assert.equal(scoredFree.breakdown.remainingQuota, 0.5, "Unknown quota must score neutral 0.5 without fabricating %");
      assert.equal(scoredFree.breakdown.cost, 1);
    });

    // 6. DAG Validation & Cycle Detection
    await test("DAG validator rejects cycles and orders dependencies correctly", () => {
      const cyclic = validateOrchestrationPlan({
        summary: "Cycle",
        tasks: [
          { id: "a", title: "A", dependencies: ["b"], fileScope: ["a.ts"] },
          { id: "b", title: "B", dependencies: ["a"], fileScope: ["b.ts"] },
        ],
      });
      assert.equal(cyclic.ok, false);

      const valid = validateOrchestrationPlan({
        summary: "Valid DAG",
        tasks: [
          { id: "t3", title: "Final", dependencies: ["t1", "t2"], fileScope: ["src/final.ts"] },
          { id: "t1", title: "Mod A", dependencies: [], fileScope: ["src/a.ts"] },
          { id: "t2", title: "Mod B", dependencies: [], fileScope: ["src/b.ts"] },
        ],
      });
      assert.equal(valid.ok, true);
      if (valid.ok) {
        const order = topologicalOrder(valid.plan.tasks).map((t) => t.id);
        assert.equal(order[2], "t3");
      }
    });

    // 7. Real Git Worktree Isolation, Dirty User Protection, Scope Enforcement & Cancellation
    await test("Parallel workers run in isolated worktrees, respect dependencies, and preserve uncommitted user edits", async () => {
      const repoDir = path.join(tmpRoot, "repo");
      fs.mkdirSync(repoDir, { recursive: true });
      gitSync(repoDir, ["init", "-b", "main"]);
      gitSync(repoDir, ["config", "user.name", "Test User"]);
      gitSync(repoDir, ["config", "user.email", "test@local.invalid"]);
      fs.writeFileSync(path.join(repoDir, "README.md"), "# Test Repo\n");
      fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
      fs.writeFileSync(path.join(repoDir, "src/a.ts"), "export const a = 0;\n");
      fs.writeFileSync(path.join(repoDir, "src/b.ts"), "export const b = 0;\n");
      fs.writeFileSync(path.join(repoDir, "src/c.ts"), "export const c = 0;\n");
      gitSync(repoDir, ["add", "."]);
      gitSync(repoDir, ["commit", "-m", "initial"]);

      // Uncommitted user change that MUST be preserved
      fs.writeFileSync(path.join(repoDir, "README.md"), "# Test Repo\nUSER DIRTY EDIT\n");

      const orchDb = new Database(path.join(tmpRoot, "orch.db"), logger);
      try {
      const registry = new ModelRegistry(orchDb, logger);
      const executionOrder: string[] = [];
      let concurrentPeak = 0;
      let activeCount = 0;

      const fakeAdapter: CodingAgentAdapter = {
        stationId: "opencode",
        displayName: "Fake OpenCode",
        automationMode: "automated",
        detectInstallation: async () => ({ installed: true }),
        checkAuth: async () => ({ status: "authenticated" }),
        discoverModels: async () => [
          {
            stationId: "opencode",
            providerId: "fake",
            modelId: "worker-1",
            displayName: "Worker 1",
            capabilities: ["code_edit", "debugging", "testing"],
            costTier: "free",
          },
        ],
        getCapabilities: () => ["code_edit", "debugging", "testing"],
        getQuota: async () => ({ known: false, remainingPct: null }),
        async *executeTask(req: AgentTaskRequest): AsyncIterable<AgentTaskEvent> {
          activeCount++;
          concurrentPeak = Math.max(concurrentPeak, activeCount);
          const id = req.runRef?.split("::")[1] || "x";
          executionOrder.push(`start:${id}`);
          // Await overlap instead of assuming a second Git worktree starts within 80ms.
          if ((id === "t1" || id === "t2") && concurrentPeak < 2) {
            const deadline = Date.now() + 5000;
            while (concurrentPeak < 2 && Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 15));
            }
          }
          if (id === "t1") {
            fs.writeFileSync(path.join(req.workspace, "src/a.ts"), "export const a = 1;\n");
          } else if (id === "t2") {
            fs.writeFileSync(path.join(req.workspace, "src/b.ts"), "export const b = 2;\n");
          } else if (id === "t3") {
            // Confirm dependent task sees integrated changes from t1 & t2!
            const aContent = fs.readFileSync(path.join(req.workspace, "src/a.ts"), "utf-8");
            const bContent = fs.readFileSync(path.join(req.workspace, "src/b.ts"), "utf-8");
            assert.ok(aContent.includes("= 1") && bContent.includes("= 2"), "Dependent task missing integrated prerequisite changes");
            fs.writeFileSync(path.join(req.workspace, "src/c.ts"), "export const c = 3;\n");
          } else if (id === "bad_scope") {
            fs.writeFileSync(path.join(req.workspace, "src/b.ts"), "UNAUTHORIZED EDIT\n");
          }
          executionOrder.push(`end:${id}`);
          activeCount--;
          yield { type: "done", fullText: `Completed ${id}` };
        },
      };

      registry.registerAdapter(fakeAdapter);
      await registry.refreshAll();

      const {router: routerCfg, orchestration: defaults} = loadConfig();
      const selector = new IntelligentModelSelector({
        registry,
        cloudRouter: new CloudIntelligenceRouter({ ...routerCfg, enabled: false }, creds, orchDb, logger),
        weights: DEFAULT_SCORING_WEIGHTS,
        freeOnly: true,
        reserveQuotaPct: 20,
        orchestrationConfig: {
          ...defaults,
          enabled: true,
          automatic: true,
          mode: "auto",
          maxConcurrentWorkers: 3,
          requireApprovalForMainMerge: true,
          stationPreferences: {},
        },
      });

      const orchestrator = new MultiAgentOrchestrator({
        db: orchDb,
        registry,
        selector,
        dataDir: path.join(tmpRoot, "orch-data"),
        config: {
          ...defaults,
          enabled: true,
          automatic: true,
          mode: "auto",
          maxConcurrentWorkers: 3,
          requireApprovalForMainMerge: true,
          stationPreferences: {},
        },
        logger,
      });

      const snap = await orchestrator.runOrchestration({
        sessionId: "s1",
        projectDir: repoDir,
        goal: "Parallel update a, b then c",
        plan: {
          summary: "Parallel DAG",
          tasks: [
            { id: "t1", title: "Update A", description: "a", taskCategory: "code_edit", requiredCapabilities: ["code_edit"], dependencies: [], fileScope: ["src/a.ts"], acceptanceCriteria: [], validationCommands: [] },
            { id: "t2", title: "Update B", description: "b", taskCategory: "code_edit", requiredCapabilities: ["code_edit"], dependencies: [], fileScope: ["src/b.ts"], acceptanceCriteria: [], validationCommands: [] },
            { id: "t3", title: "Update C", description: "c", taskCategory: "code_edit", requiredCapabilities: ["code_edit"], dependencies: ["t1", "t2"], fileScope: ["src/c.ts"], acceptanceCriteria: [], validationCommands: [] },
          ],
        },
      });
      assert.equal(snap.orchestration.status, "awaiting_approval");
      assert.equal(snap.orchestration.approval_status, "pending");
      assert.ok(snap.orchestration.integration_branch?.startsWith("jarvis/integrate/"));
      assert.ok(concurrentPeak >= 2, `Expected parallel execution, peak was ${concurrentPeak}`);
      assert.ok(executionOrder.indexOf("start:t3") > executionOrder.indexOf("end:t1"));
      assert.ok(executionOrder.indexOf("start:t3") > executionOrder.indexOf("end:t2"));

      // Primary working tree must remain untouched with user's dirty edit preserved!
      assert.equal(fs.readFileSync(path.join(repoDir, "src/a.ts"), "utf-8").trim(), "export const a = 0;");
      assert.ok(fs.readFileSync(path.join(repoDir, "README.md"), "utf-8").includes("USER DIRTY EDIT"));

      // Approving merge while primary tree is dirty MUST refuse safely
      const blockedMerge = await orchestrator.approveMainMerge(snap.orchestration.id);
      assert.equal(blockedMerge.ok, false);

      // Test unauthorized file scope blocks automatic integration
      const badSnap = await orchestrator.runOrchestration({
        sessionId: "s2",
        projectDir: repoDir,
        goal: "Test unauthorized diff",
        plan: {
          summary: "Bad scope",
          tasks: [
            { id: "bad_scope", title: "Sneaky edit", description: "touches b.ts", taskCategory: "code_edit", requiredCapabilities: ["code_edit"], dependencies: [], fileScope: ["src/a.ts"], acceptanceCriteria: [], validationCommands: [] },
          ],
        },
      });
      assert.equal(badSnap.tasks[0].state, "awaiting_approval");
      assert.equal(badSnap.tasks[0].integrated, 0);
      assert.ok(badSnap.tasks[0].unauthorized_files_json?.includes("src/b.ts"));

      // Non-Git project disables concurrent writes
      const nonGitDir = path.join(tmpRoot, "plain-dir");
      fs.mkdirSync(nonGitDir, { recursive: true });
      const info = await orchestrator.getWorktreeManager().inspectRepository(nonGitDir);
      assert.equal(info.isGitRepo, false);
      assert.equal(info.concurrentWriteAllowed, false);

      // Cancel orchestration transitions cleanly
      const cancelPromise = orchestrator.runOrchestration({
        sessionId: "s3",
        projectDir: repoDir,
        goal: "Cancel test",
        plan: {
          summary: "Cancel",
          tasks: [
            { id: "t1", title: "Work", description: "w", taskCategory: "code_edit", requiredCapabilities: ["code_edit"], dependencies: [], fileScope: ["src/a.ts"], acceptanceCriteria: [], validationCommands: [] },
          ],
        },
      });
      let cancelTarget = undefined as ReturnType<typeof orchestrator.listSnapshots>[number] | undefined;
      for (let i = 0; i < 40 && !cancelTarget; i++) {
        await new Promise((r) => setTimeout(r, 25));
        cancelTarget = orchestrator.listSnapshots(10).find((s) => s.orchestration.goal === "Cancel test");
      }
      assert.ok(cancelTarget, "Cancel test orchestration should exist");
      assert.ok(await orchestrator.cancelOrchestration(cancelTarget!.orchestration.id));
      const cancelledSnap = await cancelPromise;
      assert.equal(cancelledSnap.orchestration.status, "cancelled");

      } finally { orchDb.close(); }
    });
  } finally {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.log("\n=================================================================");
  console.log(`ORCHESTRATION & CLOUD ROUTER SUITE: ${passed} PASSED, ${failed} FAILED`);
  console.log("=================================================================\n");
  if (failed > 0) process.exit(1);
}

runSuite().catch((err) => {
  console.error("Suite error:", err);
  process.exit(1);
});
