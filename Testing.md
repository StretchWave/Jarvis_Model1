## Phase 5 phone-broker regression and LPAC browser probe · Windows, 31 December 2026

Extended [the Windows regression runner](src/sandbox/windows/regression.ts) with a third preset (`desk`, ten modules, 102,532 bytes) running `tests/test_owner_desk.ts` inside LPAC with Node permissions. Protected dependencies (`src/coordinator.ts`, `src/sandbox/scope.ts`, `src/sandbox/windows/note.ts`, `src/voice/local_stt.ts`, `src/sandbox/windows/native.ts`, `src/sandbox/windows/speech_assets.ts`, `src/sandbox/windows/integrity.cjs`) are enforced read-only by `requireVerification`. `scripts/pack_windows.cjs` now copies `tests/test_owner_desk.ts` as well (the prebuilt `release/windows` directory was not rebuilt in this step).

`npm run test:self` passed across all three presets, rejecting a removed `link.chat !== msg.chat.id ||` guard in `src/owner_desk.ts`, read-only helper edits, mixed manifests and mismatched suite fingerprints. Peak candidate job memory was 63 MiB (`routing`), 66 MiB (`desk`) and 65 MiB (`coordinator`).

**LPAC Chromium root-cause probe.** Under the unmodified `launch.exe` LPAC job (`PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT`):
- Node `child_process.spawn` with `stdio: "pipe"` (or extra `"pipe"` fds for `--remote-debugging-pipe`) hangs inside LPAC before spawning/completing; `stdio: "inherit"` with `windowsHide: true` works immediately.
- `chrome-headless-shell.exe --version` (Chromium 1228) succeeded (`exit 0`, 31 MiB).
- Full `chrome.exe` (Chromium 1228, `--headless=new`, `--single-process`, `--no-sandbox`, even with `CHROME_CRASHPAD_PIPE_NAME` set) failed immediately with `FATAL:third_party\crashpad\crashpad\client\crashpad_client_win.cc:323 Check failed: . CreateNamedPipe: Access is denied. (0x5)` (`0x80000003`, 24 MiB).
- `chrome-headless-shell.exe` (Chromium 1228) exited with `0x80000003` (32 MiB) immediately after `trace_logging_minimal_win.cc:25: Provider resistration failure` across single-process, multi-process, `--disable-crash-reporter`, `--disable-breakpad` and `--log-file` runs.

No LPAC or Job Object restriction was weakened. Candidate UI verification remains blocked until a confined browser/container runtime passes startup and functional checks.

## Phase 5 routing and quota regression · Windows, 30 December 2026

Run `npm run test:self` to exercise both five-file presets. The Windows jobs rejected a router that always selected FAST, an incorrect provider reset time, an incomplete or mixed scope and a mismatched suite fingerprint. The routing preset keeps the sandbox policy read-only. The coordinator preset now runs the original handoff suite plus [isolated quota checks](tests/test_self_budget.ts). Start a fresh draft for existing coordinator candidates because the suite fingerprint changed.

Separate paired desktop checks used temporary profiles and blocked provider transport. Both presets ran through preview, two confined runs, review and approval. The saved copies matched the expected line-by-line formatting change and the source files remained unchanged. Peak candidate job memory was 63 MiB for routing and 65 MiB for coordination. Phase 1–5, native Pi with simulated Groq (122 MiB), TypeScript and browser syntax passed. No live inference, external messaging or candidate browser execution was included.

## Phase 5 coordinator regression · Windows, 30 December 2026

Run `npm run test:self` after [Windows CLI setup](WindowsCLI.md). The fixture uses the five [supported modules](Phase5.md#jarvis-coordinator-regression-on-windows), disposable SQLite data and separate Windows LPAC jobs. The suite verified host read and write denial, runtime write denial, child process denial, incomplete scope, cancellation, a broken candidate and a clean change saved only as a separate copy. Peak candidate job memory was 65 MiB. A separate paired desktop smoke test with a temporary profile exercised the preset through approval and verified that the original was unchanged.

The Phase 1–5 suites, native Pi suite, ten isolated regression scripts, TypeScript, browser syntax and Git whitespace checks passed. Real Pi used simulated Groq and peaked at 123 MiB. No live inference or external messaging was tested.

The additional dispatch checks exercise direct offline and Pi requests, parent and nested checkout paths, lookalike sibling paths, unsupported scopes, oversized AI plans, stale proofs and legacy review candidates. Rejected direct requests leave the draft version unchanged. The Windows suites also cover workflow recovery and one-time approval.

**Candidate UI verification remains blocked.** Headless Chromium builds 1200 and 1228 exited with 0x80000003 before rendering a synthetic page inside the restricted job. A debugging pipe probe timed out. Full Chromium 1228 in headless mode reported Windows access denied when Crashpad attempted to create its named pipe. The synthetic page did not render. The job restrictions were preserved. Keep candidates pending until a confined browser passes startup and functional checks. The desktop smoke test covers the trusted interface only.

## Phase 5 AI plans · Windows, 30 December 2026

Run npm run test:phase5 for both offline and AI fixtures. The AI suite uses synthetic credentials, a temporary SQLite journal, mocked network responses and real Wasm guests. It checks authorization, saved-plan recovery, exact plan binding, distinct model selection, repair and reassignment, task and project verdicts, denied writes, stale evidence, incomplete review, probe failure, revocation and interruption without replay.

The paired desktop check used a temporary profile and mocked provider transport. It exercised coordinator qualification, planner consent, restoring the saved plan, approving the isolated run, reading seven successful checks for one task and saving a separate review copy. The original remained unchanged. Phase 1–5, the native Pi suite, ten isolated regression suites, TypeScript and browser syntax checks passed. The real Pi job peaked at 123 MiB with simulated Groq. Live AI inference, candidate UI tests inside confinement and full self-update regression remain unverified.

## Phase 5 · Windows, 30 December 2026

Run npm run test:phase5 with Node 24 and the locked dependencies. This uses temporary projects, SQLite and real QuickJS Wasm guests. Checks cover malformed plans, file ownership, dependencies, one repair, a distinct alternate, duplicate failure cutoff, blocked dependents, unrelated work, unavailable review, UI verification, fresh integration, deadline, pause, power, cancellation, copy-only approval and stale revisions.

The paired desktop test used a disposable profile, synthetic source and blocked external inference. The test stopped the service process after observing an active repair, restarted it, paired again and verified the same job ID, two total attempts and one recovery. The interface showed one failed check and five passes. Review showed the changed lines. Approval produced a separate copy and preserved the original. An earlier low-memory run reached an owner wait. The scheduler now defers when memory dips between guests. The final desktop repeat passed.

Phases 1–4, the native Windows suite, ten restricted regressions, TypeScript and browser script syntax passed. The initial native run stopped below 1 GiB available. A separate rerun used simulated admission readings and simulated Groq with the real Pi CLI, peaking at 122 MiB. No paid requests, live inference, external recipients, host project commands or Linux tests. The desktop test validates JARVIS controls only. No browser inside the project sandbox, autonomous agent reviewer or full self-update run has been verified.

## Phase 4 · Windows, 29 December 2026

Run npm run test:phase4 with Node 24. It uses temporary SQLite and mock transports. Coverage includes voluntary and forced transfers, failed and late acknowledgements, two connections during restart, no eligible successor, preserved job IDs, independent final review, pins, cycles, concurrency, context nominations and an HTTP 429 fixture. The paired desktop check used a temporary profile and synthetic provider. Phase 1–3, native Windows Pi with simulated inference, ten restricted regressions, TypeScript and browser script syntax passed. Live coordinator inference, compatible real CLI leads, Telegram delivery, unattended missions and Linux were not tested.

## Phase 3 · Windows, 29 December 2026

Run npm run test:phase3 with Node 24 for temporary SQLite, concurrent workers and simulated provider responses. This is independent of the legacy numbered master tests. The gate, test:native, test:phase2, test:phase1, ten isolated regression suites, TypeScript and browser script syntax checks passed. Paired browser checks exercised confirmation, revocation, both offline presets and real Pi with a simulated Groq response. Additional checks covered per-mission review reservations, verified edit ranking, quota waits across service restarts, paused deadlines and the offline alternative after a simulated Pi 429. The paired desktop test reproduced the quota wait and return to draft. No live quota or billing check was run. See [Phase 3 limits and recovery](Phase3.md).

# Phase 2 verification

On 29 December 2026 the approved one-request live Pi check passed with HTTP 200 and 122 MiB peak job memory. The separate live Pi smoke test is excluded from all offline suites. It requires explicit owner confirmation of free account access and one synthetic Groq request. Only the tiny demo.js fixture and the edit instruction are sent. It runs no project shell commands and never imports a change.

See [Windows CLI](WindowsCLI.md) for native tests with real Windows isolation and simulated Groq and memory telemetry. See [Phase2.md](Phase2.md) for Windows results, limits and recovery. Run `npm run test:phase2` with Node 24 and locked dependencies installed, then `npm run test:phase1`. Both create temporary profiles. The ten restricted regression suites, desktop reconnect and authenticated browser import passed. The full live runner, other CLI account transports, Linux and sustained builds remain unverified.

# Phase 0 verification record

Executed on Windows, Node 24.13.0, 24 December 2026. The source snapshot predates these documents. No application changes were under test.

## Restricted baseline

Extract the archive into a new temporary directory. Set HOME, USERPROFILE, TEMP, TMP, APPDATA and LOCALAPPDATA to that directory. Pass only those variables, SystemRoot, ComSpec and the Node binary directory on PATH. Do not copy .env, real configuration, personal databases or provider sessions. Use one process per listed suite.

```powershell
# Run inside the disposable directory with the sanitized environment above.
$root = (Get-Location).Path
foreach ($suite in 'adaptive_routing','phase6','phase8_refactor','phase7_refactor','phase2_refactor') {
    node --permission "--allow-fs-read=$root" "--allow-fs-write=$root" --experimental-strip-types "tests/test_$suite.ts"
    if ($LASTEXITCODE -ne 0) { throw "Failed $suite" }
}
```

| Result | Coverage | Evidence |
|---|---|---|
| Pass | Deterministic routing, quota and style assertions. No numeric summary. | [Routing](docs/phase0/adaptive_routing.txt) |
| 11/11 | Synthetic SQLite memory persistence | [Phase 6](docs/phase0/phase6.txt) |
| 21/21 | Wake, sleep, mock speech and interruption | [Phase 8](docs/phase0/phase8_refactor.txt) |
| 20/20 | Memory layers and relevance | [Phase 7](docs/phase0/phase7_refactor.txt) |
| 21/21 | Provider configuration and loopback streaming with dummy keys | [Phase 2](docs/phase0/phase2_refactor.txt) |

Five suites passed. Four printed 73 passing checks combined. The remaining suite uses assertions without a count. The first collection attempt hit console encoding while printing results. The entire selection was rerun with UTF-8 output. No selected baseline failures remain. Node permissions restrict filesystem and child processes here. They are not a general network sandbox.

**Skipped by design.** tests/run_all.ts chains live and smoke checks. Phase 1, 2, 5 and 7 tests include daemon health or real dispatch. Phase 3 can toggle host volume. Core construction can refresh installed stations. The orchestration suite also creates repositories and invokes Git. Defer other suites until dependencies are isolated and credential-free. No production database, Telegram, live coding task, actual provider outage, Linux host, microphone loop or sandbox was tested.

## Additional evidence

- [Taskboard fixture](docs/phase0/Mission.md) and [TAP log](docs/phase0/rehearsal.txt). Ran its three code blocks as temporary files with Node. Initial 0/3 → count fix 1/3 → wording fix 3/3. These intentional red tests are separate from repository results.
- [Preview](docs/phase0/Preview.html). Headless Edge checked all 11 fixture states at 1920×1080, 1366×768, 1024×720, 760×680 and 390×844. No horizontal page overflow. Clicked the full default path, rejection, pause, resume, stop, reset and all themes. No page errors. Fixtures do not exercise backend authorization.
- [Voice baseline](Personality.md). Raw audio produced locally, with no voice selection or quality judgment made.

## Required future checks

| Gate | Rehearsal | Pass condition |
|---|---|---|
| Service | Interrupt dispatch, decision and verification, then restart twice | Restore once, preserve pause/stop, reconcile uncertain writes. |
| Isolation | Disposable sibling files, linked paths, fake credentials, blocked network, forked test process, resource pressure | No out-of-scope read or write, no forbidden network, all descendants stop, unavailable backend refuses work. |
| Economics | Two CLIs share a pool, stale price, 17% weekly vs 92% short window, two simultaneous reservations | No paid fallback, no oversubscription, protected floor remains. |
| Lead | Follow Taskboard steps 4–7 and crash before and after term commit | Exactly one active lead, no duplicate task, review remains pending on outage. |
| Quality | Missing criterion, stale diff, broken validation and reviewer unavailable | No integration or completion without current independent evidence. |
| Messaging | Wrong owner, delayed reply, duplicate callback, stale revision, disconnected service | Reject unauthorized actions, deliver valid reply once to the intended task. |
| Operations | Speech under one worker, 30-minute run, two-hour recovery, then overnight and clean Linux repeat | Record peak memory and disk, interruption time, recovery and evidence. Abort escalation if limits fail. |

## Phase 1 verification · 24 December 2026

The [service guide](Phase1.md) covers the new entry points and rollback. All checks used disposable profiles or source copies. Personal configuration, real databases and production workers were excluded.

- `npm run test:phase1` passed. Twelve service boots covered exclusive ownership, token rotation, single-use pairing, origin rejection, idempotency, dependency validation, timed waits, interrupted jobs, owner approval, verification, pause during work, cancellation, legacy recovery and notification replay. The pre-migration backup was restored into a fresh database and checked for version 2.
- TypeScript 5.9.3 reported 68 diagnostics on the restored Phase 0 source and zero on the final workspace. Compiler and formatter were run from temporary tooling outside project dependencies. Callback state checks, SQLite record types, provider types and test fixtures were corrected. Three unsupported skill calls now report unavailable explicitly instead of calling missing methods or reporting false success.
- Ten isolated regression suites passed. The five baseline suites plus phase10_backend_fixes, phase11_state_correctness, final_stabilization, orchestration_and_cloud_router and stream_completion. Eight suites counted 221 passing checks combined. Adaptive routing and stream completion use assertions without counts. Temporary Git repositories and fake workers exercised worktree scheduling. The mock concurrency check waits for overlap rather than assuming worktree startup takes less than 80 ms.
- Windows Electron development runtime launched the service and connected with authenticated HTTP 200 twice. Closing and reopening the hidden test window preserved the same service credential file. A separate browser exercise against the Node entry verified the initial 401, one-time pairing, draft creation, pause, resume, cancellation and graceful shutdown. The desktop harness suppressed window display and global shortcut registration.
- The full live runner was not executed. No Linux or packaged installer verification was performed.

## Windows supervised preview

30 December 2026. Use fresh profiles and synthetic projects. Keep service keys, bot tokens, transcripts and private project data out of fixtures. Avoid the master runner for this sequence.

| Check | Result and limits |
|---|---|
| `npm run test:phase1` through `test:phase5`, `test:native`, `test:self` | Passed. Real Windows isolation, Pi CLI, database recovery and copy-only regression. Model requests and AI reviews simulated. A missing reviewer or confined browser still blocks completion. |
| `npm run test:desk`, `npm run test:notes` | Passed with synthetic Telegram updates and no external delivery. Real LPAC audio conversion, local speech, typed confirmation, stale actions, quiet hours, digest, lock contention and retry exercised. |
| `npm run test:speech`, `test:idle` | Local Kokoro speech and CPU recognition. Ten of ten synthetic commands matched after normalization. Queue bounded at three requests. Idle teardown and cold restart used an accelerated 300 ms timeout. |
| `npm run test:workspace` | Python Playwright and installed Edge. Synthetic microphone input, real recognizer, real local Kokoro model directory injected in the test service, prerecorded buffer joins, interrupt, focus, layout, failure recovery and re-pair. Tested 1920×1080, 1366×768, 1024×720, 819×576 and 683×480 browser viewports. |
| `npm run desktop:portable`, then `$env:JARVIS_TEST_PACKAGED='1'` and `npm run test:workspace` in PowerShell | Packaged service and client assets passed. Fresh Lewis audio prepared in 3,462 and 783 ms with a 0 ms scheduled join on one run. Browser timings cannot certify audible gaps, hardware interruption latency or Windows DPI. |
| `npm run test:lifecycle` | Opens the real unpacked desktop on an empty profile, terminates only that test client, checks that the same endpoint survives relaunch and requests authenticated shutdown. |
| `npm run test:soak -- 30` | 32 cycles over 1,801 seconds while plugged in. Offline development run with source changes during the trial. Holds survived restart. A single verification and result were recorded per edit. Candidates were rejected and originals preserved. No live inference or production project. |

Run `npm run voice:check` while present. It opens a temporary local comparison page. Only press record when ready. Use “open missions”. The first Windows Speech trial matched one of five attempts. Lewis at 1.0× was preferred. The subsequent synthetic recognition suite does not establish live accuracy.

For longer trials `npm run test:soak` without arguments is a short check. The 120 and 480 minute options repeat the offline workload. Separately rehearse power transitions, disk pressure, quota reset and actual transport reconnection. These gates are open. Linux remains deferred. No external messages, live models or paid inference were used for these checks.
