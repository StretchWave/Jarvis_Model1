import { createHash } from "node:crypto";
import type { CloudModelEndpointConfig as Endpoint } from "../config.ts";
import type { UsageLedger, Route, Allowance, Demand } from "./usage.ts";

const day = 86400000;
export function duration(raw: string | null, now: number): number | undefined {
  if (!raw) return;
  const value = raw.trim();
  const safe = (ms: number) => (Number.isSafeInteger(ms) && ms + now <= 8640000000000000 ? ms : undefined);
  if (/^\d+(\.\d+)?$/.test(value)) return safe(Math.ceil(Number(value) * 1000));
  if (/^(\d+(\.\d+)?(ms|s|m|h|d))+$/.test(value)) {
    const scale: Record<string, number> = { ms: 1, s: 1000, m: 60000, h: 3600000, d: day };
    return safe(
      Math.ceil(
        [...value.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)].reduce(
          (n, m) => n + Number(m[1]) * scale[m[2]],
          0,
        ),
      ),
    );
  }
  const date = Date.parse(value);
  if (date > now) return date - now;
}
export function rateWindows(h: Headers, now: number) {
  const windows: Allowance[] = [];
  for (const unit of ["tokens", "requests"] as const) {
    const number = (key: string) => {
      const raw = h.get("x-ratelimit-" + key + "-" + unit);
      return raw !== null && /^\d+$/.test(raw) ? Number(raw) : NaN;
    };
    const limit = number("limit"),
      left = number("remaining");
    const ms = duration(h.get("x-ratelimit-reset-" + unit), now);
    if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(left) || left > limit) continue;
    windows.push({
      name: unit,
      unit,
      limit,
      left,
      observed: now,
      reset: ms ? now + ms : undefined,
      freshUntil: now + Math.min(ms || 120000, 120000),
      source: "provider headers",
    });
  }
  return windows;
}
export function policyKey(ep: Endpoint, key: string) {
  return createHash("sha256")
    .update(JSON.stringify([ep.provider, ep.baseURL, ep.model, ep.apiKeyEnv, key]))
    .digest("hex");
}
export function cloudRoute(
  ledger: UsageLedger,
  ep: Endpoint,
  key: string,
  role: string,
  oneShot = false,
): Route {
  const now = Date.now();
  const local = /^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(ep.baseURL);
  const expires = oneShot ? now + 90000 : ledger.confirmedUntil(policyKey(ep, key));
  const confirmed = ep.freeTier === true && expires > now && (local || ep.baseURL.startsWith("https://"));
  return {
    provider: ep.provider,
    account: ep.apiKeyEnv,
    pool: ep.quotaPool || "shared",
    cli: oneShot ? "pi" : "cloud",
    model: ep.model,
    capabilities: [role],
    context: ep.contextWindow ?? 65536,
    authenticated: !!key,
    confined: true,
    price: confirmed ? "metered-free" : "unknown",
    source: oneShot ? "owner: one edit" : "owner: model and account",
    checked: oneShot ? now : expires - day,
    expires,
  };
}
export function budget(
  ledger: UsageLedger,
  ep: Endpoint,
  key: string,
  role: string,
  oneShot = false,
  missionId?: string,
) {
  return (tokens: number) => {
    const r = cloudRoute(ledger, ep, key, role, oneShot);
    if (r.price === "unknown") throw Error("Verify free model access under Settings → Keys before use.");
    const d: Demand = {
      role,
      tokens,
      missionId,
      ...(["plan", "repair"].includes(role) ? { reviewTokens: 2048 } : {}),
      capabilities: [role],
      allowUnknownFree: true,
      refresh: oneShot || Date.now() - r.checked < 60000,
    };
    const ticket = ledger.reserve([r], d);
    let windows: Allowance[] = [],
      status = 0,
      retryMs: number | undefined,
      closed = false;
    return {
      id: ticket.id,
      headers(resp: Response) {
        status = resp.status;
        const now = Date.now();
        windows = rateWindows(resp.headers, now);
        retryMs = duration(resp.headers.get("retry-after"), now);
        for (const unit of ["requests", "tokens"]) {
          if (resp.headers.get("x-ratelimit-remaining-" + unit) === "0")
            retryMs = Math.max(
              retryMs ?? 0,
              duration(resp.headers.get("x-ratelimit-reset-" + unit), now) ?? 60000,
            );
        }
      },
      end(ok: boolean, actual?: number) {
        if (closed) return;
        closed = true;
        ledger.finish(ticket.id, {
          status:
            status === 429
              ? "limited"
              : ok
                ? "success"
                : status >= 400 && status < 500
                  ? "rejected"
                  : "uncertain",
          windows,
          retryMs,
          tokens: actual,
        });
      },
    };
  };
}
export function confirmModel(ledger: UsageLedger, ep: Endpoint, key: string, enable: boolean) {
  if (!key || !ep.freeTier || !ep.baseURL.startsWith("https://"))
    throw Error("Missing credential or price evidence");
  ledger.confirm(policyKey(ep, key), enable ? Date.now() + day : 0);
}

export function ordered(
  ledger: UsageLedger,
  endpoints: Endpoint[],
  lookup: (name: string) => string | undefined,
  role: string,
  tokens: number,
  hard = false,
  missionId?: string,
) {
  const map = new Map<Route, Endpoint>();
  for (const ep of endpoints) {
    const key = lookup(ep.apiKeyEnv);
    if (key) map.set(cloudRoute(ledger, ep, key, role), ep);
  }
  const ranked = ledger.rank([...map.keys()], {
    role,
    tokens,
    capabilities: [role],
    allowUnknownFree: true,
    hard,
    missionId,
    ...(["plan", "repair"].includes(role) ? { reviewTokens: 2048 } : {}),
  });
  // Keep Groq as the preferred coordinator. Actual admission repeats the checks
  // under BEGIN IMMEDIATE, including on schema retries and fallback attempts.
  if (role === "coordinate" || role === "plan")
    ranked.sort(
      (a, b) =>
        Number(Number.isFinite(b.score) && b.route.provider === "groq") -
        Number(Number.isFinite(a.score) && a.route.provider === "groq"),
    );
  return ranked.map((row) => map.get(row.route)!);
}
