import { DatabaseSync } from "node:sqlite";
import { UsageLedger } from "../src/router/usage.ts";
// Opt-in only. Keep this outside run_all.ts and all offline suites.
import os from "node:os";
import { loadConfig } from "../src/config.ts";
import { CredentialStore, loadDotEnvIfPresent } from "../src/security/credentials.ts";
import { groqProposal } from "../src/sandbox/windows/groq.ts";
import { runPi, model, ready } from "../src/sandbox/windows/native.ts";
import { runGuest } from "../src/sandbox/runtime.ts";
import { digest, type Snapshot } from "../src/sandbox/scope.ts";

if (process.argv[2] !== "--confirm-free-one-request") {
  console.error("Skipped. Requires explicit approval of one free Groq request.");
  process.exit(2);
}
if (!ready() || os.freemem() < 2560 * 1024 ** 2) throw Error("Runtime or memory unavailable.");
const files: Snapshot["files"] = [["demo.js", "return 1;"]];
const base = { files, write: ["demo.js"], revision: digest(files) };
const objective = "In demo.js replace the digit 1 with 2. Preserve all other characters.";
loadDotEnvIfPresent();
const propose = groqProposal(
  {
    config: loadConfig(),
    creds: new CredentialStore(),
    db: { usage: new UsageLedger(new DatabaseSync(":memory:")) },
  },
  base,
  objective,
);
const signal = AbortSignal.timeout(95000);
let requested = false;
try {
  const result = await runPi(
    base,
    objective,
    async (abort) => {
      requested = true;
      return propose(abort);
    },
    signal,
  );
  const verified = await runGuest(
    {
      role: "validate",
      files: result.changes,
      writable: [],
      source: 'return project.read("demo.js")==="return 2;" ? "PASS" : "FAIL";',
    },
    signal,
  );
  if (verified.note !== "PASS") throw Error("Unexpected edit");
  console.log("PASS live Groq", model, "Pi edit and clean verification. Peak job MiB", result.peakMiB);
} catch {
  console.error(
    requested ? "Live check failed after request admission. No retry." : "Stopped before inference.",
  );
  process.exitCode = 1;
}
