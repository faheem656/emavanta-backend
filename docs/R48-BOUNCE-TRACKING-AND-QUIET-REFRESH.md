# R48 — Final mailbox-full failures and quiet campaign refresh

## What was found

The supplied Outlook/Hotmail wording is a final non-delivery report: “Delivery has failed to these recipients or groups … The recipient's mailbox is full …”. The message failed, but this does not prove the address is permanently invalid.

Two code paths could hide this result:
1. The fallback parser did not recognize this explicit prose recipient heading. HTML-only messages were not converted to decoded plain text.
2. Structured mailbox-full failures were classified as deferred even when Action: failed / a final 5.x status said this delivery had ended.

These are verified code-level causes, not a claim about a particular production mailbox connection or live report. Production logs/mailbox access were not available.

## New delivery behavior

- Explicit final mailbox-full NDRs are recorded as **bounced**, with bounceType **soft**, a diagnostic reason, and a bounced recipient row. They increase the campaign's Bounced total, so the requested Delivered = max(0, Sent − Bounced) estimate falls accordingly.
- These soft failures do **not** globally suppress the address, change the contact to hard-bounced, or overwrite its API verification verdict. The failed campaign-recipient row is not automatically requeued. No automatic resend is introduced.
- Action: delayed / pending 4.x notices remain **deferred**. Ordinary provider Transient/MailboxFull events without evidence of a final failure retain their existing deferred treatment.
- Hard address failures continue to bounce and suppress independently of verification results. Saving API verification results still follows R45's API-only rules.
- The decoder handles plain text, HTML-only, base64 and quoted-printable MIME. Explicit prose extraction stops before administrator diagnostics / quoted original headers and never uses the outer report To as a failed recipient.
- Account/campaign attribution, unmatched-report rejection and stable DSN deduplication remain in place. An upgrade rescan can promote a previously deferred final NDR to a soft bounce once, without counting it twice.
- Reasons and soft/hard type are stored for new failure events. Older stored events may have no diagnostic text.
- Legacy Hostinger scanning now uses decoded rich reports rather than dropping everything other than plain hard-bounce email extraction.
- Mail API final bounce lists forward final-failure metadata, Postmark includes SoftBounce entries, and SendGrid supports its array response and Unix-second event timestamps.

## Revisit old reports / operational limits

Rebuild/redeploy the frontend and restart the backend **and workers**. Mailbox tracking must be configured and verified for the sending account, with access to the mailbox where the NDR actually arrived. A dashboard cannot infer a missing report from SMTP acceptance alone.

IMAP parser/cursor version 3 triggers a bounded rescan of the existing lookback (default 30 days; BOUNCE_LOOKBACK_DAYS supports 1–365), including INBOX, discovered spam/junk and configured folders. The cap is 200 notices per folder per poll; a larger backlog needs subsequent polls. Existing deduplication prevents replayed reports from inflating totals. Unmatched recipients are ignored.

Use **Sync delivery reports** after deployment to request a scan immediately. It queues events; the shared webhook worker must run before counters update. It is not a promise that a historical report exists, remains accessible, or can be matched to an original send.

POP3 continues scanning unseen UIDs and does not automatically replay previously seen historical messages. Legacy Hostinger revisits its bounded latest-25/two-day window once on the parser version change. Provider bounce-list limits and historical matching limits remain. A report delivered to an unconfigured return-path mailbox or an unscanned folder still requires correcting that connection/folder setup.

## Campaign refresh load

Old campaign detail polling made one progress request every 5 seconds plus tracking approximately every 15 seconds (with an additional immediate tick when the backoff effect restarted).

New behavior:
- One initial tracking + progress snapshot when opening the page.
- Active (queued/running/launching/scheduled) campaign: tracking + progress every **2 minutes**.
- Inactive campaign: every **5 minutes**.
- Hidden tabs and offline browsers skip scheduled requests.
- Failures exponentially back off to **15 minutes**, with no immediate restart/retry loop from React state changes. Existing API-client bounded transport retries still apply to a failed request.
- Recursive timeouts are scheduled only after the preceding snapshot finishes; no overlapping automatic polling. Concurrent manual/automatic refreshes share the same in-flight snapshot.
- Page cleanup ignores late poll results and stops future timers.
- **Refresh stats** is available for an immediate user-requested snapshot. Campaign actions still explicitly refresh their result.
- Last-updated time, auto-refresh cadence/backoff, and a retained-data error notice are shown.

Frequent calls do not inevitably crash a server; load depends on concurrency, database size/indexes and available resources. This change removes the unnecessary high-frequency dashboard load. It does not slow the sending workers or change the existing approximately five-minute mailbox scan cadence.

## UI

The Bounced card includes a soft-bounce subset when present. A collapsed **Delivery failures & delays** section shows up to the latest 20 issue rows with recipient, result and stored reason. It is not the removed full per-lead activity/event stream; tracking requests still use includeEvents=0. The deferred total is a report/event count, not a promise of a current retry count.

R46's pacing editor, list-scoped contact filters and R47's timezone dropdown are retained.

## Validation

- Backend npm test: **155 total; 154 passed; 0 failed; 1 skipped**.
- Frontend node --test tests/*.test.mjs: **7 passed**, including fake-clock polling tests for cadence, hidden/offline skips, no overlapping requests, cleanup and failure backoff.
- bash tests/e2e.sh: **ALL E2E CHECKS PASSED**.
- Frontend production next build with example origin variables: **passed**.
- New bounce regressions include the exact supplied wording, encoded/HTML notices, per-recipient final/delayed/hard distinctions, safe heading boundaries, version-2 IMAP rescan, prior deferred outcome promotion, concurrent dedupe, unchanged API verdict, no soft suppression, campaign count/reason exposure, SendGrid/Postmark/Mailgun and legacy Hostinger mocked scans.

Tests use local memory/mock/stub infrastructure. No live customer SMTP or production mailbox was accessed; production deployment has not been performed. Use the manifest-supported Node >=22 runtime in production (sandbox validation ran on Node 20.20.2).

## Package

Full backend/frontend sources and validation logs are included. Dependencies, generated builds, git data, backup/seed files and private environment files are excluded. Preserve production .env settings; the packaged backend .env contains the requested Bearer YOUR_API_KEY placeholder configuration only. Supply the real verification API key on the backend, never the frontend.
