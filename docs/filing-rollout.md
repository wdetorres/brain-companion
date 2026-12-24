# Capture, retrieval and daily filing

## Service boundaries

The engine runs inside the existing Node service. The private persistent volume has one writer. A separate cron container cannot share the writer's SQLite files safely. OAuth pins the user and client. Agent prompts and Markdown have no authority to choose permissions, destinations or providers.

| Request | Required inputs | Durable result |
|---|---|---|
| `remember` | Idempotency key, authorized summary, source, observation date, truthful labels and confidence | A SQLite receipt, original evidence, FTS5 record and projection job in one transaction |
| `search` | Keywords, optional scope and cursor | Authorized passages from the contribution index and, only for a whole-vault reader, indexed Markdown |
| `inspect` | One memory ID, operation ID or path | Provenance and revision. An edited or missing file cannot confirm the original checkpoint. |
| Scheduled work | Verified revision, existing authorized hub, current permissions and unambiguous evidence | A local decision, a validated Claude recommendation or a retained Inbox item |

A failed projection remains searchable as `recorded`. The service attempts exclusive file creation, checks bytes and retries without a provider. A changed file remains intact. Retries of identical deliveries reuse the same receipt. Different evidence remains distinct. Original source checkpoints stay with the collector. See the [agent contract](agent-guide.md) and [backup procedure](memory-recovery.md).

## Deploy in order

1. Verify the private volume, reserve space and use a new `BRAIN_UPGRADE_SNAPSHOT` tag. Run the service ledger procedure on the old state first. Reconcile source-side checkpoints separately. Never automatically replay old refusals or treat a retained proposal as proof.
2. Keep existing collectors on `/mcp`. Use a parallel profile for previously used, still consented clients of the same owner. Configure `BRAIN_ALLOW_PRIVATE_SYNTHESIS`, the exact private scopes, and `BRAIN_MEMORY_PILOT`. Use `/mcp?profile=memory` with the existing canonical OAuth resource `/mcp`. Reuse an approved identity. A new registration, a revoked grant or an unknown client is refused. The cohort is pinned at first startup for each policy version. Deliberately review membership before changing versions. To take a fresh snapshot without changing the version, set `BRAIN_MEMORY_PILOT_COHORT` to a new name (letters, digits, `-` or `_`) and restart; it enrolls every client the owner has consented with the `brain` scope and has used at least once. Unset it and restart to return to the earlier cohort. Existing clients already have full historical read access in this single-owner setup.
3. For separate scoped identities use `BRAIN_MEMORY_POLICY` instead of the parallel pilot. Grant a pinned `ownerId` and distinct client IDs, source prefixes, scopes and actions. Select `profile: "v2"` in every grant. `vaultReaders` is optional and confers access to the whole indexed legacy vault. Never use the parallel pilot for scoped identities. Do not combine it with a strict legacy policy. Removing a dedicated V2 grant keeps that identity locked out of the legacy interface.
4. Use `FILING_MODE=apply` for live filing. The daily scheduler runs at 02:00 Asia/Manila, with restart catch-up after the first successful sync on synced hosts. Each queue considers up to 25 items per run. Projection recovery runs independently. An optional `shadow` mode evaluates V2 predictions without publishing them and can consume provider budget. Legacy automatic filing runs only in apply mode.
5. Verify each collector's authenticated tools, approved sources, external checkpoint transaction and one complete cycle. Never assign two promotion owners to a contribution. Verify source evidence, the persisted receipt, search visibility, parent links and provider outcomes separately. Synthetic provider tests cannot establish live recommendation quality.
6. To stop filing, set `FILING_MODE=off` and redeploy while preserving the policy and volume. Capture, projection recovery and retrieval remain available. Retain journals and review partial targets before enabling filing again. Never roll back an active vault by restoring stale files over newer edits.

## Configuration example

Example values are synthetic. Configure only approved namespaces. Ordinary client grants never imply disclosure.

```dotenv
BRAIN_WRITE_MODE=inbox-first
BRAIN_ALLOW_PRIVATE_SYNTHESIS=true
BRAIN_PRIVATE_SCOPES=personal,career
BRAIN_MEMORY_PILOT='{"version":"pilot-1","sources":["urn:example:"],"external":{"source":"https://public.example.org/project/","scope":"personal"}}'
FILING_MODE=apply
BRAIN_INBOX_FILING='{"routes":[{"scope":"career","hubScope":"career","sensitivity":"normal","hub":"02 Areas/Career/Career.md"}]}'
FILING_ROUTES='[{"system":"example","scope":"career","sourcePrefix":"urn:example:issuer:","hub":"02 Areas/Career/Career.md","strategy":"verified_local"},{"system":"project","scope":"personal","sourcePrefix":"https://public.example.org/project/","hub":"01 Projects/Example/Example.md","strategy":"claude"}]'
```

Use JSON values without shell quotes in the hosting control panel. Both routes require a unique existing hub with matching scope, portability, sensitivity and explicit non-client classification. An explicitly approved `acceptPortableIntoPrivateHub` allows a portable contribution to link to a same-scope private hub. Approve the path for that link before enabling this setting. The hub body never enters a prompt.

## Where a filed note goes

A route picks which notes file automatically, by their labels. The folder comes from the note itself when it names one hub on a `Parent:` line, for example `Parent: [[01 Projects/Client/Client]]`. That page counts as a hub when it is in Projects, Areas or Resources, has `type: project`, `hub`, `index`, `area` or `moc` (or `project: true`), and has the route's hub scope with private, client-free labels. A project hub wins over an area hub; two candidates, or none, fall back to the route's hub. So a new project folder works as soon as its hub exists, with no setting.

The hub gets a `Related:` link back only when its labels match the note's exactly. Otherwise the note still moves into the folder and keeps its own `Parent:` link, and nothing is written into the hub.

Notes this service filed earlier are moved to their named hub's folder once, using the spare room in each nightly or manual batch. Only a note whose every change since filing is this service's own write moves; a note a person or another app edited stays put. Links in filed notes that use the old full path are rewritten first. Each move is a normal promotion record, so `undo_memory` on it puts the note back.

## Original Inbox on the single-owner service

`BRAIN_INBOX_FILING` is independent of the V2 provider routes. Use it only with the consented parallel profile. Each private route explicitly names the source scope, allowed parent scope, shared sensitivity and one existing hub. Missing, overlapping or unsafe routes keep evidence in the Inbox. To add routes without rewriting `BRAIN_INBOX_FILING`, set `BRAIN_INBOX_FILING_EXTRA_ROUTES` to a JSON array of extra routes; they are appended to the main list. An invalid extra list is ignored and logged, and unsetting it removes the extra routes. The worker uses the original authenticated operation and original labels. It never calls a model. The caller can request automatic filing only on a new standalone capture. Agent text and source labels cannot grant permission.

For a reviewed backlog, optionally supply `approved` as a list of exact operation IDs and revisions in the private configuration. This accepts previously checked unmarked creates with retained attribution, including reported evidence. Omit manual work. Keep real IDs, paths and revisions out of source control. Claimed and deferred jobs are excluded. Unverified history stays searchable. Older notes without a matching authenticated receipt require independent verification.

Inspect `brain_status.filing`, `list_work` and the original operation. A held observation leaves the evidence available. A pending parent link identifies a published file whose navigation still needs verification. The worker journals stage, exact promotion and additive link separately. A restart rechecks the original client, route, revision and destination. Never delete either copy after an interrupted move. For stalled writes check the retained operation before making a correction. Startup and run logs contain aggregate counts only.

## Claude authentication and budget

Choose one authentication method in private service settings.

- For [Render OIDC](https://render.com/docs/oidc), scope the Anthropic federation rule to the intended service and workspace. Set `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_SERVICE_ACCOUNT_ID` and `ANTHROPIC_WORKSPACE_ID`, then redeploy. Leave `ANTHROPIC_IDENTITY_TOKEN_FILE` to Render. The SDK reads the rotating file on each exchange and keeps the access token in memory. Remove static API keys and bearer tokens before switching.
- For key-based deployments, set only `ANTHROPIC_API_KEY`.

With an enabled Claude route and valid pricing, check the startup event `brain_engine` for `providerAuth`. Incomplete or conflicting OIDC settings disable the provider. A configured API-key or OIDC client looks up the selected model in the background once per startup. A `brain_claude_auth` status of `verified` confirms authentication and model metadata access. This check sends no prompt and does not test paid inference. For `exchange_failed`, review the federation rule and Anthropic authentication events. For `model_lookup_failed` or `model_mismatch`, verify workspace access and the model ID. The lookup never gates Inbox writes or local filing.

Set `FILING_MODEL` and `FILING_PRICED_MODEL` to the same reviewed model ID. Configure positive `FILING_MONTHLY_USD`, `FILING_INPUT_USD_PER_MILLION` and `FILING_OUTPUT_USD_PER_MILLION`. Use upper-bound rates for all enabled features and review [provider pricing](https://platform.claude.com/docs/en/about-claude/pricing) before changing models. Missing credentials, an unpriced model or an exhausted allocation pause provider work. Maintain an independent provider-side spend limit. Service accounting cannot see other users of a provider account.

For [Claude Sonnet 5.6](https://www.anthropic.com/claude-opus-5-6-and-sonnet-5-6), set both model fields to `claude-sonnet-5-6`. Rates below $2 per million input tokens or $10 per million output tokens disable this route. At these prices the service reserves $0.60 per generation and settles against returned usage. Missing usage or an interrupted generation keeps the reservation. A failed or oversized token count uses an attempt and releases the reserved amount.

## Context and operations

Retrieve exact source matches and bounded lexical candidates in the same scope. Unresolved historical overlap, insufficient evidence, changed revisions or invisible candidates prevent automatic filing. Only verified, separately approved portable text may enter Claude. Keep source URIs, paths, client names, credentials and private material out of text. Labels and pattern checks supplement trusted source verification. They cannot classify arbitrary prose automatically.

The Messages API receives one approved summary, up to five related passages, opaque IDs, observation dates and confidence. No vault tool or source connector is exposed. The input budget is 50,000 tokens including instructions and the decision schema. If a conservative local estimate exceeds that budget, the service uses [Anthropic token counting](https://platform.claude.com/docs/en/build-with-claude/token-counting) on the same approved packet. It rechecks evidence and permissions before generation. Oversized evidence stays intact in the Inbox. The existing 128 KiB intake limit per summary and a 512 KiB serialized context limit also apply.

The SDK streams up to 50,000 output tokens, including thinking. The worker allows 30 minutes per request and keeps its leases valid throughout. It ignores thinking blocks and accepts only a single final JSON decision after a normal end of turn. Strict JSON and independent validation reject unknown IDs, unsupported merges and malformed responses. The server renders deterministic changes. Grants, leases, target and hub revisions are checked before publication. A redirect preserves the original Inbox citation. Conflicting evidence stays searchable. Review `filing_questions` and `memory_entries.reason` in the private operator database. A blocked reason never authorizes a repeated blind approval.

One run processes up to 25 items. The usage ledger reserves worst-case cost before dispatch, persists timeouts, limits each revision to three attempts and separates model, policy, prompt and retrieval versions in the cache. Logs contain aggregate counts. Investigate an oldest runnable age above 36 hours across two runs. Keep one serialized writer even if retrieval or provider workers move to a queue later.

Run `npm run test:filing` for labeled offline checks and `npm run bench:memory` for synthetic receipt throughput at 250, 10,000 and 100,000 records. The benchmark bulk-seeds SQLite, then measures individual full-durability captures, exact keyword recall by a second client and a sample of projections. It excludes real Sync network delay, general semantic recall, host hardware and model latency.

## Changing a note between normal and internal

Ordinary writes never change a note's privacy labels. The owner-only `relabel_memory` tool is the one way to move a filed note between `normal` and `internal`, in either direction:

- Only the `sensitivity:` line in the front matter changes. Private and high labels, scope, portability and the client-data flag stay as they are.
- A note can become normal only when every note it links is normal, so a normal page never names a stricter one. A note that becomes internal needs no check: notes that already link it keep showing the name they showed before.
- The change is a recorded write with the label move kept on the operation, and `undo_memory` reverses it.
- After a project hub becomes internal, internal notes filed into it get a Related link on the hub again, because their labels now match.
