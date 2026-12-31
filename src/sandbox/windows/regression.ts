import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { nodePath, supervisorCurrent } from "./native.ts";
import { digest, validateText, type FileEntry } from "../scope.ts";

export const modules = [
  "src/missions.ts",
  "src/coordinator.ts",
  "src/router/cloud_budget.ts",
  "src/router/usage.ts",
  "src/router/lead_check.ts",
];
export const profiles = {
  coordinator: {
    read: modules,
    target: "src/coordinator.ts",
    readOnly: [] as string[],
    tests: ["test_coordinator.ts", "test_self_budget.ts"],
    count: 9,
    hash: "dc34b315ee79f89972c7f060742e185a7cb19b6759ee276e0043bba9f33c5abf",
  },
  routing: {
    read: [
      "src/router.ts",
      "src/personality/response_policy.ts",
      "src/models/antigravity.ts",
      "src/models/deepai_code.ts",
      "src/sandbox/policy.ts",
    ],
    target: "src/router.ts",
    readOnly: ["src/sandbox/policy.ts"],
    tests: ["test_adaptive_routing.ts"],
    count: 1,
    hash: "7ee588b277931735298a9704c494322f20fad57298fe5f3c1d8484de8eb9c28e",
  },
  desk: {
    read: [
      "src/owner_desk.ts",
      "src/missions.ts",
      "src/coordinator.ts",
      "src/phone_voice.ts",
      "src/sandbox/scope.ts",
      "src/sandbox/windows/note.ts",
      "src/voice/local_stt.ts",
      "src/sandbox/windows/native.ts",
      "src/sandbox/windows/speech_assets.ts",
      "src/sandbox/windows/integrity.cjs",
    ],
    target: "src/owner_desk.ts",
    readOnly: [
      "src/coordinator.ts",
      "src/sandbox/scope.ts",
      "src/sandbox/windows/note.ts",
      "src/voice/local_stt.ts",
      "src/sandbox/windows/native.ts",
      "src/sandbox/windows/speech_assets.ts",
      "src/sandbox/windows/integrity.cjs",
    ],
    tests: ["test_owner_desk.ts"],
    count: 4,
    hash: "585eefcbdbffa8f5595652fbfcc743871da9baf677e3729e5a38fa6a2d72122b",
  },
};
export function assertRegressionScope(files: FileEntry[]) {
  const names = new Set(files.map(([name]) => name));
  const profile = Object.values(profiles).find(
    (p) => p.read.length === files.length && p.read.every((name) => names.has(name)),
  );
  if (!profile) throw Error("Unsupported self-test manifest. Select a complete regression preset.");
  return profile;
}

const here = fileURLToPath(new URL(".", import.meta.url));
const driver = String.raw`
const fs=require('node:fs'),url=require('node:url'),path=require('node:path');
if(!process.permission){
 const b=require('node:child_process').spawn(process.execPath,[
 '--permission','--allow-fs-read='+__dirname,'--allow-fs-read='+process.cwd(),'--allow-fs-write='+process.cwd(),
 '--preserve-symlinks-main','--preserve-symlinks',__filename],{stdio:'inherit',windowsHide:true});
 b.on('error',()=>process.exit(9)); b.on('close',code=>process.exit(code??9));return;
}
if(process.permission.has("child")||process.permission.has("worker")||process.permission.has("fs.write",__filename))process.exit(9);
process.env.TEMP=process.env.TMP=process.cwd();
fs.realpathSync=fs.realpathSync.native;
fs.realpathSync.native=fs.realpathSync;
fs.realpath=fs.realpath.native;
fs.realpath.native=fs.realpath;
require("node:module").syncBuiltinESMExports();
const log=console.log.bind(console);
(async()=>{for(const test of TEST_FILES) await import(url.pathToFileURL(path.join(__dirname,'tests',test)).href)})()
.then(()=>log("JARVIS_SUITE_FINISHED")).catch(()=>{process.exitCode=1});
`;

// The supervisor is the same verified LPAC executable used by Pi. No app paths,
// test commands, executable names or environment values come from the candidate.
export async function regression(files: FileEntry[], signal: AbortSignal) {
  signal.throwIfAborted();
  const node = nodePath();
  if (process.platform !== "win32" || !node || !supervisorCurrent() || os.freemem() < 1024 ** 3)
    throw Error("Self-test runtime unavailable");
  const profile = assertRegressionScope(files);
  const input = new Map(files);
  const suites = profile.tests.map((name) =>
    fs.readFileSync(path.join(here, "../../../tests", name), "utf8").replace(/\r\n/g, "\n"),
  );
  if (digest(suites) !== profile.hash) throw Error("Unverified suite");
  const expected = suites.flatMap((suite) =>
    [...suite.matchAll(/console\.log\(\s*"(PASS [^"]+|Adaptive routing checks passed\.)"/g)].map((m) => m[1]),
  );
  if (expected.length !== profile.count) throw Error("Incomplete regression suite");
  const disk = fs.statfsSync(os.tmpdir());
  if (disk.bavail * disk.bsize < 11 * 1024 ** 3) throw Error("Temporary disk space low");
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-regression-")));
  const runtime = path.join(root, "runtime"),
    scratch = path.join(root, "scratch");
  try {
    fs.mkdirSync(scratch);
    fs.mkdirSync(path.join(runtime, "tests"), { recursive: true });
    fs.copyFileSync(node, path.join(runtime, "node.exe"));
    fs.writeFileSync(
      path.join(runtime, "driver.cjs"),
      driver.replace("TEST_FILES", JSON.stringify(profile.tests)),
    );
    fs.writeFileSync(path.join(runtime, "package.json"), '{"type":"module"}');
    profile.tests.forEach((name, i) => fs.writeFileSync(path.join(runtime, "tests", name), suites[i]));
    for (const name of profile.read) {
      fs.mkdirSync(path.dirname(path.join(runtime, name)), { recursive: true });
      const source = input.get(name)!;
      validateText(source);
      fs.writeFileSync(path.join(runtime, name), source, { flag: "wx" });
    }
    signal.throwIfAborted();
    const child = spawn(path.join(here, "launch.exe"), [root, String(process.pid)], {
      cwd: root,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        SystemRoot: process.env.SystemRoot,
        PATH: runtime,
        HOME: scratch,
        USERPROFILE: scratch,
        TEMP: scratch,
        TMP: scratch,
        LOCALAPPDATA: scratch,
        APPDATA: scratch,
      },
    });
    let out = "",
      err = "",
      stopped = false;
    const stop = () => {
      stopped = true;
      try {
        fs.writeFileSync(path.join(root, "cancel"), "", { flag: "wx" });
      } catch {
        /* Job also has a supervisor timeout. */
      }
    };
    const timer = setTimeout(stop, 20000);
    signal.addEventListener("abort", stop, { once: true });
    child.stdin.end();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (s) => {
      if (!stopped) {
        out += s;
        if (out.length > 8192) stop();
      }
    });
    child.stderr.on("data", (s) => {
      if (!stopped) {
        err += s;
        if (err.length > 8192) stop();
      }
    });
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      signal.throwIfAborted();
      const peak = /^JARVIS_PEAK_MIB=(\d+)$/m.exec(err);
      if (stopped || !peak || code === 125 || code === 124) throw Error("Regression interrupted");
      const passed =
        code === 0 && out.replace(/\r\n/g, "\n") === [...expected, "JARVIS_SUITE_FINISHED", ""].join("\n");
      return { passed, peakMiB: Number(peak[1]), suite: profile.hash };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  } finally {
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
}
