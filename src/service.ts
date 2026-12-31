import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.ts";
import { JarvisCore } from "./core.ts";
import { JarvisServer } from "./ui/server.ts";
import { loadDotEnvIfPresent } from "./security/credentials.ts";
import platform from "./platform.cjs";

// Capture a consistent pre-migration database, including committed WAL records.
// Never overwrite the owner's previous recovery point.
function backupBeforeMigration(file: string) {
  if (!existsSync(file)) return;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get() &&
      db.prepare("SELECT 1 FROM schema_migrations WHERE version=3").get()
    )
      return;
    const dest = file + ".before-phase1-" + Date.now() + ".db";
    const tmp = dest + ".partial";
    db.prepare("VACUUM INTO ?").run(tmp);
    const copy = new DatabaseSync(tmp, { readOnly: true });
    try {
      if (copy.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok")
        throw new Error("Database backup failed verification");
    } finally {
      copy.close();
    }
    renameSync(tmp, dest);
  } finally {
    db.close();
  }
}

export async function startService() {
  loadDotEnvIfPresent();
  const config = loadConfig();
  const host = process.env.JARVIS_HOST || config.host;
  if (!["127.0.0.1", "localhost"].includes(host)) throw new Error("JARVIS requires IPv4 loopback");
  const port = Number(process.env.JARVIS_PORT ?? config.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid port");
  mkdirSync(path.dirname(config.databasePath), { recursive: true });
  // A separate uncommitted SQLite lock disappears on process death. Never steal a PID file.
  const lock = new DatabaseSync(config.databasePath + ".service.db");
  try {
    lock.exec("BEGIN EXCLUSIVE");
  } catch {
    lock.close();
    throw new Error("This profile already has a running service");
  }

  let core: JarvisCore | undefined, server: JarvisServer | undefined;
  let timer: NodeJS.Timeout | undefined,
    unpublish: (() => void) | undefined,
    unsubscribe: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  async function shutdown() {
    clearInterval(timer);
    unsubscribe?.();
    try {
      await server?.stop();
      await core?.shutdown();
    } finally {
      try {
        unpublish?.();
      } finally {
        lock.close();
      }
    }
  }
  const stop = () => (closing ??= shutdown());
  try {
    backupBeforeMigration(config.databasePath);
    core = new JarvisCore(undefined, true);
    await core.initialize();
    const missions = core.db.missions;
    missions.recover();
    core.db.usage.recover();
    core.orchestrator.setEventObserver((orch, ev) => {
      if (
        ["worker_blocked", "merge_conflict", "task_failed", "architecture_decision_required"].includes(ev.event_type) ||
        (ev.event_type === "worker_completed" && ["awaiting_approval", "completed", "failed"].includes(orch.status))
      ) {
        core?.db.desk.notify(
          ev.id,
          `Team ${orch.id.slice(-6)} · ${orch.status.replaceAll("_", " ")}\n${ev.summary.slice(0, 220)}`,
        );
      }
    });
    const api = (server = new JarvisServer(core, port, "127.0.0.1"));
    api.requestShutdown = () => void stop();
    await api.start();
    unpublish = platform.publish(process.cwd(), api.boundPort, api.accessKey);
    const tick = () => {
      try {
        api.queueDepth = missions.tick().length;
        void api.runWorkflowStep().catch(()=>core?.logger.error("Offline scheduler unavailable"));
      } catch (error) {
        core?.logger.error("Mission scheduler error", { error: String(error) });
      }
    };
    tick();
    timer = setInterval(tick, 1000);
    unsubscribe = platform.powerEvents((event: string) => {
      api.powerEvent = event;
      tick();
    });
    return { core, server: api, port: api.boundPort, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

export async function runService() {
  const service = await startService();
  console.log(
    "JARVIS listening on http://127.0.0.1:" + service.port + " · npm run connect for browser access",
  );
  const stop = () => {
    void service.stop().catch(() => {
      process.exitCode = 1;
    });
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
