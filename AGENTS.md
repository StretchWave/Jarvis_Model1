# Working on JARVIS

Read [Phase0.md](Phase0.md) and [Roadmap.md](Roadmap.md) before planning changes. The roadmap describes future behavior. Check current source and the user's latest instructions before treating a capability as implemented.

- Preserve existing uncommitted and untracked work. Never blanket-reset, stage or stash it. Keep changes limited to the requested milestone.
- Use [Architecture.md](Architecture.md) to find every dispatch path. Apply [Security.md](Security.md) to planners, workers, reviewers, retries, validation and subprocesses. A worktree does not enforce permissions.
- Keep model choice separate from authority. Preserve one coordinator term, owner approval boundaries and the spending policy in [AgentPolicy.md](AgentPolicy.md) and [ModelPolicy.md](ModelPolicy.md).
- Do not include credentials, personal conversations, real databases or account tokens in fixtures, logs, commits or prompts. Use synthetic data and fresh directories for tests.
- Review [Testing.md](Testing.md) before running tests. The master runner includes live services. Report skipped, mocked and live checks separately. Do not start paid work or contact external recipients without authorization.
- For interface and voice changes consult [DesignSystem.md](DesignSystem.md) and [Personality.md](Personality.md). Keep design fixtures separate from production assets.
- Report evidence, remaining risks and recovery steps. Never treat an unavailable reviewer as a successful review.
