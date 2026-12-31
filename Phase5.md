# Phase 5 · Approved task plans on Windows

**30 December 2026.** The service runs one disposable QuickJS Wasm guest at a time. Offline plans use local scripts. AI plans add model-generated scripts, optional reassignment and a separate model verdict. Both require approval before execution and a second, revision-bound decision before saving copies.

## Request an AI plan

1. Under **Settings → Keys**, confirm free access only for accounts and models that cannot bill. At least two distinct configured router model IDs are required. They may share a provider and allowance. A third confirmed model enables optional reassignment. The planner needs measured capacity for planning and review.
2. In **Activity → Orchestrations**, create a draft for a registered project and use **Check coordinator**. The check consumes quota separately. If it fails, check the configured models and available usage before retrying.
3. Select **Project sandbox → AI plan · independent review**. List the exact readable files and writable subset, then preview. **Request AI plan** asks for approval to send the objective and selected text to the named planner once. Nothing runs at this step.
4. Inspect the read-only plan, including every script. Reopening the draft and previewing the same files restores a valid saved plan locally. A changed revision, coordinator term, expired qualification or changed account confirmation requires a new check or plan. Replacing a plan consumes another request.
5. Select reassignment only if you accept the displayed third model. **Approve plan and review** authorizes isolated execution plus a separate reviewer. If a task fails its original edit and supplied repair in different ways, the optional replacement model can propose complete text for its assigned files once per mission. The service checks file ownership and applies the data inside a fresh guest. Identical failures stop early.
6. After deterministic checks, the reviewer receives the objective, original selected snapshot, proposed replacements, criteria, evidence and candidate identifier. It must return a verdict for every task in order and the whole project. Only a complete passing verdict for that candidate allows owner review. Review rejection or missing evidence blocks import. Follow the copy approval steps below.

Each additional role gets a synthetic read-only check before any project material is sent. After coordinator qualification, the maximum is **five requests** per approved plan, including one planning call, two reviewer calls and, if selected and needed, two reassignment calls. Unavailable capacity may stop a call earlier. Distinct model IDs can still share a quota pool and are not a guarantee of independent training. The service does not silently substitute another model. If an AI request is interrupted, check the evidence and usage before starting a fresh draft. No project request is automatically replayed.

## Start an offline run

1. Restart the service and open **Activity → Orchestrations**. Create a draft for a registered project.
2. Open **Project sandbox**, select **Offline task plan · automatic checks**, enter exact readable and writable paths and preview them.
3. The starter plan trims trailing spaces and tabs. Review or replace it. Select **Start offline plan** and confirm the scripts. The plan keeps running while the service stays up, even if you close the browser.
4. Inspect task progress and expand the evidence counts. A failed attempt remains in the history after repair. Select **Open review** and **Review changes** to inspect the candidate ID, changed lines and full texts.
5. **Approve and save copies** writes only changed files to a fresh jarvis-review folder inside the selected project. The existing files stay untouched. Discard the folder to roll back. There is no installation, merge, commit, push or deployment.

## Plan contract

Select one to eight tasks. Assign every writable path to exactly one task. List prerequisites in deps. Logic tasks see original files plus verified changes from their dependency chain. A repair or alternate starts clean, without the failed patch. Separate guest instances run check, review and integration scripts with no write access. Each must return exactly PASS. In offline mode, review is a separate owner-supplied assertion script. AI mode also requires the independent model verdict on the combined revision. Use checks that would actually reject an incomplete change.

For a disposable demo.js containing the body of a function that returns zero, this example deliberately fails once, then repairs the result.

~~~json
{
  "kind": "logic",
  "tasks": [{
    "id": "answer",
    "deps": [],
    "write": ["demo.js"],
    "criterion": "Return the number 42",
    "edit": "project.write('demo.js','return 41;');return 'edited';",
    "repair": "project.write('demo.js','return 42;');return 'repaired';",
    "check": "return Function(project.read('demo.js'))()===42?'PASS':'FAIL';",
    "review": "return project.read('demo.js')==='return 42;'?'PASS':'FAIL';"
  }],
  "integration": "return Function(project.read('demo.js'))()+1===43?'PASS':'FAIL';"
}
~~~

An optional alternate supplies one different implementation after one failed repair. Identical failures stop early. Missing review, blocked prerequisites, unavailable isolation and rejected writes never count as passes. An unrelated task can still finish. Fresh validation and review run again on the combined candidate before integration. Evidence is tied to the checked revision. A modified base or expired review invalidates approval.

## JARVIS coordinator regression on Windows

Select **JARVIS · coordinator regression** in the project sandbox. This preset fills in five readable files. They are the mission journal, coordinator, usage ledger, cloud budget and lead check. Choose the writable subset and preview it. Replace the formatting example with your edit and measurable tests. Keep the kind set to **self**. The complete set of files must fit the ordinary snapshot limits.

Alternatively select **JARVIS · routing regression**. This selects the command router, response policy, Antigravity and DeepAI adapters and sandbox policy. Leave the sandbox policy read-only. The suite exercises command classification, search extraction, review intent, response length and synthetic CLI usage limits. It does not run external CLIs.

Alternatively select **JARVIS · phone broker regression**. This selects ten modules: `src/owner_desk.ts`, `src/missions.ts`, `src/phone_voice.ts`, plus read-only dependencies (`src/coordinator.ts`, `src/sandbox/scope.ts`, `src/sandbox/windows/note.ts`, `src/voice/local_stt.ts`, `src/sandbox/windows/native.ts`, `src/sandbox/windows/speech_assets.ts`, `src/sandbox/windows/integrity.cjs`). The suite exercises synthetic Telegram pairing, foreign-chat and expired-reply rejection, offline outbox redelivery across SQLite reopen, exclusive consumer lock contention, voice typed-confirmation and hold/stop controls. It makes no external requests.

Each preset requires its exact list. Switching between presets resets the sample plan.

Review the exact scope and consent to the two Windows runs. Each run uses a fresh low-privilege AppContainer, the verified supervisor, Node permissions, disposable scratch space and synthetic data. The service runs the selected pinned tests first on the original modules and then on the proposed modules. It checks the exit status, every expected result and a completion marker, records the peak job memory and binds the evidence to the revision. It also requires the independent reviewer when using an AI plan. Neither run may install changes. Approval saves a separate review tree only.

The coordinator preset checks mission ownership, handoffs, restart behavior and simulated cloud failover. Additional tests use two SQLite connections to exercise shared quota, reviewer headroom, token usage, cooldown and provider reset times. Neither preset covers the entire application. Unsupported self scopes are rejected before starting a new workflow. Failed baseline checks, invalid results and unavailable runtimes leave the mission waiting for review. The test harness shares a process with the selected modules inside the sandbox, so its output alone cannot establish that a hostile patch is safe. Review the diff and any remaining risks before considering adoption.

For recovery, check that the Windows supervisor is installed using [Windows CLI setup](WindowsCLI.md), that the five selected paths match the preset and that the trusted suite matches the installed version. Allow 1 GiB available RAM and 11 GiB free on the temporary volume. Restart a fresh draft after a failed check. Discard any unwanted review folder. Do not replace working files to recover a failed run.

## Which edits require a workflow?

The broker checks selected files against the running JARVIS checkout, including files selected through a parent project. Selecting all five modules of either preset in a separate copy also requires a self plan. Direct offline and Pi edits cannot skip that requirement. Each current five-module snapshot exceeds the 48,000-byte AI input limit. Use the offline preset. The broker checks the planning payload before recording a planning request. A separate coordinator qualification can still use quota.

Direct edits to HTML, CSS, SCSS, Vue, Svelte, JSX and TSX require a workflow. Mark other interface work, including plain JavaScript UI changes, as **ui** explicitly. File names alone cannot identify every interface change.

For older drafts the broker rechecks the current policy when reviewing or saving a copy. Both self-test results must match the baseline, candidate and pinned suite. If evidence is missing or outdated, start a fresh draft and rerun the preset. Browser-dependent changes must wait for an isolated browser.

## Limits and recovery

- Maximum 15 minutes including review, five seconds per guest, one worker, at least 512 MiB available RAM and 10 GiB free disk. Low memory, battery and suspend defer dispatch. The separate Pi path retains its own higher limits and single-use approval.
- Restart normally after a crash. The service can retry a pure offline claim twice using its original job ID. It never automatically replays an import or inference call. For a blocked run, inspect the failed criterion, correct the inputs and start a fresh draft.
- The local journal stores plan scripts, verified file changes and evidence. Use synthetic inputs and keep credentials out of files and scripts. Candidate checks cover only what the scripts test.
- Use kind **ui** for interface work. UI plans and recognized interface file types wait for browser verification. The installed Chromium builds did not start under the restricted Windows job. There is no host-browser fallback. Host browser tests of JARVIS itself do not certify a candidate UI.
- Use kind **self** for JARVIS changes. Review separate copies and run the applicable isolated regressions before considering adoption. The service cannot apply the update to itself. Automated full-project self-testing remains outstanding.

See [Testing.md](Testing.md) for evidence and [Roadmap.md](Roadmap.md) for the remaining work.
