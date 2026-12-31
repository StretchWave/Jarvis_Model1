# Phase 4 · Coordinator handoff on Windows

## Try it from a draft

Restart JARVIS. Under **Settings → Keys**, confirm only router models you know are free for the selected account. Under **Activity → Orchestrations**, open a draft and select **Check coordinator**. The confirmation covers up to three read-only checks against independent, enabled pools. Each attempt can consume quota. Leaving the draft alone sends nothing.

A check includes a synthetic dependency puzzle, an opaque checkpoint reference, a random challenge, counts of tasks and evidence, the current phase and approximate context requirements. It excludes the objective text, real task names, project files, paths, owner answers and credentials. The service validates the returned model, challenge, task ordering, evidence verdict, tool restrictions and next action. A passing check expires after at most 30 minutes or earlier if price evidence expires. It does not grant permission to run a job.

The mission card displays the coordinator, model, ownership term, qualification state, pin and most recent change. **Pin current coordinator** prevents replacement. **Unpin coordinator** allows selection at the next check. If nobody qualifies, the service records a wait and creates an owner notification. Recheck after confirming access or choose **Continue locally** to restore manual controls without granting a model authority. No switch increases the budget or reuses a Pi approval.

## What transfers

The trusted service preserves the mission checkpoint in SQLite. A transfer references its objective, criteria, policy, revision, version, active jobs, decisions, evidence, unresolved questions, changed file names and next action. Reservations stay in their original quota pools. The candidate receives only the redacted challenge. An accepted transfer updates the lead, term, job ownership and event in one transaction. Already claimed jobs can report results. Changed evidence invalidates a pending acknowledgement.

The service considers Groq first on a new draft. When a larger context is needed, the active model may nominate a temporary replacement from a different confirmed pool. The context estimate uses objective bytes plus 2,048, rounded up to 1,024. This is a planning estimate. The service rechecks limits on each request. Routine delegation keeps the lead. A temporary lead can recommend returning after its phase changes. Two voluntary changes are allowed per phase, and a loop back during the same phase is refused.

The internal coordinator accepts timeouts, invalid plans, loss of access and exhausted quotas as recovery signals. Repeated timeouts or invalid plans trigger recovery on the second report. A forced transfer considers up to three independent eligible pools, preferring compatible free CLI transports over cloud. A failed voluntary check retains the current healthy lead. A failed forced transfer blocks new assignments. No model recommendation can approve an import or certify its own patch.

## Recovery and current limits

A pending check expires after 15 seconds. On restart JARVIS discards unfinished acknowledgements. A voluntary transfer leaves the prior term in place. Interrupted forced recovery waits for a new check. Interrupted worker actions retain the existing reconciliation rules. Inspect the activity journal and check the mission before retrying. Never manually reset the term or replay a write.

The paired desktop currently runs checks on drafts. The runtime has no certified free CLI coordinator. Pi remains a separately approved editor using the pinned Groq pool. Other CLI leads, automated transfers during work, returning at a phase boundary and final-review recovery were exercised with synthetic transports. The autonomous worker loop is a later milestone. The local notification outbox includes a redacted coordinator digest. Telegram delivery is not connected. No live model or Telegram call was made during this verification.

Run **npm run test:phase4** on Node 24 for the isolated gate. See [Testing.md](Testing.md) for coverage and [Phase3.md](Phase3.md) for spending controls.
