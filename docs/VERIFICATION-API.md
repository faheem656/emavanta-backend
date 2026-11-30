> **Superseded by R43:** see `R43-VERIFICATION-AND-BOUNCE-FIXES.md`. Explicit checks no longer skip fresh contacts or use a local fallback, and public engine/quality metadata has been removed. The text below records the R41 contract only.

# Verification API — R41

## What changed

`POST /api/v1/verification/check` no longer uses simulated syntax/MX results. It now uses the existing bounded live verification worker: configured MailVeri engine, with the existing local fallback. The worker owns charging, refunds, contact verdict persistence, knowledge-base updates and campaign audience synchronization.

### Authentication

Use the existing signed-in session or an active `x-api-key`. Verification writes require the account role to have `CONTACTS_WRITE`. Lookups require authentication. Existing API-key authentication is unchanged; this round does not introduce per-key scope enforcement.

### Check addresses

```http
POST /api/v1/verification/check
Content-Type: application/json
x-api-key: YOUR_API_KEY

{
  "emails": ["person@example.com", "second@example.org"],
  "mode": "auto",
  "force": true
}
```

- `emails`: 1–5,000 non-empty strings, normalized and deduplicated before processing. Malformed addresses are checked and reported `INVALID`, not silently discarded. Maximum input string length is 1,024 characters; the verifier applies its stricter address syntax rules.
- `mode`: `auto` (default), `sync`, or `queue`.
- Auto uses sync for up to 100 unique emails and queues larger requests. Optional `VERIFY_API_SYNC_CAP` changes this threshold (1–500). Explicit sync above the threshold returns 400 before any work/charge.
- `force`: boolean, default false. A fresh stored **contact** verdict is returned with `cached:true, charged:false` without a new run. Use `force:true` to actually recheck it. A knowledge-base row alone never skips a run or avoids charging.
- All statuses are uppercase: `VALID`, `INVALID`, `RISKY`, `CATCH_ALL`, `UNKNOWN`, `ERROR`, `PENDING`.

Sync response contains `mode`, `total`, `valid`, `invalid`, `risky`, `catchAll`, `unknown`, `error`, `pending`, `charged`, `skippedFresh`, and `results`.

Each result contains `email`, `status`, `reason`, `confidence`, `confidenceScore`, `engine`, `qualityScore`, `charged`, `cached`, and `contactMarked`. Engine/quality metadata is now also retained in knowledge-base rows written by the worker.

### Queue mode

Queue responses additionally contain `queued` and a note. Existing contacts move to `PENDING` before batch jobs are scheduled; credits are charged by the worker, not at enqueue time. Keep the workers process running.

Enqueue failures are explicit: only successfully scheduled items count toward `queued`; failed items have reason `enqueue_failed`, remain held and can be retried. No credits are charged for enqueue attempts.

No credit reservation is performed. If a batch has more addresses than available credits, work that cannot be paid for returns/remains `PENDING` with `quota_exceeded`. Concurrent runs cannot overdraw the existing atomic pack ledger.

### Read the stored result

```http
GET /api/v1/verification/result?email=person%40example.com
x-api-key: YOUR_API_KEY
```

Returns `{found:true,email,source,status,reason,confidence,confidenceScore,engine,qualityScore,verifiedAt,fresh}`. The current workspace contact verdict is preferred (including `PENDING`); otherwise the existing global knowledge base is consulted. A miss is HTTP 200 with `{found:false,email}`. Lookup does not run verification or charge credits and exposes no other workspace's contact fields.

For queued standalone addresses (not contacts), the KB row updates on completion, so before completion lookup can return a miss or a previous KB verdict. Compare `verifiedAt` against your request time; `fresh` is the policy TTL, not a job-completion flag. There is no per-job status endpoint in this round.

## Database / credits

- Matching non-deleted workspace contacts are updated in `contacts.verification` by the worker.
- Standalone checked addresses are stored in `email_verifications` without creating unwanted contacts or lists.
- `verification_runs` contains additive request summary fields, counts, mode and timestamps. Failure to write this analytics summary does not invalidate a verification result.
- Unexpected pipeline errors refund the charge and best-effort persist `ERROR` rather than leaving a contact silently successful.
- Existing billing rules remain: actual paid checks consume one Emavanta credit; `UNKNOWN`/`ERROR` are refunded. Existing bounce/complaint-history protection remains an authoritative no-probe, no-charge path and stays tenant-local, rather than publishing a tenant suppression as a global KB verdict.
- MailVeri's upstream balance is separate from Emavanta's customer pack balance. No real external paid verification was performed by the automated tests; DNS/SMTP/MailVeri are controlled fixtures.

## Deployment / scope

Deploy the updated backend and restart both API and workers. No new dependencies, required secret, destructive migration, or new index is needed. Existing collections/index initialization is reused. `VERIFY_API_SYNC_CAP` is optional.

Import and bulk-import flows have **not** been changed to auto-verify. This round connects the verification API, not automatic import charging. Frontend verification screens retain their existing contact endpoints.

## Files changed in this round

- `apps/api/src/routes/advanced3.js`: real check route and stored-result route.
- `apps/api/src/workers/emailVerificationWorker.js`: richer returned/KB metadata, persisted unexpected errors, optional detailed enqueue outcome (existing callers still receive numeric counts).
- `tests/verification-api.test.js`: 11 HTTP/integration cases, including actual API-key authentication and role denial.
- `tests/e2e.sh`: stable shell entrypoint for the existing `e2e-blast-check.mjs` regression (the shell entrypoint was absent in this checkout).
- `docs/VERIFICATION-API.md`: this contract and deployment notes.

## Delivery validation

- Backend `npm test`: 118 total, 117 passed, 0 failed, 1 skipped.
- `tests/e2e.sh`: ALL E2E CHECKS PASSED.
- Frontend `npx next build`: passed. This checkout requires `API_ORIGIN` and `NEXT_PUBLIC_SITE_URL` at build time; example production origins were used for validation, not deployment.
- Gate environment: Node 20.20.2; package manifests recommend Node >=22 for deployment.

Verification reduces uncertainty; a VALID verdict is not an inbox-placement or zero-bounce guarantee.
