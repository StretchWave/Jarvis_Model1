# Phase 2 · Offline project sandbox

**29 December 2026.** Choose offline JavaScript or [Windows Pi CLI](WindowsCLI.md). Both require approval to save copies. This page covers the offline workflow. Linux and unattended operation are deferred.

## Try an isolated edit

1. Restart the service after updating its code. In **Activity → Orchestrations**, create a draft with a registered project. Expand **Project sandbox** and keep **Offline JavaScript** selected.
2. For a disposable example, pick an existing text file called `example.txt` containing `old`. Enter its project-relative path in both file lists. Use forward slashes and one exact path per line. Leave other files out.
3. Enter the edit script and independent check shown below. Select **Preview files**. Check both the revision and every file, including local edits, before choosing **Run isolated edit**.
4. Expand the sandbox again and choose **Review changes**. Compare the original and proposed text. **Approve and save copies** writes only changed files under a new `jarvis-review-<uuid>` folder in that project. Keep project watchers off during import and inspect the copies before using them. No automatic merge or execution follows.

Edit script

```js
const text = project.read("example.txt")
project.write("example.txt", text.replace("old", "new"))
return "edited"
```

Check script

```js
return project.read("example.txt").trim() === "new" ? "PASS" : "FAIL"
```

These are synchronous JavaScript function bodies. The guest can list files with `project.list()` and use an empty scratch Map at `project.scratch`. Write permission applies only to the edit and repair roles. A clean guest checks the proposed snapshot. A passing assertion proves only what it checks. No independent AI review has occurred.

## What enforces isolation

The service opens the selected files and passes strings to a fresh [QuickJS WebAssembly runtime](https://github.com/justjake/quickjs-emscripten) pinned to 0.32.0. No host objects, filesystem bridge, WASI, Node globals, sockets, processes, credentials, host callbacks or dependency loader are available to guest code. A Node worker provides a termination handle. The Wasm guest is the permission boundary. The trusted service still has normal user permissions. This does not defend against a compromised runtime, a hostile local user swapping directories during import or malicious changes to the installed service.

- A SHA-256 revision binds the canonical project root, sorted selected names, exact UTF-8 contents and writable list. The guest never receives the root. Snapshotting needs no Git commands. Recheck the revision before running and importing.
- At most 32 regular source files, 8 writable, 128 KiB each and 256 KiB combined. No globbing, hidden paths, links, case aliases, drive paths, parent traversal, binaries, create, rename or delete operations. Private filename and credential filters are heuristics. Inspect the preview for sensitive material that filters could miss.
- A single guest gets 16 MiB QuickJS heap, 256 KiB stack, private in-memory scratch and five seconds including startup. Stop, disconnect, timeout and service shutdown discard the worker. Guests cannot create descendants. No GPU or persistent worker cache.
- For these manually invoked small checks, require 512 MiB available RAM and 10 GiB disk headroom plus an 8 MiB reserve. Stop on reported battery or suspend. Unknown power is possible in headless mode. The separate attended Pi workflow has its own resource checks.
- The service validates all output again. It journals the proposed changed text, hashes, scope and evidence in local SQLite. Treat the database and its backups as private. The approval binds one mission, revision, candidate and check, expires 15 minutes after admission and cannot be reused. A restart during an active action requires inspection. A partial import may leave a review directory. Never replay it automatically.
- Offline means no model or dependency requests from this workflow. Cloud chat is separate. No CLI, shell, daemon, install, repository build, Git hook or host validation fallback is permitted for an offline run.

## Validation and remaining work

Run `npm run test:phase2` and `npm run test:phase1` under Node 24. Fixtures use disposable directories and mock chat. Repeated Windows runs sampled roughly 29–38 MiB additional RSS during the guest tests. This measures the test process, including worker startup, not total desktop memory or a hard host limit.

The suite covers sibling and omitted files, credentials, junctions and hard links, forged guest results, role restrictions, isolated scratch, loopback canary, heap exhaustion, timeout, concurrent admission, missing runtime, native adapter refusal, authentication, battery, cancellation, failed checks, restart, stale base, wrong approval, replay and preservation of originals. The desktop backend was also exercised through a paired browser with a synthetic project and the Electron reconnect check.

No virtual machine was installed. One [live Groq and Pi edit](WindowsCLI.md) passed. Full builds with voice and unattended execution remain unverified.

## Recovery

Stop with **Stop run** or `npm run service:stop`. Check the mission and any review directory before starting a fresh draft. For source rollback, extract the Phase 2 input archive from the local Jarvis-Backups folder into a fresh directory, install its locked dependencies and verify with an isolated profile. Keep the original working tree and database intact. Phase 2 adds optional checkpoint fields and uses existing tables. Do not resume a sandbox mission in an older service.
