# R51 — Hosted template image uploads

## What changed

- Visual editor image blocks now have a keyboard-accessible file picker and drag/drop target, uploading state, clear inline errors, hosted preview, replace and remove controls. Existing URL entry is retained in an expandable advanced control. Alt text, optional link, width, alignment and radius controls remain available.
- Custom HTML editor has an expandable upload-and-insert control. Inserts an escaped hosted image tag immediately before the closing body (or appends to a fragment). Edit the inserted alt text in the HTML. Visual editor provides a dedicated alt-text field.
- Uploads accept one JPG, PNG or WebP at a time, up to 3 MiB / 24 megapixels. Server checks the actual decoded format, rejects animations and mismatched formats, strips metadata, rotates and fits within 1600 × 1600 without enlarging. Produces PNG for transparency or JPEG otherwise; unusually large transparent output is flattened to JPEG.
- Uploaded URLs persist in template blocks/HTML and survive final outgoing-message rendering. No browser-local blob/data URLs are used for email delivery.
- Stable block IDs, mounted-request guards and a functional save merge prevent old uploads or autosaves from overwriting newer edits. Changing the selected block/mode before an upload completes discards its UI insertion; retry on the intended block. A successfully stored asset may remain even if its UI insertion was discarded.
- Fresh image blocks have empty alt text rather than a misleading generic description. Add meaningful alt text for informative pictures; leave empty for decoration.

## API, storage and privacy

- `POST /api/v1/templates/images`: existing authenticated template-write permission; JSON `{ filename, mimeType, base64 }`; 201 metadata and absolute `url`. Route-local body size cap includes base64 overhead.
- `GET` / `HEAD /api/v1/public/template-images/:id`: no dashboard authentication required. Strict 48-character random hex capability ID, raster content only, nosniff, sandbox CSP, immutable 1-year cache, ETag / 304. There is no public listing or arbitrary remote-image fetch endpoint.
- Assets are stored in MongoDB collection `template_images`, including organization scope, timestamps and normalized base64 data. Include this collection in durable database backups; no dependence on ephemeral application disk. Demo memory storage is not durable.
- Limits: 20 successful uploads/minute/workspace, 200 stored images/workspace; maximum two in-progress uploads/workspace and eight/process. The count-based storage/rate checks are protective, not atomic distributed quotas; concurrent uploads across API instances can slightly exceed those counts. Concurrency guard is process-local. Configure edge request/rate limits for internet-facing production traffic.
- Removing/replacing an image removes its reference from the current template, not the stored asset. Deleting a template does not delete its images. This intentionally avoids breaking sent emails. No image library/deletion management UI is introduced; contact support at the workspace storage cap. Abandoned/failed-to-insert assets consume storage once successfully uploaded.
- URLs are public to anyone who has them: not suitable for confidential attachments. The UI explicitly says this. Public URL access is required for recipient email clients; some clients block remote images until recipients allow them. No feature can guarantee automatic image display in every inbox.
- Existing account, verification, usage accounting, sending workers, suppression and queue logic are unchanged.

## Deployment

1. Preserve production `.env`; never replace it with the packaged placeholder.
2. Install backend locked dependencies (`npm ci`) on the target OS/architecture. New exact dependency is `sharp@0.34.5` with native platform packages. Do not copy sandbox node_modules; package install scripts/optional platform dependencies must be allowed. Project-supported Node version is 22+.
3. Ensure persistent MongoDB is configured and restart/redeploy the API.
4. Set `APP_URL=https://your-public-app-origin` or optional `TEMPLATE_IMAGE_BASE_URL=https://your-public-image-origin`. Only a bare origin is accepted, with HTTPS in production. That origin must forward `/api/v1/public/template-images/*` to this API **without a login wall**. Existing Next `/api/v1` proxy can serve this route. Keep the chosen origin and paths stable for old sent emails.
5. Allow POST JSON bodies slightly larger than 4 MiB at the reverse proxy (e.g. 5 MiB) to accommodate a 3 MiB file encoded as base64. The API still enforces its tighter route-specific limit.
6. Rebuild and deploy frontend. Nothing is enabled by overwriting user data; existing image-URL templates remain compatible.
7. Production smoke test: upload a small PNG, save/reload template, open returned URL in a logged-out browser, then send a test email and verify the photo and alt text. Repeat from visual and custom HTML editors, including mobile layout.

## Validation

- Backend full suite: 169 tests, 168 pass, 0 fail, 1 existing skip.
- Frontend: 31 tests pass, including rendered upload component selection/drop/errors/busy/unmount tests, safe HTML insertion, stable block keys and autosave-vs-upload regression coverage.
- Backend targeted integration tests: normalized raster bytes, MIME mismatch/oversize/pixel rejection, permission/auth, public GET/HEAD/ETag, URL persistence, send rendering, retention, origin configuration, workspace and concurrency guards.
- Existing shell API E2E: all checks passed.
- Pinned Next 15.5.29 production build: passed.
- Validation ran in sandbox Node 20.20.2; this is not a Node 22 runtime certification, live production deployment, multi-instance load benchmark or real-inbox visual deliverability test. No claim of a manual cross-browser visual review.
- Logs shipped in the release `validation/` directory.
