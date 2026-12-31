import { Worker } from "node:worker_threads";
import { freemem } from "node:os";
import { validatePath, validateText, type FileEntry } from "./scope.ts";

export const roles = ["plan", "edit", "repair", "review", "validate", "integrate"] as const;
export type Role = (typeof roles)[number];
export interface GuestJob {
  role: Role;
  files: FileEntry[];
  writable: string[];
  source: string;
}
export interface GuestResult {
  note: string;
  changes: FileEntry[];
}
const entry = new URL("./guest.mjs", import.meta.url);
let busy = false;
export function available() {
  return !busy && freemem() >= 512 * 1024 * 1024;
}
export async function runGuest(job: GuestJob, signal?: AbortSignal, timeout = 5000): Promise<GuestResult> {
  signal?.throwIfAborted();
  if (!available()) throw Error("Worker busy or less than 512 MiB free");
  if (!roles.includes(job.role) || !Number.isInteger(timeout) || timeout < 1 || timeout > 5000)
    throw Error("Invalid sandbox policy");
  const allowed = job.role === "edit" || job.role === "repair" ? job.writable : [];
  if (
    !Array.isArray(job.files) ||
    job.files.length > 32 ||
    Buffer.byteLength(JSON.stringify(job.files)) > 524288
  )
    throw Error("Snapshot too large");
  validateText(job.source);
  for (const [name, value] of job.files) {
    validatePath(name);
    validateText(value);
  }
  const names = new Set(job.files.map(([name]) => name.toLowerCase()));
  if (
    names.size !== job.files.length ||
    allowed.length > 8 ||
    new Set(allowed).size !== allowed.length ||
    job.files.reduce((sum, [, value]) => sum + Buffer.byteLength(value), 0) > 256 * 1024
  )
    throw Error("Invalid snapshot scope");
  for (const path of allowed) {
    validatePath(path);
    if (!job.files.some(([name]) => name === path)) throw Error("Writes must be selected files");
  }
  busy = true;
  let worker: Worker | undefined;
  let timer: NodeJS.Timeout | undefined;
  let abort: () => void = () => {};
  try {
    const raw = await new Promise<unknown>((resolve, reject) => {
      worker = new Worker(entry, {
        env: {},
        execArgv: [],
        stdin: false,
        stdout: true,
        stderr: true,
        resourceLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 8, stackSizeMb: 3 },
        workerData: {
          files: job.files,
          source: job.source,
          write: allowed,
          deadline: Date.now() + timeout,
        },
      });
      abort = () => reject(Error("Worker stopped"));
      signal?.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => reject(Error("Worker deadline exceeded")), timeout);
      worker.once("message", resolve);
      worker.once("error", () => reject(Error("Isolation runtime unavailable")));
      worker.once("exit", () => reject(Error("Worker exited without evidence")));
    });
    if (typeof raw !== "string" || Buffer.byteLength(raw) > 524288)
      throw Error("Guest rejected or runtime unavailable");
    const result = JSON.parse(raw);
    // Guest built-ins can be modified. Never trust the guest-side access checks.
    if (
      !result ||
      !Array.isArray(result.changes) ||
      result.changes.length > allowed.length ||
      typeof result.note !== "string" ||
      result.note.length > 4096
    )
      throw Error("Invalid guest output");
    const seen = new Set<string>();
    let bytes = 0;
    for (const item of result.changes) {
      if (!Array.isArray(item) || item.length !== 2 || !allowed.includes(item[0]) || seen.has(item[0]))
        throw Error("Output outside write scope");
      validatePath(item[0]);
      validateText(item[1]);
      seen.add(item[0]);
      bytes += Buffer.byteLength(item[1]);
    }
    if (bytes > 256 * 1024) throw Error("Patch too large");
    return { note: result.note, changes: result.changes };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    try {
      await worker?.terminate();
    } finally {
      busy = false;
    }
  }
}
