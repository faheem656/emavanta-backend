import test, { after } from 'node:test';
import assert from 'node:assert/strict';
process.env.NODE_ENV = 'test'; process.env.DEMO_MODE = 'true';
delete process.env.MONGODB_URI;
process.env.MAILVERI_API_KEY = 'provider-only-test-token'; process.env.MAILVERI_MODE = 'mailveri';
const Fastify = (await import('fastify')).default;
const { collection, scoped } = await import('../packages/database/store.js');
const { installJsonParser } = await import('../apps/api/src/plugins/json-body.js');
const { errorPlugin } = await import('../apps/api/src/plugins/errors.js');
const { contextPlugin } = await import('../apps/api/src/plugins/context.js');
const { __setMailveriFetch, __setResolverFactory, __setSmtpTransport, __setRdapLookup } = await import('../packages/email-verification/index.js');
const { closeQueues } = await import('../packages/queue/index.js');
const { processVerificationJob } = await import('../apps/api/src/workers/emailVerificationWorker.js');
const ctx = { organizationId: 'demo-org' };
const app = Fastify({ logger: false }); installJsonParser(app);
await app.register(errorPlugin); await app.register(contextPlugin);
for (const file of ['contacts','advanced3','campaigns','analytics']) await app.register((await import(`../apps/api/src/routes/${file}.js`)).default, { prefix: '/api/v1' });
await collection('organizations').create({ _id: 'demo-org', plan: 'free', verifyCredits: 50 });
let localCalls = 0, upstreamCalls = 0;
__setResolverFactory(() => { localCalls++; throw new Error('DNS must never run'); });
__setSmtpTransport(async () => { localCalls++; throw new Error('SMTP must never run'); });
__setRdapLookup(async () => { localCalls++; throw new Error('RDAP must never run'); });
const stub = (status = 'VALID') => __setMailveriFetch(async (url, opts) => {
  upstreamCalls++;
  assert.equal(url, 'https://api.mailveri.com/v1/verify-mail/');
  assert.equal(opts.headers.Authorization, 'Bearer provider-only-test-token');
  return { ok: true, status: 200, json: async () => ({ error: 0, status, balance: 395, credits_used: status === 'UNKNOWN' ? 0 : 1, quality_score: 0 }) };
});
stub();
const post = (url, payload) => app.inject({ method: 'POST', url: `/api/v1${url}`, payload });
const get = url => app.inject({ method: 'GET', url: `/api/v1${url}` });
const balance = async () => (await collection('organizations').findOne({ _id: ctx.organizationId })).verifyCredits;
after(async () => { await app.close(); await closeQueues(); __setMailveriFetch(null); __setResolverFactory(null); __setSmtpTransport(null); __setRdapLookup(null); });

test('API-only: even malformed/disposable/role addresses reach upstream; no local overrides', async () => {
  for (const email of ['malformed', 'x@mailinator.com', 'info@role.test', 'spelling@gmal.com']) {
    const r = await processVerificationJob({ organizationId: ctx.organizationId, email });
    assert.equal(r.status, 'VALID', 'only the API decides; fixtures deliberately return VALID');
    assert.equal(r.charged, true);
  }
  assert.equal(upstreamCalls, 4); assert.equal(localCalls, 0); assert.equal(await balance(), 46);
});

test('API-only: provider UNKNOWN/errors never invoke fallback and refund credit', async () => {
  const before = await balance(); stub('UNKNOWN');
  const unknown = await processVerificationJob({ organizationId: ctx.organizationId, email: 'unknown@api-only.test' });
  assert.equal(unknown.status, 'UNKNOWN'); assert.equal(unknown.charged, false);
  __setMailveriFetch(async () => { throw new Error('provider offline'); });
  const error = await processVerificationJob({ organizationId: ctx.organizationId, email: 'error@api-only.test' });
  assert.equal(error.status, 'ERROR'); assert.equal(error.charged, false);
  assert.equal(await balance(), before); assert.equal(localCalls, 0); stub();
});

test('privacy + billing: deep checks and list rechecks charge; public responses omit provider metadata', async () => {
  await scoped('contacts', ctx).create({ _id: 'private-contact', email: 'private@api-only.test', status: 'active', listIds: [],
    verification: { status: 'VALID', engine: 'mailveri', qualityScore: 0, version: 2, reason: 'mailveri_verified', verifiedAt: new Date().toISOString() } });
  const before = await balance();
  const first = await post('/contacts/check', { email: 'private@api-only.test' });
  assert.equal(first.statusCode, 200, first.body); assert.equal(first.json().charged, true);
  const again = await post('/contacts/check', { email: 'private@api-only.test' });
  assert.equal(again.json().charged, true); assert.equal(await balance(), before - 2);
  const queued = await post('/contacts/verify', { contactIds: ['private-contact'] });
  assert.equal(queued.statusCode, 200, queued.body); assert.equal(queued.json().queued, 1); assert.equal(queued.json().skippedFresh, 0);
  for (const r of [first, again, await get('/contacts'), await get('/contacts/private-contact'), await get('/contacts/verification-stats'), await get('/verification/result?email=private%40api-only.test')]) {
    assert.equal(r.statusCode, 200, r.body);
    assert.ok(!/mailveri|qualityScore|mailBalance|keyMasked|spentCredits|"engine"|"balance":395/i.test(r.body), r.body);
  }
});

test('campaign reporting: user-selected estimate is explicitly labeled; receipt analytics stay separate', async () => {
  await scoped('campaigns', ctx).create({ _id: 'receipt-campaign', name: 'SMTP', stats: { sent: 322, delivered: 0 }, accountPool: ['smtp-account'] });
  await scoped('sending_accounts', ctx).create({ _id: 'smtp-account', fromEmail: 'sender@example.test', authMethod: 'smtp', tracking: { method: 'imap', status: 'verified', lastError: 'Login rejected' } });
  for (const type of ['sent', 'opened', 'clicked']) await scoped('delivery_events', ctx).create({ _id: `receipt-${type}`, campaignId: 'receipt-campaign', sendingAccountId: 'smtp-account', type, createdAt: new Date().toISOString() });
  const r = await get('/campaigns/receipt-campaign/tracking');
  assert.equal(r.statusCode, 200, r.body);
  const b = r.json(); assert.equal(b.summary.delivered, 1); assert.equal(b.percentages.delivery, 100); assert.equal(b.confirmedDelivered, 0);
  assert.equal(b.deliveryEstimated, true); assert.equal(b.deliveryUnconfirmed, 1); assert.equal(b.engagementBasis, 'estimated delivered');
  assert.equal(b.bounceTracking[0].hasError, true); assert.equal(b.byAccount['sender@example.test'].delivered, 1); assert.equal(b.byAccount['sender@example.test'].confirmedDelivered, 0);
  const overview = (await get('/analytics/overview')).json(); assert.equal(overview.stats.delivered, 1); assert.equal(overview.stats.confirmedDelivered, 0); assert.equal(overview.deliveryEstimated, true);
  const tracking = (await get('/analytics/tracking')).json(); assert.equal(tracking.summary.delivered, 1); assert.equal(tracking.summary.confirmedDelivered, 0); assert.equal(tracking.deliveryEstimated, true);
});

test('API passthrough: exact upstream statuses are saved without local reclassification', async () => {
  const statuses = ['VALID', 'INVALID', 'DISPOSABLE', 'ROLE_ACCOUNT', 'CATCH_ALL', 'FULL_INBOX', 'UNKNOWN', 'ERROR'];
  const callsBefore = upstreamCalls;
  for (const status of statuses) {
    stub(status);
    const email = `raw-${status.toLowerCase()}@raw-api.test`;
    await scoped('contacts', ctx).create({ _id: `raw-${status}`, email, status: 'active' });
    const r = await post('/contacts/check', { email }); assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().status, status); assert.equal(r.json().charged, !['UNKNOWN','ERROR'].includes(status));
    const stored = await scoped('contacts', ctx).findOne({ email });
    assert.equal(stored.verification.status, status);
    const kb = await collection('email_verifications').findOne({ emailNormalized: email }); assert.equal(kb.status, status);
    assert.equal((await get(`/contacts?verification=${status}`)).json().items.some(c => c.email === email), true);
    assert.ok((await get('/contacts/verification-stats')).json().counts[status] >= 1);
  }
  assert.equal(upstreamCalls - callsBefore, statuses.length); assert.equal(localCalls, 0); stub();
});

test('selected lists: fresh/bounced/disposable-looking contacts all go upstream; unselected lists do not', async () => {
  const { processVerificationBatch } = await import('../apps/api/src/workers/emailVerificationWorker.js');
  const { getQueue } = await import('../packages/queue/index.js');
  for (const [id, email, listIds, status] of [
    ['selected-fresh', 'fresh@mailinator.com', ['selected-list'], 'active'],
    ['selected-bounced', 'info@selected.test', ['selected-list'], 'bounced'],
    ['not-selected', 'other@unselected.test', ['other-list'], 'active']
  ]) await scoped('contacts', ctx).create({ _id: id, email, listIds, status,
    verification: { status: 'VALID', version: 2, verifiedAt: new Date().toISOString() } });
  stub('ROLE_ACCOUNT');
  const callsBefore = upstreamCalls;
  const r = await post('/contacts/verify', { listIds: ['selected-list'] });
  assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().queued, 2); assert.equal(r.json().skippedFresh, 0);
  const jobs = (await getQueue('verify').getWaiting()).filter(j => j.data.items?.some(i => i.contactId === 'selected-fresh'));
  assert.equal(jobs.length, 1);
  await processVerificationBatch(jobs[0].data);
  assert.equal(upstreamCalls - callsBefore, 2);
  for (const id of ['selected-fresh','selected-bounced']) assert.equal((await scoped('contacts', ctx).findOne({ _id: id })).verification.status, 'ROLE_ACCOUNT');
  assert.equal((await scoped('contacts', ctx).findOne({ _id: 'not-selected' })).verification.status, 'VALID');
  assert.equal((await scoped('contacts', ctx).findOne({ _id: 'selected-bounced' })).status, 'bounced', 'delivery protection is not removed by verification');
  stub();
});

test('delivery feedback never overwrites the stored API verification result', async () => {
  const { processProviderEvent } = await import('../apps/api/src/workers/webhookProcessor.js');
  await scoped('contacts', ctx).create({ _id: 'api-verdict-preserve', email: 'preserve@api.test', status: 'active', verification: { status: 'VALID', reason: 'api_result', version: 2 } });
  await processProviderEvent({ provider: 'imap', event: { id: 'preserve-bounce', type: 'bounced', email: 'preserve@api.test', organizationId: ctx.organizationId, reason: 'permanent failure' } });
  const row = await scoped('contacts', ctx).findOne({ _id: 'api-verdict-preserve' });
  assert.equal(row.status, 'bounced'); assert.equal(row.verification.status, 'VALID');
  assert.ok(await scoped('suppressions', ctx).findOne({ email: row.email }));
  const visible = (await get('/contacts/api-verdict-preserve')).json(); assert.equal(visible.contact.verification.status, 'VALID');
});

test('campaign formula: 322 sent minus 10 bounced is 312 estimated, never negative; stream optional', async () => {
  await scoped('campaigns', ctx).create({ _id: 'formula-campaign', stats: { sent: 322 } });
  for (let i = 0; i < 10; i++) await scoped('delivery_events', ctx).create({ _id: `formula-bounce-${i}`, campaignId: 'formula-campaign', type: 'bounced', email: `b${i}@test.test` });
  let r = await get('/campaigns/formula-campaign/tracking?includeEvents=0');
  assert.equal(r.statusCode, 200, r.body); let b = r.json();
  assert.equal(b.summary.delivered, 312); assert.equal(b.deliveryEstimated, true); assert.equal(b.confirmedDelivered, 0); assert.deepEqual(b.events, []);
  assert.equal(b.percentages.delivery, 96.9);
  await scoped('campaigns', ctx).updateOne({ _id: 'formula-campaign' }, { $set: { 'stats.sent': 5 } });
  b = (await get('/campaigns/formula-campaign/tracking')).json(); assert.equal(b.summary.delivered, 0);
});

test('raw API send-policy gates do not turn disposable/full/unknown statuses into a silent send', async () => {
  const { verificationGate } = await import('../packages/email-verification/index.js');
  for (const status of ['DISPOSABLE', 'FULL_INBOX', 'UNRECOGNIZED_RESULT']) assert.ok(verificationGate({ verification: { status } }, {})?.hold);
  assert.ok(verificationGate({ verification: { status: 'ROLE_ACCOUNT' } }, { verification: { allowRisky: false } })?.hold);
});
