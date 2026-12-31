import { createHmac, randomBytes } from "node:crypto";
const sessionSecret = randomBytes(32);
const handle = (id: string) => createHmac("sha256", sessionSecret).update(id).digest("hex");
import type { JarvisCore } from "../core.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { confirmModel, policyKey } from "../router/cloud_budget.ts";

export async function usageAPI(core: JarvisCore, req: IncomingMessage, res: ServerResponse) {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  const ledger = core.db.usage;
  const endpoints = [core.config.cloudChat, core.config.router].flatMap((c) =>
    c.enabled ? [c.primary, ...c.fallbacks] : [],
  );
  const active = new Map<string, (typeof endpoints)[number]>();
  for (const ep of endpoints) {
    const key = core.creds.get(ep.apiKeyEnv);
    if (key && ep.freeTier === true && /^https:\/\//.test(ep.baseURL))
      active.set(handle(policyKey(ep, key)), ep);
  }
  if (req.method === "POST") {
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 1024) return res.writeHead(413).end();
    }
    try {
      const { id, enabled } = JSON.parse(raw);
      const ep = active.get(id);
      if (!ep || typeof enabled !== "boolean") throw Error();
      const key = core.creds.get(ep.apiKeyEnv)!;
      if (handle(policyKey(ep, key)) !== id) throw Error();
      confirmModel(ledger, ep, key, enabled);
    } catch {
      return res.writeHead(409).end(JSON.stringify({ error: "Refresh the account list." }));
    }
  } else if (req.method !== "GET") return res.writeHead(405).end();
  const accounts = [...active].map(([id, ep]) => ({
    id,
    provider: ep.provider,
    model: ep.model,
    origin: new URL(ep.baseURL).origin,
    pool: ep.quotaPool || "shared",
    until: ledger.confirmedUntil(policyKey(ep, core.creds.get(ep.apiKeyEnv)!)),
  }));
  res.end(JSON.stringify({ accounts, routes: ledger.report(), reserve: ledger.floorPercent }));
}
