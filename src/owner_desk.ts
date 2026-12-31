import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { noteCommand, voiceStatus } from "./phone_voice.ts";
import { DatabaseSync } from "node:sqlite";
import type { MissionStore, Mission } from "./missions.ts";
import { randomBytes, createHash, randomUUID } from "node:crypto";
import { validateText } from "./sandbox/scope.ts";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const ref = (s: string) => hash(s).slice(0, 12);
export const phoneRef = ref;
const day = 86400000;
type Transport = (method: string, body: object, signal: AbortSignal) => Promise<any>;
type Link = { user: number; chat: number; bot: string; since: number };
type Notice = {
  id: string;
  body: string;
  mission: string;
  version: number;
  task: string;
  expires: number;
  message: number;
};
export class OwnerDesk {
  db: DatabaseSync;
  store: MissionStore;
  private dispatch = new AbortController();
  get dispatchSignal() {
    return this.dispatch.signal;
  }
  private consumer?: DatabaseSync;
  private lockFolder?: string;
  private contention = false;
  useLock(folder: string) {
    this.lockFolder = folder;
  }
  private claimBot(token: string) {
    if (!this.lockFolder || this.consumer) return true;
    mkdirSync(this.lockFolder, { recursive: true });
    const lock = new DatabaseSync(join(this.lockFolder, "telegram-" + hash(token) + ".db"));
    try {
      lock.exec("BEGIN EXCLUSIVE");
      this.consumer = lock;
      this.contention = false;
      return true;
    } catch {
      lock.close();
      this.contention = true;
      return false;
    }
  }
  private releaseBot() {
    this.consumer?.close();
    this.consumer = undefined;
    this.contention = false;
  }
  private pairing?: { code: string; end: number; bot: string };
  private busy = false;
  private controller = new AbortController();
  private next = 0;
  private pollAfter = 0;
  private failures = 0;
  private scanAt = 0;
  private cleanAt = 0;
  private quiet(now: number) {
    const hour = new Date(now).getHours();
    const start = Number(this.get("quiet") || 22);
    return hour >= start || hour < 8;
  }
  private sendBusy = false;
  private voiceBusy = false;
  private speak?: (line: string) => Promise<Buffer>;
  private voiceEnabled() {
    return this.get("voice") === "on";
  }
  setSpeaker(speak: (line: string) => Promise<Buffer>) {
    this.speak = speak;
  }
  private dispatchStop: (id?: string) => void = () => {};
  constructor(db: DatabaseSync, store: MissionStore) {
    this.db = db;
    this.store = store;
    db.exec(`CREATE TABLE IF NOT EXISTS desk_settings(k TEXT PRIMARY KEY,v TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS desk_outbox(id TEXT PRIMARY KEY,body TEXT,mission TEXT,version INTEGER,task TEXT,expires INTEGER,message INTEGER,created INTEGER);
   CREATE INDEX IF NOT EXISTS desk_delivery ON desk_outbox(message,created);
   CREATE TABLE IF NOT EXISTS desk_audit(at INTEGER,event TEXT,subject TEXT);`);
  }
  attach(stop: (id?: string) => void) {
    this.dispatchStop = stop;
  }
  private get(k: string) {
    return String(this.db.prepare("SELECT v FROM desk_settings WHERE k=?").get(k)?.v ?? "");
  }
  private set(k: string, v: string) {
    this.db.prepare("INSERT OR REPLACE INTO desk_settings VALUES(?,?)").run(k, v);
  }
  private get link(): Link | undefined {
    const v = this.get("link");
    return v ? JSON.parse(v) : undefined;
  }
  get held() {
    return this.get("hold") === "1";
  }
  private audit(event: string, subject = "") {
    this.db.prepare("INSERT INTO desk_audit VALUES(?,?,?)").run(Date.now(), event, subject);
  }
  private active() {
    return this.db
      .prepare("SELECT checkpoint FROM missions WHERE state NOT IN ('complete','failed','cancelled')")
      .all()
      .map((r) => JSON.parse(String(r.checkpoint)) as Mission);
  }
  control(op: string) {
    if (op === "release") {
      this.set("hold", "");
      this.audit("release");
      return;
    }
    if (op !== "hold" && op !== "stop") throw Error("Unknown control");
    this.set("hold", "1");
    this.dispatch.abort();
    this.dispatch = new AbortController();
    if (op === "stop") this.dispatchStop();
    for (const m of this.active()) {
      const checkpoint = m.state === "waiting_owner" && m.flow?.waitingConfirmation;
      if (!(op === "stop" && checkpoint) &&
          !["running", "verifying", "waiting_resources", "paused"].includes(m.state)) continue;
      if (op === "hold" && (m.state === "paused" || (m.sandbox && !m.flow))) continue;
      this.store.command({
        op: op === "stop" ? "cancel" : "pause",
        request: randomUUID(),
        id: m.id,
        version: m.version,
      });
      this.dispatchStop(m.id);
    }
    this.audit(op);
  }
  begin(token: string) {
    if (!token || this.link) throw Error("Configure a dedicated bot token or unlink first.");
    this.disconnect();
    this.controller = new AbortController();
    const code = randomBytes(12).toString("hex");
    this.pairing = { code, bot: hash(token), end: Date.now() + 120000 };
    this.next = 0;
    this.pollAfter = 0;
    this.failures = 0;
    this.audit("pairing");
    return code;
  }
  unlink() {
    this.disconnect();
    this.controller = new AbortController();
    this.pairing = undefined;
    this.db.exec(
      "DELETE FROM desk_outbox; DELETE FROM desk_settings WHERE k IN ('link','offset','morning','voice')",
    );
    this.audit("unlinked");
  }
  private disconnect() {
    this.controller.abort();
    this.releaseBot();
  }
  close() {
    this.dispatch.abort();
    this.disconnect();
  }
  notify(id: string, body: string) {
    if (!this.link) return;
    const safe = body
      .replace(/(?:bot)?\d{5,16}:[\w-]{20,}/g, "[REDACTED]")
      .replace(/\b(?:gsk_|nvapi-|sk-|ghp_|github_pat_|AKIA)[\w-]{12,}/gi, "[REDACTED]")
      .slice(0, 320);
    this.enqueue("team:" + id, safe);
  }
  private enqueue(id: string, body: string, m?: Mission, task = "") {
    const now = Date.now();
    this.db
      .prepare("INSERT OR IGNORE INTO desk_outbox VALUES(?,?,?,?,?,?,NULL,?)")
      .run(
        id,
        body,
        m?.id ?? "",
        m?.version ?? 0,
        task,
        m ? Math.min(now + day, m.sandbox?.expires ?? now + day) : now + day,
        now,
      );
  }
  heartbeat() {
    const counts = this.db
      .prepare(
        "SELECT count(*) AS total, sum(state IN ('running','verifying','waiting_resources')) AS active,sum(state IN ('ready_for_review','waiting_owner')) AS pending FROM missions",
      )
      .get()!;
    return {
      held: this.held,
      active: Number(counts.active),
      pending: Number(counts.pending),
      cursor: Number(this.db.prepare("SELECT max(seq) AS seq FROM mission_events").get()?.seq || 0),
    };
  }
  report(now = Date.now()) {
    const since = now - day;
    const totals = this.db
      .prepare(
        "SELECT count(*) AS updated, sum(state='complete') AS completed,sum(state='failed') AS failed,sum(state='cancelled') AS cancelled FROM missions WHERE updated>=?",
      )
      .get(since)!;
    const decisions = this.db
      .prepare(
        "SELECT mission,kind,created FROM mission_events WHERE created>=? AND kind IN ('answer','flow_continue','pause','resume','cancel','begin_import','imported','lead_accept','lead_wait','lead_pin','lead_local') ORDER BY seq DESC LIMIT 200",
      )
      .all(since);
    const pools = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='quota_calls'").get()
      ? this.db
          .prepare(
            "SELECT pool, count(*) AS requests,coalesce(sum(actual),0) AS measuredTokens,sum(actual IS NULL) AS unmeasured,sum(status='uncertain') AS uncertain FROM quota_calls WHERE started>=? GROUP BY pool",
          )
          .all(since)
          .map(({ pool, ...r }) => {
            const [provider, , name] = JSON.parse(String(pool));
            return { ...r, requests: Number(r.requests), provider, name, reference: ref(String(pool)) };
          })
      : [];
    return {
      since,
      generated: now,
      updated: Number(totals.updated),
      completed: Number(totals.completed),
      failed: Number(totals.failed),
      cancelled: Number(totals.cancelled),
      decisions,
      pools,
    };
  }
  private summary() {
    const items = this.active();
    const count = (state: string) => items.filter((m) => m.state === state).length;
    return (
      "JARVIS · " +
      (this.held ? "dispatch held" : "dispatch available") +
      "\n" +
      (count("running") + count("verifying")) +
      " working · " +
      count("paused") +
      " paused · " +
      count("waiting_owner") +
      " blocked · " +
      count("ready_for_review") +
      " awaiting local review."
    );
  }
  scan(force = false) {
    const now = Date.now(),
      link = this.link;
    if (!link) return;
    const d = new Date(now);
    const today = d.toDateString();
    if (!this.quiet(now) && this.get("morning") !== today) {
      const report = this.report(now);
      const calls = report.pools.reduce((n, p) => n + Number(p.requests), 0);
      this.enqueue(
        "digest:" + today,
        this.summary() +
          " Last 24 hours · " +
          report.completed +
          " completed, " +
          report.failed +
          " failed, " +
          report.cancelled +
          " cancelled. " +
          calls +
          " tracked provider requests. Open Morning report on the desktop for the local review list.",
      );
      this.set("morning", today);
    }
    this.db.prepare("DELETE FROM desk_outbox WHERE expires<=?").run(now);

    for (const m of this.active()) {
      const tasks = m.tasks.filter(
        (t) =>
          t.state === "blocked" &&
          t.question &&
          ((!m.flow && ["running", "waiting_owner"].includes(m.state)) ||
            (t.needsConfirmation &&
              m.flow &&
              !m.flow.team &&
              m.flow.plan.kind !== "self" &&
              m.state === "waiting_owner" &&
              m.flow.waitingConfirmation &&
              m.flow.deadline > now &&
              t.deps.every((d) => m.tasks.some((x) => x.id === d && x.state === "done")))),
      );
      const label =
        "Project " +
        ref(String(m.policy.projectId || m.id)) +
        " · coordinator " +
        ref(m.leadership?.current || "groq") +
        " · mission " +
        ref(m.id);
      const key = ref(m.id) + ":" + m.version;
      if (!force && m.sandbox && m.sandbox.expires <= now) continue;
      const send = (suffix: string, body: string, task = "") =>
        this.enqueue((force ? randomUUID() : key) + suffix, label + "\n" + body, m, task);
      if (tasks.length) {
        for (const task of tasks)
          send(
            ":" + ref(task.id),
            "Task " +
              ref(task.id) +
              (task.needsConfirmation
                ? " · Proceed under the existing approved plan? Reply /continue to run this task or /priority to move the mission up."
                : " needs a decision. Read the question locally. Reply here with your answer."),
            task.id,
          );
      } else if (m.state === "waiting_owner" || m.state === "ready_for_review") {
        if (!force && m.state === "ready_for_review" && this.quiet(now)) continue;
        send(
          ":wait",
          m.state === "ready_for_review"
            ? "Review the candidate locally. Reply /evidence for counts."
            : "Checks blocked. Inspect evidence locally. Reply /evidence for counts.",
        );
      } else if (force && ["paused", "running", "verifying", "waiting_resources"].includes(m.state))
        send(":state", m.state + " · Reply /pause, /resume or /evidence.");
    }
  }
  receive(u: any, token: string, call?: Transport, decode = noteCommand) {
    const id = u?.update_id;
    if (!Number.isSafeInteger(id) || id < 0 || id < Number(this.get("offset"))) return;
    const handle = () => {
      const msg = u.message,
        now = Date.now();
      if (
        !msg ||
        msg.chat?.type !== "private" ||
        msg.from?.is_bot !== false ||
        !Number.isSafeInteger(msg.from.id) ||
        !Number.isSafeInteger(msg.chat.id) ||
        !Number.isSafeInteger(msg.date) ||
        Math.abs(now - msg.date * 1000) > 120000 ||
        msg.forward_origin ||
        msg.via_bot
      )
        return;
      const text = typeof msg.text === "string" ? msg.text.trim() : "";
      const link = this.link;
      if (!link) {
        const p = this.pairing;
        if (p && p.end > now && p.bot === hash(token) && text === "/pair " + p.code) {
          this.set("link", JSON.stringify({ user: msg.from.id, chat: msg.chat.id, bot: p.bot, since: now }));
          this.pairing = undefined;
          this.set("morning", new Date().toDateString());
          this.audit("paired");
          this.enqueue("linked", "Paired. Use /status, /hold or /stop. Review and release stay local.");
        }
        return;
      }
      if (
        link.bot !== hash(token) ||
        link.user !== msg.from.id ||
        link.chat !== msg.chat.id ||
        msg.date * 1000 + 1000 < link.since
      )
        return;
      const reply = (s: string) => this.enqueue("reply:" + id, s);
      if (msg.voice) {
        const voice = msg.voice;
        if (
          !this.voiceEnabled() ||
          !call ||
          this.voiceBusy ||
          voice.mime_type !== "audio/ogg" ||
          !Number.isSafeInteger(voice.duration) ||
          voice.duration < 1 ||
          voice.duration > 29 ||
          !Number.isSafeInteger(voice.file_size) ||
          voice.file_size > 1000000 ||
          typeof voice.file_id !== "string" ||
          voice.file_id.length > 512
        ) {
          reply("Voice unavailable. Send a text command instead.");
          return;
        }
        const signal = this.controller.signal;
        this.voiceBusy = true;
        void (async () => {
          try {
            const file = await call("getFile", { file_id: voice.file_id }, signal);
            if (signal.aborted) return;
            const command = await decode(token, file.file_path, signal);
            if (signal.aborted || !this.voiceEnabled()) return;
            const commands = new Map([
              ["pause all", "/hold"],
              ["stop all", "/stop"],
              ["morning report", "/brief"],
              ["show usage", "/status"],
              ["open missions", "/status"],
              ["open inbox", "/status"],
            ]);
            const action = commands.get(command);
            reply(
              action
                ? "I heard " + command + ". Type " + action + " to confirm. Nothing has run."
                : "I could not confirm a supported command. Please type it.",
            );
          } catch {
            if (!signal.aborted) reply("Voice unavailable. Please type the command.");
          } finally {
            this.voiceBusy = false;
          }
        })();
        return;
      }
      if (text === "/brief" && this.voiceEnabled()) {
        this.enqueue("voice:" + id, this.summary());
        return;
      }
      if (text === "/status") {
        reply(this.summary());
        this.scan(true);
        return;
      }
      if (text === "/hold" || text === "/stop") {
        this.control(text.slice(1));
        reply(this.summary());
        return;
      }
      const mid = msg.reply_to_message?.message_id;
      if (!Number.isSafeInteger(mid)) {
        reply("Use /status or reply to a current task. Approvals require local review.");
        return;
      }
      const n = this.db
        .prepare("SELECT * FROM desk_outbox WHERE message=? AND mission<>''")
        .get(mid) as unknown as Notice;
      if (!n || n.expires <= now) {
        reply("Expired. Request /status.");
        return;
      }
      const m = this.store.read(n.mission);
      if (m.version !== n.version) {
        reply("State changed. Request /status.");
        return;
      }
      if (text === "/priority" || text === "/normal") {
        this.store.prioritize(m.id, m.version, text === "/priority");
        this.audit("priority", ref(m.id));
        reply("Priority updated.");
        return;
      }
      if (
        text === "/continue" &&
        n.task &&
        m.flow &&
        !m.flow.team &&
        m.flow.plan.kind !== "self" &&
        !this.held
      ) {
        this.store.command({
          op: "flow_continue",
          id: m.id,
          version: n.version,
          task: n.task,
          revision: m.revision,
          planHash: m.sandbox?.check,
          request: "telegram-" + ref(token) + "-" + id,
        });
        this.audit("continue", ref(m.id));
        reply("Task released under existing limits.");
        return;
      }
      if (text === "/evidence") {
        const proof = m.flow?.proof || [];
        reply(
          proof.filter((p) => p.status === "passed").length +
            " passed of " +
            proof.length +
            " recorded checks. State " +
            m.state +
            ". Review details locally.",
        );
        return;
      }
      let op = "";
      if (text === "/pause" && m.state === "running" && (!m.sandbox || m.flow)) op = "pause";
      if (
        text === "/resume" &&
        m.state === "paused" &&
        !this.held &&
        m.pausedFrom === "running" &&
        !m.flow?.team
      )
        op = "resume";
      if (
        n.task &&
        text &&
        !text.startsWith("/") &&
        text.length <= 512 &&
        !m.flow &&
        !this.held &&
        m.tasks.some((t) => t.id === n.task && t.state === "blocked")
      ) {
        validateText(text);
        op = "answer";
      }
      if (!op) {
        reply("Action unavailable. Check the desktop.");
        return;
      }
      this.store.command({
        id: m.id,
        version: m.version,
        op,
        task: n.task,
        decision: op === "answer" ? text : undefined,
        request: "telegram-" + ref(token) + "-" + id,
      });
      if (op === "pause") this.dispatchStop(m.id);
      this.audit(op, ref(m.id));
      reply("Recorded · " + op + " · " + ref(m.id));
    };
    try {
      handle();
    } catch {
      this.audit("rejected");
      this.enqueue("error:" + id, "Request declined. Check the desktop.");
    }
    this.set("offset", String(id + 1));
  }
  status(token: string) {
    const link = this.link;
    return {
      contention: this.contention,
      quiet: Number(this.get("quiet") || 22),
      voice: this.voiceEnabled(),
      configured: !!token,
      paired: !!link,
      changed: !!link && link.bot !== hash(token),
      pairing: (this.pairing?.end || 0) > Date.now(),
      held: this.held,
      queued: this.db
        .prepare("SELECT count(*) AS n FROM desk_outbox WHERE message IS NULL AND expires>?")
        .get(Date.now())?.n,
      retrying: this.failures > 0,
      days: Number(this.get("days") || 30),
      audit: this.db.prepare("SELECT * FROM desk_audit ORDER BY rowid DESC LIMIT 20").all(),
    };
  }
  action(op: string, token: string, days?: number) {
    if (op === "pair") return { code: this.begin(token) };
    if (op === "unlink") this.unlink();
    else if ((op === "enable_voice" || op === "disable_voice") && this.link)
      this.set("voice", op === "enable_voice" ? "on" : "off");
    else if (op === "quiet" && days && [20, 21, 22, 23].includes(days)) this.set("quiet", String(days));
    else if (op === "retention" && days && [7, 30, 90].includes(days)) {
      this.set("days", String(days));
      this.db.prepare("DELETE FROM desk_audit WHERE at<?").run(Date.now() - days * day);
    } else this.control(op);
    return this.status(token);
  }
  async pump(token: string, transport?: Transport) {
    const now = Date.now(),
      link = this.link,
      signal = this.controller.signal;
    if (signal.aborted) return;
    if (now >= this.cleanAt) {
      this.cleanAt = now + 3600000;
      this.db.prepare("DELETE FROM desk_audit WHERE at<?").run(now - Number(this.get("days") || 30) * day);
    }
    if (
      !token ||
      (link
        ? link.bot !== hash(token)
        : !this.pairing || this.pairing.end <= now || this.pairing.bot !== hash(token))
    ) {
      this.releaseBot();
      return;
    }
    if (!this.claimBot(token)) return;
    if (now >= this.scanAt) {
      this.scanAt = now + 10000;
      this.scan();
    }
    // Failed delivery must not prevent the emergency command poll.
    const canDeliver = now >= this.next;
    const call: Transport =
      transport ||
      (async (method, body, signal) => {
        if (!/^\d+:[\w-]{20,}$/.test(token)) throw Error();
        const content =
          body instanceof FormData
            ? { body }
            : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
        const result = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
          method: "POST",
          redirect: "error",
          ...content,
          signal: AbortSignal.any([signal, AbortSignal.timeout(27000)]),
        });
        const data = (await result.json()) as any;
        if (!result.ok || !data.ok) throw Error();
        return data.result;
      });
    const backoff = () => {
      if (!signal.aborted)
        this.next = Date.now() + Math.min(300000, 2000 * 2 ** Math.min(++this.failures, 8));
    };
    const jobs: Promise<void>[] = [];
    if (canDeliver && link && !this.sendBusy) {
      this.sendBusy = true;
      jobs.push(
        (async () => {
          try {
            const n = this.db
              .prepare(
                "SELECT * FROM desk_outbox WHERE message IS NULL AND expires>? AND (?=0 OR (id NOT LIKE 'digest:%' AND id NOT LIKE '%:wait' OR mission IN (SELECT id FROM missions WHERE state='waiting_owner'))) ORDER BY created,rowid LIMIT 1",
              )
              .get(now, Number(this.quiet(now))) as unknown as Notice;
            if (!n) return;
            if (n.mission && this.store.read(n.mission).version !== n.version) {
              this.db.prepare("DELETE FROM desk_outbox WHERE id=?").run(n.id);
              return;
            }
            let audio: FormData | undefined;
            if (n.id.startsWith("voice:") && this.voiceEnabled() && this.speak) {
              try {
                audio = await voiceStatus(n.body.replaceAll("·", ", "), link.chat, this.speak, signal);
              } catch {
                /* Text remains available. */
              }
            }
            if (signal.aborted) return;
            const sent =
              audio && this.voiceEnabled()
                ? await call("sendVoice", audio, signal)
                : await call(
                    "sendMessage",
                    { chat_id: link.chat, text: n.body, protect_content: true },
                    signal,
                  );
            if (signal.aborted) return;
            if (!Number.isSafeInteger(sent.message_id)) throw Error();
            this.db.prepare("UPDATE desk_outbox SET message=? WHERE id=?").run(sent.message_id, n.id);
          } catch {
            backoff();
          } finally {
            this.sendBusy = false;
          }
        })(),
      );
    }
    if (now >= this.pollAfter && !this.busy) {
      this.busy = true;
      jobs.push(
        (async () => {
          try {
            const updates = await call(
              "getUpdates",
              { offset: Number(this.get("offset")), limit: 20, timeout: 18, allowed_updates: ["message"] },
              signal,
            );
            if (signal.aborted) return;
            if (!Array.isArray(updates)) throw Error();
            for (const u of updates) this.receive(u, token, call);
            if (this.next <= Date.now()) this.failures = 0;
          } catch {
            if (!signal.aborted) {
              this.pollAfter = Date.now() + Math.min(30000, 2000 * 2 ** Math.min(++this.failures, 5));
            }
          } finally {
            this.busy = false;
          }
        })(),
      );
    }
    await Promise.all(jobs);
  }
}
