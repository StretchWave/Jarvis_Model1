import { phoneRef } from "../owner_desk.ts";
import { workflowSummary } from "../sandbox/workflow.ts";
import type { JarvisCore } from "../core.ts";
import { checkLead } from "../router/lead_check.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { SandboxBroker } from "../sandbox/broker.ts";
import type { MissionStore } from "../missions.ts";

export async function missionAPI(
  store: MissionStore,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  sandbox: SandboxBroker,
  core: JarvisCore,
) {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  const reply = (value: unknown) =>
    res.end(JSON.stringify(value, (key, value) => (key === "savedScript" ? undefined : value)));
  try {
    if (url.pathname === "/api/sandbox" && req.method !== "POST") return res.writeHead(405).end();
    if (req.method === "GET") {
      const id = url.searchParams.get("id");
      if (url.pathname === "/api/notifications") return reply(store.notifications());
      if (!id)
        return reply(
          store
            .list()
            .map((m) => ({
              ...workflowSummary(m),
              phoneRef: phoneRef(m.id),
              priority: store.priority(m.id),
            })),
        );
      const mission = store.read(id);
      return reply({
        mission: mission.flow ? workflowSummary(mission) : mission,
        events: store.events(id),
      });
    }
    if (req.method !== "POST") return res.writeHead(405).end();
    const parts: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      if ((size += chunk.length) > 65536) return res.writeHead(413).end();
      parts.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(parts).toString("utf8"));
    if (
      core.db.desk?.held &&
      ["run", "workflow", "ai_plan", "lead_check", "resume", "answer", "flow_continue", "start"].includes(
        body.op,
      )
    )
      throw Error("Dispatch held. Release the hold locally first.");
    if (url.pathname === "/api/sandbox") {
      const controller = new AbortController();
      res.once("close", () => controller.abort());
      return reply(await sandbox.handle(body, controller.signal));
    }
    if ("sandbox" in body || "patch" in body || "flow" in body) return res.writeHead(403).end();
    if (url.pathname === "/api/notifications") {
      store.acknowledge(body.request);
      return reply({ ok: true });
    }
    if (body.op === "priority") {
      if (typeof body.enabled !== "boolean") throw Error("Choose a priority.");
      store.prioritize(body.id, body.version, body.enabled);
      return reply({ ok: true });
    }
    if (body.op === "lead_check") {
      if (body.consent !== true || !Number.isSafeInteger(body.version)) return res.writeHead(403).end();
      const controller = new AbortController();
      res.once("close", () => controller.abort());
      return reply(
        await checkLead(
          core,
          body.id,
          body.version,
          core.db.desk
            ? AbortSignal.any([controller.signal, core.db.desk.dispatchSignal])
            : controller.signal,
        ),
      );
    }
    if (
      ![
        "lead_pin",
        "lead_local",
        "create",
        "plan",
        "start",
        "pause",
        "resume",
        "answer",
        "flow_continue",
        "approve",
        "cancel",
        "leave_quota_wait",
      ].includes(body.op)
    )
      return res.writeHead(403).end();
    if (body.op !== "create" && !Number.isSafeInteger(body.version))
      throw new Error("Mission version required");
    if (body.op === "start") {
      return res
        .writeHead(409)
        .end(JSON.stringify({ error: "Worker admission is disabled pending project isolation." }));
    }
    if (body.op === "create" && body.budget !== 0) throw new Error("Only zero-spend drafts are available");
    const current = body.op === "create" ? null : store.read(body.id);
    if (
      current?.sandbox &&
      !current.flow &&
      ["running", "verifying"].includes(current.state) &&
      body.op === "pause"
    )
      throw Error("Use Cancel to stop a disposable run.");
    const mission = store.command(body);
    if (mission.state === "cancelled" || mission.state === "paused") sandbox.stop(mission.id);
    return reply(mission.flow ? workflowSummary(mission) : mission);
  } catch (error) {
    res.statusCode = 409;
    reply({ error: error instanceof SyntaxError ? "Invalid request" : String(error) });
  }
}
