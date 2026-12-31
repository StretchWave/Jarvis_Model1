/**
 * Verified Optional Cleanup for Obsolete JARVIS-Managed Local Chat Files
 *
 * Strictly scoped to %LOCALAPPDATA%\Jarvis\local-chat (or ~/Jarvis/local-chat when LOCALAPPDATA is unset).
 * Never deletes files automatically, never follows symlinks outside the root,
 * and requires explicit confirmation before deleting anything.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface LocalChatInspection {
  targetDir: string;
  exists: boolean;
  verified: boolean;
  fileCount: number;
  totalBytes: number;
  sampleFiles: string[];
  reason?: string;
}

export interface LocalChatCleanupResult {
  deleted: boolean;
  targetDir: string;
  removedBytes: number;
  removedFiles: number;
  error?: string;
}

export function getManagedLocalChatDir(): string {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.resolve(path.join(base, "Jarvis", "local-chat"));
}

function isVerifiedManagedPath(candidate: string): boolean {
  const expected = getManagedLocalChatDir();
  const resolved = path.resolve(candidate);
  const normExpected = process.platform === "win32" ? expected.toLowerCase() : expected;
  const normResolved = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  if (normResolved !== normExpected) return false;

  const baseName = path.basename(resolved).toLowerCase();
  const parentName = path.basename(path.dirname(resolved)).toLowerCase();
  return baseName === "local-chat" && parentName === "jarvis";
}

function walkStats(dir: string, root: string, sample: string[]): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const lstat = fs.lstatSync(full);
    if (lstat.isSymbolicLink()) continue;
    const rel = path.relative(root, full);
    if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
    if (lstat.isDirectory()) {
      const sub = walkStats(full, root, sample);
      files += sub.files;
      bytes += sub.bytes;
    } else if (lstat.isFile()) {
      files += 1;
      bytes += lstat.size;
      if (sample.length < 12) sample.push(rel);
    }
  }
  return { files, bytes };
}

export function inspectObsoleteLocalChatFiles(overrideDir?: string): LocalChatInspection {
  const targetDir = overrideDir ? path.resolve(overrideDir) : getManagedLocalChatDir();
  const verified = overrideDir ? isVerifiedOverride(overrideDir) : isVerifiedManagedPath(targetDir);

  if (!verified) {
    return {
      targetDir,
      exists: fs.existsSync(targetDir),
      verified: false,
      fileCount: 0,
      totalBytes: 0,
      sampleFiles: [],
      reason: "Path is not the verified JARVIS-managed local-chat directory.",
    };
  }

  if (!fs.existsSync(targetDir)) {
    return {
      targetDir,
      exists: false,
      verified: true,
      fileCount: 0,
      totalBytes: 0,
      sampleFiles: [],
    };
  }

  const lstat = fs.lstatSync(targetDir);
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
    return {
      targetDir,
      exists: true,
      verified: false,
      fileCount: 0,
      totalBytes: 0,
      sampleFiles: [],
      reason: "Target path is a symbolic link or not a directory; refusing to inspect or delete.",
    };
  }

  const sampleFiles: string[] = [];
  const { files, bytes } = walkStats(targetDir, targetDir, sampleFiles);
  return {
    targetDir,
    exists: true,
    verified: true,
    fileCount: files,
    totalBytes: bytes,
    sampleFiles,
  };
}

function isVerifiedOverride(candidate: string): boolean {
  const resolved = path.resolve(candidate);
  const parts = resolved.split(path.sep).map(p => p.toLowerCase());
  return parts.length >= 2 && parts[parts.length - 1] === "local-chat" && parts[parts.length - 2] === "jarvis";
}

export function cleanupObsoleteLocalChatFiles(options: {
  confirm: boolean;
  overrideDir?: string;
}): LocalChatCleanupResult {
  const targetDir = options.overrideDir ? path.resolve(options.overrideDir) : getManagedLocalChatDir();

  if (options.confirm !== true) {
    return {
      deleted: false,
      targetDir,
      removedBytes: 0,
      removedFiles: 0,
      error: "Explicit confirmation is required before deleting obsolete local chat model files.",
    };
  }

  const info = inspectObsoleteLocalChatFiles(options.overrideDir);
  if (!info.verified) {
    return {
      deleted: false,
      targetDir,
      removedBytes: 0,
      removedFiles: 0,
      error: info.reason || "Refusing to delete outside verified JARVIS-managed local-chat directory.",
    };
  }

  if (!info.exists) {
    return {
      deleted: false,
      targetDir,
      removedBytes: 0,
      removedFiles: 0,
    };
  }

  // Re-verify realpath stays strictly under .../Jarvis/local-chat
  const real = fs.realpathSync(targetDir);
  const realParts = real.split(path.sep).map(p => p.toLowerCase());
  if (realParts.length < 2 || realParts[realParts.length - 1] !== "local-chat" || realParts[realParts.length - 2] !== "jarvis") {
    return {
      deleted: false,
      targetDir,
      removedBytes: 0,
      removedFiles: 0,
      error: "Resolved real path does not match verified Jarvis/local-chat directory.",
    };
  }

  fs.rmSync(real, { recursive: true, force: true });
  return {
    deleted: true,
    targetDir: real,
    removedBytes: info.totalBytes,
    removedFiles: info.fileCount,
  };
}
