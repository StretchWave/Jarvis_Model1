/**
 * Manual-Only Coding-Agent Adapters (ADCode, Freebuff / FreeBudd)
 *
 * Neither ADCode (Windows Store Electron app) nor Freebuff (desktop Electron app)
 * exposes a verified public headless CLI or documented automation API.
 * These adapters provide honest installation detection and are explicitly
 * marked `manual_only` so JARVIS never falsely reports them as automated.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type {
  AgentCapability,
  AgentTaskEvent,
  AgentTaskRequest,
  AuthStatus,
  CodingAgentAdapter,
  DiscoveredModel,
  InstallationStatus,
  QuotaInfo,
  StationId,
} from "./types.ts";

const execFileAsync = promisify(execFile);

class ManualOnlyDesktopAdapter implements CodingAgentAdapter {
  public readonly stationId: StationId;
  public readonly displayName: string;
  public readonly automationMode = "manual_only" as const;
  private readonly detectFn: () => Promise<InstallationStatus>;
  private readonly note: string;

  constructor(params: {
    stationId: StationId;
    displayName: string;
    detectFn: () => Promise<InstallationStatus>;
    note: string;
  }) {
    this.stationId = params.stationId;
    this.displayName = params.displayName;
    this.detectFn = params.detectFn;
    this.note = params.note;
  }

  public async detectInstallation(): Promise<InstallationStatus> {
    return this.detectFn();
  }

  public async checkAuth(): Promise<AuthStatus> {
    return { status: "unknown", details: "Manual-only desktop app; authentication is managed inside the app." };
  }

  public async discoverModels(): Promise<DiscoveredModel[]> {
    return [];
  }

  public getCapabilities(): AgentCapability[] {
    return [];
  }

  public async getQuota(): Promise<QuotaInfo> {
    return { known: false, remainingPct: null, note: "Manual-only station; quota not exposed." };
  }

  public async *executeTask(_req: AgentTaskRequest): AsyncIterable<AgentTaskEvent> {
    yield {
      type: "error",
      error: `${this.displayName} is manual-only (${this.note}). Use Coding Stations to open it and copy your prompt.`,
    };
  }
}

export function createADCodeAdapter(): CodingAgentAdapter {
  return new ManualOnlyDesktopAdapter({
    stationId: "adcode",
    displayName: "ADCode",
    note: "no verified public CLI or automation API found",
    detectFn: async () => {
      if (process.platform !== "win32") {
        return { installed: false, details: "ADCode desktop check is Windows-only." };
      }
      try {
        const ps = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
        const { stdout } = await execFileAsync(
          ps,
          ["-NoProfile", "-NonInteractive", "-Command", "(Get-AppxPackage bluethenics.ADCode | Select-Object -First 1 | ConvertTo-Json -Compress)"],
          { windowsHide: true, timeout: 15000 }
        );
        if (stdout.trim()) {
          const pkg = JSON.parse(stdout.trim());
          return {
            installed: true,
            executablePath: pkg.InstallLocation ? path.join(pkg.InstallLocation, "app", "ADCode.exe") : undefined,
            version: pkg.Version,
            details: "Installed as desktop app (manual-only; no public automation CLI).",
          };
        }
      } catch {}
      // Fast fallback check for ADCode Store package data directory if PowerShell timed out
      if (process.env.LOCALAPPDATA) {
        const pkgData = path.join(process.env.LOCALAPPDATA, "Packages", "bluethenics.ADCode_v2n27feg9hw00");
        if (existsSync(pkgData)) {
          return {
            installed: true,
            details: "Installed as desktop app (manual-only; no public automation CLI).",
          };
        }
      }
      return { installed: false, details: "ADCode is not installed." };
    },
  });
}

export function createFreebuffAdapter(): CodingAgentAdapter {
  return new ManualOnlyDesktopAdapter({
    stationId: "freebuff",
    displayName: "Freebuff",
    note: "desktop app with no documented public headless CLI",
    detectFn: async () => {
      if (process.platform !== "win32") {
        return { installed: false, details: "Freebuff desktop check is Windows-only." };
      }
      const localAppData = process.env.LOCALAPPDATA;
      if (localAppData) {
        const exe = path.join(localAppData, "Programs", "@codebufffreebuff-desktop", "Freebuff.exe");
        if (existsSync(exe)) {
          return {
            installed: true,
            executablePath: exe,
            details: "Installed as desktop app (manual-only; no documented public automation CLI).",
          };
        }
      }
      return { installed: false, details: "Freebuff is not installed." };
    },
  });
}
