/**
 * Safe Project Bootstrapper & Compact Metadata Detector
 *
 * Enables starting brand-new projects ready for Git worktree isolation:
 * - Refuses to overwrite non-empty directories unless explicitly allowed.
 * - Initializes Git (`git init -b main`), starter .gitignore and README.md,
 *   and creates an initial commit so isolated task worktrees work from task #1.
 * - Detects project technologies compactly (no secrets or source contents sent to routers).
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ProjectMetadata {
  name: string;
  technologies: string[];
  hasTests: boolean;
  packageManager?: string;
}

export interface BootstrapProjectOptions {
  targetDir: string;
  name?: string;
  description?: string;
  stack?: "node-ts" | "python" | "web" | "blank";
}

export interface BootstrapProjectResult {
  ok: boolean;
  projectDir?: string;
  name?: string;
  initialCommit?: string;
  technologies?: string[];
  error?: string;
}

export function detectProjectMetadata(projectDir: string): ProjectMetadata {
  const resolved = path.resolve(projectDir);
  const name = path.basename(resolved);
  const techs = new Set<string>();
  let hasTests = false;
  let packageManager: string | undefined;

  try {
    const pkgPath = path.join(resolved, "package.json");
    if (fs.existsSync(pkgPath)) {
      techs.add("Node.js");
      packageManager = "npm";
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      if (deps.typescript || fs.existsSync(path.join(resolved, "tsconfig.json"))) techs.add("TypeScript");
      if (deps.electron) techs.add("Electron");
      if (deps.react) techs.add("React");
      if (deps.vue) techs.add("Vue");
      if (deps.next) techs.add("Next.js");
      if (deps.express || deps.fastify || deps.hono) techs.add("HTTP API");
      if (deps.sqlite3 || deps["better-sqlite3"] || fs.existsSync(path.join(resolved, ".jarvis_data"))) techs.add("SQLite");
      if (pkg.scripts?.test) hasTests = true;
    }
    if (fs.existsSync(path.join(resolved, "pyproject.toml")) || fs.existsSync(path.join(resolved, "requirements.txt"))) {
      techs.add("Python");
      if (fs.existsSync(path.join(resolved, "tests"))) hasTests = true;
    }
    if (fs.existsSync(path.join(resolved, "Cargo.toml"))) {
      techs.add("Rust");
      packageManager = "cargo";
    }
    if (fs.existsSync(path.join(resolved, "go.mod"))) {
      techs.add("Go");
    }
    if (fs.existsSync(path.join(resolved, "public", "index.html")) || fs.existsSync(path.join(resolved, "index.html"))) {
      techs.add("Web UI");
    }
  } catch {
    // Non-fatal metadata inspection
  }

  return {
    name,
    technologies: Array.from(techs).slice(0, 8),
    hasTests,
    packageManager,
  };
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, windowsHide: true, timeout: 15_000 });
  return stdout.trim();
}

export async function bootstrapGitProject(opts: BootstrapProjectOptions): Promise<BootstrapProjectResult> {
  const targetDir = path.resolve(opts.targetDir);
  const projectName = (opts.name || path.basename(targetDir)).trim();
  if (!projectName) {
    return { ok: false, error: "A valid project name or folder path is required." };
  }

  if (fs.existsSync(targetDir)) {
    const stat = fs.statSync(targetDir);
    if (!stat.isDirectory()) {
      return { ok: false, error: `Target path exists and is not a directory: ${targetDir}` };
    }
    const existing = fs.readdirSync(targetDir);
    if (existing.length > 0) {
      return {
        ok: false,
        error: `Target directory is not empty (${existing.length} item(s)). Register it as an existing project instead.`,
      };
    }
  } else {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  const stack = opts.stack || "blank";
  const gitignore = [
    "node_modules/",
    "dist/",
    ".env",
    ".env.*",
    "!.env.example",
    "__pycache__/",
    "*.pyc",
    "*.log",
    "",
  ].join("\n");

  const readme = `# ${projectName}\n\n${opts.description ? opts.description.trim() + "\n\n" : ""}Bootstrapped with JARVIS.\n`;

  fs.writeFileSync(path.join(targetDir, ".gitignore"), gitignore, "utf-8");
  fs.writeFileSync(path.join(targetDir, "README.md"), readme, "utf-8");

  if (stack === "node-ts") {
    fs.mkdirSync(path.join(targetDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(targetDir, "package.json"),
      JSON.stringify(
        {
          name: projectName.toLowerCase().replace(/[^a-z0-9-]+/g, "-"),
          version: "0.1.0",
          type: "module",
          scripts: { start: "node --experimental-strip-types src/index.ts", test: "node --test" },
        },
        null,
        2
      ) + "\n",
      "utf-8"
    );
    fs.writeFileSync(path.join(targetDir, "src", "index.ts"), 'console.log("Hello from ' + projectName.replace(/["\\]/g, "") + '");\n', "utf-8");
  } else if (stack === "python") {
    fs.writeFileSync(path.join(targetDir, "main.py"), 'if __name__ == "__main__":\n    print("Hello")\n', "utf-8");
  } else if (stack === "web") {
    fs.mkdirSync(path.join(targetDir, "public"), { recursive: true });
    fs.writeFileSync(
      path.join(targetDir, "public", "index.html"),
      `<!DOCTYPE html>\n<html lang="en">\n<head><meta charset="UTF-8"><title>${projectName.replace(/[<>&]/g, "")}</title></head>\n<body><h1>${projectName.replace(/[<>&]/g, "")}</h1></body>\n</html>\n`,
      "utf-8"
    );
  }

  try {
    await git(targetDir, ["init", "-b", "main"]);
    await git(targetDir, ["add", "."]);
    await git(targetDir, [
      "-c",
      "user.name=JARVIS Bootstrapper",
      "-c",
      "user.email=jarvis@local.invalid",
      "commit",
      "-m",
      `chore: bootstrap ${projectName}`,
    ]);
    const initialCommit = await git(targetDir, ["rev-parse", "HEAD"]);
    const meta = detectProjectMetadata(targetDir);
    return {
      ok: true,
      projectDir: targetDir,
      name: projectName,
      initialCommit,
      technologies: meta.technologies,
    };
  } catch (err: any) {
    return { ok: false, error: `Git initialization failed: ${err?.message || err}` };
  }
}
