# R53 — Real campaign activity, live detail progress and search discovery

## Scope and release boundary

This release starts from the delivered R52 code. The interrupted IMAP/bounce changes from the earlier paused request are **not included**. `trackingPoller.js`, the existing bounce regression test, sending workers, email-engine sources, verification and queue sources remain byte-identical to R52. The new live metrics services are read-only and do not trigger sending, verification, mailbox scans, queue retries or quota reservations.

## Dashboard corrections

### Campaign activity

The old “sending now” calculation only counted `running` and `launching`. The campaign launch service commonly stores an active campaign as `queued`, so a genuine active campaign could appear as zero sending.

The dashboard now uses server-derived totals and labels the hint **“N active · queued or sending”**. Active = queued + running + launching. Paused, draft, completed and future-scheduled campaigns are not counted as currently active. This is deliberately not a claim that every queued campaign is transmitting at that exact instant: pacing, windows, caps and provider waits can still apply.

`GET /api/v1/analytics/live` returns total campaigns, active/status counts, actual stream distribution and a snapshot timestamp. While visible/online, the dashboard reads this lightweight snapshot every **15 seconds**. A per-tenant 10-second short cache/single-flight shares work between viewers. The existing seven heavy dashboard reads stay on mount/manual/10-minute refresh with maximum-three read concurrency. Returning to the page or coming back online wakes the lightweight refresh without reloading the whole dashboard.

### Campaign type distribution

Removed the fabricated Marketing 40% / Outreach 45% / Transactional 15% split. Each accepted send event is now attributed to its actual campaign stream. Legacy accepted-send counters are used only where corresponding send events are missing, using the same preference as the existing analytics summary. Sends with no identifiable campaign stream appear as **Unattributed**, not an invented category.

Test events, queued recipients, verification checks and quota reservations do not increase this chart. Legend values show actual counts. Empty distributions display **0**, fixing the shared Donut component's former denominator fallback that could render 1 for an empty chart. Failed refreshes retain last known data and show a truthful stale/unavailable state instead of silently claiming a live zero.

The rest of the dashboard's heavier historical charts and KPIs retain their slow-refresh policy; only the requested campaign activity/distribution panel uses the new live snapshot.

## Campaign detail live progress

- New tenant-scoped authenticated `GET /api/v1/campaigns/:id/live` returns current campaign state, summary counts, intake/daily progress and computed percentages.
- Every **5 seconds** for queued/running/launching campaigns while the detail page is visible and online; every **15 seconds** for paused/completed/scheduled/other states to pick up later delivery events; drafts every **60 seconds**.
- Grouped counts in MongoDB, no event-history download, per-day loop, mailbox fan-out or IMAP connection. Short per-campaign 3-second cache and bounded cache maps reduce duplicate viewer work. New compound indexes cover recurring event/campaign/batch filters.
- Full historical timeline, problem/history panels and per-account breakdown retain the existing quiet 2-minute active / 5-minute idle refresh; they are not repeatedly fetched at the live cadence. Manual refresh is retained.
- Timers arm only after requests finish. No overlapping live requests. Hidden/offline ticks skip network; focus/online/visibility listeners wake visible pages with a short throttle. Errors retain last values and back off to a maximum two minutes for the lightweight feed. Cleanup removes listeners/timers and ignores late results.
- A small Live progress / Updated time status distinguishes fresh data from failed-update retry state.
- Newer live data is not overwritten by an older full-history response. Route guards ignore old-campaign results. Saving pace/senders records a write boundary so older live/full snapshots cannot undo the saved UI state. Existing unsaved pace protection is retained, and unsaved sender checkbox choices are now also protected from background refresh.
- Live progress excludes recipients still sending, queued or paused from completed-work counts. The denominator includes the planned intake audience, preventing a partially copied audience from temporarily appearing 100% complete.
- Sent remains actual accepted sends; Delivered stays **Estimated = max(0, Sent − Bounced)**, and confirmed receipts remain separate. Live reading does not accelerate the existing mailbox report-discovery cycle. A notice that has not yet arrived/been processed cannot be shown as a recorded bounce.

## SEO / GEO / AEO deliverables

See `R53-KEYWORD-RESEARCH-AND-SEARCH-PLAN.md` and `R53-KEYWORD-MAP.csv`.

- 34 qualitative keyword opportunities mapped to existing pages and guides; no invented volume, CPC, ranking or difficulty figures.
- Unique metadata/canonicals/social cards across the 22 audited public targets.
- Organization, WebSite, SoftwareApplication, guide Article and BreadcrumbList JSON-LD, without fake ratings/prices/testimonials.
- New server-rendered guide hub plus three statically generated answer-first guides: SMTP campaigns, verification vs bounce tracking, and campaign metrics.
- Internal links, sitemap updates, public crawler access with private/auth noindex retained, optional ownership-verification env values and optional llms.txt reference summary.
- Existing misleading OAuth connection phrasing on the targeted outreach landing/shared workflow and unsupported template-editor guarantees were tightened rather than amplified for search.
- No guarantee of rankings, rich results, indexing or AI answers/citations. No live Search Console/Bing account access or submission was performed.

## Deployment

1. Preserve production `.env`; never overwrite with packaged placeholders.
2. Install locked backend dependencies if needed, restart/redeploy API. Both frontend and API changes are required; the old API has no `/live` routes.
3. Rebuild/deploy frontend with the actual `API_ORIGIN` and public `NEXT_PUBLIC_SITE_URL`. Set optional `GOOGLE_SITE_VERIFICATION` and `BING_SITE_VERIFICATION` only to tokens from your own verified properties. Rebuild after build-time environment changes.
4. Verify public canonicals/sitemap on the actual intended marketing domain; the sandbox build used `https://app.emavanta.com` as the configured example deployment origin, not evidence of ownership/deployment.
5. Submit `/sitemap.xml` in the owner's search-console accounts after deployment. Check edge/WAF access for intended search crawlers and inspect representative pages.
6. Keep the existing worker service running for actual sending and mailbox event processing. The live display is not a replacement for those services.

## Validation

- Backend suite: **175 total, 174 pass, 0 fail, 1 pre-existing skip**.
- Frontend suite: **49 pass**.
- Shell API E2E: **ALL CHECKS PASSED**.
- Pinned Next **15.5.29 production build passed**, with test harness routes removed.
- Live metric tests: real stream counts, queued active state, zero state, deleted/unattributed historical sends, test/verification exclusion, cache expiry, tenant/auth boundaries, intake denominator, confirmed/estimated delivery separation.
- Polling tests: active/idle cadence, single flight, hidden/offline skips, wake throttling, listener cleanup, failure backoff and merge preservation.
- Actual headless Chromium + local Next rewrite + isolated real API routes: 4 total/2 active, exact 7 Outreach + 2 Marketing distribution, campaign 7 → 8 accepted sends without reload, hidden-tab silence/return refresh, dashboard change refresh, heavy overview read only once, guide metadata/schema/visible answer and 390px layout, no uncaught browser errors.
- Production rendered HTML audit: all 22 public target pages have their own canonical/title/description/OG URL, large Twitter card, one H1 and parseable identity JSON-LD; guide articles have Article data; dashboard/sign-in/sign-up noindex remains. Sitemap coverage/duplicates/private URL checks passed. llms summary uses configured public URLs; generated social PNG is 1200 × 630.
- Release validation logs are included under `validation/r53-*`.
- Node sandbox was **20.20.2**, not a supported-Node-22 certification. Mongo production aggregations/index use were source-reviewed, not a live multi-instance/million-row load test. Browser API tests used isolated memory data and test authentication, never real mailboxes or live sends.
