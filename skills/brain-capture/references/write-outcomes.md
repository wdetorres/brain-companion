# Write outcomes and recovery

## V2 delivery

1. `recorded` means searchable, with the file pending. Keep the marker open and the same delivery key. Inspect by `memoryId` or retry the identical request. Never invent a path or count this as physical delivery.
2. For `inbox` or an authorized `filed` equivalent, match the receipt against `inspect` and a `search` hit. Verify memory and operation IDs, path, status, revision, source reference, system, observed date and the actual claim. Recheck changed results. Device sync is unconfirmed. No parent edit, assessment or client promotion is required.
3. Persist the verified receipt in the source owner's external checkpoint before acknowledging the exact marker. Check client, policy revision, marker token and source version at both steps. A shared result never authorizes another collector's marker. Stop page progress at the first gap. An unavailable source or checkpoint keeps the marker pending.
4. On `RETENTION_DENIED` keep evidence at origin with its real labels. On `KEY_REUSED` inspect the prior operation. A changed contribution needs its own key. Preserve the identical request and key on uncertain outcomes. Stop here for V2.

## Legacy outcomes

For an assessed write inspect the operation's `assessment.id` and verify the assessment's `progress.resolution.operationId` points back to that operation. Report both IDs without claim tokens. Keep the checkpoint pending on any mismatch. Skip Jev for approved private synthesis.

### Automatic Inbox delivery

Only use this route in Inbox-first mode with `brain_status.filing.legacyInbox` true and an explicit `filingIntent: "auto"` on the new operation.

1. Match `inspect(operationId)` to the original receipt. Require `applied`, the same operation ID, automatic intent, new Inbox path, revision and source pointers. Check `inspect(path)` and a bounded local `search` hit against the same path, revision, source URI and observation date. Verify the saved claim, confidence and privacy. On missing, moved or divergent evidence, leave delivery pending. Never infer delivery from a new path or retry with a different key.
2. Report the verified Inbox path, operation ID and revision. The service owns filing. Never promote this stage. If present, `filingResult` describes later processing. Distinguish `filed`, `held` and `link_pending`. No result establishes device sync.
3. Only an explicitly switched collector may use that verified receipt without parent navigation. Preserve source ownership, access, budget and required assessment checks. Persist its external checkpoint before acknowledging the exact marker. Check client, policy revision, token and source revision at both steps. Never advance past a gap. Keep unavailable, refused or unverified work pending. Scheduled MCP-only jobs cannot use local bookkeeping.

### Manual stages and earlier servers

Retain the assigned source, stage, parent and link checks. Before authorized Inbox-first promotion, check the exact stage and destination revisions. The automatic acceptance settings below concern direct writes.

| Result | Meaning and next action |
|---|---|
| `applied` | Written in the server vault. Inspect the saved note and required navigation; check sync separately. |
| `duplicate` | No new write. Inspect the existing evidence before deciding the source needs no further capture. Do not claim the proposed text was saved. |
| `needs_attention` | Proposal retained, not saved as a note. Preserve its operation ID and reason for review. Do not acknowledge the source as captured. |
| `pending` | Outcome needs recovery. Inspect the operation and target; preserve the exact retry payload. |
| Assessment recommendation/classification | Advice only, with no Markdown write. The agent may commit, revise, finish without change or defer. A negative score cannot override an actual `applied` status. |
| Tool/network error | No reliable success evidence. Resolve the error or inspect/retry without inventing completion. |

Before submitting, inspect `brain_status.autoAccept`: enabled `new`/`update` writes apply directly without a model approval step. Absent `new` or `update` means that action cannot automatically apply. An explicit request can still authorize a proposal, but do not create duplicate proposals on every catch-up run. Keep the source-to-operation association in the collector's approved checkpoint mechanism and inspect a prior operation before resubmitting.

A network retry must reuse the original idempotency key AND identical payload, including revision and sources. Inspect a returned operation ID when available. A correction to Markdown, evidence or revision is a new proposal and needs a new key; preserve the link to the earlier proposal for review.

For revision conflicts, re-inspect and reconcile against actual current text. Never replace newer facts merely to make an old proposal apply. For privacy exclusions or disabled writes, report the limitation and retain pending work; do not silently change transport or remove privacy fields. Jev uncertainty, duplicate scores and outages do not block new/update/promotion writes. Legacy model-held proposals can be resolved through authorized `review_memory` acceptance, without rerunning Jev; they are not automatically replayed.

Checkpoint only after a complete source review and all required writes/readback/bookkeeping succeed, or after a verified no-capture outcome under the source owner's rules. Failed/held captures, partial pagination, inaccessible sources and exhausted budgets remain pending. A stale queue token must not acknowledge a newer source event.

Assessment retries reuse the exact assessment key/payload and stored result; no extra Jev call is made. Resume via `inspect(assessmentId)` and the shared work claim. Commit retries keep the exact commit key, content, sources, assessment ID and reason; only a newly reclaimed lease token may change. An applied primary commit resolves its assessment once. A changed final draft/context keeps the original feedback visibly labeled; related parent writes do not inherit its scores. A staged candidate needs no extra Inbox copy. Use `review_reason` only when an authorized stage is actually held.
