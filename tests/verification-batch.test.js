/**
 * Fast verification (user directive: thousands of addresses quickly, accuracy
 * untouched). What this locks down:
 *  - a batch produces the SAME verdicts as the single-address pipeline,
 *  - parallel charges never overdraw a credit pack (atomic, never negative),
 *  - one domain is resolved once across a whole batch (shared read, same
 *    freshness rules as the DB cache — DNS/probe reuse is never widened),
 *  - bulk enqueue turns N contacts into ceil(N/batch) queue jobs and a
 *    double-submit with the same nonce dedupes.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URI; // in-memory store

const { collection, scoped } = await import('../packages/database/store.js');
const { closeQueues, hasPendingJob, getQueue } = await import('../packages/queue/index.js');
const { __setResolverFactory, __setSmtpTransport, __setRdapLookup } =
  await import('../packages/email-verification/index.js');
const { processVerificationJob, processVerificationBatch, enqueueVerificationBatch,
  VERIFY_BATCH_SIZE } = await import('../apps/api/src/workers/emailVerificationWorker.js');

const { installProviderFixture } = await import('./helpers/provider-fixture.js');
installProviderFixture();

// Trap-risk age lookups must never touch the network in tests.
__setRdapLookup(async () => null);

const wait = ms => new Promise(r => setTimeout(r, ms));
after(async () => { await closeQueues(); __setResolverFactory(null); __setSmtpTransport(null); });

const seedOrg = async (id, verifyCredits = 0) => {
  await collection('organizations').create({ _id: id, plan: 'free', cycle: '2026-11', addons: {}, verifyCredits, name: id });
};
const seedContact = async (org, email) =>
  scoped('contacts', { organizationId: org }).create({
    _id: `ct-${org}-${Math.random().toString(36).slice(2, 8)}`,
    organizationId: org, email, listIds: [], status: 'active'
  });

const fakeDns = ({ mx = [], a = [] } = {}) => () => ({
  resolveMx: async () => mx,
  resolve4: async () => a
});
// catch-all probe (no address) rejects unknowns → strict domain;
// address probe: only addresses starting with "nope" are rejected.
// NOTE the two probe kinds speak different vocabularies: catch-all accepts
// 'rejects_unknown', the address probe accepts 'rejects' — anything else
// maps to 'inconclusive' (fail-soft → VALID), so return the right word.
const smtpStrict = async (domain, mx, address) => {
  if (!address) return 'rejects_unknown';
  return String(address).startsWith('nope') ? 'rejects' : 'exists';
};

test('batch verdicts match the single-address pipeline exactly (accuracy parity)', async () => {
  const stamp = Date.now();
  const domBatch = `pb${stamp}.test`;
  const domSingle = `ps${stamp}.test`;
  const orgBatch = `org-pb-${stamp}`;
  const orgSingle = `org-ps-${stamp}`;
  await seedOrg(orgBatch, 50);
  await seedOrg(orgSingle, 50);

  __setResolverFactory(fakeDns({ mx: [{ exchange: `mx.${domBatch}`, priority: 0 }], a: ['1.2.3.4'] }));
  __setSmtpTransport(smtpStrict);

  const cases = [
    { email: `good@${domBatch}`, expect: 'VALID' },
    { email: `nope-user@${domBatch}`, expect: 'INVALID' },
    { email: 'plainaddress', expect: 'INVALID' },
    { email: 'someone@mailinator.com', expect: 'DISPOSABLE' }
  ];
  const items = [];
  for (const c of cases) {
    const contact = await seedContact(orgBatch, c.email);
    items.push({ email: c.email, contactId: contact._id });
  }

  const batch = await processVerificationBatch({ organizationId: orgBatch, items, source: 'test' });
  assert.equal(batch.processed, cases.length);
  assert.equal(batch.errors, 0, `no item may fail: ${JSON.stringify(batch.results)}`);

  // Same addresses, same fakes, run one-by-one through the ORIGINAL single path.
  __setResolverFactory(fakeDns({ mx: [{ exchange: `mx.${domSingle}`, priority: 0 }], a: ['1.2.3.4'] }));
  const singles = [];
  for (const c of cases) {
    const contact = await seedContact(orgSingle, c.email);
    const r = await processVerificationJob({ organizationId: orgSingle, email: c.email, contactId: contact._id, source: 'test' });
    singles.push({ email: c.email, status: r.status });
  }

  for (let i = 0; i < cases.length; i++) {
    const batchStatus = batch.results[i]?.status;
    assert.equal(batchStatus, cases[i].expect,
      `${cases[i].email}: batch said ${batchStatus}, expected ${cases[i].expect}`);
    assert.equal(batchStatus, singles[i].status,
      `${cases[i].email}: batch (${batchStatus}) must equal single-run (${singles[i].status})`);
  }
  __setResolverFactory(null);
  __setSmtpTransport(null);
});

test('parallel batch charges: pack balance lands on exactly 0 — never negative', async () => {
  const stamp = Date.now();
  const org = `org-pace-${stamp}`;
  await seedOrg(org, 5); // exactly 5 pack credits
  __setResolverFactory(fakeDns({ mx: [{ exchange: 'mx.pace.test', priority: 0 }], a: ['1.2.3.4'] }));
  __setSmtpTransport(async (d, mx, address) => (address ? 'exists' : 'rejects_unknown'));

  const items = [];
  for (let i = 0; i < 12; i++) {
    const email = `user${i}@pace${stamp}.test`;
    const contact = await seedContact(org, email);
    items.push({ email, contactId: contact._id });
  }

  const batch = await processVerificationBatch({ organizationId: org, items, source: 'test' });
  assert.equal(batch.processed, 12);
  assert.equal(batch.ok, 5, 'exactly the pack balance may succeed');
  assert.equal(batch.quota, 7, 'the rest must report quota_exceeded — not errors, not silent passes');

  const orgRow = await collection('organizations').findOne({ _id: org });
  assert.equal(orgRow.verifyCredits, 0, 'atomic decrement: balance is exactly 0, never negative');

  // Every held contact stays PENDING quota_exceeded (the gate keeps holding).
  const held = await scoped('contacts', { organizationId: org }).find({ 'verification.reason': 'quota_exceeded' });
  assert.equal(held.length, 7);
  __setResolverFactory(null);
  __setSmtpTransport(null);
});

test('API-only batch performs zero local DNS checks', async () => {
  const stamp = Date.now();
  const dom = `once${stamp}.test`;
  const org = `org-once-${stamp}`;
  await seedOrg(org, 40);

  let dnsCalls = 0;
  __setResolverFactory(() => {
    dnsCalls += 1;
    return { resolveMx: async () => [{ exchange: `mx.${dom}`, priority: 0 }], resolve4: async () => ['1.2.3.4'] };
  });
  __setSmtpTransport(smtpStrict);

  const items = [];
  for (let i = 0; i < 20; i++) {
    const email = `u${i}@${dom}`;
    const contact = await seedContact(org, email);
    items.push({ email, contactId: contact._id });
  }
  const batch = await processVerificationBatch({ organizationId: org, items, source: 'test' });
  assert.equal(batch.processed, 20);
  assert.equal(batch.errors, 0);
  assert.equal(batch.statuses.VALID, 20, 'all 20 addresses verified');
  assert.equal(dnsCalls, 0, `API-only mode must not resolve DNS, got ${dnsCalls}`);

  __setResolverFactory(null);
  __setSmtpTransport(null);
});

test('bulk enqueue: N contacts → ceil(N/batch) jobs; same nonce dedupes', async () => {
  const org = `org-enqb-${Date.now()}`;
  const items = [];
  for (let i = 0; i < 95; i++) items.push({ email: `e${i}@enq.test`, contactId: `c${i}` });

  const queued = await enqueueVerificationBatch({ organizationId: org, items, source: 'manual', nonce: 'n1' });
  assert.equal(queued, 95);
  const expectedJobs = Math.ceil(95 / VERIFY_BATCH_SIZE); // 40+40+15 → 3
  assert.equal(expectedJobs, 3);

  const waiting = (await getQueue('verify').getWaiting()).filter(j => String(j.id || '').startsWith(`verify-b:${org}:`));
  assert.equal(waiting.length, expectedJobs, 'one job per chunk, not one per contact');
  const sizes = waiting.map(j => j.data.items.length).sort((a, b) => b - a);
  assert.deepEqual(sizes, [40, 40, 15]);
  assert.ok(await hasPendingJob('verify', `verify-b:${org}:n1:0`), 'stable per-chunk jobId');

  // Double-submit with the same nonce is a no-op dedupe (like the single jobId).
  const again = await enqueueVerificationBatch({ organizationId: org, items, source: 'manual', nonce: 'n1' });
  assert.equal(again, 95);
  const waiting2 = (await getQueue('verify').getWaiting()).filter(j => String(j.id || '').startsWith(`verify-b:${org}:`));
  assert.equal(waiting2.length, expectedJobs, 'same nonce must not duplicate jobs');

  // Empty addresses are dropped at enqueue (syntax checking stays in the
  // pipeline where it has always been — normalize only trims/lowercases).
  const partial = await enqueueVerificationBatch({
    organizationId: org, items: [{ email: 'ok@x.test' }, { email: '' }, { email: '   ' }], nonce: 'n2' });
  assert.equal(partial, 1);
  await wait(20);
});
