# Phase 0 · Readiness report

**24 December 2026 · Preparation complete. No application implementation started.**

The next development milestone is Phase 1, a persistent core tested with synthetic data. **Unattended execution is blocked.** No adapter has demonstrated confinement to one project, and no verified zero-cost replacement coordinator has passed a capability test. The source snapshot also permits proceeding after failed cloud verification.

## Review first

- [Interactive UI study](docs/phase0/Preview.html) — compare three themes and rehearse the voice, blocker and handoff flows. Open locally in a browser.
- [Architecture and execution map](Architecture.md) · [Security and rollback](Security.md) · [Agent policy](AgentPolicy.md) · [CLI and model inventory](ModelPolicy.md)
- [Desktop design](DesignSystem.md) · [Personality and voice recordings](Personality.md) · [Test evidence](Testing.md) · [Sample mission](docs/phase0/Mission.md)
- [Implementation roadmap](Roadmap.md) · [Contributor guidance](AGENTS.md)

## Baseline and recovery

Git HEAD at capture was `3d9d15946430f02d93f87026b67878e2c1177323`. The original working tree had 45 status entries with individual untracked files expanded. This includes the pre-existing deletion of src/models/local_chat.ts and new agents, orchestration, router and security files. Preserve those changes. No branch changes, commits, resets, stashes or staging were performed.

Backup directory on this PC — `%USERPROFILE%\Jarvis-Backups\Model1-20261224-phase0`. It contains source.zip, SHA256SUMS.txt, status.txt and a separate verified restore directory. All 108 included files matched byte for byte after extraction. Archive SHA-256 is `10409edd95b8b34e0235f7f61b81eb97a769fc47960624c52308def8d677aa3e`.

This is a source snapshot. It excludes .env, jarvis.config.json, debug.log, private runtime state, Git history, caches, dependencies and build products. It includes .env.example with empty key fields, the original Roadmap.md and the scratch inspection script. The backup shares the laptop's disk. It protects against source edits, not disk loss.

To recover, verify the archive hash with Get-FileHash, extract to a new empty directory, and verify each relative file against SHA256SUMS.txt. Compare against status.txt and the recorded Git revision. Recover selected files only after checking intervening owner edits. Do not overwrite the current checkout or restore secrets from a code archive. Back up private state separately before migrations.

## Hardware admission decision

Ryzen 7 8845HS, 8 cores / 16 threads, 16 GB RAM, RTX 4050 Laptop with 6,141 MiB VRAM, Windows 11 Home. Phase 0 measurements supersede the earlier free-space snapshot. C: had about **60.3 GiB free**. Free physical RAM varied from **4.20 GiB to 1.37 GiB** during inspection. These observations are not a workload benchmark. No Docker or Podman CLI was found on PATH. No runtime was installed.

| Resource | Initial decision | Measurement before expanding |
|---|---|---|
| Worker count | Queue at low memory. One worker maximum once isolation passes. Roles can operate sequentially. | Benchmark a representative build with voice active. Do not assume two will fit. |
| Memory | Require 4 GiB available and enough to retain 2 GiB after worker and runtime overhead. Worker cap 2 GiB. | Observe peak working sets, paging, available memory and voice latency across repeated runs. |
| CPU and storage | Two logical CPUs, 128 processes, 5 GiB writable scratch, 30 min per attempt. Preserve 10 GiB disk after reservations. | Confirm hard caps, disk growth, cancellation and cleanup. |
| Speech and power | Keep workers off GPU. Use local Kokoro. No local chat LLM or virtual desktop. Pause admission on battery or resource pressure. | Test sleep and resume. Do not change OS power settings automatically. |

## Findings in priority order

| Priority | Evidence | Required next step |
|---|---|---|
| Blocker | Host validation, inherited environments and alternate dispatch paths | Introduce a common enforcement boundary before enabling worker execution. |
| Blocker | orchestrator.ts around 1108 proceeds on failed review. Around 739 configuration can permit automatic main merge. | Preserve pending review on missing evidence and bind integration to owner approval. |
| High | Included quotas labeled free. Shared limits can be conflated with cache expiry. | Implement separate cost, eligibility, pool and reset records. Use both windows in the Antigravity example. |
| High | No demonstrated atomic coordinator transfer | Rehearse healthy specialist transfer, forced failover and stale decisions with fake providers. |
| High | CLI inventory can start services or issue credentials | Separate passive discovery from authorized startup. Dynamic entitlement remains unknown for offline services. |
| UX | Current workspace prioritizes shortcuts over decisions. Installed speech worker produced both samples. | Select a visual direction and compare raw audio with application playback before changing synthesis. |

## Gate 0 disposition

The archive was restored, five restricted suites passed, three interface journeys were exercised and the Taskboard test fixture progressed from 0/3 to 1/3 to 3/3. Provider outage and handoff steps are specified simulations, not an end-to-end result. The Linux port, Telegram pairing, actual isolation, live provider execution, owner listening preference and sustained load tests belong to later gates. No live coding agent, authenticated operation session or model inference was required for this audit.
