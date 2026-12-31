import { transcribe, windowsSpeech, normalizeCommand } from "../src/voice/local_stt.ts";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
const dir = path.join(homedir(), ".jarvis/models/tts/kokoro");
const commands = [
  "open missions",
  "open inbox",
  "show usage",
  "morning report",
  "open projects",
  "show settings",
  "pause all",
  "stop all",
  "new mission",
  "mute microphone",
];
const input =
  commands
    .map((text, i) =>
      JSON.stringify({ text, voice: i % 2 ? "bm_lewis" : "bm_george", speed: 1, id: String(i) }),
    )
    .join("\n") + "\n";
const rows = execFileSync(path.join(dir, "venv/Scripts/python.exe"), ["scripts/kokoro_worker.py", dir], {
  windowsHide: true,
  input,
  encoding: "utf8",
  maxBuffer: 8000000,
  timeout: 150000,
  env: Object.fromEntries(
    ["SystemRoot", "TEMP", "TMP", "PATH", "USERPROFILE", "LOCALAPPDATA"].map((k) => [k, process.env[k]]),
  ),
})
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
assert.equal(rows.shift().type, "ready");
assert.equal(rows.length, commands.length);
let matched = 0,
  clear = 0,
  local = 0;
for (const [i, r] of rows.entries()) {
  assert(r.success);
  const pcm = execFileSync(
    "ffmpeg",
    ["-loglevel", "error", "-i", "pipe:0", "-f", "s16le", "-ar", "16000", "pipe:1"],
    { windowsHide: true, input: Buffer.from(r.audioBase64, "base64") },
  );
  const start = Date.now();
  const signal = new AbortController().signal;
  const result = await windowsSpeech(pcm, signal);
  const second = await transcribe(pcm, signal);
  const identified = normalizeCommand(second.text) === commands[i];
  if (identified) local++;
  console.log(second.provider, second.text, identified ? "match" : "confirm");
  const ok = result.text.toLowerCase() === commands[i];
  if (ok && result.confidence >= 0.5) clear++;
  if (ok) matched++;
  console.log(commands[i], ok ? "PASS" : "REVIEW", result.text, result.confidence, Date.now() - start);
}
console.log(matched, "of", commands.length, "matched,", clear, "above the automatic navigation threshold");
assert.equal(matched, commands.length);
console.log(local, "of", commands.length, "matched with the configured local recognizer.");
assert.equal(local, commands.length);
