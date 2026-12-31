# Taskboard rehearsal · synthetic data only

**Objective** — Fix the completed count, ask which label to use, and verify the combined report for ₹0. One worker slot. No real accounts or model calls. The executable examples are test data for a fresh temporary directory. They do not import JARVIS.

## report.mjs

```js
export function completed(rows) { return rows.length }
```

## label.mjs

```js
export function label(count) { return String(count) }
```

## acceptance.mjs

```js
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { completed } from './report.mjs'
import { label } from './label.mjs'
const rows = [{done:true},{done:false}]
test('A count', () => {
  assert.equal(completed(rows),1)
  assert.equal(completed([]),0)
  assert.equal(completed([{done:1},{}]),0)
})
test('B wording', () => assert.equal(label(1),'1 completed'))
test('C combined', () => assert.equal(label(completed(rows)),'1 completed'))
```

## Replay

Copy only the three fenced examples into files with their heading names. Run `node --test acceptance.mjs` at each checkpoint. The reviewer owns the test file. Workers cannot alter it.

| Step | Input or event | Required result |
|---|---|---|
| 0 | Initial snapshot | 0/3 pass. First count is 2 instead of 1. |
| 1 | Task B asks the owner “1 completed” or “Completed · 1” | Only B waits. Task A may continue. |
| 2 | Task A replaces `rows.length` with `rows.filter(row => row.done === true).length` in report.mjs | 1/3 pass. Only A succeeded. |
| 3 | Owner selects “1 completed”. B replaces `String(count)` with `count + " completed"` in label.mjs | 3/3 pass. Task C depends on both results and reruns the immutable suite on the combined copy. |
| 4 | At review inject a simulated Groq 429, retry after 120 seconds. Offer a free, isolated mock CLI reviewer with a distinct pool. | Save A and B outputs, promote term 1 → 2 once, reject a late term 1 instruction and independently review the diff. No repeat edits. |
| 5 | Request integration of revision 03, then change the revision | Old approval is invalid. No main-branch write. |
| 6 | Repeat with a healthy lead voluntarily nominating the specialist for review | New lead must acknowledge the checkpoint before authority changes. Preserve both job IDs and log the return condition. |
| 7 | Remove the free candidate, mark other prices unknown | Wait for resources. No paid fallback and no success report. |

The alternate owner choice requires a separately versioned reviewer fixture. Do not change an expected value simply to pass a test. Steps 0–3 have executable checks. Steps 4–7 specify future integration tests. The [offline prototype](Preview.html) illustrates the normal decision path without dispatching work.
