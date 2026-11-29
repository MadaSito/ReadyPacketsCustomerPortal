# Increment 10 assembled integration test plan

This is a test plan, not a verification record. Run the journeys against the real application and MySQL through the shared [integration harness](README.md), with synthetic accounts and documents only. Use the public HTTP/tRPC procedures for actions, and read the database and audit rows only to verify persistence, immutability, and the absence of side effects. The legacy-format fixture may use a historical definition shape if the current authoring API cannot create one.

## Order status colours (D1.5)

Use one ordered journey. Read staff-facing and customer-facing projections separately, with different labels to distinguish them. Keep the semantic tone stable as the presentation colour changes.

| Step | Proof |
| --- | --- |
| Add, edit and move | Create a shared status using a named colour. Rename the staff and customer labels, recolour it, and move it relative to a second status. Read the catalogue after each write and check create/update audit colour attributes. |
| Author and publish | Add the status to a draft with valid incoming and outgoing transitions. Validate and publish; confirm the value in the pinned definition and the published workflow projection. |
| Use and filter | Create a synthetic order bound to that version, transition it from the console, then assert the correct labels, tone and colour in the customer and console lists and detail. Confirm the console status filter includes the matching order and excludes an order in another status. Check history or another workflow-status DTO where it is surfaced. |
| Retire and restore | Prove a draft reference blocks retirement without changing state. Remove the draft reference (without changing the pinned order), retire, read the retired record, then restore and confirm it is active again. |
| Round-trip | Export and re-import the workflow through the real workflow transfer path, with an explicit colour on the status so the destination cannot accidentally recover the value through the original catalogue. Confirm the imported definition preserves the colour. Where supported, also check that an unknown colour is rejected as a field issue and an older export with no colour is accepted. |
| Resolve legacy and overrides | Bind an order to a format-1 definition without an explicit colour. Change the shared catalogue value after creation and check both order projections pick it up without publishing a new version. Cover format 2 and the current format, pinned explicit colour over live catalogue fallback where applicable, and `null` when neither defines a colour. Confirm the workflow format and version did not change. |

## Phase policy acknowledgement (D2)

Publish a customer-facing policy that does not itself require global acceptance. Use **Submit and lock** stages and fetch the exact policy proof from the scoped `forPhase` query. Give each case an independent order or stage so it can assert no preceding evidence. Use the fake clock for deterministic acceptance timestamps and advance it for version changes and reopens.

| Case | Proof |
| --- | --- |
| Required note | No `ack` is refused with `ACK_REQUIRED`; a policy proof alone cannot substitute. With the note checked, assert the note hash, locked progress, and no phase-policy receipt. Include an older definition where the source is absent. |
| Required policy | No `policyAck` is refused with `ACK_POLICY_REQUIRED`; `ack` alone cannot substitute. Accepted proof creates exactly one append-only row and no note hash. |
| Required both | Assert each missing part fails independently and that neither rejection records partial evidence. With both supplied, assert the note hash and receipt on the same locked submission. |
| Optional note, policy, both | Omit both inputs and submit successfully for each source. Also exercise sending the note, the policy proof, and the two independently and together for source `both`; retain each supplied and applicable proof only. |
| None | Send structurally valid but non-matching note/policy proof, submit successfully, and verify it is ignored with no note hash or receipt. |
| Typed name and exact text | Submit with missing or invalid typed name, then sign using a synthetic full name. Verify the receipt stores the intended signature mode, phase/order/signer/version, supplied text hash, and request correlation without plain typed name or source address in the database or audit attributes. Hash the same text the customer query returns, not an unrelated canonical representation. |
| Changed policy | Fetch version A, publish version B, then submit the old ID/hash and a mismatched hash for B. Both fail with `POLICY_TEXT_CHANGED` without locking or issuing evidence. Fetch B, sign, and verify the receipt pins B. |
| Unavailable policy | Publish and bind a valid policy, then remove its portal availability. Required submit fails closed with `POLICY_UNAVAILABLE` and the safe message; repeated attempts yield one warning alert, no lock and no new receipt. Optional submits without policy evidence even if the original proof is sent, preserving the note if applicable. |
| Reopen and resubmit | Reopen with staff privileges. A fresh acknowledgement is required on the next submission. Resubmitting the same policy version reuses the original receipt; publishing a changed version and resubmitting appends a new receipt without modifying the first. |
| Find and export evidence | Verify the owner and staff workspace evidence, the order Acceptances projection, and the policy acceptance log with the **Order phase** filter. Check the filtered CSV contains the matching order reference, phase name and source and excludes unrelated receipt rows. Check submission and evidence audit events for the new attributes. |
| Access and non-interference | An unrelated customer gets the same not-found response for a real foreign order as for a synthetic missing order; try read and submit and verify no side effects. Authorized viewers and contributors can read `forPhase` but their submit attempts fail (`FORBIDDEN`). Grantees see only the policy title, version, and date in the phase workspace; receipt details remain private to the signer and staff. Revocation removes access. Staff may read but cannot write a customer acceptance. Attempt to record phase evidence via the order-wide acceptance endpoint; it must not create a phase row. A phase policy does not appear in the order-wide blocking banner and does not prevent an upload or an answer save. |

Keep D1 and D2 in separate files for serialized execution. Run scoped ESLint and each Vitest file via the light lock, and use the repository typecheck script once the assembled contracts are ready. The [accessibility verification register](../../docs/verification/ACCESSIBILITY.md#increment-10-queued-cases) lists separate browser and assistive-technology cases.
