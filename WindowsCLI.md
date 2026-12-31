# Windows Pi CLI · Phase 2

**29 December 2026.** The Windows development checkout supports an owner-triggered Pi edit. Linux, unattended operation and Phase 3 are deferred.

## Setup and use

1. Use Node 24 in its standard Program Files location, Visual Studio C++ tools and a Windows SDK. After `npm ci`, run `npm run sandbox:setup` in a trusted checkout. It compiles the supervisor and checks the npm archive digest for [Pi](https://github.com/earendil-works/pi) 1.11.0 before extracting the CLI bundle. Install scripts are disabled. Repeat after replacing node_modules. The packaged installer is unverified.
2. Run `npm run test:native`. Restart the service. In **Activity → Orchestrations**, create a draft with an existing project, expand **Project sandbox** and choose **Pi CLI · Windows · Groq**.
3. Enter exact readable paths, the writable subset and an independent JavaScript check. Preview every file. Confirm the Groq account is free and authorize sending this objective, selected files and writable paths once. Leave the box unchecked if billing is uncertain. The service cannot verify the account balance or price.
4. **Run Pi CLI** starts a private process. The trusted service sends at most one [Groq request](https://console.groq.com/docs/reasoning) for openai/gpt-oss-120b. The key stays with the service. No redirects, retries, alternate providers or guest-controlled endpoints. Serialized context is limited to 48 KiB. A stopped or failed call can use quota.
5. The service converts verified replacements into Pi edit calls. Pi runs its actual edit tool on disposable copies of writable files. The service checks each result against the proposed edits and verifies the merged snapshot in a fresh read-only JavaScript guest. Review the result and approve copies only after inspecting them. There is no shell, package download, automatic merge or iterative model conversation.

## Enforcement

The supervisor creates a fresh [less-privileged AppContainer](https://learn.microsoft.com/windows/win32/secauthz/implementing-an-appcontainer) and attaches a Job Object at process creation. It checks the suspended process token and access rules before resuming. Windows runtime initialization requires registryRead. No internet, LAN or loopback exemption is granted. The guest has a private profile, scratch space, read-only runtime and minimal environment. Windows system resources accessible to the restricted token are part of the runtime. The host service, compiler, Node installation and CLI bundle are trusted.

One attended Pi job requires 2.5 GiB available RAM, leaving 2 GiB beyond its 512 MiB job cap. Windows limits the job to eight processes and 12% of total CPU. Service and supervisor deadlines are 90 and 120 seconds. Stop, parent exit and job closure terminate descendants. The temporary volume needs 11 GiB free at admission. No hard filesystem quota is enforced. Arbitrary builds and unattended runs stay disabled.

Use **Stop run** or `npm run service:stop`. Inspect the mission before retrying. Forced host failure can leave a temporary jarvis-native folder or a partial review directory. Never import a partial result. Use the [Phase 2 recovery steps](Phase2.md) to restore in a separate directory.

## Runtime integrity

Setup records a local build fingerprint for the launcher, its source and the driver. The service rejects mismatches and verifies a pinned digest of the copied Pi bundle before launching. Local fingerprints detect stale builds. They cannot protect against an attacker controlling the host service. Validation rejects undeclared or missing files and links after all worker processes stop.

## Verification

Real Windows isolation and Pi editing passed with a synthetic project, simulated Groq responses and simulated memory readings on both sides of the admission threshold. Windows reported 122–124 MiB peak job memory. The final native and desktop runs used measured available memory. Low-memory refusal was tested separately with simulated readings. Tests covered a loopback listener, sibling files, another live worker, runtime write denial, descendant termination, wrong model, quota refusal, cancellation, validation and approval. The paired Electron backend and browser workflow passed with a simulated response. No independent reviewer was used.

On 29 December 2026, a separate approved live check sent one synthetic edit request to Groq using openai/gpt-oss-120b. Groq returned HTTP 200. Pi changed demo.js from `return 1;` to `return 2;` in isolation and a fresh read-only guest verified the exact text. Peak job memory was 122 MiB. No retry, import or remaining temporary worker profile was observed. The owner confirmed free account status. Billing and remaining quota were not independently verified.

Codex, Antigravity and OpenCode launched help inside isolation. Codex and OpenCode also passed version probes. These do not verify authenticated turns. OpenCode standalone failed to start its private server. Their account transports, Antigravity and DeepAI lack an approved isolated model path. All legacy native adapters remain blocked.
