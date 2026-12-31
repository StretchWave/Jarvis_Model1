/**
 * Universal Coding-Agent Adapter Interface
 *
 * Abstracts all supported coding stations:
 * - opencode
 * - antigravity
 * - codex
 * - deepai-code
 * - adcode
 * - freebuff
 */

export type StationId = "opencode" | "antigravity" | "codex" | "deepai-code" | "adcode" | "freebuff";

export type AutomationMode = "automated" | "read_only" | "manual_only";

export type AuthState = "authenticated" | "unauthenticated" | "unknown";

export type AvailabilityState = "available" | "unavailable" | "manual_only" | "degraded";

export type CostTier = "free" | "subscription" | "paid" | "unknown";

export type AgentCapability =
  | "code_edit"
  | "code_review"
  | "planning"
  | "debugging"
  | "refactoring"
  | "testing"
  | "frontend"
  | "backend"
  | "architecture"
  | "shell"
  | "git"
  | "read_only"
  | "reasoning";

export interface InstallationStatus {
  installed: boolean;
  executablePath?: string;
  version?: string;
  details?: string;
}

export interface AuthStatus {
  status: AuthState;
  accountHint?: string;
  details?: string;
}

export interface QuotaWindow {
  label: string;
  remainingPct: number;
  resetsAt?: string;
}

export interface QuotaInfo {
  known: boolean;
  /** Strictly null when unknown. Never fabricate percentages or assume unlimited. */
  remainingPct: number | null;
  checkedAt?: string;
  resetsAt?: string;
  windows?: QuotaWindow[];
  note?: string;
}

export interface DiscoveredModel {
  stationId: StationId;
  providerId: string;
  modelId: string;
  displayName: string;
  capabilities: AgentCapability[];
  costTier: CostTier;
  quota?: QuotaInfo;
  metadata?: Record<string, unknown>;
}

export interface AgentTaskRequest {
  prompt: string;
  modelId?: string;
  providerId?: string;
  workspace: string;
  readOnly?: boolean;
  sessionRef?: string;
  jarvisSessionId?: string;
  projectId?: string;
  runRef?: string;
  timeoutMs?: number;
  capabilitiesRequired?: AgentCapability[];
  /** Hint from explicit follow-up detection */
  codingFollowup?: boolean;
  /** Set true ONLY after explicit one-time user confirmation for elevated CLI mode. */
  elevated?: boolean;
}

export type AgentTaskEvent =
  | { type: "progress"; message: string; sessionRef?: string }
  | { type: "tool"; name: string; status: "started" | "running" | "completed"; details?: string }
  | { type: "token"; text: string }
  | { type: "confirm_required"; action: string; details: string; requestId: string; sessionRef?: string; resources?: string[] }
  | { type: "done"; fullText: string; sessionRef?: string }
  | { type: "error"; error: string };

export interface AgentTaskResult {
  runRef: string;
  status: "completed" | "failed" | "cancelled" | "unknown";
  outputText?: string;
  sessionRef?: string;
  error?: string;
}

export interface CodingAgentAdapter {
  readonly stationId: StationId;
  readonly displayName: string;
  readonly automationMode: AutomationMode;
  detectInstallation(): Promise<InstallationStatus>;
  checkAuth(): Promise<AuthStatus>;
  discoverModels(signal?: AbortSignal): Promise<DiscoveredModel[]>;
  getCapabilities(): AgentCapability[];
  getQuota(signal?: AbortSignal): Promise<QuotaInfo>;
  executeTask(req: AgentTaskRequest, signal?: AbortSignal): AsyncIterable<AgentTaskEvent>;
  resumeSession?(sessionRef: string, req: AgentTaskRequest, signal?: AbortSignal): AsyncIterable<AgentTaskEvent>;
  cancel?(runRef: string): Promise<void>;
  collectResult?(runRef: string): Promise<AgentTaskResult | null>;
}

export function buildModelRegistryId(stationId: StationId, providerId: string, modelId: string): string {
  return `${stationId}:${providerId}:${modelId}`;
}
