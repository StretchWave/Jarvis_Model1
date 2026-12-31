## Windows self-regression

[The Windows regression runner](src/sandbox/windows/regression.ts) selects a pinned test suite by matching the entire approved file list against one of three exact manifests. The coordinator manifest includes the quota ledger and cloud budget. The routing manifest includes a read-only sandbox policy dependency. The phone-broker (`desk`) manifest includes `src/owner_desk.ts`, `src/missions.ts`, `src/phone_voice.ts`, and read-only coordinator, sandbox and speech helper dependencies. The selected suite fingerprint must match both baseline and candidate proofs before the service can save review copies. The project supplies neither the executable nor the suite. The broker runs the pinned suite and a fixed entry point inside two independent Windows jobs, checks bounded output and stores revision-specific evidence. It never runs a project shell or loads the candidate into the service. Unsupported manifests and missing browser verification fail closed. See [Phase 5](Phase5.md).

## Phase 5 AI plans

The authenticated sandbox broker checks the qualified lead, revision, term and confirmed free routes. The [AI request broker](src/sandbox/ai.ts) sends bounded JSON requests with the shared quota ledger. The service saves the generated plan locally for inspection. Authorization binds the exact script digest to the selected snapshot. Provider requests are journaled before sending. Recovery never automatically repeats an interrupted authorization. The reviewer has no edit or import interface. Different model IDs are required for planner, replacement and reviewer. A single bounded review covers all task criteria and the combined candidate after fresh local checks.

## Phase 5 offline plans

The paired mission API sends approved plans to SandboxBroker. The service tick selects one eligible mission, checks resources and advances a durable claim in [workflow.ts](src/sandbox/workflow.ts). Only verified task changes enter the checkpoint. Pending handoffs block scheduling. Ownership and version changes invalidate in-flight decisions. Recovery requeues only disposable offline claims and never imports or calls providers. Final review uses the existing one-time revision-bound copy path. See [Phase5.md](Phase5.md).

## Phase 4 coordinator path

The paired mission API calls [checkLead](src/router/lead_check.ts) for explicit draft checks. [Coordinator](src/coordinator.ts) ranks eligible candidates through the quota ledger, sends a bounded read-only challenge and validates the acknowledgement. [MissionStore](src/missions.ts) checks the lease and journal version inside a SQLite write transaction. Model recommendations and owner commands use separate entry points. A recommendation cannot execute a worker, import files or mark verification complete. See [Phase 4](Phase4.md) for limits.

## Phase 3 dispatch accounting

Cloud chat, routing, planning, review and the Pi broker use [cloud budgets](src/router/cloud_budget.ts) and a common [SQLite ledger](src/router/usage.ts). The service recovers held calls after acquiring its startup lock. Pairing protects the usage endpoint. Model approval never grants a worker additional filesystem permissions. See [Phase 3](Phase3.md).

## Phase 2 execution path

Authenticated owner → mission API → SandboxBroker → selected text snapshot → disposable QuickJS Wasm edit → trusted patch checks → clean read-only validation → SQLite evidence → one-time owner approval → new review folder. See [Phase2.md](Phase2.md). Windows Pi runs use the same owner and review flow. The service starts the native supervisor, brokers one scoped model proposal and verifies temporary edits before clean Wasm validation. The older paths mapped below are historical. The service blocks native dispatch and the native adapters and host validation runner fail closed.

# JARVIS architecture · Phase 0

[Readiness report](Phase0.md) · [Milestones](Roadmap.md) · [Execution policy](Security.md)

## Current execution map

Paths refer to the preserved Windows source snapshot. A path in this table is a route to audit, not permission for future agents.

| Entry | Dispatch and effect | Required boundary |
|---|---|---|
| Electron or browser | electron/main.cjs forks backend-entry.cjs. src/index.ts starts the Node service. public/app.js submits text or final browser speech recognition transcripts to src/ui/server.ts. | Owner-authenticated local session. Browser, renderer and microphone input are untrusted. |
| Chat | src/core.ts processes memory directives, context and project selection. src/router.ts and src/router/cloud_intelligence.ts produce routing decisions. SQLite stores turns, tasks and tool results. | Attach owner, project revision, allowed actions and cost policy before routing. Separate project memory from personal memory. |
| DIRECT | core.ts around 716 → skills/registry.ts → Windows, browser, media, filesystem and research actions → direct_tools.ts, host filesystem, shell or PowerShell. Git status runs in process working directory. | Owner PC actions only. Never make these available through agent text, tool responses or delegation. |
| SEARCH and FAST | search.ts performs web lookups. Cloud chat/provider paths send context to providers. A model tool call can request delegation, which core.ts around 1155 checks and routes back to an agent. | Redact and minimize outbound data. Revalidate the entire delegated request. Search results confer no authority. |
| Agent selection | core.ts around 828 starts orchestration. Around 986 and 1226 the core can call adapters directly. Around 1263 agent/agent_dispatcher.ts packages context for OpenCode. | All three paths need one policy check and execution broker. No legacy route around isolation. |
| Direct API | ui/server.ts handles orchestration launch, review, diff, cancel, reject and approval independently of chat. Project bootstrap creates a repository and commit. System cleanup can remove legacy files. Electron can launch desktop stations. | Distinguish read, owner mutation, host maintenance and worker requests. Require scoped approval for sensitive operations. |
| Discovery | core.ts initializes providers and refreshes agents/model_registry.ts. opencode_client.ts can spawn service start or serve. models/deepai_code.ts can start a daemon and issue an operate-capable session even for catalog access. | Passive discovery first. No automatic credential issuance, daemon launch or live task during inventory. |
| Workers | agents/codex_adapter.ts and antigravity_adapter.ts spawn CLIs. deepai_adapter.ts spawns the desktop runtime with CLI entry or falls back to RPC. opencode_adapter.ts sends session prompts over REST/SSE. | Isolate the actual executor, including remote tool handlers and child processes. A local proxy alone cannot constrain a host daemon. |
| Plan and run | orchestration/orchestrator.ts calls cloud planning, then adapter planning on failure. dag_scheduler.ts gates dependencies. worktree_manager.ts runs Git. Worker execution around 877, repair around 1005, supervisor follow-up around 1201 and second opinion around 1463 can all invoke adapters. | Broker every attempt with immutable scope. Treat planner commands and reviewer outputs as untrusted. |
| Validation and delivery | orchestrator.ts around 96 invokes host programs through execFile. Diff checks precede integration. Cloud verification around 628 and 1083 can be skipped or unavailable. Main integration is configurable around 739 and explicitly requested around 1388. | Fresh isolated validation, independent evidence, then owner-controlled import of the exact revision. |
| Voice output | public/app.js splits responses, calls the synthesis endpoint and plays buffers or browser speech. voice/voice_service.ts → kokoro_tts.ts → kokoro_worker_manager.ts → scripts/kokoro_worker.py. | Keep trusted local speech separate from worker tools. Never forward credentials or raw private logs to speech. |

## Proposed runtime

One persistent service owns SQLite, policy, resource reservations, identity, checkpointing and notifications. Electron is a reconnectable client. The optional Telegram channel uses OwnerDesk with a durable update offset, a SQLite outbox and an exclusive local polling lock. The authenticated desktop and Telegram share the mission command store. Only the service handles the bot token. The local speech and Opus workers run separately from project workers. Linux must run without Electron or a logged-in desktop. No change to service startup in Phase 0.

1. Create a mission with an immutable policy version and base revision. Persist criteria before any dispatch.
2. The coordinator proposes tasks. The core validates paths, dependencies, cost, capability and resource availability. A proposal cannot grant itself privileges.
3. Store job ID, attempt, coordinator term, quota reservation and outbox event in one transaction. Dispatch only after commit. Reconcile uncertain delivery by job ID before retrying.
4. Workers receive a scoped snapshot and return a patch, test artifacts and a short summary. The core validates all output. A clean verifier independently reconstructs the candidate.
5. Approval binds the candidate digest and destination. Recheck the base, owner, expiry and policy before applying. If the base changed, regenerate the diff and approval. Keep publication separate.

## Reuse and consolidation

Keep the dependency scheduler, Git diff handling, outcome history, SQLite migrations, local speech worker and conversation context. Consolidate direct and delegated execution before adding agents. Centralize cost classification and distinguish quota reset from telemetry expiry. Compare the browser and TypeScript sentence splitters with common fixtures before removing either. Keep manual integrations out of automatic selection. Verify the older dispatcher, gateway, local cleanup and fallback paths with coverage before deleting anything.

## Recovery contract

On restart, acquire a single service lock, load nonterminal missions, reconcile leases and running processes, invalidate stale leads and resume only jobs with known ownership. Ambiguous writes wait for inspection. A stopped mission stays stopped. During provider loss keep health, queue, owner messaging and safe existing work available. During network loss queue notifications. On disk pressure stop admission before checkpoints fail. Never merge because a reviewer disappeared.
