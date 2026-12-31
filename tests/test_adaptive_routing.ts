import assert from "node:assert/strict";
import { availableCodex } from "../src/models/deepai_code.ts";
import { Router } from "../src/router.ts";
import { reviewAllowance } from "../src/models/antigravity.ts";
import { classifyConcisionLevel } from "../src/personality/response_policy.ts";

const router = new Router();
for (const [prompt, route] of [
  ["Google latest JavaScript frameworks", "SEARCH"],
  ["update the dependencies to the latest version", "AGENT"],
  ["code review this function", "AGENT"],
  ["tell me a joke", "FAST"],
  ["calculate 12 * 6", "DIRECT"],
]) assert.equal(router.route(prompt).route, route, prompt);

for (const [prompt, topic] of [
  ["Can you search in Google for NASA Artemis II?", "NASA Artemis II"],
  ["Hey Jarvis, please look up Artemis II on Google", "Artemis II"],
  ["use Google to find Artemis II", "Artemis II"],
  ["do a Google search for Artemis II", "Artemis II"],
  ["searching in Google", ""],
  ["could you search it on Google?", "it"],
]) {
  const decision = router.route(prompt);
  assert.equal(decision.route, "SEARCH", prompt);
  assert.equal(decision.google, true, prompt);
  assert.equal(decision.searchQuery, topic, prompt);
}
assert.equal(router.route("What is Google Search?").route, "FAST");
assert.equal(router.route("search this repo for the parser").route, "AGENT");
assert.equal(router.route("Ask Antigravity to review the latest changes").codingStation, "antigravity");
assert.equal(router.route("Ask Codex to fix the parser bug").codingStation, "codex");
assert.equal(router.route("Ask OpenCode to update the build script").codingStation, "opencode");
assert.equal(router.route("Orchestrate upgrading auth, tests, and docs").orchestrate, true);
assert.equal(router.route("Open Google and search for NASA Artemis II").directAction?.payload.url, "https://www.google.com/search?q=NASA%20Artemis%20II");

const now = Date.now();
assert.equal(router.route("Review this function for edge cases").reviewOnly, true);
assert.equal(router.route("Plan how to migrate my repository").reviewOnly, true);
assert.ok(!router.route("Review and fix the tests in this module").reviewOnly);
assert.ok(!router.route("Refactor this module. Review the changes.").reviewOnly);
assert.equal(router.route("What is a code review?").route, "FAST");
assert.equal(classifyConcisionLevel("I just got home and I was wondering what the difference between a lake and a pond is?", { route: "FAST" }), "MINIMAL");
assert.equal(classifyConcisionLevel("Tell me more", { route: "FAST" }), "DETAILED");
assert.equal(classifyConcisionLevel("Briefly explain how clocks work", { route: "FAST" }), "MINIMAL");
const reset = new Date(now + 60000).toISOString();
const usage = "Gemini Models\tWeekly Limit Remaining\t74%\t" + reset + "\nGemini Models\tFive Hour Limit Remaining\t18%\t" + reset;
assert.equal(reviewAllowance(usage, now)?.remaining, 18);
assert.equal(reviewAllowance(usage, now + 60001), undefined);
assert.equal(reviewAllowance("unavailable", now), undefined);
const provider = {
  instanceId: "codex", enabled: true, status: "ready", auth: { status: "authenticated" },
  models: [{ slug: "default", name: "default", isDefault: true }],
  usageLimits: { checkedAt: new Date(now).toISOString(), windows: [{ usedPercent: 10 }, { usedPercent: 65 }] },
};
assert.equal(availableCodex([provider], now)?.percent, 35);
for (const usedPercent of [80, 100, -1, NaN]) {
  assert.equal(availableCodex([{ ...provider, usageLimits: { ...provider.usageLimits, windows: [{ usedPercent }] } }], now), undefined);
}
assert.equal(availableCodex([provider], now + 3600001), undefined);
assert.equal(availableCodex([{ ...provider, enabled: false }], now), undefined);
assert.equal(availableCodex([{ ...provider, usageLimits: undefined }], now), undefined);
console.log("Adaptive routing checks passed.");
