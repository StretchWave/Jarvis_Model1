# Phase 1 · Persistent service and mission recovery

[Roadmap](Roadmap.md) · [Recovery suite](tests/test_service_recovery.ts) · [State transitions](src/missions.ts) · [Service entry](src/service.ts)

## Operating the development build

- Start the desktop as usual. Electron connects to the authenticated service for its working directory or starts it in a detached process. Closing the window leaves that service running. Reopening the same profile reconnects. No startup task or Windows service is installed.
- For browser use, run `npm start` if the service is stopped. In a second terminal in the same profile run `npm run connect`. Open the displayed loopback URL and enter the single-use code within 60 seconds. The tab token expires after 12 hours or a restart. Never share it. A bare health check reports readiness only.
- Run `npm run service:stop` in the same profile to shut down the service. A foreground Node process also accepts Ctrl+C. Stop the desktop first if you do not want its connection-loss notice.
- Use Activity → Orchestrations to save a mission, pause, resume or cancel it. Chat coding requests become drafts. Existing orchestration history is read-only. An unfinished older run gets a reference in the owner queue for inspection. No previous task is automatically dispatched.
- Live coding, background provider discovery, gateway-backed model switching and worker-backed chat are held until isolation is verified. Configured cloud chat and deterministic owner commands are separate. A draft does not mean that code is being written.

## Ownership and storage

A separate SQLite lock beside the configured database excludes a second running service against that file. The lock releases on process death. A new launch rotates service credentials. The local client verifies the service challenge before presenting the key. Windows protects the runtime key with current-user DPAPI. Linux uses a private runtime directory and owner-only key file. Provider secrets on Linux use environment variables or session memory when encrypted storage is unavailable. Electron reports power events. The headless adapter checks timer gaps and Linux battery telemetry when present. The service cannot keep working while the host sleeps.

Migration 3 adds missions, mission_actions and mission_events without dropping old tables. Each transaction stores a versioned JSON checkpoint and an event with a unique request ID. The mission captures objective, revision, criteria, policy, budget, coordinator term, task dependencies, attempts, evidence and decisions. Each dispatch and verification has a distinct durable job ID. Task dependencies must be acyclic. Notifications and due reminders use a durable local outbox. Acknowledging a notification does not delete the audit event.

The public API exposes owner commands and read-only mission history. It rejects worker claims, results, direct verification and starting live work. The test-only IPC driver exercises those internal paths with synthetic evidence. Completing a mission records a review decision only. It never merges, publishes or deploys code.

| Last durable state | Restart behavior |
|---|---|
| Queued, never claimed | Same job ID remains queued. |
| Active task or verification | Mark uncertain. Reconcile the original job before retrying. No automatic success. |
| Paused while active | Remain paused. Explicit resume leads to reconciliation. |
| Waiting for owner or resources | Preserve the question or timed wake. Independent work may progress when eligible. |
| Ready for review | Preserve candidate and evidence. Reject approval for another revision. |
| Cancelled, failed or complete | Reject new transitions. Identical command retries are idempotent. |

## Backup and restore

Before the first service migration of an existing database, the service writes a consistent SQLite copy beside it using VACUUM INTO, checks integrity and renames it to a file ending in `.before-phase1-<timestamp>.db`. A failed copy stops startup. The recovery copy contains private data. Keep it out of source control and restrict access to the owner.

1. Close Electron, stop the service and verify no other process has the database open.
2. Preserve the entire current profile, including any SQLite sidecars. Never put older main database files alongside newer WAL files.
3. Copy the selected backup into a fresh profile as `.jarvis_data/jarvis.db`. Use a fresh configuration pointing only at the copy.
4. With a read-only SQLite client confirm that PRAGMA integrity_check returns ok, inspect schema_migrations and compare expected history. For rollback use the matching Phase 0 code and dependencies in a separate directory. Starting Phase 1 on the old copy upgrades it again.
5. Switch profiles only after verification. Keep the previous profile for recovery. A rollback to the pre-migration snapshot omits later activity.

## Verification limits

The test process runs in a temporary user profile with a synthetic database and mock chat. Forced stops occur after durable transitions, including before and after approval. They exercise service death and restart, not an OS power cut. No private profile migration, subscription inference, real project execution, Telegram integration, Windows installer or Linux deployment is claimed. Remaining isolation and live platform checks belong to later gates.
