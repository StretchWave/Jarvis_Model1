import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";

export type FileEntry = [string, string];
export type Scope = { read: string[]; write: string[] };
export type Snapshot = { files: FileEntry[]; write: string[]; revision: string };
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

const reserved = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;
const privatePart =
  /(?:^|[_.-])(?:env|secrets?|credentials?|passwords?|passwds?|tokens?|auth|id_rsa|id_ed25519|private|keystore|cookies?|keys?|config|settings|npmrc|git|jarvis_data|node_modules|vendor|dist|build|coverage|backups?)(?:[_.-]|$)/i;
const sourceExt =
  /\.(?:[cm]?[jt]sx?|py|rs|go|java|cs|cpp|c|h|hpp|css|scss|html|md|txt|vue|svelte|json|sql)$/i;
export function validatePath(name: unknown): asserts name is string {
  if (
    typeof name !== "string" ||
    name.length > 220 ||
    !sourceExt.test(name) ||
    name
      .split("/")
      .some(
        (x) =>
          !/^[a-zA-Z0-9_-][\w.-]{0,95}$/.test(x) ||
          x.endsWith(".") ||
          reserved.test(x) ||
          privatePart.test(x) ||
          /^jarvis-review-/i.test(x),
      )
  )
    throw Error("Only explicit relative source paths are permitted");
}
export function validateText(s: unknown): asserts s is string {
  if (
    typeof s !== "string" ||
    Buffer.byteLength(s) > 128 * 1024 ||
    /[\ud800-\udfff]/u.test(s) ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\u202a-\u202e\u2066-\u2069]/.test(s)
  )
    throw Error("Invalid, binary or oversized content");
  if (
    /\d{5,16}:[\w-]{20,}|-----BEGIN [^-]*PRIVATE KEY-----|(?:gsk_|gh[pousr]_|github_pat_|nvapi-|sk-(?:proj-)?|AKIA)[\w-]{14,}|(?:api[_-]?key|private[_-]?key|secret|access[_-]?token|password)["']?\s*[:=]\s*["']?[\w+./=-]{6,}|Bearer\s+[\w./+=-]{12,}/i.test(
      s,
    )
  )
    throw Error("Possible credential in selected content");
}

function projectRoot(input: string) {
  if (!path.isAbsolute(input) || /^[/\\]{2}/.test(input)) throw Error("Expected a local project");
  const root = path.resolve(input);
  if (
    path.parse(root).root === root ||
    root === os.homedir() ||
    fs.realpathSync.native(root) !== root ||
    !fs.lstatSync(root).isDirectory()
  )
    throw Error("Select a real project directory, not a link or drive");
  return root;
}
function readEntry(root: string, name: string): string {
  let current = root;
  const parts = name.split("/");
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const info = fs.lstatSync(current);
    if (info.isSymbolicLink() || fs.realpathSync.native(current) !== current)
      throw Error("Linked or aliased paths are not permitted");
    if (index < parts.length - 1) {
      if (!info.isDirectory()) throw Error("Invalid directory");
      continue;
    }
    if (!info.isFile() || info.nlink !== 1 || info.size > 128 * 1024) throw Error("Unsafe source file");
    const fd = fs.openSync(current, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const file = fs.fstatSync(fd);
      if (
        !file.isFile() ||
        file.nlink !== 1 ||
        file.dev !== info.dev ||
        file.ino !== info.ino ||
        fs.realpathSync.native(current) !== current
      )
        throw Error("Source changed during capture");
      const buf = Buffer.alloc(info.size + 1);
      const length = fs.readSync(fd, buf, 0, buf.length, 0);
      if (length !== info.size || fs.fstatSync(fd).mtimeMs !== info.mtimeMs) throw Error("Unstable source");
      const data = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        buf.subarray(0, length),
      );
      validateText(data);
      return data;
    } finally {
      fs.closeSync(fd);
    }
  }
  throw Error("Invalid path");
}

// A content revision works for both Git and non-Git projects. No Git command,
// project configuration, clean filter, dependency or hook executes on the host.
export function snapshot(input: string, scope: Scope): Snapshot {
  const root = projectRoot(input);
  if (
    !scope ||
    !Array.isArray(scope.read) ||
    !Array.isArray(scope.write) ||
    !scope.read.length ||
    scope.read.length > 32 ||
    scope.write.length > 8
  )
    throw Error("Invalid manifest size");
  const names = new Set<string>();
  const files: FileEntry[] = [];
  let bytes = 0;
  for (const name of [...scope.read].sort()) {
    validatePath(name);
    if (names.has(name.toLowerCase())) throw Error("Duplicate or ambiguous path");
    names.add(name.toLowerCase());
    const text = readEntry(root, name);
    bytes += Buffer.byteLength(text);
    if (bytes > 256 * 1024) throw Error("Selected files exceed 256 KiB");
    files.push([name, text]);
  }
  const write = [...scope.write].sort();
  if (new Set(write).size !== write.length || write.some((x) => !scope.read.includes(x)))
    throw Error("Writes must be a subset of selected files");
  return { files, write, revision: digest([root, files, write]) };
}

// Trusted owner import creates a fresh review tree. Never follow or replace
// any pre-existing destination, including uncommitted working files.
export function importCandidate(root: string, base: Snapshot, changes: FileEntry[]) {
  const check = snapshot(root, { read: base.files.map(([name]) => name), write: base.write });
  if (check.revision !== base.revision) throw Error("Base changed. Re-run review.");
  if (!changes.length || changes.length > base.write.length) throw Error("No eligible changes");
  const seen = new Set<string>();
  for (const [name, text] of changes) {
    validatePath(name);
    validateText(text);
    if (seen.has(name.toLowerCase()) || !check.write.includes(name)) throw Error("Outside write scope");
    seen.add(name.toLowerCase());
  }
  const dir = "jarvis-review-" + randomUUID();
  const destination = path.join(projectRoot(root), dir);
  fs.mkdirSync(destination, { mode: 0o700 });
  const made = new Set<string>();
  for (const [name, text] of changes) {
    let parent = destination;
    const parts = name.split("/");
    for (const part of parts.slice(0, -1)) {
      parent = path.join(parent, part);
      if (!made.has(parent)) {
        fs.mkdirSync(parent, { mode: 0o700 });
        made.add(parent);
      }
      if (fs.realpathSync.native(parent) !== parent) throw Error("Unsafe import path");
    }
    if (fs.realpathSync.native(parent) !== parent) throw Error("Import directory changed");
    fs.writeFileSync(path.join(parent, parts.at(-1)!), text, { flag: "wx", mode: 0o600 });
  }
  return dir;
}
