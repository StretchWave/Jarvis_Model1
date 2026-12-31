# Project confinement and recovery

**Status — [offline Wasm checks and Windows Pi CLI edits](Phase2.md) verified with Windows fixtures. No worker is certified for unattended use.**

The permitted area consists of an explicitly selected project snapshot and disposable private scratch space. The toolchain can read its own isolated runtime. Neither the coordinator nor a child process may read unrelated host data. A project path, a Git worktree, a CLI mode or a prompt alone cannot enforce this.

## Authority

| Principal | Allowed | Denied or gated |
|---|---|---|
| Owner | Select scope, budgets, pause, stop, inspect and approve | A spoken phrase alone cannot approve sensitive actions. |
| Trusted service | Export allowed files, reserve resources, broker model access, record evidence | No automatic expansion of scope. Host control and project tools use separate interfaces. |
| Coordinator | Read redacted state and recommend assignments or handoffs | No shell on the host, secrets, policy changes, arbitrary messaging or self-approval. |
| Worker | Read permitted snapshot, modify assigned paths, run isolated project commands | No host files, sibling jobs, credential stores, host daemon sockets, shared write caches, global installs or direct internet. |
| Reviewer | Read candidate and independent evidence in a fresh sandbox | Cannot modify the candidate or approve own work. |
| Telegram broker | Send redacted questions and route authenticated replies | No public control port, group commands, arbitrary recipients or reusable approvals. |

## Before any live job

1. Verify a lightweight enforcement backend on this OS. Start with one constrained process environment. Evaluate a restricted native backend and Linux containers against identical tests. No installation or virtual desktop is assumed. If neither fits, queue work.
2. Export a manifest from an identified base. Exclude private configuration, .env variants, .git metadata, machine state, credentials and linked paths. Refuse ambiguous Windows drive paths, junctions, alternate streams, case collisions, symlinks and hard links that cross the boundary. Validate at open and import time.
3. Use an unprivileged identity, minimal environment, private home/temp, read-only runtime, restricted writes, process-tree termination and CPU, RAM, disk, time and process caps. Test descendants under the same restrictions.
4. Deny network by default. Separate model requests from dependency downloads. Allow only policy-approved destinations and data, with broker-held credentials. Block local services, private networks and unexpected redirects. Treat dependencies, generated tests, websites and patches as untrusted.
5. Validate all changed, deleted, renamed, binary and newly created files against scope. Reject hidden configuration changes, oversized output and unexpected executable metadata. Run clean tests without host Git hooks. Preserve dirty files. If uncertain, retain the candidate for review.
6. Require an owner-bound, single-use, expiring approval for a specific revision and action. Main integration, publication, spending and deployment each require their own approval. JARVIS self-changes require local review and approval before activation. Keep stop available without a model.

## Current blockers

- DirectTools.readFile accepts a caller path. The filesystem skill labels reads SAFE. Neither is a project boundary.
- The disabled DeepAI CLI implementation copies the host environment. Other child processes can inherit it. DeepAI RPC and OpenCode may execute outside a restricted worker. A planner's read-only instruction does not constrain those services.
- Legacy host validation and direct CLI adapter execution are blocked. Only the [Windows Pi broker](WindowsCLI.md) can start an isolated native edit. The separate [Phase 5 regression runner](Phase5.md) executes pinned synthetic tests against read-only copies of the five modules in the chosen coordinator or routing preset inside LPAC with Node permissions. It has no import or installation authority. Keep them blocked until an isolated native runtime passes the full matrix. The offline guest has no native test runner.
- Keep the phone broker opt-in. A two-minute code binds one private chat and user to a dedicated bot. Check sender, time, update ID, reply scope, mission version and plan before releasing a checkpoint. Keep installation, integration and release of global holds local. Reject unrecognized audio paths and redirects. Voice only suggests a typed command.
- Telegram stores messages outside this computer. Never send secrets in replies. If a device or bot token is lost, pause locally, unlink, revoke the token through BotFather and pair a replacement. A local polling lock cannot prevent another machine from using the same token.
- Rehearse the isolation matrix in [Testing.md](Testing.md) on Windows and Linux independently. Without proof, disable the affected route.

## Data and rollback

Use synthetic data for tests. Keep credentials outside snapshots and logs. Store only redacted decisions, timings, revision IDs and required artifacts. Before future migrations take a transactionally consistent SQLite backup with the service quiesced or a supported online backup, verify integrity and test restoring into a separate profile. Do not copy an active database by itself. Keep the old service and database version together until migration tests pass. Restore code to a fresh directory first. The Phase 0 source archive intentionally excludes private state.
