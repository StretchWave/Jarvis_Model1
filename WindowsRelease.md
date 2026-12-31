# Windows supervised preview

Run [JARVIS.exe](release/windows/win-unpacked/JARVIS.exe) from its unpacked folder. Keep the folder intact. This is an unsigned local build for this machine. Keep the service on AC power during trials. Close older service instances before switching builds. A packaged profile can differ from a development profile. Check the project and phone pairing before starting work.

## First mission

1. Choose a disposable project and open **Missions → Open sandbox**. Pick only the files required for the task. Use an offline plan for the first run.
2. Inspect the proposed changes and checks. Use **Ask before each task** for checkpoints. Unrelated approved tasks may continue while the selected task waits.
3. Check **Inbox** for decisions and **Agents & usage** for the coordinator and budget. Priority changes the next eligible dispatch. It cannot interrupt an active worker.
4. Inspect the timeline, changes and evidence before saving a review copy. Keep the original as the rollback point. Discard an unwanted copy. A missing review or browser test blocks approval.
5. Check **Morning report** for decisions, outstanding risks and usage. Keep exported evidence private.

[Windows workspace preview](docs/phase6/mission.png)

## Connect your own Telegram

Use your normal account to speak to a dedicated bot. JARVIS uses the [Telegram Bot API](https://core.telegram.org/bots/api) and needs no account login, session file or public port.

1. From your phone, open [verified BotFather](https://t.me/BotFather) and send `/newbot`. Follow the [bot creation instructions](https://core.telegram.org/bots/features#botfather). Keep the token private.
2. In **Phone & privacy**, enter the token locally and save it. Check the encryption status. If protected storage is unavailable the token lasts only for this session.
3. Select **Pair phone**. Within two minutes send the displayed `/pair` command in a private chat with your new bot. Check the paired status. Keep that bot exclusive to one running service.
4. Send `/status`. Reply directly to a current message with `/evidence`, `/priority`, `/normal`, `/pause` or `/resume` where available. A question can accept a typed decision. For a preapproved offline checkpoint, reply `/continue` to that specific message. A stale message requires fresh status. Integration and security changes stay local.
5. `/hold` suspends dispatch. `/stop` cancels active work and pending offline confirmations and holds new dispatch. Release the hold locally, then resume individual paused missions. If delivery is delayed, use the desktop controls immediately.

Quiet hours end at 08:00 local time. Blockers can still reach you. A lost delivery acknowledgement can cause repeated notices. Check current state before replying. Telegram holds messages and audio outside the PC. Never send secrets. Use **Unlink and clear queue** to disconnect. Revoke a compromised token in BotFather.

## Voice

Press the mic, speak, then stop recording and check the transcript. Try “open missions” or “new mission check the file”. Confirm drafts before dispatch. **Stop response** interrupts playback. **Mute mic** stops capture. Always-on listening is disabled. Lewis at 1.0× is the default for new settings. Existing preferences are preserved.

Phone voice is opt-in. Send a short Ogg voice note (up to 29 seconds and 1 MB). Supported phrases suggest a command for typed confirmation. Use `/brief` for a spoken status. Fall back to typed commands if audio is unavailable.

## Recovery and rebuild

Closing the desktop leaves the service running. Reopen it to reconnect. To stop the backend too, use **Stop service and quit** from the tray. Review interrupted jobs before resuming. Restarting the service will interrupt polling and may invalidate an unfinished pairing.

The build uses the installed Windows Node runtime, Windows sandbox supervisor and local Kokoro environment. Voice notes require the pinned WinGet FFmpeg executable. Keep hash checks enabled. From a configured Node 24 development checkout use `npm run sandbox:setup`, `npm run tts:setup` and, when absent, `npm run speech:setup`. Setup downloads dependencies. Build with `npm run desktop:portable` while the packaged app is closed. Rebuild only into a disposable output directory. See [Testing](Testing.md) for offline verification.

General unattended AI dispatch is disabled. [Remaining release gates](Roadmap.md#next-milestone) include live transport, qualified free successors, sandbox browser checks and prolonged recovery trials.
