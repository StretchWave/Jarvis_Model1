# Mission and coordinator policy

One owner. One active lead per mission. Multiple roles may run sequentially on the same laptop. Every role, including the lead, stays inside its granted project scope.

## Mission contract

Record goal, base revision, project manifest, allowed paths, forbidden actions, acceptance tests, deadline, cost policy, resource caps and owner channel. Ask only about consequential ambiguity. Technical choices within those limits are autonomous. Use task IDs and dependency edges. Serialize overlapping edits. Keep blocked tasks separate from runnable tasks.

Draft → planned → running → verifying → ready for owner review → completed. Waiting for owner, resources or review must include a resume condition. Pause stops new dispatch. Emergency stop cancels descendants, revokes dispatch authority and persists cancellation. Muting speech has no operational effect.

## Leadership transfer

| Situation | Decision |
|---|---|
| One specialist question | Delegate a task and keep ownership. |
| A sustained phase needs another speciality or larger context | The healthy lead may proactively nominate a temporary or replacement lead. Record the expected benefit, scope, return condition and any owner pin. |
| Limit, timeout, invalid repeated plans or loss of access | The service initiates bounded recovery using [ModelPolicy.md](ModelPolicy.md). |
| No qualified successor | Retain a healthy lead or wait. Independent authorized jobs may finish. Review remains pending. |

1. Freeze new assignments. Save revision, plan, criteria, policy, budget, reservations, active jobs, evidence, unresolved questions and next action. Include concise decisions, never private reasoning or credentials.
2. Validate the target and ask it to acknowledge the checkpoint without authority to dispatch. Reject incompatible or unverified targets. Allow two voluntary switches per phase and reject loops.
3. Atomically compare the outgoing term and increment it in SQLite. Only the new term may authorize further work. Reject stale orders. Reconcile existing jobs without replaying writes. Log the reason and notify the owner via the activity feed.
4. Reassess at the phase boundary. A reset alone does not force a switch. A worker promoted to lead cannot certify its own patch. Preserve the owner’s approvals and restrictions exactly.

## Recovery and communication

- Require observable progress such as test output, changed evidence or an explicit blocker. Check process liveness independently of LLM calls. Start with one repair and one independent reassignment. Stop early for identical failures. Never loop around a policy refusal.
- Individual agents initiate questions through a broker that labels project, task, role and decision ID. Use one private, paired Telegram chat. Match replies by message and task. Persist outgoing events, reject replays and expire approvals when the revision changes.
- A question should state the choice, consequence, recommendation and work that can continue. Send urgent blockers immediately, batch routine successes and honor quiet hours. Treat voice notes as instructions subject to the same checks.
- Verify tests and a second opinion against the same candidate. Missing evidence is pending, not passed. Report failures and skipped criteria. Require local owner approval for JARVIS self-updates and separate approval for protected external actions.
