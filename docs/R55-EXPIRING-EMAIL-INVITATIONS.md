# R55 — Security cleanup and working team invitation emails

Baseline: full R54. Release review: 26 November 2026.

## Requested changes

1. Removed the entire Audit chain panel, its verification badge/count, hash-chain explanation, repair action and Open audit log link from `/dashboard/security`. Also removed the audit summary card, audit subtitle copy and the `/security/audit/verify` read. Underlying audit records and backend auditing remain intact. Two-factor settings, password changes and sessions remain available. The loading skeleton now reflects the remaining two summary areas and sessions/password layout.
2. Team invitations now send a transactional email instead of returning a copy-only link. New invitations expire **30 minutes after creation**, are single-use, and let a new teammate choose a password before signing in.

## Actual user flow

- Owner/admin chooses Invite, enters the recipient email and role, then clicks **Send invitation email**.
- The backend validates the email/role/seat availability, reserves a pending seat, stores only a hash of a new random 256-bit capability, and sends the link through the existing platform SMTP service.
- The link is `APP_URL/invite#token=…`, keeping the capability out of ordinary request URLs and referrers. The invite page reads it automatically and removes it from the browser address bar. If reloading is necessary, reopen the original email link.
- The page validates the stored invitation before displaying email, team, role and expiry. New users provide their name and a matching 12–128-character password. The password is Argon2id-hashed, never emailed or returned.
- Acceptance creates an email-verified user and an active membership in the **inviting organization**, with only the role/scopes saved on the invitation. Client-supplied role, organization and email cannot redirect membership creation.
- The invitation becomes accepted atomically. The member then clicks **Continue to sign in** and uses their email/password through the normal sign-in flow. No session or MFA bypass is issued by invitation acceptance.
- Existing accounts keep their password and MFA configuration; they accept the membership and sign in normally. Optional selected-workspace sign-in is restricted to the authenticated user's active memberships and persists through MFA/email-OTP challenges.

## Expiry, resend, cancellation and errors

- Exactly 30 minutes; opening/checking the link does not extend its life.
- Expired, accepted, revoked, superseded, unrecorded and legacy seven-day links are rejected server-side. A missing invitation record never grants membership.
- Pending invitations have **Resend email** and **Cancel invite** controls. Resend creates a new 30-minute capability and invalidates the previous one. A one-minute per-address cooldown prevents accidental repeat sends. Expired invitations no longer reserve seats.
- Creation considers active members plus live pending reservations. Acceptance rechecks the current seat limit, including after a plan downgrade. No extra paid seats are bought automatically.
- SMTP configuration/delivery failures are shown honestly. Failed messages are not reported as successfully sent, and failed delivery invalidates the pending invitation/reservation. SMTP acceptance is not an inbox-placement guarantee; recipients may need to check spam.
- Per-actor sending and per-IP public capability checks are rate-limited. Invitation check/accept routes are the only new anonymous team endpoints; member lists, invite administration and other team APIs still require authentication/permission.
- Check/accept calls intentionally omit an unrelated browser bearer token. An admin opening a teammate's link cannot accidentally attach their own user identity to that invitation.

## Storage and deployment requirements

Use the existing platform transactional mail configuration, not a campaign mailbox:

- `APP_URL`: public frontend origin, e.g. `https://app.your-domain.com`; production requires HTTPS and rejects localhost. Do not use the API origin or an arbitrary request Host header.
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM`, and (where needed) `SMTP_USER` plus `SMTP_PASSWORD`/`SMTP_PASS`; keep the existing TLS configuration. Port 465 normally uses implicit TLS; 587 uses STARTTLS. The optional Hostinger preset continues to work.
- Invitation mail uses the same safe SMTP helper as authentication mail. It creates no campaign send events and consumes no campaign-send or verification credits.
- Rebuild/deploy the frontend and restart the backend with the correct production configuration. Do not overwrite real production secrets with archive placeholders.

MongoDB acceptance/reservation/revocation uses the existing transaction helper (replica set/Atlas required). Per-organization and per-email write coordination prevents concurrent seat overruns, duplicate acceptance and cross-organization new-user races. SMTP and password hashing stay outside the transaction. The isolated memory test adapter serializes these writes.

The new service lazily ensures invitation lookup/expiry indexes, a membership lookup index and a unique string-email users index. **If historical duplicate email records prevent the unique index, invitations fail closed with `INVITE_SETUP_REQUIRED`**. Review duplicates before enabling the feature; no automatic account merge or deletion is performed. This leaves existing sign-in/sending operations unchanged. There is no periodic invitation worker or mailbox polling introduced by this flow.

Invite pages are explicitly noindex/nofollow with a no-referrer policy and do not enter the public sitemap. No raw invitation links/tokens are returned to the inviter dashboard or stored in audit details.

## Validation

- Backend: **188 total, 187 passed, 1 skipped**; includes 13 focused R55 cases for actual route auth, anonymous setup/login, expiry/replay/legacy rejection, concurrent acceptance, tenant-scoped cancellation, resend, mail failure, seats, immutable identity/roles, existing password/MFA preservation, selected-workspace MFA/OTP, limits and origin validation.
- Frontend: **62 passed**, including 6 R55 component/contract tests. Existing loading/editor/session/live-polling regressions remain passing.
- Existing sending/scheduling shell E2E: passed.
- Next 15.5.29 production build: passed.
- Chromium on the real team/security/invite/sign-in pages: passed. Actual Nodemailer messages were accepted by an **isolated local SMTP sink**; a new teammate followed the decoded email link, set a password and signed in to the correct organization. Replay/expiry/resend/cancel and an actual SMTP DATA rejection were checked. Mobile 390px layout had no horizontal overflow. No external recipient emails were sent.
- Public rendered-page/SEO audit and invite noindex/referrer audit: passed.
- Archive integrity and protected campaign sending/verification/bounce/image source comparison: passed against R54.

Reports are included in `validation/r55-*`. Tests used the available Node 20.20.2 runtime; deployment engines remain Node >=22. Real production SMTP/inbox delivery and MongoDB replica-set transactions were not exercised against a production account here. This ZIP is a source delivery, not a production deployment.
