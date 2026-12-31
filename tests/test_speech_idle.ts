import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { Logger } from "../src/logger.ts";
import { KokoroWorkerManager } from "../src/voice/kokoro_worker_manager.ts";

const manager = new KokoroWorkerManager(new Logger("local-audio", "error"), undefined, 300);
const current = () => (manager as any).workerProcess;
try {
  const jobs = await Promise.allSettled(
    ["The first test passed.", "Two more to go.", "We’re done.", "Overflow"].map(text => manager.synthesize(text)),
  );
  assert.equal(jobs.filter(r => r.status === "fulfilled").length, 3);
  const denied = jobs.find(r => r.status === "rejected");
  assert.match(denied!.reason.message, /queue is full/);
  for (const r of jobs) if (r.status === "fulfilled") assert.equal(r.value.audioBuffer.toString("ascii", 0, 4), "RIFF");
  assert(current());
  for (let i = 0; i < 50 && current(); i++) await sleep(100);
  assert.equal(current(), null);
  const next = await manager.synthesize("Ready again.");
  assert(next.audioBuffer.length > 4000);
  console.log("PASS real local speech, bounded queue, idle release and automatic restart");
} finally {
  await manager.shutdown();
}
assert.equal(current(), null);
