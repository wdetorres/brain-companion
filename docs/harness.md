# Brain harness

One owner authorizes MCP clients to use one Markdown vault. Agents provide reasoning, source verification, duplicate checks, and final prose. The service applies permissions and records writes; an external model never grants authority.

```mermaid
flowchart LR
  A[Owner-authorized agents] <-->|OAuth + MCP| H[Brain Companion]
  B[Owner browser] <-->|Session + CSRF| H
  H <--> D[(Markdown vault)]
  H <--> Q[(SQLite auth, index and history)]
  H -->|Optional eligible excerpts| J[Jev]
```

## Authenticated client profiles

The optional `BRAIN_INTAKE_POLICY` binds a profile to a client ID and a policy revision. A V2 grant scopes source namespaces, approved synthesis, scopes and actions. Read access exposes `search` and `inspect`. A writer also needs `inbox` with `read` to discover `remember`. Instructions and `brain://policy` describe the effective contract. Whole historical vault access via `vaultReaders` needs a pinned owner and explicit client inclusion. Check actual coverage.

V2 records an authorized contribution, searchable text and pending work together in SQLite. A `recorded` receipt precedes verified Markdown. Only `inbox` or `filed` can satisfy the [delivery checks](agent-guide.md#v2-delivery-and-checkpoints). The service owns filing and link updates. Storage, filing and provider access are independent. Keep private synthesis out of Jev. Preserve both state and vault when backing up.

## Legacy clients

The fourteen legacy tools are `brain_status`, `search`, `recall`, `inspect`, `assess_memory`, `remember`, `undo_memory`, `list_work`, `claim_work`, `finish_work`, `review_memory`, `promote`, `suggest_connections`, and `review_connection`. An Inbox-first server adds `update_memory`, which corrects a filed note in place. Servers without a strict intake policy add `learn_search`, which teaches search from a miss. The [agent guide](agent-guide.md) is also served as `brain://guide`. `brain://policy` opens with the live rules from `brain_status.rules`, then exposes the owner's local policy files to authorized clients. The rules are written from the running settings, so they stay right when a copied note, skill or prompt falls behind.

## Legacy retrieval and external assessment

SQLite FTS5 supplies lexical search. The index reuses parsed notes using inode, size, and timestamps; refresh still reconciles filesystem metadata and links. There is no semantic embedding service, so callers supply `alternatives`. Each phrasing is ranked on its own and combined by position, and the best match for the question as asked stays in the first three. `learn_search` links a missed question to the note that answered it, in an index of its own that filing, history search, `matched` and `missing` never read. The server database holds at most 300 lessons, 10 per note. A lesson follows its note by file name when filing moves it. Ranking ignores common words, folds word endings, and lowers navigation pages, logs, archives and replaced notes. A note relates to an older one through `supersedes` or `superseded_by` front matter, a line that opens with a phrase such as `Updates [[older note]]`, or one in the older note that opens with `Superseded by [[newer note]]`. `aliases` are searchable. `search` and `inspect` are local operations. `recall` sends a bounded eligible shortlist and the query to Jev, unless the best local match is a private note. Assessment and connection tools also make external requests; see [privacy boundaries](../SECURITY.md).

## Legacy writes and shared work

`assess_memory` stores a candidate and advisory feedback without writing a note. The agent decides and commits using `remember`, an assessment reference/reason, a fresh revision, and a separate idempotency key. Direct `remember` remains supported without assessment. Jev failure does not veto an otherwise permitted commit.

Markdown is canonical. SQLite retains exact proposals, before/after text, sources, assessments, work claims, authentication state, and a write journal. It is private data, not just a disposable index. New/update/promote actions are separately enabled by `AUTO_ACCEPT`.

Writes and one-shot Obsidian sync share one queue. Updates use revision checks and atomic replacement; new files are published without replacing an existing destination. Exact retries return the original result. Interrupted writes are reconciled from the journal. The server copy supports one process and no independent filesystem writers; it is not a cross-process transaction system.

Inbox notes, changed observed notes, interrupted assessments, and retained proposals create bounded work items. Five-minute claims coordinate clients without granting new permissions. `finish_work` records an outcome, not a note write. Promotion files a claimed Inbox note into an existing Projects/Areas/Resources folder and checks link resolution. Undo reverses only a recorded operation when its current revision and links remain safe. Neither is a general filesystem API.

## Hosting and limits

Follow the [README setup](../README.md#deploy). Run one persistent service and use your own canonical HTTPS origin. The optional Vercel bridge forwards only selected routes and requires a shared secret on the backend. Browser sessions and OAuth grants remain required behind the bridge.

There is no tenant or per-folder isolation. Legacy clients can read all indexed notes, including those excluded from Jev. Do not rely on V2 grant restrictions to limit a legacy client. Notes and external excerpts may contain prompt injection; clients must treat them as data.

Back up both vault and state, retain sync credentials privately, and verify restore separately. The app has no built-in scheduler for agent review, no off-host backup service, and no promise that a successful server write has already reached another device. Keep any owner-specific collectors, schedules, and operating records outside this repository.
