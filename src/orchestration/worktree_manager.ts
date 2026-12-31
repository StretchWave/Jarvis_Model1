/**
 * Git Worktree Isolation & Controlled Integration Manager
 *
 * Guarantees write-capable worker agents NEVER modify the user's primary
 * working tree or collide with each other:
 * - Detects Git repo status, current branch, base commit, and dirty user changes.
 * - Never discards, overwrites, or silently stashes user changes.
 * - Creates a dedicated integration branch + worktree per orchestration.
 * - Creates a dedicated branch + worktree per task under `<dataDir>/worktrees/`.
 * - Enforces file ownership reservations & detects overlapping scopes.
 * - Validates completed tasks via real Git diff + untracked files against `fileScope`.
 * - Blocks automatic integration if ANY unauthorized file outside scope was modified.
 * - Merges only into the integration branch; merging into user's main branch requires approval.
 * - Refuses concurrent writes for non-Git projects.
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface RepoInspection {
  isGitRepo: boolean;
  repoRoot?: string;
  currentBranch?: string;
  headCommit?: string;
  isDirty: boolean;
  dirtyFiles: string[];
  concurrentWriteAllowed: boolean;
  warning?: string;
}

export interface TaskWorkspace {
  branchName: string;
  worktreePath: string;
  baseCommit: string;
}

export interface DiffValidationResult {
  changedFiles: string[];
  unauthorizedFiles: string[];
  diffSummary: string;
  authorized: boolean;
}

async function git(cwd: string, args: string[], timeout = 30_000, preserveLeadingSpace = false): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    windowsHide: true,
    timeout,
    maxBuffer: 4 * 1024 * 1024,
  });
  return preserveLeadingSpace ? stdout.replace(/\r?\n$/, "") : stdout.trim();
}

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function globToRegex(pattern: string): RegExp {
  const norm = normalizeRelPath(pattern);
  if (norm === "" || norm === "." || norm === "*" || norm === "**" || norm === "**/*") {
    return /^.*$/;
  }
  const escaped = norm
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/__DOUBLE_STAR__/g, ".*")
    .replace(/\?/g, "[^/]");
  // If pattern names a directory without wildcard, allow files underneath it
  const hasWildcard = /[*?]/.test(norm);
  return hasWildcard ? new RegExp(`^${escaped}$`, "i") : new RegExp(`^${escaped}(?:/.*)?$`, "i");
}

export function fileMatchesScope(filePath: string, fileScope: string[]): boolean {
  const rel = normalizeRelPath(filePath);
  if (!fileScope.length) return false;
  return fileScope.some((pattern) => globToRegex(pattern).test(rel));
}

export function scopesOverlap(scopeA: string[], scopeB: string[]): boolean {
  const rootPrefix = (pattern: string): string => {
    const norm = normalizeRelPath(pattern);
    const wildcardIdx = norm.search(/[*?]/);
    return wildcardIdx === -1 ? norm : norm.slice(0, wildcardIdx).replace(/\/+$/, "");
  };
  for (const a of scopeA) {
    const pa = rootPrefix(a);
    for (const b of scopeB) {
      const pb = rootPrefix(b);
      if (!pa || !pb || pa === "." || pb === ".") return true;
      if (pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`)) {
        return true;
      }
    }
  }
  return false;
}

export function sanitizeBranchSegment(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "task";
}

export class WorktreeManager {
  private readonly worktreesRoot: string;

  constructor(dataDir: string) {
    this.worktreesRoot = path.resolve(path.join(dataDir, "worktrees"));
  }

  public async inspectRepository(projectDir: string): Promise<RepoInspection> {
    const resolved = path.resolve(projectDir);
    if (!fs.existsSync(resolved)) {
      return {
        isGitRepo: false,
        isDirty: false,
        dirtyFiles: [],
        concurrentWriteAllowed: false,
        warning: `Project directory does not exist: ${resolved}`,
      };
    }

    try {
      const repoRoot = await git(resolved, ["rev-parse", "--show-toplevel"]);
      let currentBranch: string | undefined;
      try {
        currentBranch = await git(repoRoot, ["symbolic-ref", "--short", "HEAD"]);
      } catch {
        currentBranch = "HEAD";
      }

      let headCommit: string | undefined;
      try {
        headCommit = await git(repoRoot, ["rev-parse", "HEAD"]);
      } catch {
        return {
          isGitRepo: true,
          repoRoot,
          currentBranch,
          isDirty: false,
          dirtyFiles: [],
          concurrentWriteAllowed: false,
          warning: "Repository has no commits yet. Create an initial commit before using isolated worktrees.",
        };
      }

      const statusRaw = await git(repoRoot, ["status", "--porcelain"], 30_000, true);
      const dirtyFiles = statusRaw
        ? statusRaw
            .split(/\r?\n/)
            .filter((l) => l.length > 3)
            .map((l) => l.slice(3).trim())
            .filter(Boolean)
        : [];
      const isDirty = dirtyFiles.length > 0;

      return {
        isGitRepo: true,
        repoRoot,
        currentBranch,
        headCommit,
        isDirty,
        dirtyFiles,
        concurrentWriteAllowed: true,
        warning: isDirty
          ? `Detected ${dirtyFiles.length} uncommitted user change(s) in working tree. JARVIS will leave them untouched and work in isolated worktrees from commit ${headCommit.slice(0, 7)}.`
          : undefined,
      };
    } catch {
      return {
        isGitRepo: false,
        isDirty: false,
        dirtyFiles: [],
        concurrentWriteAllowed: false,
        warning: "Project is not a Git repository. Concurrent write execution is disabled to prevent interfering edits.",
      };
    }
  }

  public async createIntegrationWorkspace(
    repoRoot: string,
    orchestrationId: string,
    baseCommit: string
  ): Promise<TaskWorkspace> {
    const safeOrch = sanitizeBranchSegment(orchestrationId);
    const branchName = `jarvis/integrate/${safeOrch}`;
    const worktreePath = path.join(this.worktreesRoot, safeOrch, "_integration");
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

    await git(repoRoot, ["worktree", "add", "-b", branchName, worktreePath, baseCommit]);
    return { branchName, worktreePath, baseCommit };
  }

  public async createTaskWorkspace(
    repoRoot: string,
    orchestrationId: string,
    taskId: string,
    baseCommit: string
  ): Promise<TaskWorkspace> {
    const safeOrch = sanitizeBranchSegment(orchestrationId);
    const safeTask = sanitizeBranchSegment(taskId);
    const branchName = `jarvis/task/${safeOrch}/${safeTask}`;
    const worktreePath = path.join(this.worktreesRoot, safeOrch, safeTask);
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

    await git(repoRoot, ["worktree", "add", "-b", branchName, worktreePath, baseCommit]);
    return { branchName, worktreePath, baseCommit };
  }

  public async validateTaskDiff(
    worktreePath: string,
    baseCommit: string,
    fileScope: string[]
  ): Promise<DiffValidationResult> {
    const committedOrStaged = await git(worktreePath, ["diff", "--name-only", baseCommit]).catch(() => "");
    const statusRaw = await git(worktreePath, ["status", "--porcelain"], 30_000, true).catch(() => "");

    const files = new Set<string>();
    for (const line of committedOrStaged.split(/\r?\n/)) {
      const f = line.trim();
      if (f) files.add(normalizeRelPath(f));
    }
    for (const line of statusRaw.split(/\r?\n/)) {
      if (line.length <= 3) continue;
      // Handle rename lines "R  old -> new" — validate BOTH source and destination paths
      const body = line.slice(3).trim();
      const arrow = body.indexOf(" -> ");
      if (arrow >= 0) {
        const oldPath = body.slice(0, arrow).trim();
        const newPath = body.slice(arrow + 4).trim();
        if (oldPath) files.add(normalizeRelPath(oldPath));
        if (newPath) files.add(normalizeRelPath(newPath));
      } else if (body) {
        files.add(normalizeRelPath(body));
      }
    }

    const changedFiles = Array.from(files).sort();
    const unauthorizedFiles = changedFiles.filter((f) => !fileMatchesScope(f, fileScope));
    const stat = await git(worktreePath, ["diff", "--stat", baseCommit]).catch(() => "");
    const diffSummary =
      stat ||
      (changedFiles.length ? `${changedFiles.length} file(s) changed: ${changedFiles.slice(0, 8).join(", ")}` : "No file changes");

    return {
      changedFiles,
      unauthorizedFiles,
      diffSummary,
      authorized: unauthorizedFiles.length === 0,
    };
  }

  /**
   * Commit authorized changes inside the isolated task worktree before integration.
   */
  public async commitTaskWorktree(worktreePath: string, taskId: string, title: string): Promise<boolean> {
    const statusRaw = await git(worktreePath, ["status", "--porcelain"]);
    if (!statusRaw.trim()) return false;
    await git(worktreePath, ["add", "-A"]);
    try {
      await git(worktreePath, ["diff", "--cached", "--quiet"]);
      return false; // Only stat/line-ending refresh; no staged changes to commit
    } catch {
      // Non-zero exit means staged changes exist — proceed to commit
    }
    const msg = `jarvis(${sanitizeBranchSegment(taskId)}): ${title.slice(0, 72)}`;
    await git(worktreePath, [
      "-c",
      "user.name=JARVIS Orchestrator",
      "-c",
      "user.email=jarvis@local.invalid",
      "commit",
      "-m",
      msg,
    ]);
    return true;
  }

  /**
   * Merge a verified task branch into the dedicated integration worktree (never the user's main branch).
   */
  public async integrateTaskBranch(
    integrationWorktree: string,
    taskBranch: string,
    taskId: string
  ): Promise<{ ok: boolean; conflict?: boolean; message: string }> {
    try {
      await git(integrationWorktree, [
        "-c",
        "user.name=JARVIS Orchestrator",
        "-c",
        "user.email=jarvis@local.invalid",
        "merge",
        "--no-ff",
        taskBranch,
        "-m",
        `Integrate task ${sanitizeBranchSegment(taskId)}`,
      ]);
      return { ok: true, message: `Merged ${taskBranch} into integration branch.` };
    } catch (err: any) {
      await git(integrationWorktree, ["merge", "--abort"]).catch(() => {});
      const msg = err?.stderr || err?.message || "Merge conflict";
      return {
        ok: false,
        conflict: /conflict/i.test(msg),
        message: `Integration conflict while merging ${taskBranch}: ${msg.slice(0, 300)}`,
      };
    }
  }

  /**
   * Merge the approved integration branch into the user's primary branch.
   * Refuses if the primary working tree has uncommitted changes.
   */
  public async mergeIntegrationToMain(
    repoRoot: string,
    integrationBranch: string,
    mainBranch: string
  ): Promise<{ ok: boolean; message: string }> {
    const statusRaw = await git(repoRoot, ["status", "--porcelain"]);
    if (statusRaw.trim()) {
      return {
        ok: false,
        message:
          "Primary working tree has uncommitted user changes. Commit or handle those changes manually before merging the integration branch.",
      };
    }
    try {
      const current = await git(repoRoot, ["symbolic-ref", "--short", "HEAD"]);
      if (current !== mainBranch) {
        return {
          ok: false,
          message: `Primary repository is on branch '${current}', expected '${mainBranch}'. Aborting merge for safety.`,
        };
      }
      await git(repoRoot, ["merge", "--no-ff", integrationBranch, "-m", `Merge JARVIS integration ${integrationBranch}`]);
      return { ok: true, message: `Merged ${integrationBranch} into ${mainBranch}.` };
    } catch (err: any) {
      await git(repoRoot, ["merge", "--abort"]).catch(() => {});
      return { ok: false, message: err?.stderr || err?.message || "Merge into primary branch failed." };
    }
  }

  public async removeWorktree(repoRoot: string, worktreePath: string): Promise<void> {
    if (!fs.existsSync(worktreePath)) return;
    await git(repoRoot, ["worktree", "remove", "--force", worktreePath]).catch(() => {});
  }

  public async deleteBranch(repoRoot: string, branchName: string): Promise<void> {
    if (!branchName.startsWith("jarvis/")) return;
    await git(repoRoot, ["branch", "-D", branchName]).catch(() => {});
  }

  public async getIntegrationDiff(
    repoRoot: string,
    baseCommit: string,
    integrationBranch: string
  ): Promise<{ stat: string; patch: string }> {
    const stat = await git(repoRoot, ["diff", "--stat", `${baseCommit}..${integrationBranch}`]).catch(() => "");
    const rawPatch = await git(repoRoot, ["diff", `${baseCommit}..${integrationBranch}`]).catch(() => "");
    const maxLen = 60_000;
    const patch = rawPatch.length > maxLen ? `${rawPatch.slice(0, maxLen)}\n\n... (diff truncated at 60KB)` : rawPatch;
    return { stat: stat || "No changes recorded on integration branch.", patch };
  }

  public async pruneStaleWorktrees(repoRoot: string): Promise<void> {
    await git(repoRoot, ["worktree", "prune"]).catch(() => {});
  }
}
