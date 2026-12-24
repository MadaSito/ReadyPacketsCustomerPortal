# Increment 10 security review

Record for the increment 10 contract (D2.8). Scope: D1 (status colours) and D2 (policy acknowledgement on a phase) on `feat/increment-10`.

**Method.** A source review by HTTP security maintainer, in several rounds, with findings sent to the owning engineers and to the lead. It was not a penetration test. The reviewer read source and tests and did not run the application. **Outcome (reported by the lead):** CLEAR at `76a447f`.

## Binding rules checked

| Area | Rule |
| --- | --- |
| D1.1, D1.2 | A colour is one of 12 named values or empty. It is validated on the server and is never used as CSS, a class name fragment from user text, or markup. |
| D1.4 | Workflow transfer carries the colour as a named value. Business archives never change shared status colours. |
| API v1 | `status.tone` and `status.color` are additive, read-only fields. |
| D2.2 | Phase evidence is written only inside the phase submit transaction, for the order owner, against the policy version that is published at that moment. The public accept call refuses `phase:` keys. |
| D2.2 | `compliance.acceptance.forPhase` reads in one snapshot (`REPEATABLE READ`, `READ ONLY`). People an order is shared with see only the policy title, the version number and the time, and no receipt. |
| D2.3 | The server compares `policyVersionId` and `textSha256` with the published version at submit. The client is never trusted for either. |
| D2.7 | Business archives keep a phase acknowledgement as sealed history. It is not displayed and not mapped to a local policy. |
| SIEM | `policy_public_id` and `acceptance_public_id` stay withheld from SIEM output. |

## Findings fixed during the review

| Severity | Finding | Fix |
| --- | --- | --- |
| High | A refused phase acceptance (for example a signer name mismatch) was audited inside the transaction that was then rolled back, so the refusal left no audit record. | `c4320c2`, `62dc589`: the refusal is forwarded to `phaseAcceptanceDenied` after the rollback. |
| High | `forPhase` read the policy, its version and the acceptance in separate reads, which could combine rows from different moments. | `c4320c2`, `d40c26f`: one read snapshot, `REPEATABLE READ`, `READ ONLY`. |
| Medium | The customer wizard kept ticks and a typed name given against one policy text after the text refreshed, became unavailable, or changed and changed back. The server still checked the version and hash at submit, so no wrong version could be recorded; the risk was consent shown as given for a text the customer had not re-read. | `76a447f`: stored consent is deleted whenever the note or policy identity changes, the policy becomes unavailable, or the policy read fails; the confirmation dialog closes and the customer returns to **Review and accept** with a notice. Regression tests in `wizard.test.tsx` and `customerWizard.test.tsx` fail on the earlier source and pass now. |

The descriptions of the two High findings are the lead's summary of the reviewer's reports and of the fixing commits. The reviewer's detailed texts went to the owners and are not reproduced here.

## Limits

- Source review only. No dynamic testing, fuzzing or penetration test was done.
- Not reviewed in a running system: real identity providers, real mail, real storage or payment providers.
- The lead's browser checks of the same paths are listed in [STATUS.md](../application-context/STATUS.md#verification-for-increment-10).
