// Runs INSIDE LPAC. The service treats this entire process as untrusted.
// Native realpath resolves a granted file without enumerating ancestors of C:\.
const fs = require("node:fs"),
  path = require("node:path"),
  url = require("node:url");
fs.realpathSync = fs.realpathSync.native;
fs.realpathSync.native = fs.realpathSync;
fs.realpath = fs.realpath.native;
fs.realpath.native = fs.realpath;
require("node:module").syncBuiltinESMExports();
const base = path.dirname(__dirname);
const job = JSON.parse(fs.readFileSync(path.join(base, "job.json"), "utf8"));
process.chdir(path.join(base, "scratch", "project"));
const send = (value) => fs.writeSync(1, "\nJARVIS " + JSON.stringify(value) + "\n");
let calls = 0;
async function transport(endpoint, options) {
  if (String(endpoint) !== "https://api.groq.com/openai/v1/chat/completions" || ++calls > 2)
    throw Error("Denied");
  const body = JSON.parse(options.body);
  if (body.model !== job.model || body.tools?.length !== 1 || body.tools[0].function.name !== "edit")
    throw Error("Unexpected CLI policy");
  let delta = { role: "assistant", content: "Edits processed." };
  if (calls === 1) {
    send({ type: "request", model: body.model });
    const inbox = path.join(base, "response.json");
    while (!fs.existsSync(inbox)) await new Promise((r) => setTimeout(r, 50));
    const edits = JSON.parse(fs.readFileSync(inbox, "utf8"));
    delta = {
      role: "assistant",
      tool_calls: edits.map((edit, index) => ({
        index,
        id: "call_" + index,
        type: "function",
        function: { name: "edit", arguments: JSON.stringify(edit) },
      })),
    };
  } else {
    const results = body.messages.filter((m) => m.role === "tool");
    if (
      !results.length ||
      results.some((m) => typeof m.content !== "string" || !m.content.startsWith("Successfully replaced"))
    )
      throw Error("Edit failed");
    send({ type: "edited", count: results.length });
  }
  const event = {
    id: "jarvis",
    model: job.model,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
  };
  return new Response("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  });
}
// Pi installs its own fetch. Keep the broker transport for this process only.
// Windows independently denies sockets, even if this hook is removed.
Object.defineProperty(globalThis, "fetch", { get: () => transport, set: () => {} });
process.env.PI_SKIP_VERSION_CHECK = "1";
process.env.PI_OFFLINE = "1";
process.env.PI_CODING_AGENT_DIR = path.join(base, "scratch", "pi");
process.argv = [
  process.execPath,
  path.join(__dirname, "pi/dist/bundle/cli.js"),
  "--no-session",
  "--no-extensions",
  "--no-skills",
  "--no-prompt-templates",
  "--no-themes",
  "--tools",
  "edit",
  "--provider",
  "groq",
  "--api-key",
  "local-broker",
  "--model",
  job.model,
  "-p",
  "Apply the scoped edits from the local broker.",
];
import(url.pathToFileURL(process.argv[1]).href).catch(() => process.exit(1));
