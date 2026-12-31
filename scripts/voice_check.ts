import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { transcribe, normalizeCommand } from "../src/voice/local_stt.ts";
import { spawn } from "node:child_process";
import { join } from "node:path";

const secret = randomBytes(20).toString("hex");
const samples = ["bm_george-0.95", "bm_george-1.0", "bm_lewis-0.95", "bm_lewis-1.0"];
const html = readFileSync(new URL("./voice_check.html", import.meta.url));
let origin = "";
const server = createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; media-src 'self'; frame-ancestors 'none'",
  );
  if (
    "http://" + req.headers.host !== origin ||
    (req.headers.origin && req.headers.origin !== origin) ||
    !req.url?.startsWith("/" + secret + "/")
  )
    return res.writeHead(403).end();
  const name = req.url.split("/").at(-1)!;
  if (!name && req.method === "GET")
    return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
  if (samples.includes(name) && req.method === "GET")
    return res
      .writeHead(200, { "Content-Type": "audio/wav" })
      .end(readFileSync(new URL("../docs/phase8/" + name + ".wav", import.meta.url)));
  if (req.method !== "POST" || req.headers.origin !== origin) return res.writeHead(403).end();
  if (name === "finish") {
    const choice = String(req.headers["x-preference"]);
    if (!samples.includes(choice) && choice !== "undecided") return res.writeHead(400).end();
    console.log("Selected sample", choice);
    res.end("done");
    server.close();
    clearTimeout(timeout);
    return;
  }
  if (name !== "check" || req.headers["content-type"] !== "audio/pcm") return res.writeHead(404).end();
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  try {
    const parts: Buffer[] = [];
    let len = 0;
    for await (const chunk of req) {
      if ((len += chunk.length) > 320000) return res.writeHead(413).end();
      parts.push(chunk);
    }
    const result = await transcribe(Buffer.concat(parts), controller.signal);
    console.log("Test phrase", normalizeCommand(result.text) === "open missions" ? "matched" : "not matched");
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
  } catch {
    res.writeHead(503).end();
  }
});
const timeout = setTimeout(() => {
  server.close();
  server.closeAllConnections();
}, 20 * 60000);
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (!address || typeof address === "string") throw Error();
  origin = "http://127.0.0.1:" + address.port;
  const edge = join(process.env["ProgramFiles(x86)"]!, "Microsoft/Edge/Application/msedge.exe");
  const child = spawn(
    edge,
    ["--app=" + origin + "/" + secret + "/", "--window-size=790,815", "--no-first-run"],
    { stdio: "ignore", detached: true },
  );
  child.unref();
  console.log("Voice test opened. Waiting for manual input.");
});
