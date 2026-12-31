/**
 * Deterministic DAG Plan Validator & Scheduler
 *
 * Represents task dependencies as a Directed Acyclic Graph (DAG):
 * - Validates coordinator-generated plans against strict schema & policy.
 * - Detects dependency cycles (Kahn's algorithm) and unknown dependency IDs.
 * - Caps max tasks and enforces max concurrent workers (default 3).
 * - Prevents overlapping file-scope reservations among concurrent tasks.
 */

import type { AgentCapability } from "../agents/types.ts";
import type { OrchestrationTaskRecord, OrchestrationTaskState } from "../database.ts";
import type { TaskCategory } from "../router/cloud_intelligence.ts";
import { scopesOverlap } from "./worktree_manager.ts";

export interface PlannedTaskSpec {
  id: string;
  title: string;
  description: string;
  taskCategory: TaskCategory;
  requiredCapabilities: AgentCapability[];
  dependencies: string[];
  fileScope: string[];
  acceptanceCriteria: string[];
  validationCommands: string[];
  difficulty?: string;
  seriousness?: string;
  scale?: string;
  assignedStationId?: string;
  assignedModelId?: string;
  assignmentReason?: string;
}

export interface OrchestrationPlanSpec {
  summary: string;
  tasks: PlannedTaskSpec[];
}

export const MAX_PLAN_TASKS = 12;

export function validateOrchestrationPlan(raw: unknown): { ok: true; plan: OrchestrationPlanSpec } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Plan must be a JSON object." };
  }
  const obj = raw as Record<string, any>;
  if (!Array.isArray(obj.tasks) || obj.tasks.length === 0) {
    return { ok: false, error: "Plan must include at least one task." };
  }
  if (obj.tasks.length > MAX_PLAN_TASKS) {
    return { ok: false, error: `Plan exceeds maximum allowed tasks (${MAX_PLAN_TASKS}).` };
  }

  const seenIds = new Set<string>();
  const tasks: PlannedTaskSpec[] = [];

  for (const item of obj.tasks) {
    if (!item || typeof item !== "object") {
      return { ok: false, error: "Each task must be an object." };
    }
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const title = typeof item.title === "string" ? item.title.trim() : "";
    const description = typeof item.description === "string" ? item.description.trim() : title;
    if (!id || !/^[a-zA-Z0-9_-]{1,40}$/.test(id)) {
      return { ok: false, error: `Invalid task id: '${id}'` };
    }
    if (seenIds.has(id)) {
      return { ok: false, error: `Duplicate task id: '${id}'` };
    }
    if (!title) {
      return { ok: false, error: `Task '${id}' is missing a title.` };
    }
    const deps = Array.isArray(item.dependencies) ? item.dependencies.filter((d: any) => typeof d === "string") : [];
    const fileScope = Array.isArray(item.fileScope)
      ? item.fileScope.map((f: any) => String(f).trim()).filter(Boolean)
      : [];
    if (fileScope.length === 0) {
      return { ok: false, error: `Task '${id}' must declare at least one fileScope entry.` };
    }

    // Reject path traversal outside repository root
    if (fileScope.some((p: string) => p.includes("..") || /^[a-zA-Z]:/.test(p) || p.startsWith("/"))) {
      return { ok: false, error: `Task '${id}' contains invalid fileScope path outside repo root.` };
    }

    seenIds.add(id);
    tasks.push({
      id,
      title: title.slice(0, 120),
      description: description.slice(0, 2000),
      taskCategory: (typeof item.taskCategory === "string" ? item.taskCategory : "code_edit") as TaskCategory,
      requiredCapabilities: Array.isArray(item.requiredCapabilities)
        ? item.requiredCapabilities.filter((c: any) => typeof c === "string")
        : ["code_edit"],
      dependencies: deps,
      fileScope,
      acceptanceCriteria: Array.isArray(item.acceptanceCriteria)
        ? item.acceptanceCriteria.map((a: any) => String(a).slice(0, 200)).slice(0, 10)
        : [],
      validationCommands: Array.isArray(item.validationCommands)
        ? item.validationCommands.map((c: any) => String(c).trim()).filter(Boolean).slice(0, 5)
        : [],
      ...(typeof item.difficulty === "string" ? { difficulty: item.difficulty } : {}),
      ...(typeof item.seriousness === "string" ? { seriousness: item.seriousness } : {}),
      ...(typeof item.scale === "string" ? { scale: item.scale } : {}),
      ...(typeof item.assignedStationId === "string" ? { assignedStationId: item.assignedStationId } : {}),
      ...(typeof item.assignedModelId === "string" ? { assignedModelId: item.assignedModelId } : {}),
      ...(typeof item.assignmentReason === "string" ? { assignmentReason: item.assignmentReason.slice(0, 200) } : {}),
    });
  }

  // Verify dependency IDs exist
  for (const t of tasks) {
    for (const dep of t.dependencies) {
      if (!seenIds.has(dep)) {
        return { ok: false, error: `Task '${t.id}' references unknown dependency '${dep}'.` };
      }
      if (dep === t.id) {
        return { ok: false, error: `Task '${t.id}' cannot depend on itself.` };
      }
    }
  }

  // Cycle detection (Kahn's algorithm)
  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const t of tasks) {
    inDegree.set(t.id, t.dependencies.length);
    for (const dep of t.dependencies) {
      const list = children.get(dep) || [];
      list.push(t.id);
      children.set(dep, list);
    }
  }
  const queue = tasks.filter((t) => (inDegree.get(t.id) || 0) === 0).map((t) => t.id);
  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    visited++;
    for (const next of children.get(cur) || []) {
      const deg = (inDegree.get(next) || 0) - 1;
      inDegree.set(next, deg);
      if (deg === 0) queue.push(next);
    }
  }
  if (visited !== tasks.length) {
    return { ok: false, error: "Orchestration plan contains a dependency cycle." };
  }

  return {
    ok: true,
    plan: {
      summary: typeof obj.summary === "string" ? obj.summary.slice(0, 400) : `Plan with ${tasks.length} task(s)`,
      tasks,
    },
  };
}

export function topologicalOrder(tasks: PlannedTaskSpec[]): PlannedTaskSpec[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const t of tasks) {
    inDegree.set(t.id, t.dependencies.length);
    for (const dep of t.dependencies) {
      const list = children.get(dep) || [];
      list.push(t.id);
      children.set(dep, list);
    }
  }
  const queue = tasks.filter((t) => (inDegree.get(t.id) || 0) === 0).map((t) => t.id);
  const result: PlannedTaskSpec[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    const task = byId.get(id);
    if (task) result.push(task);
    for (const next of children.get(id) || []) {
      const deg = (inDegree.get(next) || 0) - 1;
      inDegree.set(next, deg);
      if (deg === 0) queue.push(next);
    }
  }
  return result;
}

function parseArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export interface SchedulingTickResult {
  promotedToReady: OrchestrationTaskRecord[];
  blockedByFailure: OrchestrationTaskRecord[];
  toLaunch: OrchestrationTaskRecord[];
  allTerminal: boolean;
  hasFailedOrBlocked: boolean;
}

export function computeNextSchedule(
  tasks: OrchestrationTaskRecord[],
  opts: { maxConcurrentWorkers: number; concurrentWriteAllowed: boolean }
): SchedulingTickResult {
  const byShortId = new Map<string, OrchestrationTaskRecord>();
  for (const t of tasks) {
    byShortId.set(t.id, t);
    const shortId = t.id.includes("::") ? t.id.split("::")[1] : t.id;
    byShortId.set(shortId, t);
  }

  const running = tasks.filter((t) => t.state === "running" || t.state === "reviewing");
  const activeScopes: string[][] = running.map((t) => parseArray(t.file_scope_json));
  const effectiveMax = opts.concurrentWriteAllowed ? Math.max(1, opts.maxConcurrentWorkers) : 1;
  let slots = Math.max(0, effectiveMax - running.length);

  const promotedToReady: OrchestrationTaskRecord[] = [];
  const blockedByFailure: OrchestrationTaskRecord[] = [];
  const toLaunch: OrchestrationTaskRecord[] = [];

  for (const t of tasks) {
    if (t.state !== "pending" && t.state !== "blocked" && t.state !== "ready") continue;
    const deps = parseArray(t.dependencies_json);
    const depRecords = deps.map((d) => byShortId.get(d));
    const anyFailed = depRecords.some((d) => d && (d.state === "failed" || d.state === "cancelled"));
    const allCompleted = depRecords.every((d) => d && d.state === "completed" && d.integrated === 1);

    if (anyFailed) {
      if (t.state !== "blocked") blockedByFailure.push(t);
      continue;
    }

    if (allCompleted) {
      if (t.state === "pending" || t.state === "blocked") {
        promotedToReady.push(t);
      }
      if (slots > 0) {
        const myScope = parseArray(t.file_scope_json);
        const conflicts = activeScopes.some((existing) => scopesOverlap(existing, myScope));
        if (!conflicts) {
          toLaunch.push(t);
          activeScopes.push(myScope);
          slots--;
        }
      }
    }
  }

  const terminalStates = new Set<OrchestrationTaskState>(["completed", "failed", "cancelled", "awaiting_approval"]);
  const allTerminal = tasks.length > 0 && tasks.every((t) => terminalStates.has(t.state));
  const hasFailedOrBlocked = tasks.some((t) => t.state === "failed" || t.state === "blocked" || t.state === "awaiting_approval");

  return { promotedToReady, blockedByFailure, toLaunch, allTerminal, hasFailedOrBlocked };
}
