import test, { after } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.DEMO_MODE = 'true';
delete process.env.MONGODB_URI;
delete process.env.MAILVERI_API_KEY;
const Fastify = (await import('fastify')).default;
const { installJsonParser } = await import('../apps/api/src/plugins/json-body.js');
const { errorPlugin } = await import('../apps/api/src/plugins/errors.js');
const { contextPlugin } = await import('../apps/api/src/plugins/context.js');
const { collection, scoped } = await import('../packages/database/store.js');
const { closeQueues, getQueue } = await import('../packages/queue/index.js');
const { __setResolverFactory, __setSmtpTransport, __setRdapLookup, __setMailveriFetch } =
  await import('../packages/email-verification/index.js');
const { saveEngineConfig } = await import('../apps/api/src/services/verificationEngine.js');
const { installProviderFixture } = await import('./helpers/provider-fixture.js');
installProviderFixture();
const ctx = { organizationId: 'demo-org' };
const app = Fastify({ logger: false });
installJsonParser(app);
await app.register(errorPlugin);
await app.register(contextPlugin);
await app.register((await import('../apps/api/src/routes/advanced3.js')).default, { prefix: '/api/v1' });
await collection('organizations').create({ _id: ctx.organizationId, plan: 'free', verifyCredits: 100 });
await saveEngineConfig({ mode: 'local', clearKey: true });
__setRdapLookup(async () => null);
const fakeDns = () => __setResolverFactory(() => ({
  resolveMx: async () => [{ exchange: 'mx.api.test', priority: 0 }],
  resolve4: async () => ['1.2.3.4']
}));
fakeDns();
__setSmtpTransport(async (domain, mx, email) => !email ? 'rejects_unknown'
  : email.startsWith('nope') ? 'rejects' : 'exists');
const contact = async email => scoped('contacts', ctx).create({
  _id: `api-${email}`, email, status: 'active', listIds: []
});
const credits = async n => collection('organizations').updateOne({ _id: ctx.organizationId }, { $set: { verifyCredits: n } });
const balance = async () => (await collection('organizations').findOne({ _id: ctx.organizationId })).verifyCredits;
const check = async payload => app.inject({ method: 'POST', url: '/api/v1/verification/check', payload });
const result = async email => (await app.inject({ method: 'GET', url: `/api/v1/verification/result?email=${encodeURIComponent(email)}` })).json();
after(async () => {
  await app.close(); await closeQueues();
  __setResolverFactory(null); __setSmtpTransport(null); __setMailveriFetch(null); __setRdapLookup(null);
  await saveEngineConfig({ mode: 'local', clearKey: true });
});

test('verification API: live verdicts, normalization, dedupe, tenant marking and KB', async () => {
  for (const email of ['good@api.test', 'nope-user@api.test', 'malformed']) await contact(email);
  await scoped('contacts', { organizationId: 'other-org' }).create({ _id: 'other', email: 'good@api.test' });
  const r = await check({ emails: [' GOOD@API.TEST ', 'good@api.test', 'nope-user@api.test', 'malformed', 'solo@api.test'] });
  assert.equal(r.statusCode, 200, r.body);
  const b = r.json();
  assert.equal(b.mode, 'sync'); assert.equal(b.total, 4);
  assert.equal(b.valid, 2); assert.equal(b.invalid, 2); assert.equal(b.charged, 4);
  assert.deepEqual(b.results.map(x => x.status), ['VALID', 'INVALID', 'INVALID', 'VALID']);
  assert.equal(b.results[3].contactMarked, false);
  for (const row of b.results) {
    const kb = await collection('email_verifications').findOne({ emailNormalized: row.email });
    assert.equal(kb.status, row.status);
    if (row.contactMarked) assert.equal((await scoped('contacts', ctx).findOne({ email: row.email })).verification.status, row.status);
  }
  assert.equal((await scoped('contacts', { organizationId: 'other-org' }).findOne({ _id: 'other' })).verification, undefined);
  assert.equal(await scoped('contacts', ctx).findOne({ email: 'solo@api.test' }), null);
  const runs = await scoped('verification_runs', ctx).find({});
  assert.equal(runs.length, 1); assert.equal(runs[0].charged, 4);
});

test('verification API: every recheck charges even for fresh contacts and KB hits', async () => {
  const before = await balance();
  for (const payload of [{ emails: ['good@api.test'] }, { emails: ['good@api.test'], force: true }, { emails: ['solo@api.test'] }]) {
    const r = await check(payload); assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().charged, 1); assert.equal(r.json().skippedFresh, 0);
  }
  assert.equal(await balance(), before - 3);
});

test('verification API: zero credits rejects real work including fresh contacts', async () => {
  await credits(0);
  for (const email of ['new@api.test', 'good@api.test']) {
    const r = await check({ emails: [email] });
    assert.equal(r.statusCode, 400); assert.match(r.json().error.message, /credits/i);
  }
  await credits(100);
});

test('verification API: queue persists PENDING and schedules actual batch payload', async () => {
  await contact('queued@api.test');
  const r = await check({ emails: ['queued@api.test', 'standalone-queue@api.test'], mode: 'queue' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().mode, 'queued'); assert.equal(r.json().queued, 2);
  assert.equal(r.json().charged, 0);
  assert.equal((await scoped('contacts', ctx).findOne({ email: 'queued@api.test' })).verification.status, 'PENDING');
  const jobs = await getQueue('verify').getWaiting();
  const job = jobs.find(j => j.data.items.some(x => x.email === 'queued@api.test'));
  assert.ok(job); assert.equal(job.data.source, 'api'); assert.equal(job.data.items.length, 2);
  const pending = await result('queued@api.test');
  assert.equal(pending.status, 'PENDING'); assert.equal(pending.fresh, false);
  // Drive the queued payload through the real worker, then poll the endpoint.
  const { processVerificationBatch } = await import('../apps/api/src/workers/emailVerificationWorker.js');
  await processVerificationBatch(job.data);
  assert.equal((await result('queued@api.test')).status, 'VALID');
  assert.equal((await result('standalone-queue@api.test')).source, 'knowledge_base');
});

test('verification API: partial quota becomes PENDING; never overdraws', async () => {
  await credits(1);
  await contact('quota-a@quota-api.test'); await contact('quota-b@quota-api.test');
  const r = await check({ emails: ['quota-a@quota-api.test', 'quota-b@quota-api.test'] });
  assert.equal(r.statusCode, 200, r.body);
  const b = r.json(); assert.equal(b.charged, 1); assert.equal(b.pending, 1);
  assert.equal(b.results.find(x => x.status === 'PENDING').reason, 'quota_exceeded');
  assert.equal(await balance(), 0);
  await credits(100);
});

test('verification API: temporary DNS ERROR is saved and credit refunded', async () => {
  __setResolverFactory(() => ({
    resolveMx: async () => { throw Object.assign(new Error('temporary DNS'), { code: 'SERVFAIL' }); },
    resolve4: async () => []
  }));
  await contact('temp@error-api.test');
  const before = await balance();
  const r = await check({ emails: ['temp@error-api.test'] });
  assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().error, 1);
  assert.equal(r.json().results[0].status, 'ERROR'); assert.equal(r.json().charged, 0);
  assert.equal(await balance(), before);
  assert.equal((await result('temp@error-api.test')).status, 'ERROR');
  assert.equal((await collection('email_verifications').findOne({ emailNormalized: 'temp@error-api.test' })).status, 'ERROR');
  fakeDns();
});

test('verification API: result lookup contact/KB/miss and active engine metadata', async () => {
  assert.equal((await result('good@api.test')).source, 'contact');
  assert.equal((await result('solo@api.test')).source, 'knowledge_base');
  assert.equal((await result('never-checked@api.test')).found, false);
  await saveEngineConfig({ mode: 'mailveri', apiKey: 'test-api-key-not-real' });
  __setMailveriFetch(async () => ({ ok: true, status: 200, json: async () => ({
    error: 0, status: 'VALID', balance: 900, credits_used: 1, quality_score: 88
  }) }));
  try {
    const r = await check({ emails: ['engine@api-engine.test'] });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().results[0].engine, undefined); assert.equal(r.json().results[0].qualityScore, undefined);
    const kb = await result('engine@api-engine.test');
    assert.equal(kb.engine, undefined); assert.equal(kb.qualityScore, undefined);
    const stored = await collection('email_verifications').findOne({ emailNormalized: 'engine@api-engine.test' });
    assert.equal(stored.engine, 'mailveri'); assert.equal(stored.qualityScore, 88);
    assert.ok(!JSON.stringify(kb).includes('test-api-key'));
  } finally { await saveEngineConfig({ mode: 'local', clearKey: true }); installProviderFixture(); }
});

test('verification API: validation and sync cap; auto selects queue', async () => {
  for (const payload of [{}, { emails: 'x@y.test' }, { emails: [] }, { emails: [null] },
    { emails: [' '] }, { emails: ['a@b.test'], mode: 'bogus' }, { emails: ['a@b.test'], force: 'yes' },
    { emails: Array(5001).fill('a@b.test') }]) assert.equal((await check(payload)).statusCode, 400);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/verification/result' })).statusCode, 400);
  process.env.VERIFY_API_SYNC_CAP = '1';
  try {
    assert.equal((await check({ emails: ['a@cap.test', 'b@cap.test'], mode: 'sync' })).statusCode, 400);
    const r = await check({ emails: ['a@cap.test', 'b@cap.test'] });
    assert.equal(r.json().mode, 'queued'); assert.equal(r.json().queued, 2);
  } finally { delete process.env.VERIFY_API_SYNC_CAP; }
});

test('verification API: unauthenticated calls are denied', async () => {
  process.env.DEMO_MODE = 'false';
  try {
    assert.equal((await check({ emails: ['a@b.test'] })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/verification/result?email=a@b.test' })).statusCode, 401);
  } finally { process.env.DEMO_MODE = 'true'; }
});

test('verification API: enqueue outage is explicit, never a false queued success', async t => {
  await contact('queue-fail@api.test');
  const queue = getQueue('verify');
  const stub = t.mock.method(queue, 'add', async () => { throw new Error('queue unavailable'); });
  try {
    const r = await check({ emails: ['queue-fail@api.test'], mode: 'queue' });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().queued, 0); assert.equal(r.json().charged, 0);
    assert.equal(r.json().results[0].reason, 'enqueue_failed');
    assert.equal((await result('queue-fail@api.test')).reason, 'enqueue_failed');
  } finally { stub.mock.restore(); }
});

test('verification API: actual API-key authentication and role permissions', async () => {
  const { hashToken } = await import('../packages/security/encryption.js');
  await collection('users').create({ _id: 'verify-api-user', email: 'api-owner@example.test' });
  await collection('memberships').create({ _id: 'verify-api-member', userId: 'verify-api-user', organizationId: ctx.organizationId, role: 'owner', status: 'active' });
  await collection('api_keys').create({ _id: 'verify-api-key', tokenHash: hashToken('test-verification-token'), createdBy: 'verify-api-user', status: 'active', scopes: ['contacts:write'] });
  process.env.DEMO_MODE = 'false';
  try {
    const request = () => app.inject({ method: 'POST', url: '/api/v1/verification/check',
      headers: { 'x-api-key': 'test-verification-token' }, payload: { emails: ['key-auth@api.test'] } });
    const ok = await request(); assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().results[0].status, 'VALID');
    await collection('memberships').updateOne({ _id: 'verify-api-member' }, { $set: { role: 'viewer' } });
    const denied = await request(); assert.equal(denied.statusCode, 403, denied.body);
  } finally { process.env.DEMO_MODE = 'true'; }
});
