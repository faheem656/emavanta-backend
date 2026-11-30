# R46 — Editable sending pace and list-scoped contact filters

## Campaign detail

Open **Sending pace → Edit sending pace**. The collapsed panel contains:
- Human-paced / Blast mode.
- Campaign-wide daily limit (1–10,000), shared across sender mailboxes.
- Approximate human interval (5–3,600 seconds), with natural variation. Disabled in Blast mode.
- IANA timezone, local start/end time (24:00 is allowed for the end), and sending weekdays.
- Save, cancel changes, busy state and inline validation/API errors.

Polling continues for tracking, but does not overwrite unsaved pace edits. Legacy campaigns show their effective UTC window rather than inventing a browser-local window. Actual first/last send, average interval and throughput remain visible outside the editor.

Settings are persisted through the existing authenticated/permission-checked PATCH /api/v1/campaigns/:id/pacing endpoint. Saved policy is read on the next worker tick. Already sleeping workers keep their existing wake-up; a daily-cap sleep is bounded to 15 minutes, while an existing schedule sleep can be longer. An SMTP delivery already in flight is not cancelled. Saving never resumes a paused campaign; use Resume separately.

Daily limits retain the existing **00:00 UTC reset**, not timezone-local midnight. The selected timezone controls the sending window. Existing suppression, reply, verification, warmup and sender-availability protections remain independent of the campaign cap.

### Sending corrections
- Blast batch jobs use the campaign's current mode and policy, not stale launch payloads.
- Blast batches reload status/mode/policy before every recipient. A live switch to human retires the batch fast path and hands back to the single pacer. Existing pending pacers are not replaced by stale batch jobs.
- Changing a paused campaign to Blast does not enqueue its batches.
- Human interval jitter no longer silently clamps an hour-long interval to 15 minutes. Explicit zero jitter is respected.
- Completed campaigns are also ignored by the human pacer.

## Contacts

Select any list in the sidebar, then choose **Valid**, **Invalid**, **Not checked**, or any status in **More results**. All statuses remain available even with a zero count. The selected verification status stays applied when switching lists and is shown explicitly; Clear filters resets status/search without leaving the list.

GET /api/v1/contacts/verification-stats now accepts optional listId and search. Facets use both, exclude deleted contacts, and remain tenant-scoped. The active verification filter intentionally does not narrow the facet counts. No-query behavior remains account-wide for existing callers. UNVERIFIED counts use the same missing/null verification definition as the contacts query.

The UI guards late stats responses when filters change, shows a list heading and matching count, and provides clearer empty results and responsive filters. Exports retain the current list/search/status filters. Verification results remain the saved API verdict; filtering does not initiate paid checks or rewrite verdicts.

## R45 behavior retained

- Campaign Delivered = max(0, Sent − Bounced), labelled Estimated; confirmed delivery remains separate.
- Full campaign per-lead event stream remains removed; tracking requests use includeEvents=0.
- Only the upstream verification result determines the saved verdict. No local bounce-based verification overrides or automatic paid import verification.
- Sending suppression remains independently enforced.

## Validation

- Backend npm test: 148 tests, 147 passed, 0 failed, 1 skipped.
- bash tests/e2e.sh: ALL E2E CHECKS PASSED.
- Frontend next build: passed with production-example API/site origin variables.
- Regression coverage: scoped list/search facets, deleted/tenant isolation, empty lists, exact UNVERIFIED parity, saved pace/window/timezone, invalid inputs, paused mode changes, long intervals, zero jitter, stale blast mode payloads, preservation of a healthy pacer, and stale queued policy attempting to bypass the live daily cap.

Validation used the local test/memory/mock paths. No live production SMTP or customer deployment is claimed. Manifests require Node >=22; the supplied sandbox executed validation on Node 20.20.2 (with engine warnings). Use the supported runtime in production.

## Deployment/package

The full ZIP contains backend and frontend sources plus validation logs; install dependencies and build for your own deployment. Rebuild/restart both frontend and backend/workers. Preserve the real production environment rather than overwriting it with packaged examples.

Backend .env intentionally contains only the requested placeholder verification setup, including MAILVERI_API_KEY="Bearer YOUR_API_KEY". Supply your real key on the backend only. No real provider credentials or frontend provider keys are included. Excluded: dependency directories, generated builds, git data, seed data, backup files and private environment files.
