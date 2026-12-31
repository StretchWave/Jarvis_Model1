/**
 * Backend-Only Credential Store
 *
 * Keeps API keys strictly in backend memory, environment variables, or
 * OS-backed encrypted storage (Windows DPAPI via PowerShell ProtectedData).
 * Never returns raw credential values to the renderer or writes plaintext keys
 * to jarvis.config.json or logs.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import platform from "../platform.cjs";
const { dpapiEncrypt, dpapiDecrypt } = platform;

export type CredentialSource = "env" | "secure_store" | "memory" | "none";

export interface CredentialStatus {
  name: string;
  label: string;
  configured: boolean;
  source: CredentialSource;
  provider: string;
  freeTierNote: string;
}

export const KNOWN_CREDENTIALS: Array<{
  name: string;
  label: string;
  provider: string;
  freeTierNote: string;
}> = [
  {
    name: "TELEGRAM_BOT_TOKEN",
    label: "Telegram bot token",
    provider: "telegram",
    freeTierNote: "Dedicated private bot. Pair separately in Mission control.",
  },
  {
    name: "GROQ_API_KEY",
    label: "Groq API Key",
    provider: "groq",
    freeTierNote: "Used for GPT-OSS 120B router, Qwen 3.8 27B, GPT-OSS 20B (free tier)",
  },
  {
    name: "NVIDIA_API_KEY",
    label: "NVIDIA NIM API Key",
    provider: "nvidia",
    freeTierNote: "Optional free fallback for Nemotron 3.5 Lightning (build.nvidia.com)",
  },
];

const memoryVault = new Map<string, string>();
let envLoaded = false;

function getSecureStorePath(dataDir?: string): string {
  const base = dataDir || platform.secretDir;
  return path.join(base, "credentials.dpapi.json");
}

function isAllowedKeyName(name: string): boolean {
  return /^[A-Z][A-Z0-9_]{2,63}$/.test(name);
}

/**
 * Safely load a .env file into process.env without overriding existing env vars
 * and without ever logging secret values.
 */
export function loadDotEnvIfPresent(envPath: string = path.join(process.cwd(), ".env")): number {
  if (envLoaded && envPath === path.join(process.cwd(), ".env")) return 0;
  if (!fs.existsSync(envPath)) return 0;
  let loaded = 0;
  try {
    const raw = fs.readFileSync(envPath, "utf-8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      if (!isAllowedKeyName(key)) continue;
      if (process.env[key] !== undefined && process.env[key] !== "") continue;
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (val) {
        process.env[key] = val;
        loaded++;
      }
    }
    if (envPath === path.join(process.cwd(), ".env")) envLoaded = true;
  } catch {
    // Non-fatal: continue without .env
  }
  return loaded;
}

function readSecureStore(storePath: string): Record<string, string> {
  try {
    if (!fs.existsSync(storePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(storePath, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export class CredentialStore {
  private readonly storePath: string;
  private decryptedCache = new Map<string, string>();
  private cacheLoaded = false;

  constructor(storeDir?: string) {
    this.storePath = getSecureStorePath(storeDir);
  }

  private ensureCache(): void {
    if (this.cacheLoaded) return;
    this.cacheLoaded = true;
    if (!fs.existsSync(this.storePath)) return;
    const raw = readSecureStore(this.storePath);
    for (const [k, v] of Object.entries(raw)) {
      if (!isAllowedKeyName(k) || typeof v !== "string") continue;
      const dec = dpapiDecrypt(v);
      if (dec) this.decryptedCache.set(k, dec);
    }
  }

  // Bot credentials are never eligible as a model provider key.
  public telegramToken() { return this.lookup("TELEGRAM_BOT_TOKEN"); }

  public get(name: string): string | undefined {
    return name === "TELEGRAM_BOT_TOKEN" ? undefined : this.lookup(name);
  }

  private lookup(name: string): string | undefined {
    if (!isAllowedKeyName(name)) return undefined;
    const mem = memoryVault.get(name);
    if (mem) return mem;
    const envVal = process.env[name];
    if (envVal && envVal.trim()) return envVal.trim();
    this.ensureCache();
    return this.decryptedCache.get(name);
  }

  public getSource(name: string): CredentialSource {
    if (!isAllowedKeyName(name)) return "none";
    if (memoryVault.get(name)) return "memory";
    if (process.env[name]?.trim()) return "env";
    this.ensureCache();
    if (this.decryptedCache.get(name)) return "secure_store";
    return "none";
  }

  public set(name: string, value: string, persist: boolean = true): { stored: boolean; source: CredentialSource; warning?: string } {
    if (!isAllowedKeyName(name)) {
      throw new Error("Invalid credential environment variable name.");
    }
    const trimmed = value.trim();
    if (!trimmed) {
      this.delete(name);
      return { stored: false, source: "none" };
    }
    memoryVault.set(name, trimmed);

    if (!persist) {
      return { stored: true, source: "memory" };
    }

    const encrypted = dpapiEncrypt(trimmed);
    if (!encrypted) {
      return {
        stored: true,
        source: "memory",
        warning: "OS encrypted credential store unavailable on this platform; key held in backend memory for this session only.",
      };
    }

    const dir = path.dirname(this.storePath);
    fs.mkdirSync(dir, { recursive: true });
    const data = readSecureStore(this.storePath);
    data[name] = encrypted;
    const tmp = `${this.storePath}.tmp.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600 });
    fs.renameSync(tmp, this.storePath);
    this.decryptedCache.set(name, trimmed);
    return { stored: true, source: "secure_store" };
  }

  public delete(name: string): void {
    if (!isAllowedKeyName(name)) return;
    memoryVault.delete(name);
    this.decryptedCache.delete(name);
    if (fs.existsSync(this.storePath)) {
      const data = readSecureStore(this.storePath);
      if (name in data) {
        delete data[name];
        fs.writeFileSync(this.storePath, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600 });
      }
    }
  }

  public listStatuses(): CredentialStatus[] {
    return KNOWN_CREDENTIALS.map((meta) => {
      const source = this.getSource(meta.name);
      return {
        name: meta.name,
        label: meta.label,
        configured: source !== "none",
        source,
        provider: meta.provider,
        freeTierNote: meta.freeTierNote,
      };
    });
  }

  public hasProviderKey(apiKeyEnv?: string): boolean {
    if (!apiKeyEnv) return false;
    return Boolean(this.get(apiKeyEnv));
  }
}

/**
 * Redact potential secrets/tokens from user request metadata before sending to cloud router.
 */
export function redactPayloadForRouter(text: string): string {
  return text
    .replace(/(?:bot)?\d{5,16}:[\w-]{20,}/g, "[REDACTED_KEY]")
    .replace(/\b(gsk_[A-Za-z0-9_-]{16,})\b/g, "[REDACTED_KEY]")
    .replace(/\b(nvapi-[A-Za-z0-9_-]{16,})\b/g, "[REDACTED_KEY]")
    .replace(/\b(sk-[A-Za-z0-9_-]{16,})\b/g, "[REDACTED_KEY]")
    .replace(/\b(xai-[A-Za-z0-9_-]{16,})\b/g, "[REDACTED_KEY]")
    .replace(/\b(ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g, "[REDACTED_TOKEN]")
    .replace(/\b(AIza[0-9A-Za-z_-]{20,})\b/g, "[REDACTED_KEY]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{12,}/gi, "$1[REDACTED]")
    .replace(/([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)\s*=\s*)['"]?[^\s'"]{6,}['"]?/gi, "$1[REDACTED]");
}
