> **Superseded where noted by R45:** see `R45-CAMPAIGN-AND-API-VERIFICATION.md` for the current campaign estimate and exact API-status persistence behavior.

# R43 — API-only verification, private provider metadata, and SMTP bounce fixes

This document is the current contract and supersedes the R41/R42 verification behavior descriptions where they differ.

## 1. Customer-facing privacy

- Removed the provider name, engine/quality row, upstream balance, upstream spend, masked token and engine badges from the verification and contact screens.
- Removed the Admin engine tab and its browser fetch entirely. Server environment configuration remains supported.
- Customer contact list/detail responses and verification result/check responses do not expose `engine`, `qualityScore`, `mailBalance`, `keyMasked`, or provider spend. Historical `mailveri_verified` reason codes are presented as `verified`.
- Owner-only engine configuration endpoints now return only generic configuration/availability metadata, not upstream balances, spend, key hints or endpoint domains.
- Internal encrypted credentials and provider audit data remain in the backend; they are not deleted from historical records. The customer still sees their own Emavanta verification-credit balance in Billing/Verification.

## 2. Verification is API-only

All production verification entry points now use the provider-only worker:

- `POST /api/v1/contacts/check` (single/deep check)
- `POST /api/v1/contacts/verify` (queued contact/list checks)
- `POST /api/v1/verification/check` (sync or queued API check)
- Queued single/batch verification jobs
- The owner-only test endpoint also uses the paid worker rather than a free bypass

The worker sends an upstream request for every non-empty normalized address that has a credit available. It does not run local syntax/disposable/role/typo/DNS/MX/SMTP/RDAP checks, does not serve the KB instead of checking, and does not locally override the provider's verdict. Normal input-size/type validation is still performed at the HTTP boundary.

Every explicit verification/recheck consumes 1 Emavanta credit for a definitive result, including already-fresh contacts and addresses on the suppression ledger. `force` is accepted for backward compatibility but is no longer needed to trigger an actual recheck. Input deduplication within one request still means one real check per unique address, not a charge for repeated copies of the same string.

**Existing locked refund policy remains:** UNKNOWN/ERROR checks are refunded. API failure, missing/disabled API configuration and provider UNKNOWN never fall back to local validation or become a fabricated VALID verdict. They are saved as ERROR/UNKNOWN and held by the existing campaign policy. Out-of-credits work remains PENDING/quota_exceeded.

The old local classifier modules are retained as isolated legacy library/tests; production verification routes/workers no longer invoke them. Ordinary DNS features such as sender-domain setup diagnostics are unrelated to recipient verification and remain intact.

### Suppression safety

An explicitly requested verification no longer obtains a free result from bounce history. However, a new provider VALID verdict does not erase an existing contact `bounced`/`unsubscribed` status or suppression entry. Campaign sending still respects these protections. API-only recipient verification must not be confused with ignoring actual delivery feedback or opt-outs.

### Stored results

The worker continues updating matching tenant `contacts.verification` and the global `email_verifications` KB. Standalone checks do not create contacts. GET result lookup is a read-only lookup, not a fresh check or a charge. Public check results contain email/status/reason/confidence/charged/cached/contactMarked, without provider details. `skippedFresh` is retained as 0 for older callers.

## 3. SMTP/Hostinger/cPanel bounce detection

The reported mailbox type was SMTP. SMTP accepting a send does not prove final delivery; permanent rejections often arrive later as DSN messages in the return-path mailbox.

Fixes:

1. Correct ImapFlow UID sequence selectors: string UID ranges with `{uid:true}` instead of unsupported `{uid:[...]}` range objects.
2. Removed the first-12 bounce-notices limitation that could keep replaying the same old notices and starve later ones.
3. Durable per-folder UID cursors and UIDVALIDITY tracking; a mailbox UID rebuild resets scanning safely. Each scan processes up to 200 messages per folder and resumes the backlog on subsequent scans, rather than discarding older messages.
4. Scans INBOX plus discovered Junk/Spam folders. First scan defaults to the previous 30 days (`BOUNCE_LOOKBACK_DAYS`, 1–365), instead of starting only at the last poll timestamp or a two-day floor.
5. Uses `mailparser` to decode MIME/base64/quoted-printable text and delivery-status parts.
6. Parses Final-/Original-Recipient, Exim/cPanel X-Failed-Recipients and common indented permanent-failure explanations. The outer report `To:` is never treated as the bounced recipient.
7. Handles DSN recipients individually: delayed/4.x/mailbox-full notices become deferred and do not suppress contacts; successful DSNs are ignored.
8. Correlates original message ids and X-Campaign-Message headers to the correct campaign; falls back to the same sending account's recipient/message records, not an unrelated sender's most recent same-email campaign.
9. Recipient status, contact INVALID/bounced marking, suppressions and campaign bounce counters are applied through the shared event processor. No premature bounced flip on a delayed notice.
10. Stable per-recipient DSN event ids and atomic event insertion protect against repeated scans, UID changes, and concurrent duplicate event processing inflating counters.
11. Bounce polling continues for configured tracking channels even if outbound sending is temporarily on cooldown. Poll failures are visible in mailbox/campaign tracking instead of looking like a healthy zero-bounce result.
12. Fixed POP3 UIDL message-number/unique-id ordering, RETR/QUIT handling and marking only retrieved messages as seen; removed the legacy Hostinger channel's first-12 processing cap as well.

### Manual sync

- Campaign detail: **Sync bounces** button plus per-mailbox scan/error status.
- Connected accounts: **Sync bounces** button for supported polling channels.
- API: `POST /api/v1/campaigns/:id/tracking/sync` and `POST /api/v1/accounts/:id/tracking/sync`, authenticated and permission/tenant scoped.
- Sync scans mailbox reports and queues them for the event worker. Counts update after the worker processes them; the sync response's report count is not the campaign's final hard-bounce count (temporary failures can also be queued).
- Automatic polling remains at most once per five minutes per mailbox. API/workers and scheduler must be running.

Updating saved tracking settings resets the inbound scan cursor. Stable event ids prevent normal rescans from duplicating bounce counts. This can be used to rescan a wider initial lookback after increasing the environment setting.

## 4. Honest delivery statistics

Removed fabricated `delivered = sent - bounced` estimates from campaign detail, account breakdowns, overview and timeline analytics. Delivered now means explicit delivery receipts only. SMTP campaigns commonly show 0 confirmed receipts and an unconfirmed-delivery notice; this is not a claim that all messages failed.

Sent continues to mean accepted by the sending server. When confirmed receipts are absent, open/click percentages use sent as their denominator and the UI labels them accordingly. Open/click tracking remains directional and may include automated scanners.

The remaining queued recipient is not automatically marked sent/delivered: it retains its actual queue status.

## 5. Deployment / recovering historical reports

1. Back up your current database and deployment configuration.
2. Deploy both backend and frontend; run `npm ci` (new backend dependency: `mailparser`). Use Node >=22 as specified by package manifests.
3. Merge existing backend `.env` settings; do not overwrite MongoDB/JWT/encryption/SMTP credentials with the ZIP's placeholder file.
4. Keep `MAILVERI_API_KEY="Bearer YOUR_REAL_KEY"` and `MAILVERI_MODE=mailveri` on API and workers. The provider name remains in server-only configuration names for compatibility, not in customer UI. Legacy `MAILVERI_MODE=local` disables verification; it no longer selects a local engine.
5. Restart API, workers and scheduler. Rebuild/redeploy frontend with your own API/site origins.
6. In Accounts, verify IMAP tracking points to the mailbox that actually receives delivery failures (the SMTP envelope return-path mailbox). Use the correct IMAP host, port/TLS and mailbox credentials; outbound SMTP credentials alone do not necessarily configure inbound access.
7. Click Sync bounces and allow queued events to process. A large mailbox backlog may take several scan cycles. Review the last-scanned/error display.
8. For older historical notices, increase `BOUNCE_LOOKBACK_DAYS` before the first scan, or re-save tracking settings to reset the scan cursor and rescan. Keep this bounded to avoid replaying unrelated old traffic.

There is no destructive database migration. Tracking state/cursors and optional event timestamps are additive fields. No historical report/counter data is invented or silently rewritten.

### Limits / validation honesty

No real SMTP/IMAP login or live paid provider call was performed here; credentials and an actual failed-message sample were not provided. Automated tests use controlled provider/IMAP fixtures and the in-memory store. These fixes do not prove that the user's 322 historical sends have now been synced in production.

If the sending provider does not generate a DSN, sends it to a different mailbox, deletes it before polling, or returns an unrecognized format with no attributable recipient, the app cannot invent the missing feedback. Matching ambiguous same-account/same-address history is best effort when original-message ids are absent. For an unmatched notice, provide a redacted `.eml` sample (preserve DSN structure and header names, remove secrets/personal data) so its format can be covered by a regression test.

## 6. Validation

- Backend: 130 tests total, 129 passed, 0 failed, 1 existing skipped test.
- `bash tests/e2e.sh`: ALL E2E CHECKS PASSED.
- Frontend `npx next build`: passed with example build origins; not deployed.
- New coverage: API-only behavior even for malformed/disposable/role inputs, no local fallback, credit deductions/refunds and rechecks, customer-response metadata privacy, no invented delivery counts, MIME/Exim/mixed-status DSNs, >12 notices, Junk scanning, >200-message backlog resume, UID cursor resets, original-message campaign attribution, deferred-vs-hard handling, retry dedupe and error visibility.

Validation logs are included in the ZIP under `validation/`.
