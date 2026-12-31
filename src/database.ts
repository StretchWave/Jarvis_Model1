import { OwnerDesk } from "./owner_desk.ts";
import { UsageLedger } from "./router/usage.ts";
import { MissionStore, migrateMissions } from "./missions.ts";
import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { Logger } from "./logger.ts";

export interface UserRecord {
  id: string;
  name: string;
  title: string;
  created_at: number;
}

export interface PreferenceRecord {
  key: string;
  value: string;
  updated_at: number;
}

export interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  description?: string;
  created_at: number;
  last_active: number;
}

export interface MemoryRecord {
  id: string;
  category: "personal" | "project" | "decision" | "fact" | "rule";
  key: string;
  content: string;
  importance: number; // 1 to 5
  project_id?: string;
  created_at: number;
  updated_at: number;
}

export interface TaskRecord {
  id: string;
  title: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
  project_id?: string;
  details?: string;
  created_at: number;
  updated_at: number;
}

export interface JarvisSessionRecord {
  id: string;
  title: string;
  category: "general" | "coding" | "project" | "research" | "temporary";
  project_id?: string;
  opencode_session_id?: string;
  created_at: number;
  updated_at: number;
  status: "active" | "archived";
}

export interface ToolHistoryRecord {
  id: string;
  session_id?: string;
  tool_name: string;
  category: string;
  input_params: string;
  output_result?: string;
  status: "success" | "error" | "denied";
  latency_ms: number;
  created_at: number;
}

export interface AuditLogRecord {
  id: string;
  action: string;
  severity: "safe" | "confirm" | "dangerous";
  details: string;
  confirmed_by?: string;
  created_at: number;
}

export interface ConversationTurnRecord {
  id: string;
  session_id: string;
  role: "user" | "assistant";
  content: string;
  route?: string;
  created_at: number;
}

export interface TaskRunRecord {
  id: string;
  session_id: string;
  route: string;
  model_provider?: string;
  status: "running" | "completed" | "failed" | "cancelled";
  start_time: number;
  end_time?: number;
  current_operation?: string;
  tool_events: string;
  error?: string;
  result?: string;
}

export interface ArtifactRecord {
  id: string;
  run_id: string;
  session_id: string;
  type: string;
  path?: string;
  description: string;
  content?: string;
  created_at: number;
}

export interface ReminderRecord {
  id: string;
  title: string;
  trigger_at: number;
  session_id?: string;
  status: "pending" | "fired" | "cancelled";
  created_at: number;
}

export interface AgentStationRecord {
  id: string;
  display_name: string;
  automation_mode: "automated" | "read_only" | "manual_only";
  installed: number;
  executable_path?: string | null;
  auth_status: "authenticated" | "unauthenticated" | "unknown";
  availability_status: "available" | "unavailable" | "manual_only" | "degraded";
  capabilities_json: string;
  quota_json?: string | null;
  details?: string | null;
  last_checked_at: number;
}

export interface ModelRegistryRecord {
  id: string;
  station_id: string;
  provider_id: string;
  model_id: string;
  display_name: string;
  capabilities_json: string;
  auth_status: "authenticated" | "unauthenticated" | "unknown";
  availability_status: "available" | "unavailable" | "manual_only" | "degraded";
  cost_tier: "free" | "subscription" | "paid" | "unknown";
  usage_limits_json?: string | null;
  remaining_quota_pct?: number | null;
  quota_checked_at?: number | null;
  quota_resets_at?: number | null;
  cooldown_until?: number | null;
  last_success_at?: number | null;
  avg_latency_ms?: number | null;
  total_runs: number;
  success_runs: number;
  category_perf_json: string;
  updated_at: number;
}

export interface ModelOutcomeRecord {
  id: string;
  model_registry_id: string;
  station_id: string;
  task_category: string;
  success: number;
  latency_ms: number;
  error?: string | null;
  created_at: number;
}

export interface RouterTelemetryRecord {
  id: string;
  provider: string;
  model: string;
  status: "ok" | "timeout" | "rate_limited" | "invalid_schema" | "invalid_selection" | "error" | "cache_hit" | "deterministic";
  latency_ms: number;
  fallback_depth: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  error?: string | null;
  created_at: number;
}

export interface ProviderUsageRecord {
  provider_id: string;
  model_id: string;
  day_bucket: string;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  rate_limit_hits: number;
  cooldown_until?: number | null;
  updated_at: number;
}

export interface OrchestrationRecord {
  id: string;
  session_id: string;
  project_id?: string | null;
  goal: string;
  status: "planning" | "ready" | "running" | "awaiting_approval" | "reviewing" | "completed" | "failed" | "cancelled";
  coordinator_station?: string | null;
  coordinator_model?: string | null;
  repo_root?: string | null;
  is_git_repo: number;
  base_commit?: string | null;
  integration_branch?: string | null;
  integration_worktree?: string | null;
  main_branch?: string | null;
  approval_status: "none" | "pending" | "approved" | "rejected";
  plan_json?: string | null;
  dirty_warning?: string | null;
  error?: string | null;
  created_at: number;
  updated_at: number;
}

export type OrchestrationTaskState =
  | "pending"
  | "blocked"
  | "ready"
  | "running"
  | "awaiting_approval"
  | "reviewing"
  | "completed"
  | "failed"
  | "cancelled";

export interface OrchestrationTaskRecord {
  id: string;
  orchestration_id: string;
  title: string;
  description: string;
  task_category: string;
  required_capabilities_json: string;
  dependencies_json: string;
  file_scope_json: string;
  acceptance_criteria_json: string;
  validation_commands_json: string;
  state: OrchestrationTaskState;
  assigned_station?: string | null;
  assigned_model?: string | null;
  branch_name?: string | null;
  worktree_path?: string | null;
  base_commit?: string | null;
  diff_summary?: string | null;
  changed_files_json?: string | null;
  unauthorized_files_json?: string | null;
  validation_output?: string | null;
  output_text?: string | null;
  integrated: number;
  error?: string | null;
  attempts: number;
  started_at?: number | null;
  finished_at?: number | null;
  updated_at: number;
}

export interface OrchestrationEventRecord {
  id: string;
  orchestration_id: string;
  task_id?: string | null;
  event_type: string;
  summary: string;
  payload_json?: string | null;
  created_at: number;
}

export interface FileReservationRecord {
  orchestration_id: string;
  task_id: string;
  pattern: string;
  created_at: number;
}

export class Database {
  private db: DatabaseSync;
  public readonly usage:UsageLedger;
  public readonly missions: MissionStore;
  public readonly desk: OwnerDesk;
  private logger: Logger;

  constructor(dbPath: string, logger: Logger) {
    this.logger = logger.forComponent("Database");
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.logger.info(`Opened SQLite database at ${dbPath}`);
    try {
      this.initSchema();
      migrateMissions(this.db);
      this.usage=new UsageLedger(this.db);
      this.missions = new MissionStore(this.db);
      this.desk = new OwnerDesk(this.db,this.missions);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        title TEXT DEFAULT 'Sir',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS preferences (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        description TEXT,
        created_at INTEGER NOT NULL,
        last_active INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        key TEXT NOT NULL,
        content TEXT NOT NULL,
        importance INTEGER DEFAULT 3,
        project_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        project_id TEXT,
        details TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS conversation_summaries (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        turns_count INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jarvis_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        category TEXT NOT NULL,
        project_id TEXT,
        opencode_session_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        status TEXT DEFAULT 'active'
      );

      CREATE TABLE IF NOT EXISTS tool_history (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        tool_name TEXT NOT NULL,
        category TEXT NOT NULL,
        input_params TEXT NOT NULL,
        output_result TEXT,
        status TEXT NOT NULL,
        latency_ms REAL NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        severity TEXT NOT NULL,
        details TEXT NOT NULL,
        confirmed_by TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS conversation_turns (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        route TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_runs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        route TEXT NOT NULL,
        model_provider TEXT,
        status TEXT NOT NULL,
        start_time INTEGER NOT NULL,
        end_time INTEGER,
        current_operation TEXT,
        tool_events TEXT,
        error TEXT,
        result TEXT
      );

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        path TEXT,
        description TEXT NOT NULL,
        content TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS reminders (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        trigger_at INTEGER NOT NULL,
        session_id TEXT,
        status TEXT DEFAULT 'pending',
        created_at INTEGER NOT NULL
      );

      -- Multi-agent orchestration & intelligent routing schema (additive migrations)
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_stations (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        automation_mode TEXT NOT NULL,
        installed INTEGER NOT NULL DEFAULT 0,
        executable_path TEXT,
        auth_status TEXT NOT NULL DEFAULT 'unknown',
        availability_status TEXT NOT NULL DEFAULT 'unavailable',
        capabilities_json TEXT NOT NULL DEFAULT '[]',
        quota_json TEXT,
        details TEXT,
        last_checked_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS model_registry (
        id TEXT PRIMARY KEY,
        station_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        capabilities_json TEXT NOT NULL DEFAULT '[]',
        auth_status TEXT NOT NULL DEFAULT 'unknown',
        availability_status TEXT NOT NULL DEFAULT 'unavailable',
        cost_tier TEXT NOT NULL DEFAULT 'unknown',
        usage_limits_json TEXT,
        remaining_quota_pct REAL,
        quota_checked_at INTEGER,
        quota_resets_at INTEGER,
        cooldown_until INTEGER,
        last_success_at INTEGER,
        avg_latency_ms REAL,
        total_runs INTEGER NOT NULL DEFAULT 0,
        success_runs INTEGER NOT NULL DEFAULT 0,
        category_perf_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS model_outcomes (
        id TEXT PRIMARY KEY,
        model_registry_id TEXT NOT NULL,
        station_id TEXT NOT NULL,
        task_category TEXT NOT NULL,
        success INTEGER NOT NULL,
        latency_ms REAL NOT NULL,
        error TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS router_telemetry (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        status TEXT NOT NULL,
        latency_ms REAL NOT NULL,
        fallback_depth INTEGER NOT NULL DEFAULT 0,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS provider_usage (
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        day_bucket TEXT NOT NULL,
        requests INTEGER NOT NULL DEFAULT 0,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        rate_limit_hits INTEGER NOT NULL DEFAULT 0,
        cooldown_until INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (provider_id, model_id, day_bucket)
      );

      CREATE TABLE IF NOT EXISTS orchestrations (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        project_id TEXT,
        goal TEXT NOT NULL,
        status TEXT NOT NULL,
        coordinator_station TEXT,
        coordinator_model TEXT,
        repo_root TEXT,
        is_git_repo INTEGER NOT NULL DEFAULT 0,
        base_commit TEXT,
        integration_branch TEXT,
        integration_worktree TEXT,
        main_branch TEXT,
        approval_status TEXT NOT NULL DEFAULT 'none',
        plan_json TEXT,
        dirty_warning TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS orchestration_tasks (
        id TEXT PRIMARY KEY,
        orchestration_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        task_category TEXT NOT NULL,
        required_capabilities_json TEXT NOT NULL DEFAULT '[]',
        dependencies_json TEXT NOT NULL DEFAULT '[]',
        file_scope_json TEXT NOT NULL DEFAULT '[]',
        acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
        validation_commands_json TEXT NOT NULL DEFAULT '[]',
        state TEXT NOT NULL,
        assigned_station TEXT,
        assigned_model TEXT,
        branch_name TEXT,
        worktree_path TEXT,
        base_commit TEXT,
        diff_summary TEXT,
        changed_files_json TEXT,
        unauthorized_files_json TEXT,
        validation_output TEXT,
        output_text TEXT,
        integrated INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER,
        finished_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS orchestration_events (
        id TEXT PRIMARY KEY,
        orchestration_id TEXT NOT NULL,
        task_id TEXT,
        event_type TEXT NOT NULL,
        summary TEXT NOT NULL,
        payload_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS file_reservations (
        orchestration_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        pattern TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (orchestration_id, task_id, pattern)
      );
    `);

    this.db
      .prepare("INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
      .run(2, "cloud_intelligence_and_multi_agent_orchestration", Date.now());
    this.logger.debug("Database schema initialized successfully.");
  }

  // Session operations
  public createSession(session: JarvisSessionRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO jarvis_sessions (id, title, category, project_id, opencode_session_id, created_at, updated_at, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      session.id,
      session.title || "Untitled Session",
      session.category || "general",
      session.project_id || null,
      session.opencode_session_id || null,
      session.created_at || Date.now(),
      session.updated_at || Date.now(),
      session.status || "active"
    );
  }

  public listProjects(): ProjectRecord[] {
    return this.db.prepare("SELECT * FROM projects ORDER BY last_active DESC, name ASC").all() as unknown as ProjectRecord[];
  }

  public getSession(id: string): JarvisSessionRecord | null {
    const stmt = this.db.prepare("SELECT * FROM jarvis_sessions WHERE id = ?");
    const row = stmt.get(id) as any;
    return row || null;
  }

  public listSessions(status: string = "active"): JarvisSessionRecord[] {
    const stmt = this.db.prepare("SELECT * FROM jarvis_sessions WHERE status = ? ORDER BY updated_at DESC");
    return stmt.all(status) as any[];
  }

  public updateSessionOpencodeId(sessionId: string, opencodeId: string): void {
    const stmt = this.db.prepare("UPDATE jarvis_sessions SET opencode_session_id = ?, updated_at = ? WHERE id = ?");
    stmt.run(opencodeId, Date.now(), sessionId);
  }

  public updateSessionProject(sessionId: string, projectId: string | null): boolean {
    const res = this.db
      .prepare("UPDATE jarvis_sessions SET project_id = ?, updated_at = ? WHERE id = ?")
      .run(projectId, Date.now(), sessionId);
    return Number(res.changes) > 0;
  }

  // Memories
  public addMemory(mem: MemoryRecord): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO memories (id, category, key, content, importance, project_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(mem.id, mem.category, mem.key, mem.content, mem.importance, mem.project_id || null, mem.created_at, mem.updated_at);
  }

  public getRelevantMemories(query: string, projectId?: string, limit = 5): MemoryRecord[] {
    let sql = "SELECT * FROM memories";
    const params: any[] = [];
    if (projectId) {
      sql += " WHERE (project_id = ? OR project_id IS NULL)";
      params.push(projectId);
    }
    sql += " ORDER BY importance DESC, updated_at DESC LIMIT ?";
    params.push(limit);

    const stmt = this.db.prepare(sql);
    return stmt.all(...params) as any[];
  }

  // Tool History & Audit
  public recordToolHistory(rec: ToolHistoryRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO tool_history (id, session_id, tool_name, category, input_params, output_result, status, latency_ms, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      rec.id,
      rec.session_id || null,
      rec.tool_name,
      rec.category,
      rec.input_params,
      rec.output_result || null,
      rec.status,
      rec.latency_ms,
      rec.created_at
    );
  }

  public logAudit(rec: AuditLogRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO audit_logs (id, action, severity, details, confirmed_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    stmt.run(rec.id, rec.action, rec.severity, rec.details, rec.confirmed_by || null, rec.created_at);
  }

  // Conversation Turns
  public recordConversationTurn(rec: ConversationTurnRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO conversation_turns (id, session_id, role, content, route, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    stmt.run(rec.id, rec.session_id, rec.role, rec.content, rec.route || null, rec.created_at);
    this.db.prepare("UPDATE jarvis_sessions SET updated_at = MAX(updated_at, ?) WHERE id = ?").run(rec.created_at, rec.session_id);
  }

  public getRecentConversationTurns(sessionId: string, limit: number = 6): ConversationTurnRecord[] {
    const stmt = this.db.prepare(`
      SELECT id, session_id, role, content, route, created_at FROM (
        SELECT *, rowid AS turn_order FROM conversation_turns
        WHERE session_id = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?
      ) ORDER BY created_at ASC, turn_order ASC
    `);
    return stmt.all(sessionId, limit) as unknown as ConversationTurnRecord[];
  }

  public clearConversationTurns(sessionId: string): void {
    const stmt = this.db.prepare("DELETE FROM conversation_turns WHERE session_id = ?");
    stmt.run(sessionId);
  }

  public renameSession(sessionId: string, title: string): boolean {
    const res = this.db
      .prepare("UPDATE jarvis_sessions SET title = ?, updated_at = ? WHERE id = ?")
      .run(title.trim().slice(0, 120) || "Conversation", Date.now(), sessionId);
    return Number(res.changes) > 0;
  }

  public deleteSession(sessionId: string): boolean {
    this.db.prepare("DELETE FROM conversation_turns WHERE session_id = ?").run(sessionId);
    this.db.prepare("DELETE FROM conversation_summaries WHERE session_id = ?").run(sessionId);
    const res = this.db.prepare("DELETE FROM jarvis_sessions WHERE id = ?").run(sessionId);
    return Number(res.changes) > 0;
  }

  public clearAllChatHistory(includeRuns: boolean = false): { turns: number; sessions: number; runs: number } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const turns = Number(this.db.prepare("DELETE FROM conversation_turns").run().changes);
      this.db.prepare("DELETE FROM conversation_summaries").run();
      const sessions = Number(this.db.prepare("DELETE FROM jarvis_sessions").run().changes);
      let runs = 0;
      if (includeRuns) {
        runs = Number(this.db.prepare("DELETE FROM task_runs").run().changes);
        this.db.prepare("DELETE FROM tool_history").run();
      }
      this.db.exec("COMMIT");
      return { turns, sessions, runs };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  public deleteTask(taskId: string): boolean {
    return Number(this.db.prepare("DELETE FROM tasks WHERE id = ?").run(taskId).changes) > 0;
  }

  public deleteMemory(memoryId: string): boolean {
    return Number(this.db.prepare("DELETE FROM memories WHERE id = ?").run(memoryId).changes) > 0;
  }

  public deleteProject(projectId: string): boolean {
    return Number(this.db.prepare("DELETE FROM projects WHERE id = ?").run(projectId).changes) > 0;
  }

  // Task Runs & Run Inspector
  public createTaskRun(rec: TaskRunRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO task_runs (id, session_id, route, model_provider, status, start_time, end_time, current_operation, tool_events, error, result)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      rec.id,
      rec.session_id,
      rec.route,
      rec.model_provider || null,
      rec.status,
      rec.start_time,
      rec.end_time || null,
      rec.current_operation || null,
      rec.tool_events,
      rec.error || null,
      rec.result || null
    );
  }

  public updateTaskRun(rec: Partial<TaskRunRecord> & { id: string }): void {
    const existing = this.getTaskRun(rec.id);
    if (!existing) return;
    const merged = { ...existing, ...rec };
    const stmt = this.db.prepare(`
      UPDATE task_runs
      SET status = ?, end_time = ?, current_operation = ?, tool_events = ?, error = ?, result = ?
      WHERE id = ?
    `);
    stmt.run(
      merged.status,
      merged.end_time || null,
      merged.current_operation || null,
      merged.tool_events,
      merged.error || null,
      merged.result || null,
      merged.id
    );
  }

  public getTaskRun(id: string): TaskRunRecord | null {
    const stmt = this.db.prepare("SELECT * FROM task_runs WHERE id = ?");
    return (stmt.get(id) as any) || null;
  }

  public getActiveTaskRun(sessionId: string): TaskRunRecord | null {
    const stmt = this.db.prepare(
      "SELECT * FROM task_runs WHERE session_id = ? AND status = 'running' ORDER BY start_time DESC LIMIT 1"
    );
    return (stmt.get(sessionId) as any) || null;
  }

  public listTaskRuns(sessionId?: string, limit: number = 20): TaskRunRecord[] {
    if (sessionId) {
      const stmt = this.db.prepare("SELECT * FROM task_runs WHERE session_id = ? ORDER BY start_time DESC LIMIT ?");
      return stmt.all(sessionId, limit) as unknown as TaskRunRecord[];
    }
    const stmt = this.db.prepare("SELECT * FROM task_runs ORDER BY start_time DESC LIMIT ?");
    return stmt.all(limit) as unknown as TaskRunRecord[];
  }

  // Artifacts
  public recordArtifact(rec: ArtifactRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO artifacts (id, run_id, session_id, type, path, description, content, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      rec.id,
      rec.run_id,
      rec.session_id,
      rec.type,
      rec.path || null,
      rec.description,
      rec.content || null,
      rec.created_at
    );
  }

  public getArtifact(id: string): ArtifactRecord | null {
    const stmt = this.db.prepare("SELECT * FROM artifacts WHERE id = ?");
    return (stmt.get(id) as any) || null;
  }

  public listArtifacts(sessionId?: string, runId?: string, limit: number = 50): ArtifactRecord[] {
    let sql = "SELECT * FROM artifacts WHERE 1=1";
    const params: any[] = [];
    if (sessionId) {
      sql += " AND session_id = ?";
      params.push(sessionId);
    }
    if (runId) {
      sql += " AND run_id = ?";
      params.push(runId);
    }
    sql += " ORDER BY created_at DESC LIMIT ?";
    params.push(limit);
    const stmt = this.db.prepare(sql);
    return stmt.all(...params) as unknown as ArtifactRecord[];
  }

  // Reminders
  public recordReminder(rec: ReminderRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO reminders (id, title, trigger_at, session_id, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    stmt.run(rec.id, rec.title, rec.trigger_at, rec.session_id || null, rec.status, rec.created_at);
  }

  public getPendingReminders(now: number = Date.now()): ReminderRecord[] {
    const stmt = this.db.prepare(`
      SELECT * FROM reminders
      WHERE status = 'pending' AND trigger_at <= ?
      ORDER BY trigger_at ASC
    `);
    return stmt.all(now) as unknown as ReminderRecord[];
  }

  public listReminders(status?: "pending" | "fired" | "cancelled", limit: number = 50): ReminderRecord[] {
    if (status) {
      const stmt = this.db.prepare("SELECT * FROM reminders WHERE status = ? ORDER BY trigger_at ASC LIMIT ?");
      return stmt.all(status, limit) as unknown as ReminderRecord[];
    }
    const stmt = this.db.prepare("SELECT * FROM reminders ORDER BY trigger_at ASC LIMIT ?");
    return stmt.all(limit) as unknown as ReminderRecord[];
  }

  public updateReminderStatus(id: string, status: "pending" | "fired" | "cancelled"): void {
    const stmt = this.db.prepare("UPDATE reminders SET status = ? WHERE id = ?");
    stmt.run(status, id);
  }

  public deleteReminder(id: string): void {
    const stmt = this.db.prepare("DELETE FROM reminders WHERE id = ?");
    stmt.run(id);
  }

  // =========================================================================
  // Agent Stations & Intelligent Model Registry
  // =========================================================================

  public upsertAgentStation(rec: AgentStationRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO agent_stations
         (id, display_name, automation_mode, installed, executable_path, auth_status, availability_status, capabilities_json, quota_json, details, last_checked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.id,
        rec.display_name,
        rec.automation_mode,
        rec.installed ? 1 : 0,
        rec.executable_path ?? null,
        rec.auth_status,
        rec.availability_status,
        rec.capabilities_json,
        rec.quota_json ?? null,
        rec.details ?? null,
        rec.last_checked_at
      );
  }

  public listAgentStations(): AgentStationRecord[] {
    return this.db.prepare("SELECT * FROM agent_stations ORDER BY display_name ASC").all() as unknown as AgentStationRecord[];
  }

  public upsertModelRegistry(rec: ModelRegistryRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO model_registry
         (id, station_id, provider_id, model_id, display_name, capabilities_json, auth_status, availability_status, cost_tier,
          usage_limits_json, remaining_quota_pct, quota_checked_at, quota_resets_at, cooldown_until,
          last_success_at, avg_latency_ms, total_runs, success_runs, category_perf_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.id,
        rec.station_id,
        rec.provider_id,
        rec.model_id,
        rec.display_name,
        rec.capabilities_json,
        rec.auth_status,
        rec.availability_status,
        rec.cost_tier,
        rec.usage_limits_json ?? null,
        rec.remaining_quota_pct ?? null,
        rec.quota_checked_at ?? null,
        rec.quota_resets_at ?? null,
        rec.cooldown_until ?? null,
        rec.last_success_at ?? null,
        rec.avg_latency_ms ?? null,
        rec.total_runs,
        rec.success_runs,
        rec.category_perf_json,
        rec.updated_at
      );
  }

  public getModelRegistry(id: string): ModelRegistryRecord | null {
    const row = this.db.prepare("SELECT * FROM model_registry WHERE id = ?").get(id) as unknown as ModelRegistryRecord | undefined;
    return row || null;
  }

  public listModelRegistry(stationId?: string): ModelRegistryRecord[] {
    if (stationId) {
      return this.db
        .prepare("SELECT * FROM model_registry WHERE station_id = ? ORDER BY display_name ASC")
        .all(stationId) as unknown as ModelRegistryRecord[];
    }
    return this.db.prepare("SELECT * FROM model_registry ORDER BY station_id ASC, display_name ASC").all() as unknown as ModelRegistryRecord[];
  }

  public recordModelOutcome(rec: ModelOutcomeRecord): void {
    this.db
      .prepare(
        `INSERT INTO model_outcomes (id, model_registry_id, station_id, task_category, success, latency_ms, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.id,
        rec.model_registry_id,
        rec.station_id,
        rec.task_category,
        rec.success ? 1 : 0,
        rec.latency_ms,
        rec.error ?? null,
        rec.created_at
      );
  }

  // =========================================================================
  // Router Telemetry & Provider Usage
  // =========================================================================

  public recordRouterTelemetry(rec: RouterTelemetryRecord): void {
    this.db
      .prepare(
        `INSERT INTO router_telemetry
         (id, provider, model, status, latency_ms, fallback_depth, prompt_tokens, completion_tokens, total_tokens, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.id,
        rec.provider,
        rec.model,
        rec.status,
        rec.latency_ms,
        rec.fallback_depth,
        rec.prompt_tokens,
        rec.completion_tokens,
        rec.total_tokens,
        rec.error ?? null,
        rec.created_at
      );
  }

  public listRouterTelemetry(limit: number = 200): RouterTelemetryRecord[] {
    return this.db
      .prepare("SELECT * FROM router_telemetry ORDER BY created_at DESC LIMIT ?")
      .all(limit) as unknown as RouterTelemetryRecord[];
  }

  public addProviderUsage(params: {
    providerId: string;
    modelId: string;
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    rateLimitHit?: boolean;
    cooldownUntil?: number | null;
    now?: number;
  }): void {
    const now = params.now ?? Date.now();
    const dayBucket = new Date(now).toISOString().slice(0, 10);
    const existing = this.db
      .prepare("SELECT * FROM provider_usage WHERE provider_id = ? AND model_id = ? AND day_bucket = ?")
      .get(params.providerId, params.modelId, dayBucket) as unknown as ProviderUsageRecord | undefined;

    if (existing) {
      const nextCooldown =
        params.cooldownUntil !== undefined
          ? Math.max(existing.cooldown_until ?? 0, params.cooldownUntil ?? 0) || null
          : existing.cooldown_until ?? null;
      this.db
        .prepare(
          `UPDATE provider_usage
           SET requests = requests + 1,
               prompt_tokens = prompt_tokens + ?,
               completion_tokens = completion_tokens + ?,
               total_tokens = total_tokens + ?,
               rate_limit_hits = rate_limit_hits + ?,
               cooldown_until = ?,
               updated_at = ?
           WHERE provider_id = ? AND model_id = ? AND day_bucket = ?`
        )
        .run(
          params.promptTokens ?? 0,
          params.completionTokens ?? 0,
          params.totalTokens ?? 0,
          params.rateLimitHit ? 1 : 0,
          nextCooldown,
          now,
          params.providerId,
          params.modelId,
          dayBucket
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO provider_usage
           (provider_id, model_id, day_bucket, requests, prompt_tokens, completion_tokens, total_tokens, rate_limit_hits, cooldown_until, updated_at)
           VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          params.providerId,
          params.modelId,
          dayBucket,
          params.promptTokens ?? 0,
          params.completionTokens ?? 0,
          params.totalTokens ?? 0,
          params.rateLimitHit ? 1 : 0,
          params.cooldownUntil ?? null,
          now
        );
    }
  }

  public listProviderUsage(dayBucket?: string): ProviderUsageRecord[] {
    if (dayBucket) {
      return this.db
        .prepare("SELECT * FROM provider_usage WHERE day_bucket = ? ORDER BY provider_id ASC, model_id ASC")
        .all(dayBucket) as unknown as ProviderUsageRecord[];
    }
    return this.db
      .prepare("SELECT * FROM provider_usage ORDER BY day_bucket DESC, provider_id ASC, model_id ASC LIMIT 100")
      .all() as unknown as ProviderUsageRecord[];
  }

  // =========================================================================
  // Multi-Agent Orchestrations, DAG Tasks, Events & File Reservations
  // =========================================================================

  public upsertOrchestration(rec: OrchestrationRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO orchestrations
         (id, session_id, project_id, goal, status, coordinator_station, coordinator_model, repo_root, is_git_repo,
          base_commit, integration_branch, integration_worktree, main_branch, approval_status, plan_json, dirty_warning, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.id,
        rec.session_id,
        rec.project_id ?? null,
        rec.goal,
        rec.status,
        rec.coordinator_station ?? null,
        rec.coordinator_model ?? null,
        rec.repo_root ?? null,
        rec.is_git_repo ? 1 : 0,
        rec.base_commit ?? null,
        rec.integration_branch ?? null,
        rec.integration_worktree ?? null,
        rec.main_branch ?? null,
        rec.approval_status,
        rec.plan_json ?? null,
        rec.dirty_warning ?? null,
        rec.error ?? null,
        rec.created_at,
        rec.updated_at
      );
  }

  public getOrchestration(id: string): OrchestrationRecord | null {
    return (
      (this.db.prepare("SELECT * FROM orchestrations WHERE id = ?").get(id) as unknown as OrchestrationRecord | undefined) ||
      null
    );
  }

  public listOrchestrations(limit: number = 30): OrchestrationRecord[] {
    return this.db
      .prepare("SELECT * FROM orchestrations ORDER BY updated_at DESC LIMIT ?")
      .all(limit) as unknown as OrchestrationRecord[];
  }

  public upsertOrchestrationTask(rec: OrchestrationTaskRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO orchestration_tasks
         (id, orchestration_id, title, description, task_category, required_capabilities_json, dependencies_json,
          file_scope_json, acceptance_criteria_json, validation_commands_json, state, assigned_station, assigned_model,
          branch_name, worktree_path, base_commit, diff_summary, changed_files_json, unauthorized_files_json,
          validation_output, output_text, integrated, error, attempts, started_at, finished_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.id,
        rec.orchestration_id,
        rec.title,
        rec.description,
        rec.task_category,
        rec.required_capabilities_json,
        rec.dependencies_json,
        rec.file_scope_json,
        rec.acceptance_criteria_json,
        rec.validation_commands_json,
        rec.state,
        rec.assigned_station ?? null,
        rec.assigned_model ?? null,
        rec.branch_name ?? null,
        rec.worktree_path ?? null,
        rec.base_commit ?? null,
        rec.diff_summary ?? null,
        rec.changed_files_json ?? null,
        rec.unauthorized_files_json ?? null,
        rec.validation_output ?? null,
        rec.output_text ?? null,
        rec.integrated ? 1 : 0,
        rec.error ?? null,
        rec.attempts,
        rec.started_at ?? null,
        rec.finished_at ?? null,
        rec.updated_at
      );
  }

  public listOrchestrationTasks(orchestrationId: string): OrchestrationTaskRecord[] {
    return this.db
      .prepare("SELECT * FROM orchestration_tasks WHERE orchestration_id = ? ORDER BY rowid ASC")
      .all(orchestrationId) as unknown as OrchestrationTaskRecord[];
  }

  public recordOrchestrationEvent(rec: OrchestrationEventRecord): void {
    this.db
      .prepare(
        `INSERT INTO orchestration_events (id, orchestration_id, task_id, event_type, summary, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.id,
        rec.orchestration_id,
        rec.task_id ?? null,
        rec.event_type,
        rec.summary,
        rec.payload_json ?? null,
        rec.created_at
      );
  }

  public listOrchestrationEvents(orchestrationId: string, limit: number = 100): OrchestrationEventRecord[] {
    return this.db
      .prepare("SELECT * FROM orchestration_events WHERE orchestration_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(orchestrationId, limit) as unknown as OrchestrationEventRecord[];
  }

  public setFileReservations(orchestrationId: string, taskId: string, patterns: string[]): void {
    this.db.prepare("DELETE FROM file_reservations WHERE orchestration_id = ? AND task_id = ?").run(orchestrationId, taskId);
    const ins = this.db.prepare(
      "INSERT OR REPLACE INTO file_reservations (orchestration_id, task_id, pattern, created_at) VALUES (?, ?, ?, ?)"
    );
    const now = Date.now();
    for (const p of patterns) {
      ins.run(orchestrationId, taskId, p, now);
    }
  }

  public clearFileReservations(orchestrationId: string, taskId?: string): void {
    if (taskId) {
      this.db.prepare("DELETE FROM file_reservations WHERE orchestration_id = ? AND task_id = ?").run(orchestrationId, taskId);
    } else {
      this.db.prepare("DELETE FROM file_reservations WHERE orchestration_id = ?").run(orchestrationId);
    }
  }

  public listFileReservations(orchestrationId: string): FileReservationRecord[] {
    return this.db
      .prepare("SELECT * FROM file_reservations WHERE orchestration_id = ?")
      .all(orchestrationId) as unknown as FileReservationRecord[];
  }

  private isClosed = false;

  public close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    try {
      this.db.close();
    } catch {}
  }
}
