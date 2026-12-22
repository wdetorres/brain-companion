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
2. Keep existing collectors on `/mcp`. Use a parallel profile for previously used, still consented clients of the same owner. Configure `BRAIN_ALLOW_PRIVATE_SYNTHESIS`, the exact private scopes, and `BRAIN_MEMORY_PILOT`. Use `/mcp?profile=memory` with the existing canonical OAuth resource `/mcp`. Reuse an approved identity. A new registration, a revoked grant or an unknown client is refused. The cohort is pinned at first startup for each policy version. Deliberately review membership before changing versions. Existing clients already have full historical read access in this single-owner setup.
3. For separate scoped identities use `BRAIN_MEMORY_POLICY` instead of the parallel pilot. Grant a pinned `ownerId` and distinct client IDs, source prefixes, scopes and actions. Select `profile: "v2"` in every grant. `vaultReaders` is optional and confers access to the whole indexed legacy vault. Never use the parallel pilot for scoped identities. Do not combine it with a strict legacy policy. Removing a dedicated V2 grant keeps that identity locked out of the legacy interface.
4. Start with `FILING_MODE=shadow`. The scheduler runs once per service day starting at 02:00 Asia/Manila, with catch-up and leases on restart. Every minute the independent projection timer recovers outstanding writes. Shadow records predictions or reasons in `filing_observations`. It consumes the provider budget when enabled and never files a note. Source checkpoint confirmation requires a verified file and matching inspection and search. Switch a collector only after checking its authenticated tool list, source policy, external checkpoint transaction and one complete cycle. Never run two promotion owners for one contribution.
5. Compare production shadow evidence with verified sources before changing `FILING_MODE` to `apply`. Start with one low-risk rule, then a separately evaluated external lane. Recommended gates include three successful daily shadow observations, at least 50 automatic predictions over 100 labeled cases, at least 98% precision and zero critical errors. Review a week of receipts before expanding. These are operator gates. A simulated provider cannot establish model quality.
6. To stop filing, set `FILING_MODE=off` and redeploy while preserving the policy and volume. Capture, projection recovery and retrieval remain available. Retain journals and review partial targets before enabling filing again. Never roll back an active vault by restoring stale files over newer edits.

## Configuration example

Example values are synthetic. Configure only approved namespaces. Ordinary client grants never imply disclosure.

```dotenv
BRAIN_WRITE_MODE=inbox-first
BRAIN_ALLOW_PRIVATE_SYNTHESIS=true
BRAIN_PRIVATE_SCOPES=personal,career
BRAIN_MEMORY_PILOT='{"version":"pilot-1","sources":["urn:example:"],"external":{"source":"https://public.example.org/project/","scope":"personal"}}'
FILING_MODE=shadow
FILING_ROUTES='[{"system":"example","scope":"career","sourcePrefix":"urn:example:issuer:","hub":"02 Areas/Career/Career.md","strategy":"verified_local"},{"system":"project","scope":"personal","sourcePrefix":"https://public.example.org/project/","hub":"01 Projects/Example/Example.md","strategy":"claude"}]'
```

Use JSON values without shell quotes in the hosting control panel. Both routes require a unique existing hub with matching scope, portability, sensitivity and explicit non-client classification. An explicitly approved `acceptPortableIntoPrivateHub` allows a portable contribution to link to a same-scope private hub. Approve the path for that link before enabling this setting. The hub body never enters a prompt.

## Claude authentication and budget

Choose one authentication method in private service settings.

- For [Render OIDC](https://render.com/docs/oidc), scope the Anthropic federation rule to the intended service and workspace. Set `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_SERVICE_ACCOUNT_ID` and `ANTHROPIC_WORKSPACE_ID`, then redeploy. Leave `ANTHROPIC_IDENTITY_TOKEN_FILE` to Render. The SDK reads the rotating file on each exchange and keeps the access token in memory. Remove static API keys and bearer tokens before switching.
- For key-based deployments, set only `ANTHROPIC_API_KEY`.

With an enabled Claude route and valid pricing, check the startup event `brain_engine` for `providerAuth`. Incomplete or conflicting OIDC settings disable the provider. A configured OIDC client looks up the selected model in the background once per startup. A `brain_claude_auth` status of `verified` confirms token exchange and model metadata access. This check sends no prompt and does not test paid inference. For `exchange_failed`, review the federation rule and Anthropic authentication events. For `model_lookup_failed` or `model_mismatch`, verify workspace access and the model ID. The lookup never gates Inbox writes or local filing.

Set `FILING_MODEL` and `FILING_PRICED_MODEL` to the same reviewed model ID. Configure positive `FILING_MONTHLY_USD`, `FILING_INPUT_USD_PER_MILLION` and `FILING_OUTPUT_USD_PER_MILLION`. Use upper-bound rates for all enabled features and review [provider pricing](https://platform.claude.com/docs/en/about-claude/pricing) before changing models. Missing credentials, an unpriced model or an exhausted allocation pause provider work. Maintain an independent provider-side spend limit. Service accounting cannot see other users of a provider account.

## Context and operations

Retrieve exact source matches and bounded lexical candidates in the same scope. Unresolved historical overlap, insufficient evidence, changed revisions or invisible candidates prevent automatic filing. Only verified, separately approved portable text may enter Claude. Keep source URIs, paths, client names, credentials and private material out of text. Labels and pattern checks supplement trusted source verification. They cannot classify arbitrary prose automatically.

The Messages API receives up to five bounded passages, opaque IDs, observation dates and confidence. No vault tool or source connector is exposed. The packet has an 8,000 token planning limit and a 512 token output limit. Strict JSON and independent validation reject unknown IDs, unsupported merges and malformed responses. The server renders deterministic changes. Grants, leases, target and hub revisions are checked before publication. A redirect preserves the original Inbox citation. Conflicting evidence stays searchable. Review `filing_questions` and `memory_entries.reason` in the private operator database. A blocked reason never authorizes a repeated blind approval.

One run processes up to 25 items. The usage ledger reserves worst-case cost before dispatch, persists timeouts, limits each revision to three attempts and separates model, policy, prompt and retrieval versions in the cache. Logs contain aggregate counts. Investigate an oldest runnable age above 36 hours across two runs. Keep one serialized writer even if retrieval or provider workers move to a queue later.

Run `npm run test:filing` for labeled offline checks and `npm run bench:memory` for synthetic receipt throughput at 250, 10,000 and 100,000 records. The benchmark bulk-seeds SQLite, then measures individual full-durability captures, exact keyword recall by a second client and a sample of projections. It excludes real Sync network delay, general semantic recall, host hardware and model latency.
