import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { OwnerDesk } from "../src/owner_desk.ts";
import { MissionStore, migrateMissions } from "../src/missions.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "owner-desk-"));
const file = join(dir, "fixture.db");
let db = new DatabaseSync(file);
try {
  db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT,applied_at INTEGER)");
  migrateMissions(db);
  let store = new MissionStore(db),
    desk = new OwnerDesk(db, store);
  const token = "synthetic";
  let seq = 1,
    mid = 100;
  const update = (text: string, reply = 0, user = 42, chat = 42) => ({
    update_id: seq++,
    message: {
      from: { id: user, is_bot: false },
      chat: { type: "private", id: chat },
      date: Math.floor(Date.now() / 1000),
      text,
      reply_to_message: { message_id: reply },
    },
  });
  let active = true;
  const sent = new Map<number, string>();
  const transport = async (method: string, body: any) => {
    if (method === "getUpdates") return [];
    assert.equal(body.chat_id, 42);
    assert(!body.text.includes("CONFIDENTIAL"));
    if (!active) throw Error("fixture outage");
    sent.set(++mid, body.text);
    return { message_id: mid };
  };
  const code = desk.begin(token);
  desk.receive(update("/pair bad"), token);
  assert(!desk.status(token).paired);
  desk.receive(update("/pair " + code), token);
  assert(desk.status(token).paired);
  assert(desk.status("changed").changed);
  const command = (id: string, op: string, data: object = {}) =>
    store.command({ id, op, request: randomUUID(), ...data });
  const create = (id: string) => {
    command(id, "create", {
      policy: { projectId: "CONFIDENTIAL" },
      objective: "CONFIDENTIAL",
      criteria: ["verify"],
      budget: 0,
      revision: "rev",
    });
    command(id, "plan", { tasks: [{ id: "task", deps: [] }] });
    command(id, "start");
    command(id, "block", { task: "task", reason: "CONFIDENTIAL" });
  };
  create("one");
  create("two");
  desk.scan();
  active = false;
  await desk.pump(token, transport);
  assert(desk.status(token).retrying);
  assert.equal(desk.status(token).queued, 3);
  db.close();
  db = new DatabaseSync(file);
  store = new MissionStore(db);
  desk = new OwnerDesk(db, store);
  active = true;
  for (let i = 0; i < 3; i++) await desk.pump(token, transport);
  assert.equal(sent.size, 3);
  assert.equal(desk.status(token).queued, 0);
  const id = Number(db.prepare("SELECT message FROM desk_outbox WHERE mission='one'").get()?.message);
  desk.receive(update("yes", id, 41), token);
  desk.receive(update("yes", id, 42, 41), token);
  desk.receive(update("/approve", id), token);
  assert.equal(store.read("one").state, "waiting_owner");
  const answer = update("Use option two", id);
  desk.receive(answer, token);
  desk.receive(answer, token);
  assert.equal(store.read("one").tasks[0].decision, "Use option two");
  assert.equal(store.read("two").state, "waiting_owner");
  assert.equal(store.events("one").filter((x) => x.kind === "answer").length, 1);
  console.log(
    "PASS synthetic pairing, offline redelivery, restart, two questions, owner binding and duplicate reply",
  );
  desk.action("enable_voice", token);
  let calls = 0;
  const note = {
    ...update(""),
    message: {
      ...update("").message,
      voice: { mime_type: "audio/ogg", duration: 4, file_size: 4000, file_id: "fixture" },
    },
  };
  const getFile = async () => {
    calls++;
    return { file_path: "voice/file_1.oga" };
  };
  desk.receive(note, token, getFile, async () => "stop all");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal(desk.held, false);
  assert.match(
    String(db.prepare("SELECT body FROM desk_outbox WHERE id=?").get("reply:" + note.update_id)?.body),
    /Type \/stop/,
  );
  desk.receive(
    { ...note, update_id: seq++, message: { ...note.message, from: { id: 77, is_bot: false } } },
    token,
    getFile,
  );
  assert.equal(calls, 1);
  desk.action("disable_voice", token);
  desk.receive({ ...note, update_id: seq++ }, token, getFile);
  assert.equal(calls, 1);
  console.log("PASS opt-in voice and typed confirmation, no voice authorization, no foreign download");
  const second = Number(db.prepare("SELECT message FROM desk_outbox WHERE mission='two'").get()?.message);
  db.exec("UPDATE desk_outbox SET expires=0 WHERE mission='two'");
  desk.receive(update("late", second), token);
  assert.equal(store.read("two").state, "waiting_owner");
  desk.receive(update("/hold"), token);
  assert(desk.held);
  assert.equal(store.read("one").state, "paused");
  desk.control("release");
  assert.equal(store.read("one").state, "paused");
  const stale = update("/stop");
  stale.message.date -= 180;
  desk.receive(stale, token);
  assert.equal(store.read("one").state, "paused");
  let stopped = false;
  desk.attach(() => {
    stopped = true;
  });
  desk.receive(update("/stop"), token);
  assert(stopped && desk.held);
  assert.equal(store.read("one").state, "cancelled");
  desk.useLock(dir);
  await desk.pump(token, transport);
  const competing = new OwnerDesk(db, store);
  competing.useLock(dir);
  await competing.pump(token, async () => assert.fail("Second consumer must not poll"));
  assert.equal(competing.status(token).contention, true);
  assert.equal(desk.heartbeat().held, true);
  assert.equal(desk.report().cancelled, 1);
  assert(desk.report().decisions.some((d) => d.kind === "answer"));
  desk.close();
  await competing.pump(token, transport);
  assert.equal(competing.status(token).contention, false);
  competing.close();
  console.log("PASS exclusive consumer, lock recovery, redacted report and persisted dispatch state");
  desk.unlink();
  assert(!desk.status(token).paired);
  assert.equal(desk.status(token).queued, 0);
  await desk.pump(token, async () => assert.fail("No polling after unlink"));
  console.log("PASS expired reply and stale stop denied, hold, explicit release, emergency stop and unlink");
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
