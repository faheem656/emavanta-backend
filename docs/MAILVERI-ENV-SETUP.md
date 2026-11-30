> **R43 update:** the `.env` key setup below still applies. Verification is now API-only, with no local fallback; all explicit rechecks are charged (UNKNOWN/ERROR refund). See `R43-VERIFICATION-AND-BOUNCE-FIXES.md` for current behavior.

# R42 — MailVeri .env setup

## 1. Add your real key (backend only)

This ZIP intentionally includes `emavanta-backend/.env` with a placeholder, not a real credential:

```dotenv
MAILVERI_API_KEY="Bearer YOUR_API_KEY"
MAILVERI_MODE=mailveri
MAILVERI_CONCURRENCY=4
VERIFY_API_SYNC_CAP=100
```

Replace only `YOUR_API_KEY` with your actual MailVeri token. Keeping `Bearer ` is supported. A raw token without `Bearer` also works; the outgoing header always has exactly one Bearer prefix. The literal placeholder is ignored and is never sent to MailVeri.

**Existing deployment:** merge these four settings into your existing backend `.env`. Do NOT replace your configured `.env` with this small template: keep MongoDB, JWT/encryption keys, SMTP and other settings. `.env.local` and hosting process variables override `.env`, so update those instead if they already define these names.

Never put this key in the frontend, a `NEXT_PUBLIC_` variable, a public repository, screenshots, or a shared ZIP after inserting the real token. `.env` remains gitignored.

## 2. Mode / key precedence

- `MAILVERI_MODE=mailveri`: explicit server-operator override. A real `MAILVERI_API_KEY` takes priority over a saved admin key and enables the engine even if a previous DB setting selected local mode.
- `MAILVERI_MODE=local`: explicit local-only override.
- Remove `MAILVERI_MODE` to let saved Admin engine settings control mode. Without saved mode, a real env key implies MailVeri, otherwise local.
- Remove both env override settings if you want Admin to manage both key and mode entirely.
- The template placeholder alone does not activate a provider request. If a previously saved real Admin key exists, the existing DB fallback can still use it.

Both the API and dedicated workers load the backend `.env` before initialization. Restart both after editing it. Use Node >=22 as specified by the package manifests.

## 3. Exact provider request

The backend now sends the same request as the supplied Python example:

```http
POST https://api.mailveri.com/v1/verify-mail/
Authorization: Bearer YOUR_API_KEY
Content-Type: application/x-www-form-urlencoded

mail=example%40gmail.com
```

Only `mail` is submitted, not a second `email` field. Provider statuses, remaining balance, credits used, forwarding indicator and quality score are parsed by the existing integration. Emavanta's stored contact/KB verdicts and credit rules from R41 are retained. Inconclusive/provider failures retain the existing local fallback; this does not guarantee inbox placement.

The HTTP abort timer now covers response-body reading and is cleared on every completion/failure path.

## 4. Start / deploy

From `emavanta-backend`:

```sh
npm ci
npm start
# If running separate workers rather than embedded workers:
npm run workers
```

Keep your existing worker topology (`RUN_EMBEDDED_WORKERS`) rather than starting duplicate services unnecessarily. Normal database/auth configuration is still required: filling only the MailVeri token does not configure the rest of your deployment.

Trigger a verification through the existing dashboard or `POST /api/v1/verification/check` (see `VERIFICATION-API.md`). Use `force:true` when you want a new check of an already-fresh contact; otherwise its stored verdict may be returned without running the provider.

MailVeri's provider token is NOT the API key used to authenticate callers to Emavanta's own `/api/v1` endpoints.

## 5. Validation

- Backend: 121 tests, 120 passed, 0 failed, 1 skipped.
- E2E: ALL E2E CHECKS PASSED.
- Frontend production build: passed with example build origins.
- New tests assert exact endpoint, form body and single Bearer header; placeholder rejection; env parsing, env-over-DB priority and local override.
- Provider responses were mocked in automated tests. No live MailVeri check was performed because a real token has not been supplied.

## Changed in R42

- `packages/email-verification/mailveri-key.js` (new shared token normalization)
- `packages/email-verification/mailveri.js` (exact provider form, token normalization, timer cleanup)
- `apps/api/src/services/verificationEngine.js` (env override, normalized env and saved keys)
- `.env` (new placeholder-only backend config, included at the user's request)
- `.env.example` (documented MailVeri settings)
- `tests/mailveri-env.test.js` (new request/config tests)
- `docs/MAILVERI-ENV-SETUP.md` (this guide)

No new dependency or DB migration. Imports are not changed to automatically verify/charge.
