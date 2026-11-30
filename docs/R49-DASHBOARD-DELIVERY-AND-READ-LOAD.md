# R49 — Dashboard delivery estimate and lower read load

## Delivered matches campaigns

Dashboard and analytics now display **Delivered = max(0, Sent − Bounced)** with an **Estimated** label. The old “Awaiting delivery receipts / Not confirmed / Confirmed receipts only” dashboard text has been removed.

The overview/tracking APIs expose `deliveryEstimated: true`, `deliveryStatus: estimated`, and separate `confirmedDelivered` values. Test receipts never count as confirmed delivery. Saved legacy `stats.delivered` values are not trusted as receipts. Real observed send/bounce counts take precedence; cached campaign counters provide a legacy fallback where there are no corresponding event counts. This follows the campaign reporting preference for observed events without inventing receipts.

Analytics timeline delivery uses the same estimated per-day formula, retaining each day's `confirmedDelivered` separately. Daily buckets reflect event arrival/recording days, not a reconstructed cohort of the original send dates. A late bounce can occur on a different day from its send. Charts are estimates and not proof of inbox placement.

## Why requests were repeating

The dashboard previously launched seven API requests every **20 seconds**, even while earlier requests could still be running. Individual GETs could then make up to three transport attempts after timeout/5xx failures. A slow server could therefore see overlapping batches plus retries.

The browser's canceled requests near 18 seconds are compatible with the existing client timeout. They do not alone diagnose production database/server capacity, but the repeated client-side load was independently present in the source.

## New dashboard read behavior

- Fetch on opening/reloading the dashboard and on explicit **Refresh dashboard**.
- Automatically refresh every **10 minutes after completion**, not every 20 seconds.
- Hidden/offline tabs skip scheduled refreshes. Returning to a tab does not immediately launch the seven-read batch.
- Same-session in-flight reads are deduplicated, and dashboard reads have a global maximum concurrency of **3**. There is no completed-response cache hiding new results.
- Manual/automatic refresh share one in-flight batch. Recursive timeouts prevent overlapping automatic batches.
- Dashboard-only display reads use **one transport attempt**: no immediate timeout/5xx retry sequence and no per-failure health-probe fanout. Other API callers retain default behavior.
- A wholly failed refresh backs off to 20, then 30 minutes. Partial failures retain the previous section data and show an error notice; successful sections are applied independently.
- First useful primary data can render before all secondary reads finish. Unknown primary values show placeholders while loading.
- Last-updated time, cadence and a refresh button are visible.
- Unmounted controllers ignore late results, stop future timers and avoid starting a task canceled before its initial microtask.

The seven data categories are still available: overview, chart tracking, campaigns, sequences, billing alerts, activity and verification statistics. Chart requests now use `days=14&includeEvents=0&includeCampaigns=0` instead of downloading 60 unused event records plus duplicate campaign metadata.

## Backend read optimization

- Production MongoDB computes event counts and timeline groups in aggregation pipelines, rather than fetching every event document into the API process and repeatedly filtering the full array for each campaign.
- Overview uses count queries for sequence totals/active totals and a small campaign projection.
- Account analytics groups message counts in Mongo rather than returning every full message document to the API process.
- Chart history defaults to 90 days and is bounded to 1–365 days. **All-time totals remain all-time**. Campaign filters now scope summary/timeline totals as well as the optional event list.
- Tracking supports skipping unused event/campaign response sections. Event list limits are clamped to 1–500.
- A tenant/time index on delivery events supports chronological reads. Normal Mongo index creation applies on first access; allow this index to finish building after deployment.
- The contacts verification-statistics endpoint no longer counts the entire global verification knowledge base for an unused `kbSize` field. Tenant verdict counts and credit balances retain their existing behavior. No frontend code used that field.

Memory mode retains equivalent local grouping for tests/demo. It is not the production scaling path.

## Other unnecessary display traffic

- Platform admin periodic display refresh: 10 minutes, with hidden/offline skips, rather than 30 seconds.
- Operations page: automatic refresh is **off by default**; opting in uses 10 minutes instead of 8 seconds.
- Automation enrollment display: 10-minute refresh instead of 15 seconds. Automation execution is not changed.
- Connection diagnostics no longer poll every 4 seconds or automatically reload the page after recovery. They use quiet 10-minute checks plus explicit Retry.
- Global search is debounced 350 ms, and stale responses are ignored. Navigation alone no longer reissues the same typed search.
- Convenience `/auth/me` focus revalidation is throttled to 10 minutes. Initial validation, explicit session-invalid events and token/storage changes still validate immediately. Each backend API request remains authenticated; security enforcement has not moved to a UI timer.

## Safety boundaries

**Unchanged from R48:** every backend worker file, sending execution/pacing/caps, suppression handling, bounce processing, mailbox scanning cadence, verification provider calls/results, paid-credit charging/refunds, verification queues and import behavior.

The verification workspace deliberately retains its active-PENDING result refresh. It is not the dashboard's former always-on seven-API loop. Dashboard verification statistics refresh less often without delaying actual verification jobs. R48 campaign detail refresh remains 2 minutes active / 5 minutes inactive, separate from this overview page.

GET retry controls are opt-in for read-only display calls. Auth and existing verification callers keep their default GET retry behavior. POST/write operations still are not automatically retried. No financial or sending mutation goes through the dashboard read coordinator. Queued reads for an old token identity are rejected rather than started under a new session.

## Validation

- Backend `npm test`: **159 total, 158 passed, 0 failed, 1 skipped**.
- Frontend `node --test tests/*.test.mjs`: **17 passed**.
- `bash tests/e2e.sh`: **ALL E2E CHECKS PASSED**.
- Frontend production `next build`: **passed** with the example production origin variables.
- Regression tests cover 322 − 10 = 312, explicit confirmed-receipt separation, zero clamp, test-event exclusion, tenant/campaign isolation, observed-vs-cached counts, bounded timeline/all-time totals and report reads leaving credits/verdicts/sending state unchanged.
- Fake-clock/client tests cover 10-minute refresh, hidden/offline skips, failure backoff, no overlap, manual coalescing, cleanup, three-read concurrency, in-flight dedupe, old-session queues, no dashboard retry/health fanout, retained auth retries and non-retried verification writes.

Validation used local memory/mock/stub paths; no production Mongo load test or customer deployment was performed. The Mongo aggregation path is not a live production benchmark. Lower request frequency and bounded reads remove concrete overhead, but no universal latency or uptime guarantee is made: infrastructure capacity, database indexes, network latency and external API/SMTP services still matter. Use the manifest-supported Node >=22 runtime in production (sandbox validation used Node 20.20.2).

## Deployment

Deploy/rebuild the frontend and restart the backend API; the full source ZIP also retains the unchanged workers. Preserve the real production `.env`. Packaged backend `.env` contains only the requested `Bearer YOUR_API_KEY` placeholder setup, not actual credentials. Do not move that key to the frontend.

The ZIP excludes dependencies, generated builds, git data, backup/seed files and private environment files, and includes validation logs. Earlier release notes describe historical behavior; this document supersedes confirmed-only analytics display and high-frequency overview polling statements.
