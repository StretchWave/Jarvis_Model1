import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { UsageLedger, type Route, type Allowance } from "../src/router/usage.ts";
import { budget, confirmModel, duration, rateWindows, ordered } from "../src/router/cloud_budget.ts";
import { getModelCostTier } from "../src/opencode_client.ts";
import { reviewAllowance } from "../src/models/antigravity.ts";
import { CloudChatProvider } from "../src/models/cloud_chat.ts";
import { parseRetryAfterMs } from "../src/models/provider.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-usage-"));
const file = path.join(dir, "usage.db");
const db = new DatabaseSync(file),
  second = new DatabaseSync(file);
let now = Date.now();
const a = new UsageLedger(db, () => now),
  b = new UsageLedger(second, () => now);
const free: Route = {
  provider: "provider",
  account: "account",
  cli: "one",
  model: "zero",
  pool: "shared",
  capabilities: ["edit", "review"],
  context: 16000,
  price: "zero",
  source: "fixture",
  checked: now,
  expires: now + 86400000,
  authenticated: true,
  confined: true,
};
const metered: Route = { ...free, cli: "two", model: "free-tier", price: "metered-free" };
const subscription: Route = { ...free, model: "included", price: "subscription" };
const demand = { role: "edit", tokens: 100, capabilities: ["edit"] };
const window = (
  name: string,
  left: number,
  unit: "tokens" | "requests" = "requests",
  limit = 100,
): Allowance => ({
  name,
  left,
  unit,
  limit,
  observed: now,
  reset: now + 60000,
  freshUntil: now + 30000,
  source: "synthetic",
});
async function raceForLastRequest() {
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const route = { ...free, pool: "race" };
  a.observe(route, [window("daily", 21)]);
  const workers = ["one", "two"].map(
    (cli) =>
      new Worker(new URL("./usage_worker.ts", import.meta.url), {
        workerData: { file, route: { ...route, cli }, demand, gate, now },
      }),
  );
  try {
    await Promise.all(workers.map((worker) => once(worker, "message")));
    const results = workers.map((worker) => once(worker, "message"));
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    const replies = (await Promise.all(results)).map(([reply]) => reply);
    assert.equal(replies.filter((r) => r.denied).length, 1);
    a.finish(replies.find((r) => r.id).id, { status: "success" });
    assert.throws(() => a.reserve([route], demand), /reserve/);
    console.log("PASS simultaneous workers across CLIs, one request above reserve");
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
}
const originalFetch = globalThis.fetch;
try {
  for (const tier of ["subscription", "unknown", "paid"] as const)
    assert.throws(() => a.reserve([{ ...free, price: tier }], demand));
  for (const patch of [
    { expires: now },
    { checked: now + 1 },
    { source: "" },
    { authenticated: false },
    { confined: false },
    { capabilities: ["chat"] },
    { context: 10 },
  ])
    assert.throws(() => a.reserve([{ ...free, ...patch }], demand));
  assert.equal(getModelCostTier({ cost: { input: 0 }, free: true }).tier, "UNKNOWN");
  assert.equal(getModelCostTier({ cost: { input: 0, output: 0 } }).tier, "FREE");
  assert.equal(getModelCostTier({ tags: ["free"] }).tier, "UNKNOWN");
  assert.throws(
    () => a.reserve([subscription], { ...demand, hard: true, allowSubscription: true }),
    /unknown/,
  );
  assert.throws(() => a.reserve([metered], demand), /unknown/);
  const first = a.reserve([subscription, free], demand);
  assert.equal(first.route.model, "zero");
  assert.throws(() => b.reserve([free], demand), /reserved/);
  a.finish(first.id, { status: "success" });
  assert.equal(a.report()[0].last?.actual, null);
  assert.throws(() => a.finish(first.id, { status: "success" }));
  console.log("PASS same CLI, price evidence, capability, authentication and unknown allowance");
  a.observe(free, [window("weekly", 80), window("five-hour", 22), window("tokens", 400, "tokens", 1000)]);
  const job = a.reserve([free], { ...demand, missionId: "A", reviewTokens: 100 });
  assert.throws(() => b.reserve([metered], { ...demand, missionId: "A", reviewTokens: 100 }), /reserve/);
  assert.throws(() => b.reserve([free], demand), /reserve/);
  const review = b.reserve([metered], { ...demand, missionId: "A", role: "review" });
  assert.throws(
    () => a.reserve([subscription], { ...demand, hard: true, allowSubscription: true }),
    /reserve/,
  );
  b.finish(review.id, { status: "success", tokens: 60 });
  a.finish(job.id, { status: "success", tokens: 90 });
  assert.equal(a.report()[0].windows.find((w) => w.name === "tokens")!.left, 250);
  assert.throws(() => b.reserve([free], demand), /reserve/);
  now += 31000;
  assert.throws(() => b.reserve([free], demand), /Refresh/);
  now += 31000;
  assert.throws(() => a.reserve([free], demand), /Refresh/);
  a.observe(metered, [
    window("five-hour", 90),
    window("tokens", 900, "tokens", 1000),
    window("weekly", 75),
  ]);
  const hard = b.reserve([subscription], { ...demand, hard: true, allowSubscription: true });
  b.finish(hard.id, { status: "limited", retryMs: 3600000 });
  const separate = { ...free, pool: "independent" };
  const fallback = a.reserve([metered, separate], demand);
  assert.equal(fallback.route.pool, "independent");
  assert.match(fallback.excluded[0].reason, /cooling/);
  b.recover();
  assert.equal(a.report().find((x) => x.pool === "independent")?.last?.status, "uncertain");
  assert.throws(() => a.reserve([free], demand), /cooling/);
  now += 3600001;
  assert.throws(() => a.reserve([free], demand), /Refresh/);
  console.log(
    "PASS two SQLite connections, shared CLI pools, review headroom, token reconciliation, reset, cooldown and crash recovery",
  );
  assert.equal(duration("1h2m3.5s", now), 3723500);
  assert.equal(parseRetryAfterMs("3600"), 3600000);
  const reset = new Date(now + 3600000).toISOString();
  const report = reviewAllowance(
    "Gemini Models\tweekly\t52%\t" + reset + "\nGemini Models\tshort\t14%\t" + reset,
    now,
  )!;
  assert.equal(report.remaining, 14);
  assert.equal(report.expires, now + 120000);
  assert.equal(report.reset, now + 3600000);
  const hardPool = { ...free, pool: "hard" };
  const weak = { ...hardPool, model: "weak" };
  for (const route of [weak, hardPool]) {
    const attempt = a.reserve([route], { ...demand, hard: true });
    a.finish(attempt.id, { status: "success" });
    a.recordValidation(attempt.id, route !== weak);
    assert.throws(() => a.recordValidation(attempt.id, true));
  }
  assert.equal(a.rank([weak, hardPool], { ...demand, hard: true })[0].route.model, hardPool.model);
  const multi = { ...free, pool: "multi" };
  a.observe(multi, [window("daily", 24)]);
  for (const missionId of ["first", "second"]) {
    const plan = a.reserve([multi], { ...demand, missionId, reviewTokens: 200 });
    a.finish(plan.id, { status: "success" });
  }
  assert.equal(a.report().find((r) => r.pool === "multi")?.reviewTokens, 400);
  assert.throws(() => b.reserve([multi], { ...demand, role: "review", missionId: "unrelated" }), /reserve/);
  for (const missionId of ["first", "second"]) {
    const review = b.reserve([multi], { ...demand, role: "review", missionId });
    b.finish(review.id, { status: "success" });
  }
  assert.equal(a.report().find((r) => r.pool === "multi")?.reviewTokens, 0);
  console.log("PASS mission-specific review capacity and verified edit ranking");
  const limited = { ...free, pool: "threshold" };
  a.observe(limited, [window("hour", 30)]);
  a.setReserve(35);
  assert.throws(() => a.reserve([limited], demand), /reserve/);
  a.setReserve(5);
  assert.equal(a.floorPercent, 20);
  const headers = new Headers({
    "x-ratelimit-limit-tokens": "5000",
    "x-ratelimit-remaining-tokens": "1300",
    "x-ratelimit-reset-tokens": "2m3s",
  });
  assert.equal(rateWindows(headers, now)[0].reset, now + 123000);
  assert.deepEqual(rateWindows(new Headers({ "x-ratelimit-limit-tokens": "2000" }), now), []);
  console.log("PASS provider reset vs refresh TTL, multiple windows and long retry hints");
  await raceForLastRequest();
  const ledger = new UsageLedger(db);
  const ep = {
    provider: "synthetic",
    model: "fast",
    baseURL: "https://example.invalid/v1",
    apiKeyEnv: "DUMMY_KEY",
    freeTier: true,
  };
  assert.throws(
    () => budget(ledger, { ...ep, baseURL: "http://127.0.0.1:1234/v1" }, "synthetic", "chat")(100),
    /Verify/,
  );
  assert.equal(duration("9".repeat(400), now), undefined);
  const other = { ...ep, model: "other" },
    independent = { ...ep, model: "independent", quotaPool: "separate" };
  const key = "synthetic";
  assert.throws(() => budget(ledger, ep, key, "chat")(100), /Verify/);
  for (const candidate of [ep, other, independent]) confirmModel(ledger, candidate, key, true);
  assert.throws(() => budget(ledger, ep, "rotated", "chat")(100), /Verify/);
  const scoped = { ...ep, model: "supervisor", quotaPool: "mission-fixture" };
  confirmModel(ledger, scoped, key, true);
  const initial = budget(ledger, scoped, key, "coordinate")(100);
  initial.headers(
    new Response(null, {
      headers: {
        "x-ratelimit-limit-requests": "100",
        "x-ratelimit-remaining-requests": "23",
        "x-ratelimit-limit-tokens": "10000",
        "x-ratelimit-remaining-tokens": "4248",
      },
    }),
  );
  initial.end(true, 100);
  for (const role of ["plan", "repair"])
    budget(ledger, scoped, key, role, false, "mission")(100).end(true, 100);
  for (const role of ["coordinate", "summary", "edit", "repair", "review"])
    assert.throws(() => budget(ledger, scoped, key, role, false, "another")(1), /reserve/);
  budget(ledger, scoped, key, "review", false, "mission")(2048).end(true, 2048);
  assert.throws(() => budget(ledger, scoped, key, "summary")(1), /reserve/);
  console.log("PASS coordinator, summary, edit, plan, repair and matching review budgets");
  const pi = budget(ledger, ep, key, "edit", true)(100);
  pi.headers(new Response(null, { status: 429, headers: { "retry-after": "7200" } }));
  pi.end(false);
  assert.throws(() => budget(ledger, other, key, "review")(50), /cooling/);
  assert.equal(ordered(ledger, [ep, independent], () => key, "chat", 20)[0].model, "independent");
  const sent: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const { model } = JSON.parse(String(init?.body));
    sent.push(model);
    const frame = {
      model,
      choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
      usage: { total_tokens: 7 },
    };
    return new Response("data: " + JSON.stringify(frame) + "\n\ndata: [DONE]\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    });
  };
  const chat = new CloudChatProvider(
    { primary: ep, fallbacks: [other, independent], enabled: true, freeOnly: true },
    { get: () => key } as any,
    { usage: ledger, addProviderUsage: () => {} } as any,
    {
      forComponent() {
        return this;
      },
      debug() {},
      info() {},
      warn() {},
    } as any,
  );
  const events = await Array.fromAsync(chat.chat({ messages: [{ role: "user", content: "hello" }] }));
  assert.equal(events.at(-1)?.type, "done", JSON.stringify(events));
  assert.deepEqual(sent, ["independent"]);
  assert.equal(ledger.report().find((r) => r.model === "independent")?.last?.actual, 7);
  confirmModel(ledger, independent, key, false);
  await Array.fromAsync(chat.chat({ messages: [{ role: "user", content: "hello" }] }));
  assert.equal(sent.length, 1);
  console.log(
    "PASS owner consent, credential rotation, Pi to chat cooldown, isolated fallback and revoked access",
  );
} finally {
  globalThis.fetch = originalFetch;
  second.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
