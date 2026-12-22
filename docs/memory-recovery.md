# Reconcile a service snapshot

Use an authorized service administrator on a disconnected recovery host. Keep the service, collectors, Sync, filing workers and providers stopped. Agent clients have no migration authority. The CLI defaults to synthetic data and can apply side tables only to a disposable fixture or a fresh restore. It never starts Brain Companion.

## Protect the baseline

1. Freeze all writers and checkpoint exporters. Under a fresh tag run the existing service-side `protectUpgrade(vault, state, tag)` before opening the runtime. It backs up both SQLite databases with committed WAL state and checks vault digests. Never copy the live main database file by itself or reuse a tag for a new baseline.
2. In the same freeze, export a private `custody.json` beside `manifest.json` in the tagged backup. Include the pinned internal user ID, the exact effective intake policy, a reference to the separately escrowed retry key version, and the full set of outstanding, globally namespaced source checkpoint IDs. Use the authenticated identity mapping, never a Markdown author. Separately escrow the actual key material, collector state and deployment configuration. Verify that the designated administrator can recover those materials without contacting a provider. The script checks the reference only.
3. Pin a proof in an independently protected administration record. Using lowercase SHA-256 hex over exact file bytes, compute `sha256(JSON.stringify([sha256(manifestBytes),sha256(custodyBytes)]))` with UTF-8 encoding. Protect the backup, export and restore directory as sensitive data with owner-only access on encrypted, unsynced storage. A checksum kept solely with a mutable backup cannot establish its authenticity.

Example export for a synthetic owner

```json
{
  "ownerId": "synthetic",
  "grants": {"version": "fixture", "ownerId": "synthetic", "grants": []},
  "retryKeyRevision": "fixture",
  "checkpoints": ["collector-a:event-42:v1"]
}
```

## Rehearse and verify

```sh
# Disposable dry run, no environment or service dependencies
node scripts/migrate-memory.ts

# Restore into a new private subdirectory of an empty scratch directory
node scripts/migrate-memory.ts --backup "$BACKUP" --scratch "$SCRATCH" --proof "$PROOF"

# Recreate the restore and add mappings there using the reviewed dry-run identity
node scripts/migrate-memory.ts --backup "$BACKUP" --scratch "$SCRATCH" --proof "$PROOF" \
  --apply --owner "$OWNER_ID" --snapshot "$SNAPSHOT_ID"
```

Every backup invocation creates a new recovery directory. Keep scratch outside the backup. The restore checks all file and database digests, both SQLite integrity checks, the Google account to pinned owner mapping and the custody export. Dry-run leaves restored legacy rows untouched. Inventory counts physical Markdown files, retained aliases, journal and assessment chains, indexed and observed history, all job states, receipts, retry keys, filing history and pending markers. Standard output contains counts and an opaque snapshot ID. Inspect the protected copy locally and dispose of it under the service retention policy.

At cutover take a fresh freeze and repeat the proof. In the offline service administration context, call `inventory({db, vault, custody})` against the frozen state. Compare with the recovered report. Only a reviewed exact match permits `reconcile({snapshot: {db, vault, custody}, ownerId, snapshotId}, 'apply')` on the service database. Keep the writer freeze through commit. A changed revision, grant, key reference, pending marker or job requires another review. Never run this scan on a request path. The transaction inserts missing stable path IDs in `memory_history` and one protected `reconciliation_ledger` row per snapshot and item. Re-run against that same snapshot and require `inserted = 0`, `unaccounted = 0` and unchanged Markdown digests. New snapshots retain earlier ledgers.

## Resolve pending work

- A mapped note proves a file revision. It grants no new access or filing permission. A stage requires an applied operation with matching bytes and revision. Inspect interrupted promotions against both file revisions and resolve divergent targets separately. Keep original leases, undo history, assessed operation links and delivery receipts intact.
- An accounted item may still need owner or access review. Group refusals by source and cause. Leave privacy holds and missing evidence at origin. Do not replay, purge or promote drafts. For any separately authorized recovery the source owner must reverify the original evidence, current grants and labels, check filed and staged copies and submit only missing contributions through normal admission. Reuse a stable key scoped to the original owner, source version and specific fact. Link the verified receipt to its original chain in the protected operator record. Never acknowledge a checkpoint from ledger status alone.
- On any mismatch stop cutover, keep the previous workflow active and retain both histories. Disable new consumers to roll back. Never overwrite newer commits with a restore, delete historical IDs or invalidate receipts. Separate retention review governs old denied payloads and backup copies.

## Service startup migration

On an existing single-owner deployment, set BRAIN_UPGRADE_SNAPSHOT and BRAIN_RECONCILE_SNAPSHOT to the same new tag. After the snapshot verifies and before any writer starts, the service pins the owner from the backed-up identity database. It compares the service inventory with the snapshot, adds aliases and dispositions, then verifies a second pass inserts zero rows. A mismatch prevents startup. The completion marker makes later restarts safe. The service reports aggregate counts only. Use a fresh backup tag before another upgrade.

This automatic inventory covers server records only. It imports no grants, changes no source checkpoints and accepts no previous proposals. The disconnected restore workflow above is separate and requires a complete custody export before recovering a collector.
