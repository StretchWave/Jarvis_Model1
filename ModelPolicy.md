# Model inventory and routing policy

## Current Windows policy · 29 December 2026

[Phase 3](Phase3.md) supersedes the historical observations below for dispatch. Current evidence and atomic capacity checks are required. Included allowances do not count as zero cost. Only the owner-triggered Pi transport is available for native edits.

**24 December 2026.** Windows observations are point-in-time metadata. No inference prompts were sent. Linux, actual task success, descendant cancellation and project isolation remain unverified for every provider. No current model has passed all free-coordinator checks.

## Adapter matrix

| Station | Windows observation and authentication | Pinning and output | Cost, quota and reset evidence | Cancellation and Linux readiness |
|---|---|---|---|---|
| Codex | Bundled CLI 0.167.0-alpha.4.1. Login status reported ChatGPT. Local model cache is not entitlement proof. | Adapter passes -m unless default, parses JSON events and reads final file. Validate output schema separately. | Included allowance, never classify as unlimited free. Adapter can consult DeepAI windows. Actual balance unknown. | Child abort path exists. Windows AppX lookup needs portable resolution. Linux CLI and isolated sign-in untested. |
| Antigravity | User .gemini/bin/agy.exe 1.6.4 returned models and usage. System32 alias pointed at the desktop application and failed its version probe. | --model, stream-json, plan or accept-edits and --sandbox. Help advertises --json-schema. Verify returned model ID. | Shared Gemini pool showed weekly 17% and five-hour 92%. Lowest window blocks use under the 20% reserve. | Child abort path. Linux home-bin lookup exists. Test permissions and cancellation in isolation. |
| OpenCode | Desktop executable and bundled resources/opencode-cli.exe found outside PATH. No running OpenCode process observed. Auth and active catalog unknown. | Provider/model, plan or build, REST/SSE. Catalog presence alone does not prove account access. | Require complete zero pricing or explicit verified free entitlement. Quota currently unknown. | Session abort supported in adapter. Require a confined daemon on each OS. |
| DeepAI Code | Desktop and .deepai-code/bin/deepai.cmd present. Catalog path can start a server and issue an operate-capable token. No such session requested. | CLI --model and stream-json, or RPC model selection. Validate both transports independently. | Explicit theosPerRequest = 0 is candidate evidence only. Distinguish external provider allowance. Never apply Codex windows to unrelated models. | Child kill or RPC interrupt. Windows launcher parser depends on exe/mjs. Linux launcher path exists in provider, direct CLI parity unverified. |
| ADCode / Freebuff | Windows app package and desktop executable respectively. No verified automated transport in project. | Manual only. | Unknown. | Exclude from selection on both systems. |
| Groq / optional NVIDIA | Cloud provider code present. No credential values read or API requests made. | Verify returned model, structured plans and review schema. | Do not assume account tier from configuration. Honor 429, Retry-After and all supplied windows. | Abort requests, reconcile ambiguous outcomes. Same HTTP contract on Linux, credential storage pending. |

Antigravity returned gemini-helium and gemini-4-hydrogen with low, medium, high and xhigh variants each. Observed weekly reset was 2026-12-27 17:47:09 UTC and five-hour reset 2026-12-24 11:24:05 UTC. Refresh before decisions. The current reviewAllowance helper caps expiry at two minutes, so that expiry must not be presented as a provider reset.

Codex cache included gpt-6.3-astra, gpt-6.2-astra, gpt-6.2-sol, gpt-reserve, gpt-6.1-terra, gpt-6.1-sol, gpt-6-astra, gpt-6-sol, gpt-6-luna, gpt-5.6-sol, gpt-5.6-terra, gpt-5.6-luna and codex-auto-review. The adapter currently exposes the configured model or default. Do not advertise cached entries as callable until verified.

## Selection procedure

1. Use deterministic local operations for formatting, test execution, health, scheduling, replay and notifications. Project operations still require confinement.
2. Filter by policy, verified identity, sandbox compatibility, actual capability, context size, healthy transport, price evidence and availability. Unknown pricing fails free-only routing. Unknown auth is not confirmed auth. No silent substitution of model or transport.
3. Separate zero-charge models, metered free tiers, included subscription, paid and unknown. ₹0 extra spend by default. Reserve subscription capacity for difficult work under owner policy. Free-only excludes subscription and paid models. No new spend without a specific approval.
4. Maintain account/provider/pool/window records with observed time, actual reset, source and confidence. Deduplicate shared pools even across CLIs. Subtract outstanding reservations from each window. Enforce the 20% personal floor after estimated consumption. Unknown is never a synthetic balance. Keep verification capacity available.
5. Choose the least scarce qualifying model for routine work. For complex work use measured outcomes on comparable tasks, likely retries, latency and available context. Record the winning reason and exclusions. Release reservations after reconciliation.
6. Start coordination with Groq when eligible. If exhausted, prefer any proven free CLI lead on a separate pool, then explicitly enabled free cloud. If none qualifies, wait and notify. Never downgrade to unverified completion. Apply this rule to planning, assignment, repair and final review.
7. Separate a short retry cooldown from a reset. Honor provider hints. When the window expires, refresh before admitting more work. Avoid polling on every token or switching models within an exhausted pool.

**Before implementation** address src/agents/model_registry.ts eligibility around 440, included allowances marked free in the Codex and Antigravity adapters, and OpenCode cost classification when output pricing is missing. Require a read-only capability probe before any future live canary.
