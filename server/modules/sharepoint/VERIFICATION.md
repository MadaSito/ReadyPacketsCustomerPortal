# SharePoint module: verification (increment 03)

All tests ran against **local fakes only**: `FakeGraph` (`storage/adapters/graphDriveFake.ts`), fake storage connections, fake orders and identity, and the local dev MySQL test database. **Nothing was tested against a real Microsoft 365 tenant or the real integrations Graph client.** That client (`server/modules/integrations/graph/**`) did not exist when these tests ran. The binding is typed structurally from integrations API.md §1.2 and tested against a stub only.

| File | Result |
| --- | --- |
| storage/adapters/graphDrive.test.ts | 16 passed |
| storage/adapters/graphDriveGraph.test.ts | 5 passed |
| storage/adapters/graphDriveQuickXor.test.ts | 2 passed. Vectors come from https://github.com/shawze/quickxorhash and https://pkg.go.dev/github.com/excelano/quickxorhash@v1.0.0 |
| sharepoint/sharepoint.test.ts | 16 passed |

The scoped typecheck (`tc.sh`) and lint are clean for these paths.

What the tests cover:
- Host-lineage refusal before any bytes are sent; no auth on upload calls; session cancel; resume.
- Fence loss, both in the adapter and in the transport.
- Integrity mismatch; idempotent existing objects and conflicts.
- Discovery.
- Ships disabled.
- List compatibility (including the uniqueness requirement); create and update idempotency by order ID; recovery after a lost remote ID.
- Unique-conflict readback; claim serialisation; a stale job is not allowed to regress the version.
- A settings-version change before dispatch; revocation and destination-generation changes; lost fence.
- Step-up denial audit; the staff-only trigger veto.

Not verified:
- Real Graph behaviour, including `enforceUniqueValues` on list columns, `$filter` on indexed columns, upload-session semantics and throttling.
- Container start-up wiring, which is only covered by typechecking.
- The UI.

## Backfill and claim liveness (local fakes only)

These tests run in `sharepoint.test.ts` against a fake orders listing and FakeGraph:

- "dispatches a newer version whose own job exhausted against the busy claim": v2 hits six BUSY refusals while v1 holds the claim. When v1 completes it enqueues a follow-up, the follow-up updates the item, and nothing else is enqueued.
- "backfills existing orders in resumable bounded batches…":
  - Backfill is refused while the sync is disabled and when the administrator has no step-up.
  - It fails closed with `ORDERS_LISTING_UNAVAILABLE` when the listing port is absent, then resumes.
  - It pages by keyset cursor, and the progress count reaches 5.
  - A replayed batch is cancelled, and a restarted run creates no duplicate items.
  - The started, resumed and finished events are audited.

The tests use a fake of the orders module's `listOrderPublicIdsForSync` (commit 039ce05). They don't run against the real implementation.
- "a retryable failure on the final attempt still dispatches a newer staged version".
- "cancels a backfill when its settings or destination scope changes after a page was read": when the destination generation changes, or the sync is disabled, between the listing and staging, nothing is staged. The run fails with `SCOPE_CHANGED`, and it is not resumed silently.
- "does not dispatch already-staged bulk jobs after the destination scope changes": a batch completes under scope A and the destination then changes before the jobs drain. The order job is cancelled, nothing is written, and a later ordinary order change syncs normally.

## Binding to the real Graph client (local fake egress only)

`graphDriveGraph.test.ts` tests the binding against the real `createGraphClientFromResolver` (integrations 7668b53), using a local fake `fetchPinned` and a fake token cache. No tenant or network is involved. It checks:

- The order is token, then fence, then wire.
- Raw bytes and the bearer token are sent on purpose `graph`.
- An HTTP 409 is mapped to a status with no provider body.
- Nothing is sent after a lost fence.
- Upload-session GET/DELETE go on `graph_upload` with no Authorization header, narrowed to the checked host, and the DELETE is fenced.
- Real `GraphApiError.reasonCode` values map to EGRESS_DENIED, TIMEOUT, RESPONSE_TOO_LARGE and AUTH_FAILED.

`graphDrive.test.ts` checks that no cleanup DELETE is sent after a lost fence.

## Copy log hooks (increment 04, package R)

`sharepoint.test.ts` (22/22, local fakes and the dev test MySQL) checks that:
- created, updated and unchanged syncs give `written`, `written` and `not_written` rows, each with started and finished times and no verification claim;
- a provider 503 gives a `failed` row with `SHAREPOINT_PROVIDER_UNAVAILABLE` and no provider text;
- staging writes a `queued` row bound to the job ID;
- nothing is recorded without an assigned destination.

Not verified: the Copy log UI projection of these rows (owned by storage), and real tenants.

## Graph drive routing (increment 04 part B, package W)

`storage/adapters/graphDriveRouting.test.ts` passes 9/9 and `graphDrive.test.ts` passes 16/16, both against the local Graph fake. They check:
- the name mapping is deterministic and idempotent;
- long names are cut with a hash, and the 400-character path includes the library path;
- an 8-segment folder path is created once and reused;
- 12 concurrent uploads into a new folder create one folder per segment. Three different files with the same name become `clash.bin`, `clash (1).bin` and `clash (2).bin`, and three identical files share one item;
- of two concurrent large uploads with the same name, the loser gets a retryable `DESTINATION_CONFLICT`, and nothing is replaced;
- a re-run of an identical large file sends no final chunk;
- a different file of the same size gets a suffix;
- the target path keeps the drive's casing;
- traversal is refused with no provider call.

`sharepoint.test.ts` passes 23/23. A rename (updatedAt bump plus an `updated` event, as orders maintainer confirmed) updates the list row.

Not verified: real SharePoint or OneDrive behaviour, which may differ from the fake. This covers commit-time 409s on upload sessions, eventual consistency after a 409 on folder create, the exact limits counted by the service, and case folding of non-ASCII names.


## Increment 18 note

The customer folder label helper (`sharepoint/folderLabels.ts`) and its test were deleted in increment 18 (R22); the increment 03 row for `folderLabels.test.ts` above was removed. The increment 18 folder layout is verified separately, in the increment 18 verification record, which keeps lead-verified, engineer-reported and not verified results apart (R25). None of it was run against a real Microsoft 365 tenant.
