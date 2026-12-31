# JARVIS — Cloud Intelligence & Multi-Agent Development Orchestrator

**[Windows build, phone pairing, voice controls and recovery](WindowsRelease.md)** · Supervised preview. Unattended model dispatch is disabled.

Windows development checkouts support [isolated coordinator and routing regression](Phase5.md#jarvis-coordinator-regression-on-windows) with two five-file presets. Run `npm run test:self` to check the Windows runner.

[Coordinator handoff](Phase4.md) is available for explicit draft checks under Activity → Orchestrations. The service can run [approved offline and AI task plans](Phase5.md) with separate review and crash recovery. AI planning, reassignment and review require explicit authorization. General unattended model dispatch remains disabled.

**Windows cloud access** requires model confirmation under Settings → Keys. See [Phase 3 setup and quota recovery](Phase3.md). Offline sandbox actions work without a provider.

JARVIS is a personal desktop assistant with a persistent Node.js service, Electron client and SQLite mission journal. **Coding missions start as drafts.** Open Activity → Orchestrations to preview selected files, run [offline JavaScript](Phase2.md) or the [Windows Pi CLI](WindowsCLI.md) and approve a separate review copy. The coding adapters and orchestration capabilities documented below are held out of live execution until project isolation passes Gate 2. See the [service guide](Phase1.md) and [roadmap](Roadmap.md).

## Run JARVIS

Use Node.js 24 and run `npm ci` once in the project folder.

- Double-click `start.bat` or run `npm run desktop:dev`. Closing Electron leaves the service running.
- For the browser, start the service with `npm start` if necessary. Run `npm run connect` in another terminal in the same folder to obtain a one-time code and loopback URL.
- Stop the background service with `npm run service:stop`.
- Run sandbox checks with `npm run test:phase2` and the isolated recovery suite with `npm run test:phase1`. The general test runner also includes live checks.
- Build the desktop package with `npm run desktop:build`.

## Cloud Intelligence Router & Chat (No Local LLM)

Local CPU LLM inference (`LocalChat`, `llama-server.exe`, Qwen2.5 GGUF, Ollama, and LM Studio presets) has been removed. Kokoro neural TTS, voice activation, speech recognition, audio processing, and deterministic PC commands are preserved.

Configure credentials via environment variables (or `.env`, or write-only inputs in **Settings → Models & Agents**, stored encrypted via Windows DPAPI when available):

- `GROQ_API_KEY`: primary free-tier router and cloud chat (`openai/gpt-oss-120b` with low reasoning effort and validated JSON schema, fallback `qwen/qwen3.8-27b`, `openai/gpt-oss-20b`).
- `NVIDIA_API_KEY` *(optional)*: free-tier fallback (`nvidia/nemotron-3.5-lightning-30b-a3b` via `https://integrate.api.nvidia.com/v1`).

> **Note:** JARVIS enforces `freeOnly: true` by default and never falls back to legacy `OPENAI_API_KEY` / `FAST_MODEL_API_KEY` credentials for Groq/NVIDIA endpoints. It also never treats `GROK_API_KEY` (xAI) as `GROQ_API_KEY`.

Legacy `localChat` settings in `jarvis.config.json` are migrated away cleanly on load. Obsolete JARVIS-managed files under `%LOCALAPPDATA%\Jarvis\local-chat` can be inspected and removed optionally (with explicit confirmation) from **Settings → System**.

## Execution Paths

| Route | Behavior | LLM Used |
|---|---|---|
| **DIRECT** | Time, date, arithmetic, volume, apps, system info, memory/task directives | None |
| **SEARCH** | Live web lookups with DuckDuckGo/Wikipedia excerpts and source links | None |
| **FAST** | Everyday conversation using Groq GPT-OSS 120B (free-only fallback chain, or hosted gateway if cloud keys are unset) | Cloud chat |
| **AGENT** | Intelligent station/model selection across registered coding agents and optional multi-agent DAG orchestration | Router + selected agent(s) |

## Coding Station Adapters

| Station | Automation | Discovery & Execution |
|---|---|---|
| **OpenCode** | Automated | Local daemon REST/SSE gateway (`OpenCodeClient`), registers each exposed model individually |
| **DeepAI Code** | Automated | Local RPC gateway (`DeepAICodeProvider`), registers each enabled provider/model individually |
| **Antigravity** | Automated | `agy.exe` (`models`, `usage --json`, sandboxed `stream-json` plan/accept-edits modes) |
| **Codex** | Automated | `codex.exe` (`login status`, `exec --json` with stdin prompt and sandbox mode) |
| **ADCode** | Manual-only | Desktop app detection; no verified public headless CLI |
| **Freebuff** | Manual-only | Desktop app detection; no documented public headless CLI |

Unknown quota values stay `unknown` (`null`). JARVIS never fabricates quota percentages.

## Multi-Agent Orchestration & Isolation

- Complex multi-module requests decompose into a validated **Directed Acyclic Graph (DAG)** with cycle detection and file-scope declarations.
- Concurrent write workers run in isolated **Git worktrees** and dedicated task branches created from a recorded base commit (default max concurrency: `3`).
- Existing uncommitted user changes are detected and never discarded, overwritten, or stashed.
- Every completed task diff is checked against its authorized `fileScope`; out-of-scope edits block automatic integration.
- Verified tasks merge into a dedicated `jarvis/integrate/<id>` branch; merging into the user's primary branch requires explicit approval in **Tasks**.
- For non-Git projects, concurrent write execution is disabled.

## Testing

```bash
npm test              # Unit, mock integration, live gateway (skips cleanly if offline), smoke
npm run test:gateway  # Live OpenCode gateway integration tests
npm run test:smoke    # Smoke scenarios
```
