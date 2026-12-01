# R50 — Idle navigation, actual-send usage, subscription term and site cleanup

## Idle navigation

A concrete source-level issue was found in SessionGate: a transient background session recheck could set the entire authenticated workspace back to `checking`, then an offline screen, unmounting the current page and sidebar. That is now separated from initial authentication.

- A background connectivity failure for the **same previously validated token** preserves the mounted workspace rather than dismantling navigation.
- Initial authentication and a different token still require successful validation before displaying dashboard children.
- Genuine 401 responses still remove the invalid token and redirect to sign-in. Backend authorization on every request remains the security boundary.
- Concurrent checks for the same token coalesce; stale effect results are ignored.
- A dashboard loading boundary gives feedback during route transitions.
- Sidebar links continue normal Next client navigation, with automatic prefetch disabled to avoid a burst of route fetching.
- After an **explicit user sidebar click**, a route that has not progressed at all for 15 seconds can recover through one native navigation to that target. This addresses stale deployment chunks/stalled routers without requiring the user to reload manually. Ordinary successful navigation, modified/new-tab clicks, offline attempts, unmounts and idle pages do not trigger that fallback.
- The generic error page no longer performs automatic reset loops; it offers simple Try again / Reopen page controls.

The verified background-session failure path was tested through the actual React component. This is not a claim that every possible production/browser issue has been reproduced, or that an overnight live-browser test was performed. Deployment/network problems can still prevent navigation until connectivity is restored.

## Sends this cycle: actual content emails only

The old billing display used max(quota-ledger.sends, count(all message rows)). The ledger includes audience reservations, and all-time message rows are not a cycle-level count.

GET `/billing/usage` now derives `used.sends` from **accepted content-message records for the organization's monthly cycle**:
- Accepted send outcomes: sent/delivered/bounced/complained. A later bounce does not undo the fact a content send was accepted.
- Uses sentAt within the monthly cycle, with createdAt fallback for legacy accepted rows that lack sentAt.
- Excludes test_sent, queued, verification-only/verified rows, older-cycle records, future-cycle records and other tenants.
- If cycle is an explicit YYYY-MM or cycle-YYYY-MM it is honored; non-date legacy cycle labels fall back to the current UTC calendar month.
- Verification API requests do not create accepted content-message records and never increase this count. A regression executes a real verification-worker job with a stubbed upstream result and proves the displayed sends remain unchanged.
- Quota reservations, atomic allowance enforcement and worker ledgers are **not rewritten or refunded** by this display change. No historical financial/quota data is deleted.
- Added tenant/status/time indexes for cycle-message counting.

The subscription card explicitly says “Content emails sent · verification checks are separate”. This counts accepted sends, not confirmed inbox delivery.

## Billing term

Subscription responses normalize month/monthly to monthly, and year/yearly/annual/annually to annual. Subscriptions and Billing show **Monthly / Yearly**, not a dash caused by a naming mismatch. Free stays Free. Legacy paid records with no interval infer yearly for a >=300-day recorded term and otherwise retain the legacy monthly default; this is not a new charge or a term extension.

An adjacent test-mode checkout issue was fixed: an annual catalog selection now grants a year instead of comparing the wrong input alias and granting one month. Production payment settlement flows were not changed.

## Retired new-sale add-ons

Removed from public/fallback catalogues, the `/billing/plans` response and dashboard purchase cards:
- events100k
- storage100
- api
- support
- clients5
- ai50k

New `/billing/session` purchases reject those codes. The direct add-on route also no longer offers them. Definitions remain in the internal/shared historical catalogue so **existing purchased entitlements, invoices, grants and previously created orders are preserved**, rather than silently deleting customer benefits. Existing historical payment settlement is deliberately not broken.

Mailbox/contact/send/seat offers and all nine verification credit packs remain. Verification packs are shown as **one-time**, not “per month”, in PlanCards. Public pricing no longer duplicates verification packs in the recurring add-on grid.

## Customer-facing cleanup

- Removed the requested “Some sections could not refresh…” banner and the “Auto-refresh every 10 minutes…” technical explanation from the dashboard.
- Removed similar technical polling/error chatter from campaign detail. Background quiet-refresh behavior itself remains in effect.
- Kept the Delivered **Estimated** metric label; it is not relabeled as confirmed delivery.
- Simplified generic page-error copy while retaining explicit recovery controls and security/payment safeguards.

## Verification across the public website

- Home hero mentions verification; a dedicated, responsive verification highlight appears directly below it, and verification is first in the module list.
- Added `/features/verification`, with choose/check/review workflow, saved result categories, list filters, separate sending usage and credit/refund explanations.
- Added discovery links in desktop/mobile navigation, footer, feature index, related campaign/deliverability pages and sitemap. About copy also mentions list verification.
- Pricing explains one-time verification packs and links to the credit section.
- Removed obsolete claims of a local syntax/DNS/SMTP verification engine, “no resold APIs”, and automatic free error retries. Public copy does not reveal the upstream provider identity or configuration.
- Copy reflects the standing API-only contract: saved returned result, no automatic paid import checks, one credit per definitive run, Unknown/Error refund, paid rechecks, credits separate from sends, and no delivery guarantee.
- Added responsive verification cards, credit highlight and a dedicated feature layout. This is targeted UI/UX cleanup, not a claim that every screen of the application was redesigned.

## Safety / validation

Backend sending, automation, bounce, tracking and verification worker source files remain unchanged from R49. The email-engine, verification-provider and queue packages remain unchanged. Existing suppression and API-only verdict rules remain intact.

Final gates:
- `npm test`: **163 total; 162 passed; 0 failed; 1 skipped**.
- Frontend `node --test tests/*.test.mjs`: **24 passed**.
- `bash tests/e2e.sh`: **ALL E2E CHECKS PASSED**.
- Frontend production `next build`: **passed** with production-example origins, pinned Next 15.5.29.
- Rendered static HTML checks passed for Home, Pricing, Features, Verification and About: verification discovery present; retired offer headings and obsolete claims absent; credit/usage explanations rendered.

New coverage includes React-rendered idle background failure without unmount, actual 401 sign-out, simultaneous check coalescing, validation of changed tokens, safe navigation fallback, cycle usage isolation, actual verification not increasing sends, term aliases/year duration, retained purchased entitlements and rejected retired sales.

A frontend test-only dev dependency, react-test-renderer 18.3.1, is pinned to match React 18.3.1. Tests do not introduce a runtime service.

An initial build attempt discovered dependencies had not been restored in this workspace; the accidental npx fallback to a newer uninstalled Next failed before compilation. Dependencies were then restored with npm ci and final validation used `npx --no-install next build` against the pinned project version. No Next version upgrade was made.

Validation uses local memory/mock/stub paths, not a customer production deployment or live load benchmark. Use the supported Node >=22 runtime in production; sandbox gates ran on Node 20.20.2.

## Deployment / package

Rebuild/redeploy the frontend and restart the backend API. Worker sources are included in the full package but unchanged. Preserve the real production environment. The requested packaged backend `.env` contains only the verification placeholder setup with `MAILVERI_API_KEY="Bearer YOUR_API_KEY"`; supply a real backend key yourself.

Dependencies, generated build output, git/cache directories, backup files, seed data and private environments are excluded. Validation logs are included. R49's lower dashboard refresh cadence and estimated delivery behavior, R48's mailbox-full tracking, R47's timezone select and R46's pace/list-filter controls remain.
