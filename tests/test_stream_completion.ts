import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { JarvisCore } from "../src/core.ts";
import { OpenAICompatibleProvider } from "../src/models/provider.ts";

const dir = await mkdtemp(path.join(tmpdir(), "jarvis-stream-test-"));
const pieces = ["One. ", "Two. ", "Three. ", "Four."];
let ending = "stop";
const server = createServer((_, res) => {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const content of pieces) res.write("data:" + JSON.stringify({ choices: [{ delta: { content } }] }) + "\r\n\r\n");
  if (ending === "disconnect") { res.end(); return; }
  res.write("data:" + JSON.stringify({ choices: [{ delta: {}, finish_reason: ending }] }) + "\r\n\r\n");
  res.end("data: [DONE]");
});
let core: JarvisCore | undefined;
try {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const configPath = path.join(dir, "jarvis.config.json");
  await writeFile(configPath, JSON.stringify({ modelGateway: "deepai-code", dataDir: dir, opencode: { disableGlobalDiscovery: true, spawnIfDown: false },
    databasePath: path.join(dir, "test.db"), artifacts: { storageDir: dir } }));
  core = new JarvisCore(configPath);
  core.fastModel = new OpenAICompatibleProvider({
    baseURL: "http://127.0.0.1:" + (server.address() as AddressInfo).port, model: "fixture", apiKey: "test",
  }, core.logger);
  const session = await core.sessionMgr.createSession({ title: "Test", category: "general", createOpenCodeSession: false });
  for (ending of ["stop", "length", "disconnect"]) {
    const events = await Array.fromAsync(core.processInput("How does it work?", session.id));
    const streamed = events.filter(e => e.type === "token").map(e => e.text).join("");
    assert.equal(streamed, pieces.join(""));
    const done = events.find(e => e.type === "done");
    if (ending === "disconnect") {
      assert.equal(done, undefined);
      assert.match(events.find(e => e.type === "error")?.error || "", /disconnected/);
    } else {
      assert.equal(done?.fullText, streamed);
      assert.equal(done?.lengthLimited, ending === "length");
      assert.equal(core.db.getRecentConversationTurns(session.id, 1)[0]?.content, streamed);
    }
  }
  console.log("Streamed text, saved text, output-limit reporting and disconnect checks passed.");
} finally {
  await core?.shutdown();
  server.closeAllConnections();
  server.close();
  await rm(dir, { recursive: true, force: true });
}
