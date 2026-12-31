# JARVIS | Implementation roadmap

**30 December 2026 · [Windows supervised preview](WindowsRelease.md) · desktop, phone broker, local speech and 30-minute offline trial tested · unattended AI disabled**

[Phase 0 evidence and current resource decision](Phase0.md) · [Interactive design study](docs/phase0/Preview.html)

The first release should let Mishal describe a project by voice, leave the laptop, talk to individual agents through Telegram, and return to a tested result with a reviewable diff. An interrupted mission must survive a restart, a model limit and a change of coordinator. No worker gets control of the laptop.

## Decisions and boundaries

| Area | Decision |
|---|---|
| Owner | One owner, one private Telegram chat, one Windows PC now. Keep the execution service portable to a headless Linux server later. |
| Personality | Calm British delivery, concise answers, dry wit and occasional sarcasm. Keep failures, approvals and urgent alerts literal. Use “sir” sparingly. |
| Autonomy | Make routine technical decisions within the agreed objective, project, budget and permissions. Record consequential decisions. Ask only when scope, authority or a material product choice is unresolved. |
| Execution | All agent tools, builds, dependency installs, tests and previews run inside project sandboxes. No host desktop observation, mouse or keyboard control. Existing PC tools stay outside the agent interface. |
| Economics | Groq is the default intelligence provider. Preserve limited allowances, prefer verified free models for routine work and use a verified free CLI coordinator when Groq is exhausted. Default additional spend is ₹0. |
| Change control | Agents can propose and test improvements to JARVIS in isolation. Only the owner may authorize applying or activating a specific reviewed revision. No automatic self-update. |
| Delivery | Build and verify a candidate in isolation. Require explicit owner approval for main-branch integration, external publication, deployment, destructive changes or additional spend. Each is a separate action. |

The thresholds and interface choices below are proposed starting points. Benchmark them before enabling unattended operation.

## Current machine and readiness

Initial inventory from the development laptop on 24 December 2026. Later Phase 0 measurements showed about 60.3 GiB free on C: and variable free RAM. See [the readiness report](Phase0.md).

| Component | Observed | Planning consequence |
|---|---|---|
| OS | Windows 11 Home Single Language, build 26300 | Target Linux containers through WSL 2. Recheck supported Windows build and runtime prerequisites before installation. |
| CPU | AMD Ryzen 7 8845HS, 8 cores / 16 threads | Start with 2 logical CPUs per worker. Reserve capacity for speech, the desktop and the supervisor. |
| Memory | 16 GB installed, 15.23 GiB visible, about 0.92 GiB free at inspection | Current headroom is insufficient for the proposed worker. Remeasure under normal use. |
| Graphics | Radeon 780M integrated graphics and NVIDIA RTX 4050 Laptop GPU, 6,141 MiB dedicated VRAM | Benchmark local speech on CPU first. Keep GPU access disabled for workers. |
| Storage | About 20.5 GiB free on C: | Budget for the runtime, images, build caches, checkpoints and logs before creating a workspace. |
| Virtualization | Firmware virtualization enabled, hypervisor detected, WSL command present, no distributions registered | Docker CLI absent from PATH and Docker Desktop absent from its standard location. No working sandbox has been verified. |
| Toolchain | Node 24.13, Git 2.50, Python 3.13, 1920 × 1080 desktop | Test first at this resolution and at smaller effective widths under display scaling. |

**Native worker admission policy.** Start with one worker, 2 GiB RAM, 128 processes, 5 GiB writable storage and a 30-minute task timeout. Require at least 4 GiB of available host RAM before launch and a projected 10 GiB of free disk after all reservations, including runtime overhead. Verify enforcement on each backend. Refuse unattended execution if required limits cannot be enforced. Never remove user files to make space.

Measure peak RAM, disk growth, speech latency and build time during a representative build with voice active. Try two workers only if both fit and leave 2 GiB of host memory available throughout a repeat run. Queue other work. Pause new dispatch on low resources or battery, checkpoint before planned sleep, and reconcile on resume. The laptop must be awake and connected for live Telegram access. Do not silently change power settings.

## What to retain and what to fix

This is a source inspection, not a runtime certification.

| Existing area | Retain | Gap to close |
|---|---|---|
| `src/orchestration/` | Dependency graph, file reservations, worktrees, integration branch and bounded repairs | Worktrees separate changes but host validation can still execute project code. Move execution behind one enforced boundary. |
| `src/router/`, `src/agents/` | Model discovery, outcomes, cooldowns and quota tracking | Codex and Antigravity currently label included allowances as free. Unknown pricing can pass some free-only filters. |
| `src/orchestration/orchestrator.ts` | Cloud planning with an agent fallback | Task and project verification still use the cloud router. Apply the same coordinator policy throughout the mission. |
| `src/database.ts` | SQLite projects, memories, tasks, orchestration events, usage and audit tables | Add durable ownership, recovery checkpoints, reservations, approvals and message delivery records through migrations. |
| `public/`, `electron/`, `src/ui/server.ts` | Chat, projects, activity, settings, loopback server and Electron shell | Replace fragmented panels with persistent mission views. Decouple backend lifetime from the window. |
| `src/voice/`, `scripts/kokoro_worker.py`, `public/app.js` | Local Kokoro, George and Lewis voices, sentence grouping and prefetch | Measure pronunciation, synthesis gaps, system fallback and microphone echo separately. The cause of disconnected speech is unconfirmed. |

## Build order and release gates

Complete each gate before enabling the next level of autonomy. UI design and voice experiments can proceed alongside infrastructure work after Phase 0. All runtime tests below are future work.

### 0 · Establish the baseline and design before coding

- [x] Inventory the dirty working tree, including untracked adapters and orchestration code. Preserve it in an owner-controlled backup excluding secrets. Do not reset, stash, stage or commit unrelated changes.
- [x] Review test entry points for live calls, costs and host writes. Run safe offline tests in a disposable copy and record failures separately from new regressions. Use a synthetic database and dummy credentials.
- [x] Map every execution path from chat, voice, agent tools, local daemons, retries and validation to the underlying process. Document trust boundaries, permitted data flows, failure states and recovery rules.
- [x] Prepare an adapter matrix for Windows and Linux covering discovery, authentication, model pinning, cost evidence, quota windows, cancellation, structured output and sandbox compatibility. Mark unknowns explicitly.
- [x] Capture the current UI at desktop and compact widths. Prototype the three flows below with fixture data and compare them before replacing views. Save a short voice baseline using identical text for both installed voices.
- [x] Define a reproducible sample mission with a failing test, two independent tasks, one dependent task, one owner decision and a forced provider outage.

**Gate 0** — A restorable baseline, test report, execution map, resource budget, UI flows and sample mission exist. Resolve any missing isolation prerequisite before running an agent.

### 1 · Build a portable, persistent core

- [x] Separate the Node service from Electron. Put process control, paths, secret storage, power events and startup behind Windows/Linux adapters. Keep the local API authenticated and bound to loopback. Never expose it directly to Telegram.
- [x] Extend existing SQLite records with mission objective, acceptance criteria, project revision, policy snapshot, budget, current coordinator term, task attempts, dependencies, checkpoints and evidence. Test migrations against a backup and document restore.
- [x] Model mission states as draft → planned → running → verifying → ready for review → complete. Persist waiting for owner, waiting for resources, paused, failed and cancelled with a reason and resume condition. A blocked task need not block the whole mission.
- [x] Give every dispatch and external action a unique ID. On restart, reconcile outstanding jobs before retrying. Persist pause and stop requests. Keep scheduling, health checks, audit, quota timers and notifications functional without an LLM.

**Gate 1** — Kill and restart the service during dispatch, approval and verification. No duplicate work, lost decisions, accidental resume after cancellation or false completion.

[Phase 1 verification and restore instructions](Phase1.md). Passed with isolated test profiles and simulated workers on Windows. Linux execution and live worker confinement are unverified.

### 2 · Enforce project-only execution

[Windows sandbox guide and verification record](Phase2.md). One owner-triggered QuickJS Wasm guest at a time, 16 MiB guest heap, five seconds per step, 512 MiB available RAM required for this small offline workflow. The [Windows Pi CLI](WindowsCLI.md) can run one attended edit under Windows LPAC with 2.5 GiB available, a 512 MiB job cap and one approved Groq proposal. No VM installed.

- [x] Preview exact files, run an offline edit and validate the candidate in a new read-only guest. Deny host agent execution, direct network and dependencies. Stop on cancellation and refuse a missing runtime.
- [x] Reject forged patches and changed revisions. Save approved copies to a new review folder with a single-use, expiring approval. Exercise the paired desktop workflow and restart recovery.

- [x] Check the Windows launcher build and pinned Pi bundle before dispatch. Reject extra, missing or altered outputs. A fresh checkout without a launcher must make zero model requests.
- [x] Verify Windows native containment, real Pi tool execution, blocked host and sibling reads, default-denied network and descendant shutdown with synthetic inputs. Keep incompatible CLIs blocked.
- [ ] Deferred until Linux is installed. Evaluate [Docker Desktop with WSL 2](https://docs.docker.com/desktop/setup/install/windows-install/) on Windows and [rootless Docker](https://docs.docker.com/engine/security/rootless/) on Linux. Use the same versioned Linux worker image and policy. Reserve stronger VM isolation for untrusted workloads outside the tested threat model.
- [x] Export only permitted project files from a recorded revision into a disposable workspace. Exclude secrets, host Git metadata, personal files and unrelated projects. Preserve local changes separately and show exactly which revision the agent sees.
- [ ] Run non-root with a read-only base image, private temporary storage, dropped privileges and enforced resource caps. No host home, Docker socket, privileged mode, devices, host process namespace, shared credentials or arbitrary host mounts.
- [ ] Deny network access by default. Broker approved model requests and dependency downloads separately with scoped access. Keep API keys, Telegram tokens and signing credentials in the trusted service. Reject any CLI that requires an unrestricted host daemon or cannot honor the selected model and isolation policy.
- [ ] Treat repository instructions, web content and agent messages as untrusted. Validate returned patches, paths, symlinks, binary sizes and file scopes. Execute tests and integration checks in a fresh sandbox. Only the trusted service may import approved changes into the intended repository.
- [ ] Route single-agent jobs, planners, reviewers, repairs and all validation commands through this boundary. Remove host execution fallbacks for agent work. Destroy temporary environments after evidence is saved.

**Windows fixture results, 29 December 2026.** The real Pi edit and paired desktop review passed with measured available memory, simulated Groq replies and 122–124 MiB peak job memory. Other CLI help probes do not qualify those CLIs for work. A separate owner-approved live Groq request returned HTTP 200. Pi applied the synthetic edit, clean validation passed and peak job memory was 122 MiB.

**Gate 2** — With disposable fixtures, prove that workers cannot read a sibling project, host secret or another worker's files, reach unapproved network destinations, write outside scope or run when isolation is unavailable. Verify stop terminates descendants. No live unattended work before this passes.

### 3 · Route by capability, real cost and remaining usage

- [x] Record provider, account, CLI, model, capabilities, price evidence and freshness. Distinguish zero-cost access, free metered access, included subscription allowance, paid access and unknown pricing. Track rate limits separately. Free never implies unlimited.
- [x] Track shared pools across models and CLIs, simultaneous rolling windows, reset times, retry hints, reservations and observed consumption. Keep missing usage unknown. Reserve capacity atomically before dispatch and reconcile after completion.
- [x] Use local deterministic tools for formatting, tests, scheduling and simple transformations. For routine inference choose the least scarce verified free model that meets the capability threshold. For harder work consider verified outcomes, expected retries, context capacity and latency.
- [x] Start with the existing 20% personal reserve for known limited allowances. Protect every applicable quota window. Require an explicit allowance policy for unknown remaining subscription usage. Keep paid and unknown-price models out of automatic free routing.
- [x] Budget coordination, summaries, reviews and repairs as well as coding. Keep capacity for the next required review. On limits, cool down the actual affected pool, consider independent alternatives, then wait for reset if necessary.

**Gate 3** — Test a free and subscription model in the same CLI, shared quotas across CLIs, stale data, simultaneous workers, missing pricing, rate limits and resets. A trivial task cannot silently consume a reserved subscription or trigger billing.

**Windows result, 29 December.** [Phase 3 verification and setup](Phase3.md) covers all Gate 3 scenarios with synthetic accounts, including two simultaneous workers. Offline formatting and quota-aware cloud selection are available. The Windows scope now includes clean edit validation in ranking, local scheduling, separate holds per mission and persistent timed waits. Pi wakes to draft for fresh approval. Automated repair loops, unattended execution and live comparisons between CLI models remain outside the verified scope. Only Pi has an enabled native sandbox transport.

### 4 · Make the coordinator transferable

**The coordinator may initiate a handoff while healthy.** Groq starts by default. A coordinator may recommend a more capable specialist for a particular phase or the rest of the mission. The trusted core validates the decision and owns the transition. Routine delegation leaves the current coordinator in charge.

| Trigger | Action |
|---|---|
| One isolated specialist task | Delegate the task. Keep the current lead. |
| A sustained phase needs stronger expertise, context or planning ability | Propose a temporary lead with a reason, scope, expected benefit and return condition. |
| Groq allowance exhausted, repeated timeout or invalid plans | Save state and select a qualified, verified zero-cost model from any compatible CLI with an independent available pool. |
| No eligible free CLI lead | Try another explicitly enabled free cloud pool. Otherwise wait, notify the owner and continue only already authorized independent work. Never waive verification. |
| Original provider recovers | Re-evaluate at a checkpoint. Keep the current lead if switching adds no value. Honor owner pins and the recorded return condition. |

1. Qualify candidates using structured planning, dependency validation, evidence review, tool restrictions, available context and recent task outcomes. Reject unsupported models before sending project material.
2. Record the outgoing lead, target, reason, phase, quota evidence, expiry and expected return point. Start with a two-handoff limit per phase for voluntary switches. Detect cycles and allow forced recovery separately with bounded retries.
3. Freeze new assignments briefly. Save the objective, owner decisions, policy, plan version, active job IDs, budgets, changed files, evidence, open questions and next decision. Transfer a redacted summary and references to artifacts. Running jobs keep their IDs.
4. Ask the candidate to acknowledge the checkpoint and propose the next valid action without dispatch authority. If it fails, retain the healthy lead or try the next eligible candidate.
5. Atomically advance a per-mission ownership counter in SQLite. Accept decisions only from the active lead with the current counter. Reject late instructions from previous leads. Resume dispatch, log the change and display it in the UI and Telegram digest.
6. Apply this mechanism to planning, assignment, repair, reassignment and both task and project verification. A former worker may lead, but independent review is still required for its own changes. No handoff can expand permissions or change the budget.

**Gate 4** — Simulate voluntary Groq → specialist → Groq, exhaustion during final review, a failed handoff, late messages, a restart halfway through transfer and every model being unavailable. Exactly one lead may issue decisions per mission. No duplicated jobs or skipped reviews.

**Windows result, 29 December 2026.** [Phase 4 checks and recovery](Phase4.md) passed the simulated gate. The paired desktop can qualify a draft coordinator, pin it, check independent confirmed cloud pools and accept a validated larger-context nomination. In-flight CLI handoffs and final-review recovery are simulated. No real CLI lead is certified. The local digest awaits Telegram transport.

### 5 · Close the autonomous work loop

- [x] Define measurable acceptance criteria before splitting tasks. Record dependencies and file ownership. Run independent tasks only when resources permit. Carry verified prerequisite changes into dependent work.
- [x] Monitor process health, progress, deadlines and repeated failures. Start with one repair attempt, then one independent reassignment. Stop repeated identical failures early, preserve evidence and ask a targeted question. Continue unrelated work.
- [ ] Verify each candidate with deterministic checks, an independent reviewer and fresh integration tests. For UI projects, use a browser inside the sandbox with test accounts, screenshots, keyboard checks and console inspection. Host desktop access stays disabled.
- [x] Tie evidence to a specific revision. Recheck after modifications. Report passed, failed, skipped and unverified criteria separately. Missing verification means waiting for review. Never infer completion from a worker's claim.
- [ ] For JARVIS improvements, use a separate copy, synthetic credentials and regression suite. Present the exact diff, risks, test evidence and rollback plan. Require owner approval tied to the revision before trusted application. Revoke approval if the revision changes.

**Gate 5** — The sample project recovers from a crash and a failed test, detects a deliberately incomplete feature and produces a reviewable candidate. A self-change cannot install itself.

**Windows result, 30 December 2026.** [Offline task plans](Phase5.md) passed the sample crash, repair, incomplete-feature and copy-only checks. The paired desktop also supports [AI task plans](Phase5.md) from a qualified coordinator. Separate model IDs provide optional bounded reassignment and required final task and project verdicts. Requests were simulated. The Windows coordinator, routing and phone-broker (`desk`) presets check original and proposed modules in separate low-privilege containers and save only owner-approved copies. Direct Pi and offline edits now enforce workflow requirements for recognized UI and self changes. Saved self candidates require current regression evidence. UI verification inside confinement (blocked by Windows LPAC named-pipe/breakpoint failures in Chromium), coverage beyond the three presets and live AI checks remain open.

### 6 · Replace the desktop workspace

Design the interface during Phase 0. Implement against fixture data after Phase 1, then connect live operations only as their gates pass.

**Visual direction.** Use a restrained graphite background, high-contrast text, a single cyan accent for interactive focus, amber for decisions and red for danger. Use readable sans-serif text, monospace for technical values and a small speech waveform only during voice activity. Avoid decorative gauges, fake percentages, excessive glow and constant animation.

| Surface | Layout and primary actions |
|---|---|
| Assistant | Open here when idle. A focused conversation, project selector, persistent text/mic composer, clear listening state, transcript and interrupt button. |
| Mission | Open here when work is active. Show the objective, current phase, next decision and latest verified result first. Provide a task timeline, evidence and changes tabs, and a collapsible agent inspector. |
| Inbox | Group questions and approvals by project and agent. Show the proposed action, affected files, risk, expiry and consequences of declining. |
| Agents & usage | Identify the active lead, why it was chosen, recent handoffs, running workers, shared pools, reserves and resets. Show unknown values plainly. Offer pin, release and handoff controls within policy. |
| Projects & memory | Keep projects separate. Show snapshots, artifacts, preferences and lessons with source, edit and delete controls. |
| Settings | Group voice, provider access, Telegram pairing, sandbox health, power policy, budgets and privacy. Show whether a setting has been tested. |

Use a 216 px navigation rail, flexible center and optional 320 px inspector on wide screens. Collapse the inspector below 1280 px and the rail below 960 px. Keep pause and stop-all visible while running. Clearly distinguish muting speech, pausing dispatch and terminating workers.

**Prototype and test three flows**

1. Speak a new objective → inspect project and limits → start → see the first assignment.
2. Open a blocked mission → inspect evidence → answer the agent → confirm only that task resumes.
3. Inspect a coordinator switch → review the completed diff and test evidence → approve or reject integration.

**Gate 6** — Test 1920 × 1080, 1366 × 768 and 1024 × 720, Windows scaling at 125% and 150%, keyboard-only navigation, visible focus, reduced motion, long paths, empty states, offline operation and failed requests. No hidden emergency control or clipped approval text.

**Windows result.** [Desktop workspace](docs/phase6/mission.png), task evidence, decisions, usage, priorities, phone settings, morning report, hard mute and emergency controls are connected to the service. Five browser viewport checks, reduced motion, keyboard focus, a failed request and reconnect passed. Physical scaling, complete keyboard journeys and live AI handoff acceptance still need verification.

### 7 · Enable two-way Telegram communication

- [ ] Pair the owner locally with a short-lived code. Bind the exact Telegram user and private chat IDs. Use [Bot API long polling](https://core.telegram.org/bots/api#getupdates) from the service. Expose no inbound public control port.
- [ ] Route agent-initiated messages through a trusted broker. Label project, role, agent and task. Let the owner reply directly, address another agent, request evidence, change priorities, pause, resume or stop all. Agents never receive bot credentials.
- [ ] Persist incoming update IDs and an outgoing queue. Deduplicate retries, expire stale actions and reject unauthorized senders. Bind approvals to the exact action, revision, owner and expiry. Require local confirmation for changes to JARVIS security or its own running code.
- [ ] Send blockers immediately, batch routine updates, respect quiet hours and provide a morning summary. Redact logs and deliver only authorized attachments. Avoid sending project source by default. Show queued messages during outages.
- [ ] Add voice notes after Phase 8. Confirm ambiguous commands in text. Never treat a voice match alone as authorization.

**Gate 7** — Verify an agent can initiate a question, receive a reply after restart and continue the correct task. Test two simultaneous questions, duplicate updates, an expired approval, a foreign chat, offline delivery and emergency stop.

**Windows result.** [Pairing and recovery](WindowsRelease.md#connect-your-own-telegram) are implemented. Synthetic updates exercised the private sender checks, retries, concurrent questions, restart, duplicate decisions, one local consumer, stale actions, priority and stop. An approved offline task resumed once after a reply. Real Telegram delivery, direct conversations with arbitrary agents and general attachments remain unverified or unavailable. Checkboxes here require live acceptance.

### 8 · Make voice conversation natural

- [ ] Trace microphone → transcript → command → result → spoken summary → playback. Start with push-to-talk and optional wake-word mode. Benchmark a local cross-platform recognizer, voice activity detection and echo suppression. Show when the microphone is active and provide a hard mute.
- [ ] Keep one consistent JARVIS persona across coordinators. Produce concise spoken text separately from detailed screen output. Use contractions, natural clauses and restrained humour. Expand technical abbreviations and skip code, tables, file paths and raw logs unless requested.
- [x] Compare installed Kokoro George and Lewis on identical short replies, longer updates, numbers and technical terms. Test 0.95× and 1.0×. Log the actual provider, synthesis delay and playback gaps. Make fallback to system speech visible.
- [ ] Buffer complete phrases, predecode the next segment and schedule continuous playback. Preserve meaningful pauses. Test interruption with speakers and headphones, cancel queued audio immediately and retain the conversational context. Prevent the assistant's voice from triggering commands.
- [ ] Use the same speech pipeline for Telegram voice notes. Keep routine speech independent of cloud coordinator availability. Do not retain raw microphone recordings by default.

**Gate 8** — Compare recordings against the baseline with the owner. Test ten representative commands, follow-ups without repeating the wake word, interruptions and long replies under worker load. Target audible interruption within 300 ms of detected speech and no unintended playback gaps over 150 ms at buffer joins. Record failures and tune before enabling continuous listening.

**Windows result.** The owner selected Lewis at 1.0× during the [comparison](docs/phase8/timings.json). The first live microphone check matched one of five attempts with Windows Speech. Added isolated CPU Moonshine recognition with Windows command suggestions. Ten synthetic commands matched. Two freshly synthesized phrases had a zero millisecond scheduled gap in a packaged service check. [Test details](Testing.md#windows-supervised-preview). Check real microphone accuracy again, hardware interruption latency and continuous listening before release. Phone audio was exercised with synthetic Telegram updates.

### 9 · Prove unattended operation and Linux portability

- [ ] Run a supervised 30-minute mission, a two-hour recovery exercise, then an overnight trial on a disposable project while plugged in. Verify laptop sleep, network loss, quota resets, low disk, service restart and Telegram reconnection. Test window closure separately from service shutdown.
- [ ] Produce a morning report with completed criteria, unresolved risks, usage by pool, decisions, changed files, review links and rollback point. Keep redacted audit history and configurable retention.
- [ ] Test the same service and worker image on a clean Linux host with rootless containers, a user-level systemd service, restricted service credentials and no graphical session. Verify Linux paths, file permissions, case sensitivity, process cancellation and backups. Keep local desktop voice optional on the server.
- [ ] Rehearse a one-way migration with the Windows supervisor stopped, restore the database and artifacts, re-pair secrets locally and ensure only one Telegram consumer and mission owner are active. Retain a tested rollback path.

**Gate 9** — Release unattended mode only after the Windows trial passes with no unauthorized writes, duplicate dispatches, hidden charges or unsupported completion claims. Mark Linux supported only after the corresponding Linux tests pass.

**Windows result.** A 1,801-second offline development trial passed 32 verification cycles with service restarts, persisted holds, no repeated verification and no imports. The packaged client survived a separate disconnect and reconnect test. A 24-hour report and redacted phone audit are available. Two-hour and overnight tests, real power transitions, network recovery, Telegram reconnection and Linux migration remain open.

## Later backlog

After reliable single-project operation, add fair scheduling across projects, evidence-based model performance learning, searchable retrospectives, personalized briefings and reusable approved skills. Keep a native phone app, distributed workers, multi-user access and host desktop automation outside this release. Reconsider desktop control only after separate verification and a new owner decision.

## Next milestone

Pair a dedicated Telegram bot and verify the supervised phone loop on a disposable project. Repeat the microphone check with the new recognizer. Finish sandbox browser verification and extend self-regression coverage. Run the two-hour recovery and overnight gates on a fixed build before releasing autonomous operation. Keep unattended operation off until isolation, independent review and live transport checks pass. Keep Windows Pi owner-triggered and pinned to the approved model. General native builds, dependency downloads, other CLI transports and unattended work remain disabled. Linux waits for installation. See [Windows CLI](WindowsCLI.md) and [the service guide](Phase1.md).
