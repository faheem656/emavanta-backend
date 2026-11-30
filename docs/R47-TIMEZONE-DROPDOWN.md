# R47 — Campaign timezone dropdown

The campaign Sending pace editor now uses a required native select instead of a free-text IANA field.

- Common timezones at the top, including Pakistan — Karachi (Asia/Karachi) and UTC.
- More than 400 unique global timezone choices, grouped by region.
- Readable city names and explicit IANA identifiers; native keyboard navigation/type-ahead.
- Existing valid saved aliases such as US/Eastern remain selectable and are never silently replaced.
- Selected values continue through the existing pace Save/Cancel and backend validation flow. No automatic timezone change to a user's location.
- The timezone controls the sending window, including DST where applicable. Existing UTC daily-cap resets and sleeping-worker semantics remain unchanged (see R46 documentation).
- Static options avoid dependence on browser Intl.supportedValuesOf and prevent server/client option-list differences. Responsive width constraints keep the dropdown inside the editor.

## Validation

- Frontend timezone unit tests: 3 passed (unique valid global choices; Pakistan/UTC and saved aliases; timezone/DST interpretation).
- Backend npm test: 148 total, 147 passed, 1 skipped, 0 failed.
- bash tests/e2e.sh: ALL E2E CHECKS PASSED.
- Frontend production next build: passed.

No live production deployment or SMTP sending performed. Full backend/frontend sources are included; backend code is unchanged from R46. Preserve your production environment. Packaged backend .env contains only the requested Bearer YOUR_API_KEY placeholder setup, not real credentials. Rebuild/redeploy the frontend to see this UI change.
