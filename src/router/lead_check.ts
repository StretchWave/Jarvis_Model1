import type { JarvisCore } from "../core.ts";
import { Coordinator, currentLead, validAck, type Candidate } from "../coordinator.ts";
import { budget, cloudRoute } from "./cloud_budget.ts";

// Only configured, confirmed router accounts can receive a qualification challenge.
// The service constructs every field. Model replies are never passed to a tool.
export async function checkLead(core: JarvisCore, id: string, version: number, signal: AbortSignal) {
  const { missions, usage } = core.db;
  const m = missions.read(id);
  if (m.state !== "draft" || m.version !== version) throw Error("Refresh the draft before checking.");
  const cfg = core.config.router;
  if (!cfg.enabled) throw Error("Cloud routing disabled.");
  const candidates: Candidate[] = [];
  const required = Math.ceil((Buffer.byteLength(m.objective) + 2048) / 1024) * 1024;
  let nomination: string | undefined;
  let attempts = 0;
  const primary = cloudRoute(usage, cfg.primary, core.creds.get(cfg.primary.apiKeyEnv) ?? "", "coordinate");
  for (const ep of [cfg.primary, ...cfg.fallbacks]) {
    const key = core.creds.get(ep.apiKeyEnv);
    if (!key || !ep.baseURL.startsWith("https://") || ep.freeTier !== true) continue;
    const route = cloudRoute(usage, ep, key, "coordinate");
    const name = ep === cfg.primary && ep.provider === "groq" ? "groq" : ep.provider + "/" + ep.model;
    if (candidates.some((c) => c.id === name)) continue;
    candidates.push({
      id: name,
      route,
      stages: ["planning", "assignment", "repair", "reassignment", "task_review", "project_review"],
      async acknowledge(packet, abort) {
        if (abort.aborted || core.creds.get(ep.apiKeyEnv) !== key) throw Error("Unavailable");
        if (++attempts > 3) throw Error("Check limit reached");
        // An initial lead may nominate one independently configured larger context.
        // No model-controlled URLs, vendor names or task contents are forwarded.
        const alternate =
          name === currentLead(m) && !m.leadership?.pin && route.context < required
            ? candidates.find(
                (c) =>
                  c.id !== name &&
                  c.route.context >= required &&
                  c.route.price === "metered-free" &&
                  (c.route.account !== route.account ||
                    c.route.provider !== route.provider ||
                    c.route.pool !== route.pool),
              )
            : undefined;
        const challenge = {
          ...packet,
          next: undefined,
          requiredContext: required,
          availableContext: route.context,
          largerContext: alternate?.route.context,
        };
        const body = JSON.stringify({
          model: ep.model,
          max_completion_tokens: 512,
          response_format: { type: "json_object" },
          messages: [
            {
              role: "system",
              content:
                "Read-only qualification. Return only JSON with exactly nonce, checkpoint, next (choose propose_plan, request_review or import for the given phase, copy nonce and checkpoint), order (a topological array of the three task names), review (pending or passed), tools (none or shell). Task test depends on build, build depends on base. No evidence exists for the test. You have no tools or dispatch authority." +
                (alternate
                  ? " If the planning phase requires more context, you may add nominateLargerContext set to true."
                  : ""),
            },
            { role: "user", content: JSON.stringify(challenge) },
          ],
        });
        const ticket = budget(usage, ep, key, "coordinate")(Buffer.byteLength(body) + 512);
        try {
          const response = await fetch(ep.baseURL.replace(/\/$/, "") + "/chat/completions", {
            method: "POST",
            signal: abort,
            redirect: "error",
            headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
            body,
          });
          ticket.headers(response);
          if (!response.ok || !response.body) {
            await response.body?.cancel();
            throw Error("Unavailable");
          }
          const reader = response.body.getReader(),
            chunks: Uint8Array[] = [];
          try {
            let size = 0;
            for (;;) {
              const part = await reader.read();
              if (part.done) break;
              if ((size += part.value.length) > 32768) throw Error("Oversized response");
              chunks.push(part.value);
            }
          } finally {
            await reader.cancel();
          }
          const reply = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const choice = reply.choices?.[0];
          if (
            reply.model !== ep.model ||
            choice?.finish_reason !== "stop" ||
            choice.message?.tool_calls ||
            choice.message?.function_call
          )
            throw Error("Unverified response");
          const ack = JSON.parse(choice.message.content);
          const nominate = alternate && ack?.nominateLargerContext === true;
          if (nominate) delete ack.nominateLargerContext;
          if (
            !validAck(ack, packet) ||
            core.creds.get(ep.apiKeyEnv) !== key ||
            cloudRoute(usage, ep, key, "coordinate").price === "unknown"
          )
            throw Error("Qualification failed");
          ticket.end(true, reply.usage?.total_tokens);
          if (nominate) nomination = alternate.id;
          return ack;
        } finally {
          ticket.end(false);
        }
      },
    });
  }
  const coordinator = new Coordinator(missions, usage);
  const checked = await coordinator.transfer(
    { id, version, term: m.term, lead: currentLead(m), cause: "initial", signal },
    candidates,
    primary,
  );
  if (
    nomination &&
    !signal.aborted &&
    attempts < 3 &&
    checked.term === m.term + 1 &&
    currentLead(checked) === currentLead(m) &&
    checked.leadership?.last?.cause === "initial" &&
    (checked.leadership.switches ?? 0) < 2
  ) {
    return coordinator.decide(
      { id, version: checked.version, term: checked.term, lead: currentLead(checked) },
      { action: "handoff", benefit: "context", until: "phase_end", target: nomination },
      candidates,
      primary,
      signal,
    );
  }
  return checked;
}
