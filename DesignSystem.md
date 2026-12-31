# Desktop design study

[Open the interactive rehearsal](docs/phase0/Preview.html) · [Desktop baseline](docs/phase0/before-1920.png) · [Compact baseline](docs/phase0/before-1024.png)

The existing public assets were rendered using a clean browser profile with requests intercepted and empty API fixtures. These captures represent the empty workspace. No personal chats were loaded.

## What changes

The current screen gives permanent space to conversation history, a large reactor graphic and shortcuts. At 1024 px the rail still takes about 220 px. The active task, affected files and decision risk are missing from that initial view. Keep the recognizable waveform and quick voice access. Give the central space to the next action. Show project limits alongside it.

| Direction | Strength | Tradeoff |
|---|---|---|
| [Hybrid](docs/phase0/Hybrid.png) | Dark graphite, quiet cyan accents and readable review panels | Recommended starting direction. Use text labels alongside status colors. |
| [Minimal](docs/phase0/Minimal.png) | Crisp light surfaces for long diffs | Less distinctive visual identity. |
| [Futuristic](docs/phase0/Futuristic.png) | Familiar blue console and grid | Higher visual density around technical information. |

The selector changes the visual treatment over the same flows for comparison. The prototype is a design artifact. All mission data, controls, speech activity and approvals are simulated.

## Three primary journeys

1. [Voice draft](docs/phase0/flow0.png) → review the transcript, project and budget → start → see assignment A. In the product, distinguish listening, transcribing, speaking and muted states.
2. [Agent question](docs/phase0/flow3.png) → compare exact label previews → answer → see B resume while A retains its ID. The alternate choice ends in a separate confirmation.
3. [Evidence](docs/phase0/flow6.png) → inspect the preceding handoff, term and reason → inspect changed lines and test outcome → approve only that revision or reject.

## Production targets

Use 8 px spacing increments, 15–16 px body text, 13 px secondary text, 14 px monospace evidence and 28–40 px headings. Hybrid uses #0E1115 canvas, #171C22 panel, #F1F5F7 text and #75E1DC accent. Pair red with explicit Stop and amber with a decision label. Keep navigation and emergency controls keyboard reachable. No decorative animation at idle.

In production, use the roadmap's collapsible rail and inspector. A narrow rehearsal stacks panels. Pin high-priority controls in the finished workspace. Validate keyboard focus, contrast, reduced motion, 125% and 150% Windows scaling, long paths and screen reader announcements before release. The preview passes width checks, which do not certify these accessibility requirements.
