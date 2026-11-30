> **Superseded where noted by R45:** see `R45-CAMPAIGN-AND-API-VERIFICATION.md` for the current campaign estimate and exact API-status persistence behavior.

# R44 — confirmed delivery only (user-selected)

The user explicitly chose **confirmed delivery only**, not `sent - bounced` estimates. This release does not label the user's 322 accepted sends or 312 non-bounced sends as delivered without receipts.

## What changes

### SMTP requests success receipts

Outgoing SMTP messages now request RFC 3461 DSNs:

- `NOTIFY=SUCCESS,FAILURE,DELAY`
- `RET=HDRS`
- `ENVID` set to the internal message id

Nodemailer sends these SMTP extension arguments only if the relay advertises DSN support. A relay without DSN support still accepts the normal send; the app does not resend automatically or invent a receipt.

SMTP acceptance remains **Sent**, not Delivered. A requested success receipt is optional: the relay/receiving system can be unable or unwilling to provide final delivery feedback. A success DSN confirms the delivery status reported by that system, not inbox placement or a human read.

### Positive receipts are read and attributed

The IMAP/POP3 receipt parser now recognizes recipient-specific `Action: delivered` together with a 2.x.x DSN status. It does not treat relayed/expanded notices, an SMTP 250 response, opens, clicks or read receipts as final-delivery confirmation.

A success report must reference a known original message via Original-Envelope-Id, Original-Message-ID, Message-ID or X-Campaign-Message and match that message's recipient/account. A known recipient email alone is insufficient to create a positive confirmation.

Matched positive DSNs enter the existing event worker, update the recipient to delivered and write a real delivered event. Duplicate success reports/provider callbacks are deduplicated per campaign recipient. Existing older-format delivered events are respected during upgrades. A late success report never revives a bounced recipient. Temporary/permanent failure handling from R43 is retained.

IMAP scan cursors now carry `receiptVersion:2`. On the first post-upgrade scan, old-version cursors are rescanned within the existing bounded lookback (default 30 days, `BOUNCE_LOOKBACK_DAYS`). Existing bounce events remain deduplicated. Large mailboxes resume the backfill in later scan cycles.

### Test sends do not inflate campaign delivery

Each campaign test-send now receives a unique message id, instead of reusing the normal campaign-recipient message id. This prevents test messages from overwriting the stored attribution of a real send. Provider confirmations of known test messages are recorded separately as test_delivered, not as production campaign deliveries.

### Honest UI and API

- Campaign Delivered card: a real receipt count when positive delivery events exist; otherwise **Not confirmed** if sends exist.
- Campaign delivery-rate signal: **Not confirmed** instead of a misleading 0% when no positive receipts exist.
- Per-account Delivered values and the main dashboard use the same unknown-vs-confirmed distinction.
- Campaign sync button is labeled **Sync delivery reports**; its worker reads delivery and failure DSNs.
- Delivery tracking status explains that receipts require system support and opens/clicks do not substitute for them.
- Actual campaign delivered counts come from delivered receipt events, not cached campaign stats, test-send counters or sent-minus-bounced arithmetic.
- `percentages.delivery` is null when sends exist but no positive receipt has arrived; otherwise it is the confirmed-receipt ratio. `deliveryStatus` is no_sends, unconfirmed, partial or confirmed. `deliveryEstimated` remains false.
- The Analytics "Delivery over time" chart now uses the real receipt-event timeline; the previous hard-coded sample bars have been removed.

## Deployment and expected outcome for the reported campaign

1. Deploy the updated backend and frontend, preserving your existing configured `.env` and database.
2. Restart API, workers and scheduler. Rebuild the frontend using your own API/site origins.
3. Keep IMAP tracking configured for the mailbox that actually receives the SMTP return-path DSNs.
4. Click **Sync delivery reports** on the campaign and allow the event worker to process the queued reports. The initial backfill may need several scan cycles.
5. Future sends request success DSNs where supported. Previously sent messages cannot retroactively request a receipt that was never generated. Existing positive receipts still in the lookback window can be backfilled.

For the reported 322 sent / 10 bounced campaign, there is no legitimate way to promise 312 confirmed deliveries from those numbers alone. If no real positive receipts are available, the correct display is **Not confirmed**, not a fabricated delivered count.

If the sending/receiving system never returns success DSNs, confirmed Delivered will remain unavailable for SMTP. To obtain more complete confirmed telemetry, use a sending provider with authenticated delivery-event callbacks. Such events still report provider delivery status, not inbox placement.

No destructive DB migration, new dependency, new required environment variable or automatic resend is introduced. R43 API-only verification, billing/refunds, provider privacy and bounce protections are unchanged. The ZIP's `.env` contains placeholders only; merge settings rather than overwriting real production credentials.

## Validation

- Backend: 138 tests, 137 passed, 0 failed, 1 existing skipped test.
- `bash tests/e2e.sh`: ALL E2E CHECKS PASSED.
- Frontend production build: passed with example build origins.
- New tests cover strict positive DSN parsing, MIME/envelope-id attribution, one-time IMAP receipt backfill, duplicate receipts, unknown references, late success after a bounce, test-message isolation, real-event-only metrics, and actual local SMTP wire negotiation with and without DSN support.

The SMTP wire test uses a local simulated relay. No live Hostinger/IMAP account was accessed and no claim is made that this user's historical delivery counts have been synced in production.

## Files changed from R43

- `packages/providers/smtp.js`
- `packages/email-engine/render.js`
- `apps/api/src/workers/trackingPoller.js`
- `apps/api/src/workers/webhookProcessor.js`
- `apps/api/src/routes/campaigns.js`
- `apps/api/src/routes/analytics.js`
- `tests/delivery-confirmation.test.js` (new)
- `tests/human-pacer.test.js`
- `tests/verification-api-only.test.js`
- Frontend campaign-detail, main dashboard and analytics pages
- `docs/R44-CONFIRMED-DELIVERY.md` (this guide)

Gate logs are included under `validation/` in the ZIP.
