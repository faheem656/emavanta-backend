# R57 — branded session card and responsive layouts

## What changed
- Restored the polished, standalone session-check card with Emavanta branding, shield/rings, progress accent and the requested copy:
  - YOUR WORKSPACE, SECURELY
  - Getting everything ready.
  - We're making sure it's really you before opening your workspace.
- It appears while SessionGate is actually validating the session. No artificial delay, additional requests or timer were added. SessionGate itself is byte-for-byte unchanged. Route-specific and resource-section skeletons still handle subsequent data loading.
- Added a shared responsive stylesheet and a wrapping page-header class. Portal dialogs and slide-over form grids now collapse on small screens, with dynamic viewport heights and safe-area-aware footers. Tabs and wide data containers scroll locally.
- Mobile navigation exposes its expanded state and controls ID, prevents background scrolling while open, and restores the previous scroll state when closed/unmounted or resized to desktop.
- Fixed intrinsic overflow in long automation names, workflow node selects/add controls and campaign-edit sections. Removed the normal dashboard's blanket overflow clipping rather than using it to hide controls.
- Mobile workflow editing now uses natural document flow: both the workflow and its settings remain reachable. Fixed a 320px toolbar flex-basis issue that consumed the available canvas height.
- Improved session-card text contrast and small-screen spacing; retained reduced-motion behavior.

## Validation
- Production Next.js build: PASS.
- Frontend tests: 68/68 PASS.
- Backend tests: 189 PASS, 1 SKIP, 0 failures (190 total).
- Backend sending/scheduling E2E: PASS.
- Chromium route/viewport sweep: 305 checks across 320, 390, 768, 1024 and 1440px widths:
  - 31 dashboard route examples x 5 widths = 155.
  - 26 public/auth static routes plus 4 guide detail pages x 5 widths = 150.
  - No document-level horizontal overflow in the final sweep.
- Additional 320px clipped-content inspection: no reported dashboard content outside the viewport except intentionally scrollable areas.
- Held the local /auth/me response to verify the exact branded card is present and protected dashboard children are absent until authentication succeeds; screenshots at 320/768/1440px.
- Browser interactions: mobile drawer state/Escape/scroll restoration, team invitation dialog fit/close, workflow selects, long automation title, campaign editor and template editor at 320px; no uncaught browser errors in that interaction run.
- These are local Chromium tests using an isolated in-memory fixture. They are not a real-device Safari/Firefox certification, production deployment test, real MongoDB test or external email-delivery test. Hosted-form service integrations were not exercised in this release.

## Preserved
Every backend file from R56 is unchanged. No changes to sending, verification credit accounting, bounce polling/tracking, invitation capabilities, password/MFA behavior, billing logic, lightweight live reads or refresh intervals. SessionGate and template-editor functionality are unchanged; responsive styling applies around them. No schema migration.

## Deployment
This is a full backend + frontend source archive, not an already-deployed release. Keep the existing deployment secrets/environment and customer data. Follow the existing deployment procedure; install dependencies as needed, rebuild the frontend and restart it. Use Node 22+ as declared by the project (the local validation environment ran Node 20.20.2; it is not Node 22 certification).

Typical frontend build, with your actual configured production URLs:

```sh
npm ci
API_ORIGIN=https://api.emavanta.com NEXT_PUBLIC_SITE_URL=https://app.emavanta.com NEXT_PUBLIC_API_BASE_URL=https://api.emavanta.com/api/v1 NEXT_PUBLIC_APP_URL=https://app.emavanta.com npm run build
```

Start/restart through your normal process manager with the existing production environment. Retained R56 prebuild/predev cleanup removes only the retired duplicate invite-route files during overlay upgrades. Backend restart is not required solely for R57 UI changes.
