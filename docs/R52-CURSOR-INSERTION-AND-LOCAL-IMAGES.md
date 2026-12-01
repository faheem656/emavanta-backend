# R52 — Cursor-position insertion and working localhost image previews

Supersedes R51's append-to-subject / append-to-HTML insertion behavior. Existing hosted-image storage, validation, permissions and retention rules remain in place.

## User-facing changes

- One insertion toolbar for visual and HTML modes, with all five requested tokens: `{{first_name|there}}`, `{{company|your team}}`, `{{sender_name}}`, `{{city}}`, `{{unsubscribe_url}}`.
- Tokens insert at the last text cursor, replacing selected text. Subject and body have separate targets; no unconditional append-to-subject or HTML-end behavior. Caret/focus is restored after token insertion, so repeated clicks insert in sequence.
- Visual text, heading, card and address content can be edited directly on the canvas. Click inside the actual text to position the cursor; the same insertion also works from block-settings text fields.
- Image insertion remembers the target when upload starts. HTML/custom HTML gets the image tag at that position, replacing the selection. In visual plain-text blocks, insertion splits the block into preceding text, picture, and following text, preserving surrounding content and block styles. The image is its own email block, not a floating word-wrap object.
- For non-text visual blocks, insertion adds an image after the selected block. Subject fields accept tokens but not pictures. Existing dedicated image-block upload/replace/remove controls are retained.
- Text selection is captured on blur and read directly from the mounted text field when needed. This addresses the real-browser race where opening a file picker could lose the caret and append the photo instead.
- Upload completion uses the latest template state rather than a stale pre-upload render. Typing while uploading does not get overwritten. Bookmarks rebase around changed text; if selected content was edited during upload it is not silently deleted. Deleted targets and mode/template switches cannot insert into a different block/template. A canceled insertion may still leave a successfully uploaded asset stored, as in R51.
- No direct editing inside the rendered live-preview iframe: it remains a sandboxed, read-only sample preview. Use the canvas/body field for the cursor.

## Local image problem and fix

R51 constructed every uploaded URL from the configured `APP_URL` (or image override). A local API/database with an example or production `APP_URL` therefore returned an image URL pointing at a different server where that asset did not exist. Correct storage did not mean the browser requested the correct server.

- Outside production, with `TEMPLATE_IMAGE_BASE_URL` blank, loopback browser Origin/Referer (`localhost`, `127.0.0.1`, `::1`) is used for newly uploaded image URLs. Thus frontend `http://localhost:3000` returns `http://localhost:3000/api/v1/public/template-images/<id>`, using the existing same-origin Next API proxy.
- Explicit `TEMPLATE_IMAGE_BASE_URL` always wins. Production ignores request-provided origins and continues to enforce configured public HTTPS hosting.
- Local editor previews also map the exact hosted template-image path to the local frontend proxy. This repairs preview of previously saved wrong-host URLs **when the asset exists in the current local database**. Only the displayed editor/canvas/iframe URLs are remapped; production URLs, external images and stored template HTML are not globally rewritten.
- Image settings show a clear loading error rather than silently leaving a broken thumbnail.
- Local-development UI explains that a localhost URL is reachable only from that computer. An external email recipient cannot access your localhost. Use public HTTPS image hosting for actual email delivery.
- If an old saved template contains an incorrect host and will be sent for real, replace/re-upload that picture using the correct public configuration; editor preview recovery alone is not a migration of historical outgoing URLs.

## Local setup / smoke check

Use existing authentication and persistent local database settings. Do not enable demo/test authentication for development or production accounts.

Backend environment (alongside your existing MongoDB/auth/verification settings):

```dotenv
NODE_ENV=development
APP_URL=http://localhost:3000
TEMPLATE_IMAGE_BASE_URL=
```

Frontend `.env.local`:

```dotenv
API_ORIGIN=http://127.0.0.1:4000
NEXT_PUBLIC_SITE_URL=http://localhost:3000
```

Use your actual API port if different. Restart both servers after changing environment settings; rebuild if using a built production frontend because Next rewrites are build-time configuration. Do not set API_ORIGIN to the frontend's own port.

1. Open the editor on the local frontend; click in the middle of HTML or visual text.
2. Insert each token; verify it appears there and repeated clicks continue at the caret.
3. Select text and upload a JPG/PNG/WebP. Verify selected text is replaced, picture appears between surrounding text, and live preview loads the image.
4. Save/reload the template. Open the returned image URL logged out: GET/HEAD must work without dashboard authentication.
5. For real sends switch to a public HTTPS app/image origin forwarding `/api/v1/public/template-images/*` to the same API/database. Test an email in a real inbox; clients may block remote images until the recipient allows them.

## Validation for this release

- Backend: 171 tests total, 170 pass, 0 fail, 1 pre-existing skip.
- Frontend: 40 tests pass. Includes pure insertion/selection/bookmark tests plus rendered builder tests for subject/HTML/canvas insertion, repeated tokens, current-state upload completion and mode-switch cancellation.
- Added API regressions for localhost upload URLs/public raster GET, loopback origin handling, malicious/non-loopback origin rejection, explicit override precedence and production behavior.
- Existing shell API E2E: ALL CHECKS PASSED.
- Production Next 15.5.29 build: PASS, after removing the isolated browser-test route.
- Actual headless Chromium test against the real TemplateBuilder, Next local API rewrite and real upload/image-serving routes: repeated tokens at HTML caret, selected subject replacement, actual PNG upload, visible sandboxed iframe image, old wrong-host preview recovery, direct canvas selection/token/image replacement, save/API round-trip, visible canvas image, 390px viewport with no horizontal page overflow, no uncaught browser errors. Browser run used an isolated test tenant/in-memory API and temporary harness; no live accounts or sending were used. Harness route is not shipped.
- Logs: `validation/r52-backend-tests.log`, `r52-frontend-tests.log`, `r52-e2e.log`, `r52-frontend-build.log`, `r52-browser.log` and targeted test logs.
- Sandbox runtime was Node 20.20.2; project-supported deployment runtime remains Node 22+. Not a live production deployment, multi-instance load benchmark or every-email-client visual certification.

## Deployment / safety

Full backend + frontend release; preserve production `.env`. Install locked dependencies, restart API, rebuild and deploy frontend. R51 added `sharp@0.34.5`; install on the target platform with optional native dependencies enabled if not already installed. Keep production APP_URL / explicit image origin public, HTTPS and stable; keep MongoDB `template_images` backed up. Sending workers, email-engine sources, verification, usage accounting, suppression and queue logic have not been changed by R52.
