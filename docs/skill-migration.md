# Install the agent workflows

The portable workflows in `skills/` are:

| Skill | Purpose |
| --- | --- |
| `brain-recall` | Retrieve prior context with sources; read-only by default. |
| `brain-capture` | Verify sources and submit approved contributions. |
| `brain-review` | Inspect pending evidence and resolve authorized legacy work. |
| `brain-maintain` | Read-only health checks or specifically authorized maintenance. |

Copy the selected skill folders into your client's supported skill directory, retaining their `references/` and metadata. Clients supporting Claude-style plugins can use the `skills/` package and its `.claude-plugin/plugin.json`. Folder installation and plugin support vary by client; consult that client's documentation. Do not install both the focused skills and the legacy `brain-harness` unless you intentionally need the compatibility procedure.

Connect the client separately to **your own** HTTPS `/mcp` endpoint and finish owner OAuth. These files contain no credentials, endpoint registration, hooks, or scheduler. Installing a skill grants neither access nor write permission. Do not use a marketplace connector configured for someone else's instance.

## Verify before switching

Version 0.5.0 supports both contracts and checks the live Inbox filing capability. Installing the package leaves the assigned profile unchanged. Discover all four skills and actual authenticated tools, including in clients that support only tools. Read `brain://policy` where available and compare the server instructions, policy revision and schemas with the assigned profile.

| Profile | Tools to verify | Filing owner |
| --- | --- | --- |
| V2 reader | `search`, `inspect` by `memoryId` | Service |
| V2 writer | Reader tools plus `remember` with `text` and `source` | Service |
| Legacy Inbox-first with `brain_status.filing.legacyInbox` true | Inspect the `remember` schema for top-level `filingIntent` and verify path readback | Service for automatic stages, designated filer for manual stages |
| Legacy direct or earlier Inbox-first | `brain_status`, path inspection and the configured workflow. Omit `filingIntent`. | Assigned legacy filer |

Start read-only. In an isolated synthetic instance test an exact retry, pending Markdown, a denied source and cross-client recall. Verify existing legacy stages, assessment links and collector checkpoints before switching any writer. Keep private synthesis out of Jev on both profiles.

On an enabled Inbox-first server verify a standalone `filingIntent: "auto"` stage with `expectedRevision: null` and an authorized `filingIntent: "manual"` update separately. Check the automatic stage's applied operation, saved note and search result. Leave client promotion disabled for that stage even if the service reports a hold. Keep ownership of earlier records unchanged. A missing or false flag means omit the field on new requests.

Register each collector's authenticated client, policy revision, `workflowVersion` and `filingOwner`. Derive these from the configured profile and policy version. Keep a `deliveryReceipt` per source version outside the vault. The [checkpoint adapter](../server/collector.ts) expects the source integration to compare the live lane and marker atomically at both save and acknowledgement. For an explicitly switched legacy collector, pin `workflowVersion: legacy`, `filingOwner: engine`, `legacyInbox: true` and the existing assessment requirement. Match the automatic operation, original Inbox path, revision, source URI and observation date before saving the checkpoint. A moved or unverified stage requires reconciliation. Earlier collectors retain their existing navigation and assessment checks. No source queue is connected by installation.

Keep existing legacy ownership until safety checks, recovery rehearsal and read-only verification pass. Switch one authorized writer at a time. Align owner policy, templates, stage contracts, installed skills and scheduler prompts together. Never run both filers over one record. Observe a complete unattended collection cycle before retiring the old procedure. Preserve pending markers on missing access or privacy refusals. Scheduled MCP-only jobs have no local fallback.

See the [agent guide](agent-guide.md) for both protocols. Legacy clients can also read `brain://guide`.
