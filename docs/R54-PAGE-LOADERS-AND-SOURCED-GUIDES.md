# R54 — page-specific loading and sourced discovery

Reviewed: 26 November 2026. Source baseline: full R53.

## Loading coverage

All 59 existing `page.jsx` routes now have adjacent `loading.jsx` boundaries. See `R54-LOADING-ROUTE-COVERAGE.csv` for the exact inventory. Related pages reuse a layout only when they share the same design family: feature detail pages, policies, and closely related account-recovery forms. There are 45 semantic loading compositions, not a single dashboard skeleton renamed per route.

`components/PageSkeleton.jsx` composes layout-aware placeholders:
- Dashboard KPI, chart, distribution and activity areas.
- Actual table/list families for campaigns, contacts, security, consent, segments and team.
- Account connection forms, settings sections, CSV import workspace and CRM columns.
- Billing plan/usage/pricing columns versus subscription summary and history.
- Analytics charts/table versus verification credits/filters/result table.
- Campaign wizard, campaign detail, draft edit, template mode chooser, template canvas/editor and workflow canvas/properties.
- Forms library/builder, template preview library, automation steps, administration and operations.
- Public homepage, feature hub/details, pricing, guide hub/article, company pages, policies, authentication and hosted forms.

Specific client initial-data fallbacks use these same compositions. Section-level template previews, saved forms, form starters, workflow rows and campaign rows have matching dedicated placeholders in `SectionSkeletons.jsx`; already visible headings and filters are not duplicated. Contacts retain their real seven-column table skeleton and now expose table loading state with `aria-busy`.

### Session boundary
`SessionGate` is unchanged. Protected children and their effects remain withheld until `/auth/me` succeeds. `SessionLoading` now uses the requested route to render **placeholders only**, with a neutral desktop sidebar and a session-check explanation; it does not mount the actual dashboard, expose account data or start extra reads. Background validation still preserves mounted editors and transient connectivity failures do not sign the user out.

### Performance and accessibility
- No loading timers, minimum display duration, new API calls, polling or artificial public-page client fetching.
- Existing successful data stays mounted during quiet/live refresh. The R53 polling/services and quiet-refresh implementations are unchanged.
- Loading status labels and hidden decorative shapes; no fake interactive controls in skeletons.
- Responsive minmax grids, bounded lines, stacked editor columns and mobile sidebar collapse.
- Shimmer follows `prefers-reduced-motion`; public server-rendered pages may finish before their fallback becomes visible. That is expected, not a reason to add a delay.

## SEO / answer and generative discovery

Added `/guides/smtp-authentication-and-unsubscribe-checklist`: a substantive sender-authentication guide explaining SPF/DKIM/DMARC, provider responsibility, Gmail sender guidance, one-click headers versus a visible body link, test workflows and the limits of delivery feedback. This is editorial advice, not a new DNS-management feature or a claim of Gmail certification.

All guides now show an editorial-scope note, official source references, consistent reviewed dates and a correction/contact route. The existing SMTP guide links to the new checklist. Guide Article entities include the same visible source URLs as `citation`, a useful short-answer abstract, a stable article ID and a relationship to the guide collection. The hub has a CollectionPage/ItemList generated from the same guide data as the visible cards. The sitemap and optional `llms.txt` automatically include all four guides.

References:
- Google Email sender guidelines: https://support.google.com/a/answer/81126?hl=en
- RFC 3464 DSN format: https://www.rfc-editor.org/rfc/rfc3464

The six-row keyword extension is qualitative content planning, not measured search volume or difficulty. Original R53 keyword research remains included. No FAQ-rich-result promises, fake reviews, unearned certifications, invented prices or inbox-placement guarantees were added. `llms.txt` remains a navigation aid, not a crawler permission file or ranking mechanism.

## Preserved scope

No backend application source changed. Sending, verification, queueing, mailbox polling, bounce parsing/suppression, hosted template image handling and usage accounting remain R53 behavior. Delivered is still explicitly an estimate; confirmed receipts are separate. No new retired add-ons or automatic paid verification were introduced.

## Validation

- Frontend regression suite: 56 tests passed (includes 7 R54 skeleton/source tests).
- Backend regression suite: 174 passed, 1 skipped, 175 total.
- Existing sending/scheduling shell E2E: passed using its isolated fixtures.
- Next 15.5.29 production build: passed.
- Chromium: all 45 semantic layouts at 1440px, 390px and 320px with no document overflow; reduced-motion check passed. Actual pending-resource routes exercise matching session/runtime loaders while withholding protected requests until validation, plus successful analytics response and new guide rendering.
- Public rendered-page audit: canonical/title/description/social metadata, single H1, parseable JSON-LD, guides/source citations, sitemap and private-route noindex checked.
- Archive comparison: backend runtime and protected sending/verification files checked against R53; ZIP integrity checked.

Reports are in the ZIP's `validation/r54-*` entries. Tests ran on the available Node 20.20.2 runtime; package engines still require Node >=22 for deployment. A production Node 22 deployment/mailbox/provider integration test has not been performed here.

## Deployment / indexing handoff

Deploy both supplied source folders using the existing documented environment configuration. Rebuild the frontend with the real public site and API origins; do not ship `.next`, `node_modules` or test fixtures. Preserve production secrets and database data. This archive retains only the baseline package's environment placeholders, not sandbox credentials.

After deploying, check the public canonical origin, robots/sitemap, social image and guide URLs; ensure WAF rules permit intended search crawlers. Use your verified Search Console/Bing properties to request discovery and monitor actual impressions/citations. No production deployment, indexing submission, ranking uplift or AI-answer inclusion is claimed by this release.
