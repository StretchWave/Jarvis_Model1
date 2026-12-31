// Runs inside the Windows regression job. No workers, credentials or network.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { UsageLedger, type Route, type Allowance } from "../src/router/usage.ts";
import { duration, rateWindows } from "../src/router/cloud_budget.ts";

const db = new DatabaseSync("fixture.db");
const second = new DatabaseSync("fixture.db");
let now = Date.now();
const a = new UsageLedger(db, () => now);
const b = new UsageLedger(second, () => now);
const route: Route = {
  provider: "fixture",
  account: "fixture",
  cli: "one",
  model: "zero",
  pool: "shared",
  capabilities: ["edit", "review"],
  context: 16000,
  price: "zero",
  source: "synthetic",
  checked: now,
  expires: now + 86400000,
  authenticated: true,
  confined: true,
};
const other: Route = { ...route, cli: "two", model: "limited", price: "metered-free" };
const demand = { role: "edit", tokens: 100, capabilities: ["edit"] };
function allowance(name: string, left: number, unit: Allowance["unit"] = "requests"): Allowance {
  return {
    name,
    left,
    unit,
    limit: unit === "tokens" ? 1000 : 100,
    observed: now,
    reset: now + 60000,
    freshUntil: now + 30000,
    source: "synthetic",
  };
}
try {
  for (const price of ["unknown", "paid", "subscription"] as const)
    assert.throws(() => a.reserve([{ ...route, price }], demand));
  assert.throws(() => a.reserve([other], demand), /unknown/);
  const first = a.reserve([other, route], demand);
  assert.equal(first.route.model, "zero");
  a.finish(first.id, { status: "success" });
  a.observe(route, [allowance("weekly", 80), allowance("hour", 22), allowance("tokens", 400, "tokens")]);
  const edit = a.reserve([route], { ...demand, missionId: "A", reviewTokens: 100 });
  assert.throws(() => b.reserve([other], demand), /reserve/);
  const review = b.reserve([other], { ...demand, missionId: "A", role: "review" });
  b.finish(review.id, { status: "success", tokens: 60 });
  a.finish(edit.id, { status: "success", tokens: 90 });
  assert.equal(a.report()[0].windows.find((w) => w.name === "tokens")!.left, 250);
  now += 31000;
  assert.throws(() => b.reserve([route], demand), /Refresh/);
  console.log("PASS confirmed free selection, shared quota, review reserve and token reconciliation");
  a.observe(route, [allowance("weekly", 70), allowance("hour", 90), allowance("tokens", 900, "tokens")]);
  const limited = a.reserve([other], demand);
  a.finish(limited.id, { status: "limited", retryMs: 3600000 });
  const job = b.reserve([route, { ...route, pool: "independent" }], demand);
  assert.equal(job.route.pool, "independent");
  assert.match(job.excluded[0].reason, /cooling/);
  a.recover();
  assert.equal(a.report().find((x) => x.pool === "independent")?.last?.status, "uncertain");
  assert.equal(duration("1h2m3.5s", now), 3723500);
  const headers = new Headers({
    "x-ratelimit-limit-tokens": "5000",
    "x-ratelimit-remaining-tokens": "1300",
    "x-ratelimit-reset-tokens": "2m3s",
  });
  assert.equal(rateWindows(headers, now)[0].reset, now + 123000);
  assert.deepEqual(rateWindows(new Headers({ "x-ratelimit-limit-tokens": "2000" }), now), []);
  console.log("PASS shared cooldown, fallback, uncertain requests and rate limit windows");
} finally {
  second.close();
  db.close();
}
