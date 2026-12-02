# R56 — email + create-password invitation, standalone redesign

Baseline: full R55. Review: 26 November 2026.

## Exactly what is on the new-member form

1. **Your email** — automatically filled from the validated email invitation; read-only.
2. **Create password** — 12–128 characters, with accessible show/hide and length guidance.

No manual invitation-token, name or confirmation-password field. The password submit sends only the capability read from the email link and the new password. A posted email/role/organization never controls the accepted membership.

The invitation capability still exists internally because removing it would let anyone set up an account against someone else's email. It is read automatically from the email URL (fragment, with query compatibility) and is never shown as a form field. The address bar is cleaned after reading. A bare `/invite` without a valid email link safely offers a new-link/sign-in recovery state; it does not allow unauthorized joining by typing an email.

The backend now accepts a new-member password without a name field, deriving a default display name from the stored invitation's email local part. A one-character local part receives `Team member`. Older clients may still supply a valid optional name. Existing accounts keep their password/MFA and accept using the existing-account path; an invitation is not a password-reset mechanism.

## UI / UX

- Standalone, full-height, responsive two-panel experience: deep indigo welcome panel, lilac/mint details and a focused light form panel.
- The invitation is now in `app/(auth)/invite`, so the marketing navbar/footer do not interrupt or overlap the setup journey. `/invite` remains the same public URL.
- Decorative workspace illustration is HTML/CSS with hidden decorative icons, not a screenshot of real members or customer results.
- Clear team/role context, time remaining, read-only email treatment, large submit target, keyboard-visible focus, show/hide control, busy/error/success/recovery states and reduced-motion support.
- The invitation loading skeleton matches the redesigned two-field layout.
- No fake loading delays or new polling/API loops. React development effect replay shares the initial validation read.

All R55 server-enforced 30-minute expiry, single use, hashed storage, seat reservation, resend/revoke, platform SMTP, normal sign-in and MFA behavior remain in place. Sending, bounce tracking, verification, image uploads, live metrics and public SEO content were not changed. The invite page remains noindex/nofollow and no-referrer.

## Important: replace the actual frontend build

The manual-token text quoted by the user was not present in the R55 source inspected in this workspace. The user's running localhost/deployment could not be inspected. Updating only the backend cannot change that screen; use the new frontend source and restart/rebuild the process serving `/invite`.

Because extracting a ZIP over an older folder can leave deleted route files behind, `scripts/r56-invite-cleanup.mjs` runs automatically before `npm run dev` and `npm run build`. It removes **only** the three retired `app/(site)/invite/{page,layout,loading}.jsx` files after confirming the replacement page exists. It does not touch secrets, assets, database data or unrelated custom files. This prevents duplicate `/invite` routes after an overlay upgrade.

Suggested update:

1. Stop the old frontend process; preserve your real frontend/backend environment files.
2. Install the complete R56 frontend and backend source, not just a page snippet. The backend's optional-name change is necessary for the two-field form.
3. In `emavanta-frontend`, use `npm ci`. Clear the old generated `.next` directory if an old build is still being served.
4. For localhost, run `npm run dev` using the existing local environment settings. For production, set the correct public site/API origins, run `npm run build`, then `npm start`.
5. Restart the backend with the existing real `APP_URL` and transactional SMTP settings. Keep Node >=22 for deployment.
6. Send a fresh invitation from Team & access, then open its email link. Do not test membership setup by entering a token manually or by opening a bare URL.

If running `next build` directly rather than the npm script, run `node scripts/r56-invite-cleanup.mjs` first. Production environment files remain placeholders in the source archive, not sandbox credentials.

## Validation

- Backend: 190 total, **189 passed, 1 skipped**, including password-only acceptance and trusted-email default naming.
- Frontend: **65 passed**, including the exact two-input contract, immutable email, automatic capability extraction, password visibility, no-name submission and safe overlay-route migration.
- Production Next 15.5.29 build and existing sending/scheduling E2E: passed.
- Chromium using actual Team/invite/sign-in routes and an isolated Nodemailer SMTP sink: message/link handling, exactly two new-user fields, no marketing chrome, password-only account setup/login, single use, expiration, resend/cancel and SMTP rejection passed. Desktop 1440px and mobile 390px screenshots were inspected; mobile had no horizontal overflow.
- Render audit: public SEO regressions unchanged; only one compiled `/invite` route, now in the auth group; noindex and no-referrer retained.
- Archive integrity and protected-source comparison against R55: passed.

No production deployment, real external-recipient email delivery or production MongoDB transaction test is claimed. Tests used the available Node 20.20.2 runtime. Validation logs are included under `validation/r56-*`.
