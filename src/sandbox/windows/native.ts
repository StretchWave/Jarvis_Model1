import integrity from "./integrity.cjs";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { snapshot, validateText, validatePath, type Snapshot } from "../scope.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const launcher = path.join(here, "launch.exe");
const pi = path.resolve(here, "../../../node_modules/jarvis-pi/package");
export const model = "openai/gpt-oss-120b";
export type Edit = { path: string; edits: { oldText: string; newText: string }[] };
let busy = false;
export function nodePath() {
  return process.versions.electron
    ? process.env.ProgramFiles && path.join(process.env.ProgramFiles, "nodejs/node.exe")
    : process.execPath;
}
export function supervisorCurrent() {
  try {
    return fs.readFileSync(path.join(pi, "../supervisor.build"), "utf8") === integrity.supervisorHash();
  } catch {
    return false;
  }
}
export function ready() {
  const node = nodePath();
  return (
    process.platform === "win32" &&
    !!node &&
    fs.existsSync(node) &&
    fs.existsSync(path.join(here, "driver.cjs")) &&
    supervisorCurrent() &&
    fs.existsSync(path.join(pi, "dist/bundle/cli.js"))
  );
}
export function checkEdits(value: unknown, base: Snapshot) {
  if (!Array.isArray(value) || value.length < 1 || value.length > base.write.length)
    throw Error("Invalid edit count");
  const files = new Map(base.files),
    expected = new Map<string, string>();
  for (const entry of value) {
    validatePath(entry.path);
    if (
      !base.write.includes(entry.path) ||
      expected.has(entry.path) ||
      !Array.isArray(entry.edits) ||
      !entry.edits.length ||
      entry.edits.length > 12
    )
      throw Error("Invalid edit scope");
    let text = files.get(entry.path)!;
    for (const change of entry.edits) {
      validateText(change.oldText);
      validateText(change.newText);
      if (!change.oldText || text.split(change.oldText).length !== 2) throw Error("Ambiguous edit");
      text = text.replace(change.oldText, () => change.newText);
      validateText(text);
    }
    if (text === files.get(entry.path)) throw Error("Empty edit");
    expected.set(entry.path, text);
  }
  return expected;
}

export function verifyReturnedTree(root: string, writable: string[]) {
  const allowed = new Set(writable);
  function walk(dir: string, prefix: string) {
    if (!fs.lstatSync(dir).isDirectory()) throw Error("Replaced output directory");
    const handle = fs.opendirSync(dir);
    try {
      let entry: fs.Dirent | null;
      while ((entry = handle.readSync()) !== null) {
        const name = prefix + entry.name;
        if (entry.isDirectory() && writable.some((file) => file.startsWith(name + "/"))) {
          walk(path.join(dir, entry.name), name + "/");
        } else if (!entry.isFile() || !allowed.delete(name)) throw Error("Unexpected sandbox output");
      }
    } finally {
      handle.closeSync();
    }
  }
  walk(root, "");
  if (allowed.size) throw Error("Missing sandbox output");
}

// No executable, path, command line or environment supplied by the HTTP caller.
export async function runPi(
  base: Snapshot,
  objective: string,
  propose: (signal: AbortSignal) => Promise<Edit[]>,
  owner: AbortSignal,
) {
  validateText(objective);
  owner.throwIfAborted();
  if (!ready() || busy) throw Error("Windows CLI sandbox unavailable");
  const temp = os.tmpdir();
  const disk = fs.statfsSync(temp);
  if (disk.bavail * disk.bsize < 11 * 1024 ** 3) throw Error("Low temporary disk space");
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(temp, "jarvis-native-")));
  const runtime = path.join(root, "runtime"),
    scratch = path.join(root, "scratch"),
    work = path.join(scratch, "project");
  busy = true;
  const cancellation = new AbortController();
  const signal = AbortSignal.any([owner, cancellation.signal, AbortSignal.timeout(90000)]);
  try {
    fs.mkdirSync(runtime);
    fs.mkdirSync(scratch);
    fs.mkdirSync(work);
    const node = nodePath()!;
    fs.copyFileSync(node, path.join(runtime, "node.exe"));
    fs.copyFileSync(path.join(here, "driver.cjs"), path.join(runtime, "driver.cjs"));
    fs.cpSync(pi, path.join(runtime, "pi"), {
      recursive: true,
      filter: (src) => !fs.lstatSync(src).isSymbolicLink(),
    });
    integrity.verifyBundle(path.join(runtime, "pi"));
    fs.writeFileSync(path.join(root, "job.json"), JSON.stringify({ model }));
    for (const [name, text] of base.files) {
      validatePath(name);
      validateText(text);
      // Read-only context goes to the approved broker request only.
      if (!base.write.includes(name)) continue;
      const file = path.join(work, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text, { flag: "wx" });
    }
    const scope = { read: base.write, write: base.write };
    snapshot(work, scope);
    signal.throwIfAborted();
    const child = spawn(launcher, [root, String(process.pid)], {
      cwd: root,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        SystemRoot: process.env.SystemRoot,
        PATH: runtime,
        USERPROFILE: scratch,
        HOME: scratch,
        TEMP: scratch,
        TMP: scratch,
        APPDATA: scratch,
        LOCALAPPDATA: scratch,
      },
    });
    child.stdin.end();
    const stop = () => {
      try {
        fs.writeFileSync(path.join(root, "cancel"), "", { flag: "wx" });
      } catch {
        /* Supervisor also has an independent deadline. */
      }
    };
    signal.addEventListener("abort", stop, { once: true });
    let expected: Map<string, string> | undefined,
      edited = false,
      request: Promise<void> | undefined;
    let received = 0,
      lines = "";
    let peakMiB = 0;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      const match = /^JARVIS_PEAK_MIB=(\d+)$/m.exec(chunk);
      if (match) peakMiB = Number(match[1]);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (signal.aborted) return;
      try {
        if ((received += chunk.length) > 131072) throw Error();
        lines += chunk;
        const parts = lines.split("\n");
        lines = parts.pop()!;
        for (const line of parts) {
          if (!line.startsWith("JARVIS ")) continue;
          const msg = JSON.parse(line.slice(7));
          if (msg.type === "request" && msg.model === model && !request) {
            request = (async () => {
              const edits = await propose(signal);
              signal.throwIfAborted();
              expected = checkEdits(edits, base);
              const file = path.join(root, "response.json");
              const safe = edits.map(({ path, edits }) => ({
                path,
                edits: edits.map(({ oldText, newText }) => ({ oldText, newText })),
              }));
              fs.writeFileSync(file + ".tmp", JSON.stringify(safe), { flag: "wx" });
              fs.renameSync(file + ".tmp", file);
            })().catch(() => cancellation.abort());
          } else if (msg.type === "edited" && expected && msg.count === expected.size && !edited)
            edited = true;
          else throw Error();
        }
      } catch {
        cancellation.abort();
      }
    });
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    signal.removeEventListener("abort", stop);
    if (status !== 0 || !edited || !expected) throw Error("Confined CLI did not finish");
    await request;
    signal.throwIfAborted();
    // All descendants have exited. Check the entire returned tree before
    // examining contents, including additions that are absent from the manifest.
    verifyReturnedTree(work, scope.write);
    const result = snapshot(work, scope);
    const originals = new Map(base.files);
    for (const [name, value] of result.files)
      if (value !== (expected.get(name) ?? originals.get(name))) throw Error("Unexpected CLI changes");
    return { changes: [...expected.entries()], peakMiB };
  } finally {
    cancellation.abort();
    try {
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 });
    } finally {
      busy = false;
    }
  }
}
