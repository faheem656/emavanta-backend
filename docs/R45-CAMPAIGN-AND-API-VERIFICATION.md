# R45 — campaign cleanup, estimated Delivered, and unmodified API verification statuses

This is the current contract. The latest user instruction explicitly replaces R44's confirmed-only campaign Delivered display with **Sent minus Bounced**.

## Campaign page

- Removed the entire **Full event stream / leads / click a lead to expand** section, expand/collapse controls, paging handler and per-lead UI state.
- The page requests `includeEvents=0` on the tracking endpoint. Audit/event records remain stored; only this UI section is removed. Other API callers can still request the event stream normally.
- Campaign Delivered is `max(0, Sent - Bounced)`, with an **estimated** label and explanatory note. For 322 sent / 10 bounced, the card is 312 and approximately 96.9%.
- Campaign delivery percentage and per-account Delivered use the same estimate. Late bounces reduce the estimate. Counts are clamped at zero rather than becoming negative.
- Actual positive receipt counts remain available separately as `confirmedDelivered`; they do not replace the requested formula. Receipt collection/SMTP DSN support from R44 remains operational.
- This change is scoped to campaign-page reporting. General analytics/dashboard receipt metrics remain confirmed-only rather than silently changing their metric definition.

The estimate is not proof of inbox placement, reading, or final delivery. Delivery failures may arrive later, and some systems never return failure reports.

## Verification: API result, not an Emavanta verdict

Production single/deep checks, selected-contact/list checks and batch jobs use the external API. No local syntax/disposable/role/typo/DNS/MX/SMTP/RDAP deliverability checks, cached-verdict shortcut or freshness skip is used in the production verification path.

### Exact returned statuses

The API-only adapter now saves the upstream status directly rather than translating:

| API status | Stored/displayed status |
|---|---|
| VALID | VALID |
| INVALID | INVALID |
| DISPOSABLE | DISPOSABLE (not locally changed to INVALID) |
| ROLE_ACCOUNT | ROLE_ACCOUNT (not locally changed to RISKY) |
| FULL_INBOX | FULL_INBOX (not locally changed to RISKY) |
| CATCH_ALL | CATCH_ALL |
| RISKY | RISKY |
| UNKNOWN | UNKNOWN |
| ERROR | ERROR |

Provider status identifiers are normalized to uppercase and constrained to safe short identifier characters. New API statuses are not locally turned into VALID; an unrecognized send-policy status is held for review.

No confidence score, trap risk or local verdict is invented when the API does not supply it. The stored reason `api_result` indicates the source of the result without exposing provider branding. Provider credentials, balance, spend and quality/engine metadata remain hidden from customer responses/UI.

Operational states are still necessary: queueing/out-of-credits is PENDING, and a transport/configuration failure is ERROR with a service error reason. These are not claims that the API proved a mailbox invalid.

### Selected contacts/lists

- Selecting a list checks all contacts within the existing per-request cap (up to 5,000). The optional "Only contacts never checked before" filter now defaults **off**; it applies only if the user explicitly selects it.
- Fresh contacts and disposable/role-looking addresses still go to the API and are charged when checked.
- Unselected lists are not checked by a selected-list request.
- The legacy import worker's automatic paid verification enqueue was removed. Importing contacts alone is not permission to purchase verification. Explicit selection/check requests drive the paid queue.
- Basic API input validation, contact-import schema validation, address normalization and deduplication remain input handling, not mailbox verification.
- A checked address already in the workspace is updated in `contacts.verification`; all completed checks continue to write the KB. No unwanted contacts are created for standalone API checks.
- Read-only stored-result lookups do not perform a new verification or charge.

### Delivery history no longer overwrites API results

Two local overrides were removed:

1. Contacts/Verification UI used to display a saved API VALID as INVALID if contact delivery status was bounced/complained.
2. Bounce-processing/send-error workers used to overwrite `contacts.verification` with a locally generated INVALID verdict.

Now the verification badge/result remains exactly the saved API status. **Delivery protection is separate and is not removed:** a bounced/unsubscribed contact and the suppression ledger still block another send even if a fresh API verification says VALID. Recipient verification and actual campaign delivery status answer different questions and are shown separately.

Historical locally overwritten verification records are not reconstructed or relabeled without a real API check. Select those contacts/lists and verify them again to replace the old record with the new upstream result.

Raw API statuses are supported by contact stats, filters and send policy. DISPOSABLE is held as invalid for sending, FULL_INBOX is held for a later recheck, ROLE_ACCOUNT follows the configured risky-address send policy, and unknown new statuses are held. Applying a sending policy does not rewrite the stored API verdict.

## Credits

Every actual explicit check/recheck consumes 1 Emavanta verification credit for a definitive API result. UNKNOWN/ERROR refund behavior is retained. No free local alternative, KB shortcut, freshness shortcut or suppression-history shortcut is used for an explicit verification.

The queue charges when work runs, not when enqueued. Insufficient credit holds work PENDING; the app cannot submit unpaid checks indefinitely. Repeated copies of one address within an API request are deduplicated into one actual check. Existing request caps/concurrency controls are retained.

## Deployment

- Deploy backend and frontend, preserving existing real database/JWT/encryption/SMTP/API credentials.
- `npm ci`; restart API/workers/scheduler and rebuild/redeploy frontend with the correct origins.
- No new dependency or destructive migration is required.
- Keep the server-side API key configured as before. The ZIP's `.env` contains only the previously requested placeholder; merge settings rather than overwriting production credentials.
- Previously queued paid verification jobs can still run; this release does not cancel or retroactively refund already-enqueued work.
- No live paid API or real mailbox was accessed in this workspace. User production results must be confirmed after deployment.

## Validation

- Backend: **143 total, 142 passed, 0 failed, 1 existing skipped test**.
- `bash tests/e2e.sh`: **ALL E2E CHECKS PASSED**.
- Frontend production build: **passed** (example API/site origins used for validation).
- New regression coverage asserts exact API status persistence, selected-list forwarding including fresh/bounced/disposable-looking contacts, no local DNS/SMTP/RDAP calls, no changes to unselected lists, delivery-feedback/API-verdict separation, credits/refunds, raw-status sending gates, event-stream opt-out, and the 322 − 10 = 312 estimate with zero clamping.

Validation logs are under `validation/` in the ZIP.
