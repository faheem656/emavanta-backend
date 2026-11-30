/**
 * MailVeri verification engine (R40) — the paid deep-proof pipeline:
 *  - client: decisive statuses map, UNKNOWN/HTTP/network errors always fall
 *    back to the free local probes (never a dead end), semaphore ≤ 4 in flight,
 *  - classifier: every MailVeri status → the right verdict + engine stamp,
 *    local SMTP never runs on a decisive answer, HIGH trap risk still wins,
 *    no-key behavior is byte-identical to the old local pipeline,
 *  - config: encrypted-at-rest key, masked output, spend/balance recording,
 *  - integration: a real worker run stamps the contact with engine + quality
 *    and records the spend in platform settings.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URI; // in-memory store
delete process.env.MAILVERI_API_KEY; // config must come from the DB in these tests

const { collection, scoped } = await import('../packages/database/store.js');
const { closeQueues } = await import('../packages/queue/index.js');
const { verifyEmail, __setResolverFactory, __setSmtpTransport, __setRdapLookup,
  verifyMailVeri, __setMailveriFetch, __mailveriInFlight } =
  await import('../packages/email-verification/index.js');
const { processVerificationJob } = await import('../apps/api/src/workers/emailVerificationWorker.js');
const { getEngineConfig, saveEngineConfig, recordEngineUse, maskKey } =
  await import('../apps/api/src/services/verificationEngine.js');

// Trap-risk age lookups must never touch the network in tests.
__setRdapLookup(async () => null);
after(async () => {
  await closeQueues();
  __setResolverFactory(null); __setSmtpTransport(null); __setMailveriFetch(null);
  await saveEngineConfig({ mode: 'local', clearKey: true }).catch(() => {});
});

const wait = ms => new Promise(r => setTimeout(r, ms));
const seedOrg = async (id, verifyCredits = 0) => {
  await collection('organizations').create({ _id: id, plan: 'free', cycle: '2026-11', addons: {}, verifyCredits, name: id });
};
const seedContact = async (org, email) =>
  scoped('contacts', { organizationId: org }).create({
    _id: `ct-${org}-${Math.random().toString(36).slice(2, 8)}`,
    organizationId: org, email, listIds: [], status: 'active'
  });
const fakeDns = () => () => ({
  resolveMx: async () => [{ exchange: 'mx.ok.test', priority: 0 }],
  resolve4: async () => ['1.2.3.4']
});
// Local fallback vocabulary: catch-all probe → 'rejects_unknown'; address
// probe → 'rejects' only for addresses starting with "nope", else 'exists'.
const smtpStrict = async (domain, mx, address) => {
  if (!address) return 'rejects_unknown';
  return String(address).startsWith('nope') ? 'rejects' : 'exists';
};
const mvOk = (status, extra = {}) => async () => ({
  ok: true, status: 200,
  json: async () => ({ error: 0, status, mail: 'x@y.test', balance: 900, credits_used: 1, quality_score: 88, ...extra })
});

/* ── 1) Client ─────────────────────────────────────────────────────────── */

test('MailVeri client: decisive status, UNKNOWN, HTTP 500, network error, no key', async () => {
  __setMailveriFetch(mvOk('VALID'));
  const v = await verifyMailVeri('a@b.test', { apiKey: 'k' });
  assert.equal(v.decided, true);
  assert.equal(v.mvStatus, 'VALID');
  assert.equal(v.qualityScore, 88);
  assert.equal(v.balance, 900);
  assert.equal(v.creditsUsed, 1);

  __setMailveriFetch(mvOk('UNKNOWN'));
  const u = await verifyMailVeri('a@b.test', { apiKey: 'k' });
  assert.equal(u.decided, false);
  assert.equal(u.fallback, true);
  assert.equal(u.error, 'mailveri_unknown');

  __setMailveriFetch(async () => ({ ok: false, status: 500, json: async () => ({}) }));
  const h = await verifyMailVeri('a@b.test', { apiKey: 'k' });
  assert.equal(h.fallback, true);
  assert.equal(h.error, 'http_500');

  __setMailveriFetch(async () => { throw new Error('net down'); });
  const n = await verifyMailVeri('a@b.test', { apiKey: 'k' });
  assert.equal(n.fallback, true);
  assert.equal(n.error, 'net down');

  const noKey = await verifyMailVeri('a@b.test', {});
  assert.equal(noKey.fallback, true);
  assert.equal(noKey.error, 'not_configured');
  __setMailveriFetch(null);
});

test('MailVeri semaphore: never more than 4 calls in flight, always released', async () => {
  let peak = 0;
  __setMailveriFetch(async () => {
    peak = Math.max(peak, __mailveriInFlight());
    await wait(25);
    return { ok: true, status: 200, json: async () => ({ error: 0, status: 'VALID', balance: 1, credits_used: 1 }) };
  });
  await Promise.all(Array.from({ length: 12 }, (_, i) => verifyMailVeri(`s${i}@b.test`, { apiKey: 'k' })));
  assert.ok(peak <= 4, `peak in-flight ${peak} must be ≤ 4 (MailVeri standard cap)`);
  assert.equal(__mailveriInFlight(), 0, 'semaphore fully released after the wave');
  __setMailveriFetch(null);
});

/* ── 2) Classifier mapping ─────────────────────────────────────────────── */

test('classifier: every MailVeri status maps to the right verdict + engine stamp', async () => {
  __setResolverFactory(fakeDns());
  __setSmtpTransport(smtpStrict);
  const opts = { mailveri: { apiKey: 'k' } };
  const cases = [
    ['VALID', 'VALID', 'mailveri_verified'],
    ['INVALID', 'INVALID', 'mailbox_not_found'],
    ['DISPOSABLE', 'INVALID', 'disposable'],
    ['ROLE_ACCOUNT', 'RISKY', 'role_account'],
    ['CATCH_ALL', 'CATCH_ALL', 'catch_all'],
    ['FULL_INBOX', 'RISKY', 'mailbox_full']
  ];
  for (const [mvStatus, status, reason] of cases) {
    __setMailveriFetch(mvOk(mvStatus));
    const v = await verifyEmail(`probe${mvStatus}@mv.test`, opts);
    assert.equal(v.status, status, `${mvStatus} → expected ${status}, got ${v.status}`);
    assert.equal(v.reason, reason, `${mvStatus} reason`);
    assert.equal(v.engine, 'mailveri', `${mvStatus} must stamp the engine`);
    assert.equal(v.mailveri?.status, mvStatus);
    assert.equal(v.mailveri?.qualityScore, 88);
    if (mvStatus === 'VALID') assert.equal(v.checks.mailboxProven, true);
    if (mvStatus === 'CATCH_ALL') assert.equal(v.catchAllHint, true);
  }
  // A decisive answer must never touch local SMTP — the transport throws.
  __setSmtpTransport(async () => { throw new Error('local SMTP must not run when MailVeri decides'); });
  __setMailveriFetch(mvOk('VALID'));
  const v2 = await verifyEmail('quiet@mv.test', opts);
  assert.equal(v2.status, 'VALID');
  assert.equal(v2.engine, 'mailveri');
  __setMailveriFetch(null);
  __setResolverFactory(null); __setSmtpTransport(null);
});

test('classifier: UNKNOWN falls through to the local SMTP probes (free fallback)', async () => {
  __setResolverFactory(fakeDns());
  __setSmtpTransport(smtpStrict);
  __setMailveriFetch(mvOk('UNKNOWN'));
  const v = await verifyEmail('nope-fall@fall.test', { mailveri: { apiKey: 'k' } });
  // Local address probe rejects "nope*" → INVALID by local proof.
  assert.equal(v.status, 'INVALID');
  assert.equal(v.reason, 'mailbox_not_found');
  assert.equal(v.engine, undefined, 'engine stamp only on decisive MailVeri answers');
  assert.equal(v.probeRan, true, 'the local SMTP probe ran after the fallback');
  __setMailveriFetch(null);
  __setResolverFactory(null); __setSmtpTransport(null);
});

test('classifier: fetch/network error falls back to the local pipeline', async () => {
  __setResolverFactory(fakeDns());
  __setSmtpTransport(smtpStrict);
  __setMailveriFetch(async () => { throw new Error('net down'); });
  const v = await verifyEmail('good-fall@fall.test', { mailveri: { apiKey: 'k' } });
  assert.equal(v.status, 'VALID'); // strict domain + address exists (local proof)
  assert.equal(v.engine, undefined);
  assert.equal(v.probeRan, true);
  __setMailveriFetch(null);
  __setResolverFactory(null); __setSmtpTransport(null);
});

test('classifier: no key → identical local behavior, no engine stamp', async () => {
  __setResolverFactory(fakeDns());
  __setSmtpTransport(smtpStrict);
  const v = await verifyEmail('good@nokey.test', {});
  assert.equal(v.status, 'VALID');
  assert.equal(v.engine, undefined);
  assert.equal(v.mailveri, undefined);
  // local proof still ran
  assert.equal(v.probeRan, true);
  __setResolverFactory(null); __setSmtpTransport(null);
});

test('classifier: HIGH trap risk outranks MailVeri VALID → RISKY (our risk wins)', async () => {
  // .xyz (suspicious TLD +2) + self-MX (+2) + single MX (+1) → score ≥ 4 = high.
  __setResolverFactory(() => ({
    resolveMx: async () => [{ exchange: 'trapmail.xyz', priority: 0 }],
    resolve4: async () => []
  }));
  __setSmtpTransport(smtpStrict);
  __setMailveriFetch(mvOk('VALID', { quality_score: 95 }));
  const v = await verifyEmail('someone@trapmail.xyz', { mailveri: { apiKey: 'k' } });
  assert.equal(v.checks.trapRisk?.level, 'high', `expected high trap risk, signals: ${v.checks.trapRisk?.signals}`);
  assert.equal(v.status, 'RISKY');
  assert.equal(v.reason, 'trap_risk_high');
  assert.equal(v.engine, 'mailveri', 'engine still recorded — MailVeri answered, our risk filtered it');
  __setMailveriFetch(null);
  __setResolverFactory(null); __setSmtpTransport(null);
});

/* ── 3) Config store ───────────────────────────────────────────────────── */

test('engine config: encrypted key, masked output, spend + balance + low-balance', async () => {
  // Clean start: no doc, no env key → local, not configured.
  let cfg = await getEngineConfig({ fresh: true });
  assert.equal(cfg.mode, 'local');
  assert.equal(cfg.configured, false);
  assert.equal(cfg.active, false);

  // Saving a key turns the engine on.
  cfg = await saveEngineConfig({ apiKey: 'mv_supersecret_key_1234' });
  assert.equal(cfg.mode, 'mailveri');
  assert.equal(cfg.configured, true);
  assert.equal(cfg.active, true);
  assert.equal(cfg.keySource, 'db');
  assert.ok(!JSON.stringify(cfg).includes('mv_supersecret_key_1234'),
    'the raw key must never leave the service');
  assert.ok(cfg.keyMasked.includes('…') && cfg.keyMasked.endsWith('234'),
    `masked key should keep the last 4, got ${cfg.keyMasked}`);

  // Encrypted at rest.
  const row = await collection('platform_settings').findOne({ _id: 'verification_engine' });
  assert.ok(row?.apiKey, 'key stored in platform_settings');
  assert.ok(!row.apiKey.includes('mv_supersecret_key'), 'stored value must be ciphertext');

  // Spend + balance recording.
  await recordEngineUse({ credits: 2, balance: 876 });
  cfg = await getEngineConfig({ fresh: true });
  assert.equal(cfg.spentCredits, 2);
  assert.equal(cfg.balance, 876);
  assert.equal(cfg.lowBalance, false);

  await recordEngineUse({ credits: 1, balance: 480 });
  cfg = await getEngineConfig({ fresh: true });
  assert.equal(cfg.spentCredits, 3);
  assert.equal(cfg.balance, 480);
  assert.equal(cfg.lowBalance, true, 'balance < 500 flags low');
  assert.ok(cfg.lowBalanceSince, 'low-balance moment recorded');

  // Back to local + key removed (must not affect any later test).
  cfg = await saveEngineConfig({ mode: 'local', clearKey: true });
  assert.equal(cfg.active, false);
  assert.equal(cfg.configured, false);
});

test('maskKey never leaks a key', () => {
  assert.equal(maskKey('mv_abcdefghij'), 'mv_a…ghij');
  assert.equal(maskKey('short'), '••••');
  assert.equal(maskKey(''), '••••');
});

/* ── 4) Worker integration ─────────────────────────────────────────────── */

test('worker: engine on → contact stamped engine/quality, spend recorded', async () => {
  const stamp = Date.now();
  const org = `org-mv-${stamp}`;
  await seedOrg(org, 10);
  const email = `ok${stamp}@mvhost.test`;
  const contact = await seedContact(org, email);
  __setResolverFactory(() => ({
    resolveMx: async () => [{ exchange: 'mx.mvhost.test', priority: 0 }],
    resolve4: async () => ['1.2.3.4']
  }));
  __setSmtpTransport(async () => { throw new Error('local SMTP must not run when MailVeri decides'); });
  __setMailveriFetch(mvOk('VALID', { quality_score: 93, balance: 777, credits_used: 1 }));

  await saveEngineConfig({ mode: 'mailveri', apiKey: 'mv_integration_key_999' });
  try {
    const r = await processVerificationJob({ organizationId: org, email, contactId: contact._id, source: 'test' });
    assert.equal(r.status, 'VALID');

    const row = await scoped('contacts', { organizationId: org }).findOne({ _id: contact._id });
    assert.equal(row.verification.status, 'VALID');
    assert.equal(row.verification.reason, 'api_result');
    assert.equal(row.verification.engine, 'mailveri');
    assert.equal(row.verification.qualityScore, 93);

    const cfg = await getEngineConfig({ fresh: true });
    assert.ok(cfg.spentCredits >= 1, `spend must be recorded, got ${cfg.spentCredits}`);
    assert.equal(cfg.balance, 777, 'provider balance snapshot stored');
  } finally {
    await saveEngineConfig({ mode: 'local', clearKey: true });
    __setResolverFactory(null); __setSmtpTransport(null); __setMailveriFetch(null);
  }
});

test('worker: engine off (no key) → ERROR and refund, never local fallback', async () => {
  const stamp = Date.now();
  const org = `org-local-${stamp}`;
  await seedOrg(org, 10);
  const email = `ok${stamp}@localhost.test`;
  const contact = await seedContact(org, email);
  __setResolverFactory(fakeDns());
  __setSmtpTransport(smtpStrict);

  const r = await processVerificationJob({ organizationId: org, email, contactId: contact._id, source: 'test' });
  assert.equal(r.status, 'ERROR');
  assert.equal(r.charged, false);
  assert.equal((await collection('organizations').findOne({ _id: org })).verifyCredits, 10);
  const row = await scoped('contacts', { organizationId: org }).findOne({ _id: contact._id });
  assert.equal(row.verification.engine, 'mailveri');
  assert.equal(row.verification.qualityScore, null);
  __setResolverFactory(null); __setSmtpTransport(null);
});
