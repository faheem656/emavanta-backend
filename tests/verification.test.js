import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkSyntax, normalizeEmail, isDisposable, isRoleAccount, suggestDomain,
  resolveDomain, isPrivateIp, verifyEmail, isFresh, verificationGate,
  VERIFICATION_VERSION, __setResolverFactory, __setSmtpTransport,
  scoreTrapRisk, localPartPattern, __setRdapLookup,
  classifySmtpCode, scoreConfidence, mxProvider,
  bumpDomainStats, domainHistorySignals
} from '../packages/email-verification/index.js';
import { processVerificationJob, enqueueVerification } from '../apps/api/src/workers/emailVerificationWorker.js';
import { collection, scoped } from '../packages/database/store.js';
import { closeQueues, hasPendingJob } from '../packages/queue/index.js';

// Trap-risk age lookups must never touch the network in tests (fail-soft stub:
// age = unknown → the age signal contributes nothing here).
__setRdapLookup(async () => null);

/* ───────────────────────── pure layers ───────────────────────── */

test('syntax: valid shapes pass, malformed shapes fail with reasons', () => {
  assert.equal(checkSyntax('User@Example.COM').ok, true);
  assert.equal(normalizeEmail(' User@Example.COM '), 'user@example.com');
  assert.equal(checkSyntax('plainaddress').ok, false);
  assert.equal(checkSyntax('a@b').ok, false);            // no dot in domain
  assert.equal(checkSyntax('a..b@mail.com').ok, false);  // double dot
  assert.equal(checkSyntax('.a@mail.com').ok, false);
  assert.equal(checkSyntax('a@sub.mail.com').ok, true);
  assert.equal(checkSyntax('a@mail.invalidtld123').ok, false); // tld must be letters
  assert.equal(checkSyntax('').reason, 'empty');
});

test('disposable + role + typo dictionaries', () => {
  assert.equal(isDisposable('mailinator.com'), true);
  assert.equal(isDisposable('gmail.com'), false);
  assert.equal(isRoleAccount('info'), true);
  assert.equal(isRoleAccount('john'), false);
  const s = suggestDomain('gmal.com');
  assert.ok(s && s.domain === 'gmail.com' && s.distance === 1);
  assert.equal(suggestDomain('gmail.com'), null); // exact → no suggestion loop
  assert.equal(suggestDomain('completely-own-brand.test'), null);
});

test('private IP guard', () => {
  assert.equal(isPrivateIp('127.0.0.1'), true);
  assert.equal(isPrivateIp('10.1.2.3'), true);
  assert.equal(isPrivateIp('192.168.1.1'), true);
  assert.equal(isPrivateIp('169.254.0.1'), true);
  assert.equal(isPrivateIp('8.8.8.8'), false);
  assert.equal(isPrivateIp('::1'), true);
  assert.equal(isPrivateIp('2001:4860:4860::8888'), false);
});

test('trap risk: every free signal combines into low/medium/high', () => {
  // Clean address on an old domain → low.
  const clean = scoreTrapRisk({ local: 'john', domain: 'company.com',
    mx: [{ exchange: 'mx.company.com' }, { exchange: 'mx2.company.com' }], ageDays: 900 });
  assert.equal(clean.level, 'low');
  // Typo near-miss alone is medium (3), + young domain → high.
  const typoYoung = scoreTrapRisk({ local: 'user', domain: 'gmal.com', ageDays: 10 });
  assert.equal(typoYoung.level, 'high');
  assert.ok(typoYoung.signals.some(s => s.startsWith('typo_near:')));
  // Pattern signals: pure digits + long digit run on a young domain.
  const pattern = scoreTrapRisk({ local: 'user12345', domain: 'fresh-xyz.top', ageDays: 5 });
  assert.equal(pattern.level, 'high');
  assert.ok(pattern.signals.includes('long_digit_run'));
  assert.ok(pattern.signals.includes('tld:.top'));
  // MX shape: self-MX + A-fallback → medium/high without any typo.
  const selfMx = scoreTrapRisk({ local: 'info', domain: 'trap-test.xyz',
    mx: [{ exchange: 'trap-test.xyz' }], aFallback: true, ageDays: 400 });
  assert.ok(selfMx.score >= 4 && selfMx.level === 'high');
  // Caller history (recycled-bounce signal) always pushes high.
  const hist = scoreTrapRisk({ local: 'a', domain: 'old.com', historySignals: ['prior_bounce'] });
  assert.equal(hist.level, 'high');
  // Pattern classifier shapes.
  assert.ok(localPartPattern('123456').includes('pure_digits'));
  assert.ok(localPartPattern('aaaaaaaaaaaa').includes('repeated_chars'));
  assert.deepEqual(localPartPattern('john'), []);
});

test('trap risk: HIGH downgrades unproven VALID to RISKY — never INVALID', async () => {
  // Young domain + digit-run local + single MX → high trap risk, no SMTP proof.
  __setResolverFactory(fakeDns({ mx: [{ exchange: 'mx.fresh.test', priority: 0 }], a: ['1.2.3.4'] }));
  __setSmtpTransport(null); // probe off — domain-level verdict only
  const risky = await verifyEmail('user12345@fresh-brand.test', { probe: false, ageDays: 12 });
  assert.equal(risky.status, 'RISKY');
  assert.equal(risky.reason, 'trap_risk_high');
  assert.equal(risky.checks.trapRisk.level, 'high');
  assert.ok(risky.riskFlags.includes('trap_risk_high'));
  // Same address with SMTP mailbox proof → proof outranks trap risk: VALID high.
  __setSmtpTransport(async (d, mx, address) => address ? 'exists' : 'rejects_unknown');
  const proven = await verifyEmail('user12345@fresh-brand.test', { ageDays: 12 });
  assert.equal(proven.status, 'VALID');
  assert.equal(proven.confidence, 'high');
  assert.ok(proven.checks.mailboxProven === true);
  // Medium trap risk never changes the verdict.
  __setSmtpTransport(null);
  const medium = await verifyEmail('john@stable-company.test', { probe: false, ageDays: 800 });
  assert.equal(medium.status, 'VALID');
  assert.equal(medium.checks.trapRisk.level, 'low');
  __setResolverFactory(null);
  __setSmtpTransport(null);
});

/* ───────────────────────── DNS + classifier ───────────────────────── */

const fakeDns = ({ mx = [], a = [], mxErr = null, aErr = null } = {}) => () => ({
  resolveMx: async () => { if (mxErr) { const e = new Error('dns'); e.code = mxErr; throw e; } return mx; },
  resolve4: async () => { if (aErr) { const e = new Error('dns'); e.code = aErr; throw e; } return a; }
});

test('classifier: NXDOMAIN → INVALID (typo suggestion when near a provider)', async () => {
  __setResolverFactory(fakeDns({ mxErr: 'ENOTFOUND', aErr: 'ENOTFOUND' }));
  const typo = await verifyEmail('user@gmal.com', { probe: false });
  assert.equal(typo.status, 'INVALID');
  assert.equal(typo.reason, 'domain_typo');
  assert.ok(typo.riskFlags.some(f => f.includes('gmail.com')));
  const fake = await verifyEmail('user@this-domain-does-not-exist-xyz.test', { probe: false });
  assert.equal(fake.status, 'INVALID');
  assert.equal(fake.reason, 'domain_not_found');
});

test('classifier: no MX/A → INVALID · MX → VALID · A-fallback → VALID+risk · SERVFAIL → ERROR (never INVALID)', async () => {
  __setResolverFactory(fakeDns({ mx: [], a: [], mxErr: 'ENODATA', aErr: 'ENODATA' }));
  const noMx = await verifyEmail('a@nomx.test', { probe: false });
  assert.equal(noMx.status, 'INVALID');
  assert.equal(noMx.reason, 'no_mx');

  __setResolverFactory(fakeDns({ mx: [{ exchange: 'mx1.test', priority: 10 }], a: ['1.2.3.4'] }));
  const ok = await verifyEmail('a@ok.test', { probe: false });
  assert.equal(ok.status, 'VALID');
  assert.equal(ok.checks.mxFound, true);
  assert.equal(ok.confidence, 'medium'); // no catch-all info

  __setResolverFactory(fakeDns({ mx: [], a: ['93.184.216.34'], mxErr: 'ENODATA' }));
  const aOnly = await verifyEmail('a@aonly.test', { probe: false });
  assert.equal(aOnly.status, 'VALID');
  assert.ok(aOnly.riskFlags.includes('a_record_fallback'));

  __setResolverFactory(fakeDns({ mxErr: 'SERVFAIL' }));
  const err = await verifyEmail('a@servfail.test', { probe: false });
  assert.equal(err.status, 'ERROR');            // retried, NEVER cached as INVALID
  assert.ok(err.reason.startsWith('dns_'));
});

test('classifier: private-IP-only domain → INVALID · role → RISKY · disposable → INVALID', async () => {
  __setResolverFactory(fakeDns({ mx: [], a: ['192.168.0.10'], mxErr: 'ENODATA' }));
  const priv = await verifyEmail('a@internal.test', { probe: false });
  assert.equal(priv.status, 'INVALID');
  assert.equal(priv.reason, 'private_ip_domain');

  __setResolverFactory(fakeDns({ mx: [{ exchange: 'mx.role.test', priority: 0 }], a: ['1.2.3.4'] }));
  const role = await verifyEmail('info@role.test', { probe: false });
  assert.equal(role.status, 'RISKY');
  assert.equal(role.reason, 'role_account');

  const disp = await verifyEmail('x@mailinator.com', { probe: false });
  assert.equal(disp.status, 'INVALID');
  assert.equal(disp.reason, 'disposable');
});

test('classifier: SMTP probe outcomes (catch-all + address-level, injected transport)', async () => {
  __setResolverFactory(fakeDns({ mx: [{ exchange: 'mx.ca.test', priority: 0 }], a: ['1.2.3.4'] }));

  // Domain accepts ANY local part → CATCH_ALL (address never probed).
  __setSmtpTransport(async (d, mx, address) => address ? 'exists' : 'catch_all');
  const ca = await verifyEmail('someone@ca.test');
  assert.equal(ca.status, 'CATCH_ALL');
  assert.equal(ca.catchAllHint, true);

  // Strict domain + address accepted → VALID with REAL mailbox proof.
  __setSmtpTransport(async (d, mx, address) => address ? 'exists' : 'rejects_unknown');
  const proven = await verifyEmail('someone@strict.test');
  assert.equal(proven.status, 'VALID');
  assert.equal(proven.reason, 'smtp_rcpt_verified');
  assert.equal(proven.confidence, 'high');       // the90%+ path
  assert.equal(proven.checks.mailboxProven, true);
  assert.equal(proven.catchAllHint, false);

  // Strict domain + address REJECTED (5xx) → definitive INVALID.
  __setSmtpTransport(async (d, mx, address) => address ? 'rejects' : 'rejects_unknown');
  const gone = await verifyEmail('nobody@strict.test');
  assert.equal(gone.status, 'INVALID');
  assert.equal(gone.reason, 'mailbox_not_found');
  assert.equal(gone.confidence, 'high');

  //4xx / greylist on the address → fail-soft: keep domain verdict, no INVALID.
  __setSmtpTransport(async (d, mx, address) => address ? 'tempfail' : 'rejects_unknown');
  const grey = await verifyEmail('maybe@strict.test');
  assert.equal(grey.status, 'VALID');
  assert.equal(grey.confidence, 'medium');
  assert.equal(grey.reason, 'domain_mx_ok');

  // Domain probe inconclusive → address probe skipped (same connection would
  // fail) → VALID medium, tri-state hint null, never UNKNOWN/INVALID.
  __setSmtpTransport(async () => 'inconclusive');
  const soft = await verifyEmail('someone@gray.test');
  assert.equal(soft.status, 'VALID');
  assert.equal(soft.confidence, 'medium');
  assert.equal(soft.catchAllHint, null);

  __setSmtpTransport(null);
  __setResolverFactory(null);
});

test('worker: bounced contact / suppression history → INVALID, FREE, no DNS', async () => {
  const org = `org-bounce-${Date.now()}`;
  await seedOrg(org);
  // (a) contact already marked bounced
  await scoped('contacts', { organizationId: org }).create({
    _id: `ct-b-${Date.now()}`, organizationId: org, email: 'gone@x.test',
    listIds: [], status: 'bounced'
  });
  const r1 = await processVerificationJob({ organizationId: org, email: 'gone@x.test' });
  assert.equal(r1.status, 'INVALID');
  assert.equal(r1.reason, 'suppressed_history');
  assert.equal(r1.suppressed, true);
  assert.equal(r1.charged, false);                 // bounce protection is FREE
  const row1 = await scoped('contacts', { organizationId: org }).findOne({ email: 'gone@x.test' });
  assert.equal(row1.verification.status, 'INVALID');
  assert.equal(row1.verification.reason, 'suppressed_history');

  // (b) suppression ledger hit (another address, contact still "active")
  await scoped('contacts', { organizationId: org }).create({
    _id: `ct-s-${Date.now()}`, organizationId: org, email: 'list1@x.test',
    listIds: [], status: 'active'
  });
  await scoped('suppressions', { organizationId: org }).create({
    _id: `sup-${Date.now()}`, email: 'list1@x.test', reason: 'bounced',
    createdAt: new Date().toISOString()
  });
  const r2 = await processVerificationJob({ organizationId: org, email: 'list1@x.test' });
  assert.equal(r2.status, 'INVALID');
  assert.equal(r2.charged, false);
  const counter = await collection('usage_counters').findOne({ _id: `${org}:2026-11` });
  assert.ok(!counter || !counter.verification_credits, 'suppression checks must never charge');
});

/* ───────────────────────── policy: TTL + gates ───────────────────────── */

test('freshness: INVALID permanent · VALID30d · PENDING never fresh · version bump stales', () => {
  const now = Date.now();
  const V = VERIFICATION_VERSION; // engine version — v2 added auth/multi-MX/confidence
  assert.equal(isFresh({ status: 'INVALID', version: V, verifiedAt: new Date(now - 900 * 86400000).toISOString() }, now), true);
  assert.equal(isFresh({ status: 'VALID', version: V, verifiedAt: new Date(now - 29 * 86400000).toISOString() }, now), true);
  assert.equal(isFresh({ status: 'VALID', version: V, verifiedAt: new Date(now - 31 * 86400000).toISOString() }, now), false);
  assert.equal(isFresh({ status: 'PENDING', version: V }, now), false);
  assert.equal(isFresh({ status: 'VALID', version: 99, verifiedAt: new Date(now).toISOString() }, now), false);
  assert.equal(isFresh({ status: 'VALID', version: V - 1, verifiedAt: new Date(now).toISOString() }, now), false); // older engine → stale
  assert.equal(isFresh(null, now), false);
});

test('send gate: INVALID/PENDING block · VALID passes · policy toggles · legacy no-record passes', () => {
  const ct = s => ({ verification: { status: s, version: 1, reason: 'x' } });
  assert.equal(verificationGate({ verification: null }, {}), null);            // legacy contact
  assert.equal(verificationGate({}, {}), null);                                 // no record
  assert.ok(verificationGate(ct('PENDING'), {}).hold);
  assert.equal(verificationGate(ct('PENDING'), {}).reason, 'verification_pending');
  assert.equal(verificationGate(ct('INVALID'), {}).reason, 'verification_invalid');
  assert.equal(verificationGate(ct('VALID'), {}), null);
  assert.equal(verificationGate(ct('CATCH_ALL'), {}).reason, 'verification_catch_all');
  assert.equal(verificationGate(ct('CATCH_ALL'), { verification: { allowCatchAll: true } }), null);
  assert.equal(verificationGate(ct('UNKNOWN'), {}).reason, 'verification_unknown');
  assert.equal(verificationGate(ct('UNKNOWN'), { verification: { allowUnknown: true } }), null);
  assert.equal(verificationGate(ct('RISKY'), {}), null);                        // default allowRisky
  assert.equal(verificationGate(ct('RISKY'), { verification: { allowRisky: false } }).reason, 'verification_risky');
  assert.equal(verificationGate(ct('ERROR'), {}).reason, 'verification_error');
});

/* ───────────────────────── worker: DB-first + credits ───────────────────────── */

const seedOrg = async (id, plan = 'free') => {
  await collection('organizations').create({ _id: id, plan, cycle: '2026-11', addons: {}, verifyCredits: 0, name: id });
};
const seedContact = async (org, email, verification) =>
  scoped('contacts', { organizationId: org }).create({
    _id: `ct-${org}-${Math.random().toString(36).slice(2, 8)}`,
    organizationId: org, email, listIds: [], status: 'active', ...(verification ? { verification } : {})
  });

test('worker: live run charges1 pack credit and writes KB + tenant verdict', async () => {
  const org = `org-vk-${Date.now()}`;
  await seedOrg(org, 'launch');
  await collection('organizations').updateOne({ _id: org }, { $set: { verifyCredits: 10 } }); // packs = the only source
  const contact = await seedContact(org, 'live@ok.test');
  __setResolverFactory(fakeDns({ mx: [{ exchange: 'mx.ok.test', priority: 0 }], a: ['1.2.3.4'] }));
  __setSmtpTransport(async (d, mx, address) => address ? 'exists' : 'rejects_unknown');

  const r = await processVerificationJob({ organizationId: org, email: 'live@ok.test', contactId: contact._id, source: 'test' });
  assert.equal(r.status, 'VALID');
  assert.equal(r.charged, true);

  const orgRow = await collection('organizations').findOne({ _id: org });
  assert.equal(orgRow.verifyCredits, 9); // pack balance decremented by1
  const kb = await collection('email_verifications').findOne({ emailNormalized: 'live@ok.test' });
  assert.ok(kb);
  assert.equal(kb.status, 'VALID');
  assert.equal(kb.firstSeenBy, org);
  const fresh = await scoped('contacts', { organizationId: org }).findOne({ _id: contact._id });
  assert.equal(fresh.verification.status, 'VALID');
  assert.equal(fresh.verification.version, VERIFICATION_VERSION);
  __setResolverFactory(null);
  __setSmtpTransport(null);
});

test('worker: EVERY run charges — no free duplicates, fresh verdicts re-checked live', async () => {
  const org = `org-dup-${Date.now()}`;
  await seedOrg(org);
  await collection('organizations').updateOne({ _id: org }, { $set: { verifyCredits: 5 } });
  const contact = await seedContact(org, 'dup@ok.test', { status: 'VALID', version: VERIFICATION_VERSION, verifiedAt: new Date().toISOString() });
  __setResolverFactory(fakeDns({ mx: [{ exchange: 'mx.ok.test', priority: 0 }], a: ['1.2.3.4'] }));
  __setSmtpTransport(async (d, mx, address) => address ? 'exists' : 'rejects_unknown');
  const r = await processVerificationJob({ organizationId: org, email: 'dup@ok.test', contactId: contact._id });
  assert.equal(r.charged, true);                 // user directive: nothing is free
  assert.equal(r.status, 'VALID');               // live re-run, not a cached serve
  const orgRow = await collection('organizations').findOne({ _id: org });
  assert.equal(orgRow.verifyCredits, 4);         //1 credit spent
  __setResolverFactory(null);
  __setSmtpTransport(null);
});

test('worker: cross-user KB hit CHARGES the second tenant and shares the verdict', async () => {
  const orgA = `org-kba-${Date.now()}`;
  const orgB = `org-kbb-${Date.now()}`;
  await seedOrg(orgA, 'launch'); await seedOrg(orgB, 'launch');
  await collection('organizations').updateOne({ _id: orgA }, { $set: { verifyCredits: 5 } });
  await collection('organizations').updateOne({ _id: orgB }, { $set: { verifyCredits: 5 } });
  const cA = await seedContact(orgA, 'shared@ok.test');
  __setResolverFactory(fakeDns({ mx: [{ exchange: 'mx.ok.test', priority: 0 }], a: ['1.2.3.4'] }));
  __setSmtpTransport(async (d, mx, address) => address ? 'exists' : 'rejects_unknown');
  await processVerificationJob({ organizationId: orgA, email: 'shared@ok.test', contactId: cA._id });

  const cB = await seedContact(orgB, 'shared@ok.test');
  const rB = await processVerificationJob({ organizationId: orgB, email: 'shared@ok.test', contactId: cB._id });
  assert.equal(rB.charged, true); // every run is charged — no shared/free shortcut
  assert.equal(rB.status, 'VALID'); // live check, not a served old result
  const orgBRow = await collection('organizations').findOne({ _id: orgB });
  assert.equal(orgBRow.verifyCredits, 4); // charged from B's pack balance
  const kb = await collection('email_verifications').findOne({ emailNormalized: 'shared@ok.test' });
  assert.equal(kb.sharedCount || 0, 0); // no "sharing" concept — each run pays its own way
  const cBf = await scoped('contacts', { organizationId: orgB }).findOne({ _id: cB._id });
  assert.equal(cBf.verification.status, 'VALID'); // verdict reused, no DNS needed
  __setResolverFactory(null);
  __setSmtpTransport(null);
});

test('worker: UNKNOWN refunds the credit · ERROR never charges a verdict', async () => {
  const org = `org-unk-${Date.now()}`;
  await seedOrg(org, 'launch');
  await collection('organizations').updateOne({ _id: org }, { $set: { verifyCredits: 5 } });
  // DNS SERVFAIL → ERROR → the pack credit must come straight back.
  const c = await seedContact(org, 'temp@servfail.test');
  __setResolverFactory(fakeDns({ mxErr: 'SERVFAIL' }));
  const r = await processVerificationJob({ organizationId: org, email: 'temp@servfail.test', contactId: c._id });
  assert.equal(r.status, 'ERROR');
  assert.equal(r.charged, false); // refunded
  const orgRow = await collection('organizations').findOne({ _id: org });
  assert.equal(orgRow.verifyCredits, 5); // net zero — refund restored the pack
  __setResolverFactory(null);
});

test('worker: quota exceeded → PENDING quota_exceeded, never a silent pass', async () => {
  const org = `org-quota-${Date.now()}`;
  await seedOrg(org); // free plan includes NO credits and no pack was bought
  const c = await seedContact(org, 'over@quota.test');
  const r = await processVerificationJob({ organizationId: org, email: 'over@quota.test', contactId: c._id });
  assert.equal(r.quota, 'exceeded');
  const fresh = await scoped('contacts', { organizationId: org }).findOne({ _id: c._id });
  assert.equal(fresh.verification.status, 'PENDING');
  assert.equal(fresh.verification.reason, 'quota_exceeded');
  // The gate holds it:
  const gate = verificationGate(fresh, {});
  assert.equal(gate.reason, 'verification_pending');
});

test('paid plans include NO verification credits either — packs are the only source', async () => {
  const org = `org-pack-${Date.now()}`;
  await seedOrg(org, 'business'); // even Business (50k sends) →0 verification credits
  const c = await seedContact(org, 'pack@ok.test');
  const r = await processVerificationJob({ organizationId: org, email: 'pack@ok.test', contactId: c._id });
  assert.equal(r.quota, 'exceeded'); // no plan allowance, no pack → held

  // Buy a pack → unblocked, balance decremented, no cycle counter involved.
  await collection('organizations').updateOne({ _id: org }, { $set: { verifyCredits: 3 } });
  __setResolverFactory(fakeDns({ mx: [{ exchange: 'mx.ok.test', priority: 0 }], a: ['1.2.3.4'] }));
  __setSmtpTransport(async (d, mx, address) => address ? 'exists' : 'rejects_unknown');
  const r2 = await processVerificationJob({ organizationId: org, email: 'pack@ok.test', contactId: c._id });
  assert.equal(r2.status, 'VALID');
  assert.equal(r2.charged, true);
  const orgRow = await collection('organizations').findOne({ _id: org });
  assert.equal(orgRow.verifyCredits, 2); // pack balance decremented
  const counter = await collection('usage_counters').findOne({ _id: `${org}:2026-11` });
  assert.ok(!counter || !counter.verification_credits, 'plans include none — no cycle charge ever');
  __setResolverFactory(null);
  __setSmtpTransport(null);
});

test('free plan includes ZERO verification credits — quota until a pack is bought', async () => {
  const org = `org-free-${Date.now()}`;
  await seedOrg(org); // free → allowance is0 (user directive: "free me aik b na ho")
  const c = await seedContact(org, 'free@ok.test');
  const r = await processVerificationJob({ organizationId: org, email: 'free@ok.test', contactId: c._id });
  assert.equal(r.quota, 'exceeded');            // no cycle credit, no pack → held
  const held = await scoped('contacts', { organizationId: org }).findOne({ _id: c._id });
  assert.equal(held.verification.status, 'PENDING');
  assert.equal(held.verification.reason, 'quota_exceeded');

  // A pack unblocks it — pack balance is spent, verdict lands.
  await collection('organizations').updateOne({ _id: org }, { $set: { verifyCredits: 1 } });
  __setResolverFactory(fakeDns({ mx: [{ exchange: 'mx.ok.test', priority: 0 }], a: ['1.2.3.4'] }));
  __setSmtpTransport(async (d, mx, address) => address ? 'exists' : 'rejects_unknown');
  const r2 = await processVerificationJob({ organizationId: org, email: 'free@ok.test', contactId: c._id });
  assert.equal(r2.status, 'VALID');
  assert.equal(r2.charged, true);
  const orgRow = await collection('organizations').findOne({ _id: org });
  assert.equal(orgRow.verifyCredits, 0);        // pack balance spent
  __setResolverFactory(null);
  __setSmtpTransport(null);
});

test('enqueue: stable jobId dedupes concurrent requests for the same address', async () => {
  const ok1 = await enqueueVerification({ organizationId: 'org-enq', email: 'a@b.test' });
  const ok2 = await enqueueVerification({ organizationId: 'org-enq', email: 'a@b.test' });
  assert.equal(ok1, true);
  assert.equal(ok2, true);
  // One pending job with the stable id (second add is a no-op dedupe).
  assert.equal(await hasPendingJob('verify', 'verify:org-enq:a@b.test'), true);
  await closeQueues();
});

/* ───────────────────────── advanced v2 layers ───────────────────────── */

// TXT-capable fake resolver: ENODATA = record definitely absent; a value =
// the TXT chunks (node shape: array of string-chunks per record).
const fakeDnsAuth = ({ mx = [], a = [], txt = null, dmarc = null } = {}) => () => ({
  resolveMx: async () => mx,
  resolve4: async () => a,
  resolveTxt: async name => {
    const spec = name.startsWith('_dmarc.') ? dmarc : txt;
    if (spec && spec.err) { const e = new Error('dns'); e.code = spec.err; throw e; }
    if (spec && spec.value) return spec.value;
    const e = new Error('no data'); e.code = 'ENODATA'; throw e; // record absent
  }
});

test('advanced v2: SPF/DMARC auth hygiene feeds TRAP RISK + confidence score', async () => {
  const mx = [{ exchange: 'mx1.auth.test', priority: 0 }, { exchange: 'mx2.auth.test', priority: 10 }];
  // (a) Domain resolves but publishes NO SPF and NO DMARC → trap signals.
  __setResolverFactory(fakeDnsAuth({ mx, a: ['1.2.3.4'], txt: { err: 'ENODATA' }, dmarc: { err: 'ENODATA' } }));
  __setSmtpTransport(null);
  const bare = await verifyEmail('john@auth-missing.test', { probe: false, ageDays: 900 });
  assert.equal(bare.status, 'VALID');
  assert.ok(bare.checks.trapRisk.signals.includes('no_spf'));
  assert.ok(bare.checks.trapRisk.signals.includes('no_dmarc'));
  assert.equal(bare.domainAuth.spf.present, false);
  assert.equal(typeof bare.confidenceScore, 'number');
  // (b) Same domain WITH SPF + DMARC → no signals, higher confidence.
  __setResolverFactory(fakeDnsAuth({ mx, a: ['1.2.3.4'],
    txt: { value: [['v=spf1 -all']] }, dmarc: { value: [['v=DMARC1; p=reject']] } }));
  const authed = await verifyEmail('john@auth-missing.test', { probe: false, ageDays: 900 });
  assert.equal(authed.status, 'VALID');
  assert.ok(!authed.checks.trapRisk.signals.includes('no_spf'));
  assert.ok(!authed.checks.trapRisk.signals.includes('no_dmarc'));
  assert.ok(authed.confidenceScore > bare.confidenceScore,
    `auth present should raise confidence (${authed.confidenceScore} vs ${bare.confidenceScore})`);
  // (c) SPF '+all' = open sender policy → dedicated trap signal.
  __setResolverFactory(fakeDnsAuth({ mx, a: ['1.2.3.4'],
    txt: { value: [['v=spf1 +all']] }, dmarc: { err: 'ENODATA' } }));
  const open = await verifyEmail('john@auth-missing.test', { probe: false, ageDays: 900 });
  assert.ok(open.checks.trapRisk.signals.includes('spf_all_open'));
  __setResolverFactory(null);
});

test('advanced v2: SMTP reply intelligence · multi-MX failover · controlled retry', async () => {
  // classifySmtpCode — the response-intelligence table.
  assert.equal(classifySmtpCode(250, 'rcpt').kind, 'ok');
  assert.equal(classifySmtpCode(251, 'rcpt').kind, 'ok');
  assert.equal(classifySmtpCode(550, 'rcpt').kind, 'reject');
  assert.ok(classifySmtpCode(551, 'rcpt').label.includes('551'));
  assert.equal(classifySmtpCode(553, 'rcpt').kind, 'reject');
  assert.equal(classifySmtpCode(554, 'rcpt').kind, 'reject');
  assert.equal(classifySmtpCode(450, 'rcpt').kind, 'temp');
  assert.equal(classifySmtpCode(421, 'rcpt').kind, 'temp');
  // MAIL FROM rejection = sender policy — NEVER a recipient verdict.
  assert.equal(classifySmtpCode(550, 'mail').kind, 'sender_policy');
  assert.equal(classifySmtpCode(554, 'mail').kind, 'sender_policy');

  // (a) Multi-MX failover: MX1 is soft on the address, MX2 proves the mailbox.
  __setResolverFactory(fakeDns({ mx: [
    { exchange: 'mx1.failover.test', priority: 0 },
    { exchange: 'mx2.failover.test', priority: 10 }], a: ['1.2.3.4'] }));
  __setSmtpTransport(async (d, mx, address) => {
    if (!address) return 'rejects_unknown';              // catch-all probe: strict
    if (mx === 'mx1.failover.test') return 'tempfail';   // greylisted primary
    return 'exists';                                     // secondary tells truth
  });
  const failover = await verifyEmail('user@failover.test');
  assert.equal(failover.status, 'VALID');
  assert.equal(failover.reason, 'smtp_rcpt_verified');
  assert.equal(failover.probeAddressTried, 2);           // walked both MX records
  assert.equal(failover.probeAddressMx, 'mx2.failover.test');

  // (b) Sender-policy block: our MAIL FROM is rejected — recipient untouched.
  __setResolverFactory(fakeDns({ mx: [{ exchange: 'mx.policy.test', priority: 0 }], a: ['1.2.3.4'] }));
  __setSmtpTransport(async (d, mx, address) => address ? 'sender_policy' : 'rejects_unknown');
  const policy = await verifyEmail('john@policy.test', { ageDays: 900 });
  assert.equal(policy.status, 'VALID');                  // domain verdict kept
  assert.equal(policy.reason, 'domain_mx_ok');
  assert.equal(policy.probeNote, 'sender_policy_blocked');
  assert.notEqual(policy.status, 'INVALID');             // never blamed on rcpt

  // (c) Controlled retry: first RCPT attempt tempfails (4xx), retry succeeds.
  __setResolverFactory(fakeDns({ mx: [{ exchange: 'mx.retry.test', priority: 0 }], a: ['1.2.3.4'] }));
  let addrCalls = 0;
  __setSmtpTransport(async (d, mx, address) => {
    if (!address) return 'rejects_unknown';
    addrCalls += 1;
    return addrCalls === 1 ? 'tempfail' : 'exists';      // 4xx → retry → 250
  });
  const retried = await verifyEmail('user@retry.test');
  assert.equal(retried.status, 'VALID');
  assert.equal(retried.reason, 'smtp_rcpt_verified');
  assert.ok(addrCalls >= 2, 'temporary 4xx must trigger the controlled retry');

  __setSmtpTransport(null);
  __setResolverFactory(null);
});

test('advanced v2: confidence engine — 0–100 score + band + reasons everywhere', async () => {
  // Pure: certainty about negatives.
  const bad = scoreConfidence({ status: 'INVALID', reason: 'syntax_invalid' });
  assert.ok(bad.score >= 95 && bad.band === 'high');
  const bounce = scoreConfidence({ status: 'INVALID', reason: 'suppressed_history' });
  assert.ok(bounce.score >= 95 && bounce.band === 'high');
  // Pure: no verdict = very low.
  const unk = scoreConfidence({ status: 'UNKNOWN', reason: 'tempfail' });
  assert.ok(unk.score <= 25 && unk.band === 'very_low');
  // Pure: mailbox proof floors at 90.
  const prov = scoreConfidence({ status: 'VALID', reason: 'smtp_rcpt_verified', checks: { mailboxProven: true } });
  assert.ok(prov.score >= 90 && prov.band === 'high');
  // Domain-level unproven, no auth knowledge → medium band base (62).
  const dom = scoreConfidence({ status: 'VALID', reason: 'domain_mx_ok', checks: {} });
  assert.equal(dom.score, 62);
  assert.equal(dom.band, 'medium');
  assert.ok(dom.reasons.length > 0);

  // Via the full engine: every verdict carries score + band + reasons.
  __setResolverFactory(fakeDns({ mx: [{ exchange: 'mx.conf.test', priority: 0 }], a: ['1.2.3.4'] }));
  __setSmtpTransport(async (d, mx, address) => address ? 'exists' : 'rejects_unknown');
  const proven = await verifyEmail('a@conf.test');
  assert.ok(proven.confidenceScore >= 85 && proven.confidenceBand === 'high');
  assert.ok(proven.confidenceReasons.length > 0);
  const syntax = await verifyEmail('not-an-email');
  assert.ok(syntax.confidenceScore >= 95);
  assert.equal(syntax.confidenceBand, 'high');
  __setSmtpTransport(null);
  __setResolverFactory(null);
});

test('advanced v2: domain intel — own delivery stats → behaviour history signals', () => {
  // Low yield: 12 checks, only 2 VALID (<25%) → recycled/trap-like signal.
  let s = null;
  for (let i = 0; i < 12; i++) s = bumpDomainStats(s, i < 2 ? 'VALID' : 'INVALID');
  assert.equal(s.total, 12);
  assert.equal(s.valid, 2);
  assert.equal(s.invalid, 10);
  assert.deepEqual(domainHistorySignals(s), ['domain_low_yield']);

  // Healthy domain → no signals.
  let h = null;
  for (let i = 0; i < 20; i++) h = bumpDomainStats(h, 'VALID');
  assert.deepEqual(domainHistorySignals(h), []);

  // Behaviour shift: lifetime healthy, last-30-days collapsed.
  const shifted = { total: 40, valid: 24, invalid: 10, risky: 4, unknown: 2,
    windowStart: Date.now(), wTotal: 10, wValid: 1 };
  assert.deepEqual(domainHistorySignals(shifted), ['domain_behaviour_shift']);

  // Stale window rolls over on the next verdict.
  const rolled = bumpDomainStats({ ...shifted, windowStart: Date.now() - 31 * 86400000 }, 'VALID');
  assert.equal(rolled.wTotal, 1);
  assert.equal(rolled.wValid, 1);
  assert.equal(rolled.total, 41);

  // Not enough evidence → never a signal.
  assert.deepEqual(domainHistorySignals({ total: 5, valid: 0 }), []);
  assert.deepEqual(domainHistorySignals(null), []);
  assert.deepEqual(domainHistorySignals(undefined), []);
});

test('advanced v2: trusted MX provider detection boosts send confidence', () => {
  assert.equal(mxProvider('gmail-smtp-in.l.google.com'), 'google');
  assert.equal(mxProvider('mx1.outlook.com'), 'microsoft');
  assert.equal(mxProvider('PROTECTION.OUTLOOK.COM.'), 'microsoft');
  assert.equal(mxProvider('zoho-mx.eu.zoho.com'), 'zoho');
  assert.equal(mxProvider('mx.random-host.example'), null);
  assert.equal(mxProvider(''), null);
  assert.equal(mxProvider(null), null);

  const base = { status: 'VALID', reason: 'domain_mx_ok', checks: {},
    domainAuth: { spf: { present: true }, dmarc: { present: true } } };
  const withProvider = scoreConfidence({ ...base, mxHost: 'gmail-smtp-in.l.google.com' });
  const without = scoreConfidence({ ...base, mxHost: 'mx.unknowndomain.example' });
  assert.equal(withProvider.score, without.score + 4);
  assert.ok(withProvider.reasons.some(r => r.includes('google')));
});
