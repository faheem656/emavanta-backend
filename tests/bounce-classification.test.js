/**
 * Bounce accuracy (user report: "valid mails are bouncing, 22% rate").
 * Locks down the three bounce sources and their fixes:
 *  - classifySendError: only a refused ADDRESS bounces — policy (5.7.x) and
 *    temporary conditions (mailbox full) are their own kinds,
 *  - deliverOne: policy/soft failures hold the lead WITHOUT suppression,
 *    contact flip, or bounce counters; a hard 5.1.1 still bounces fully,
 *  - webhooks: transient/MailboxFull bounce events record as deferred, never
 *    as bounces (hard/permanent events keep the full bounce treatment).
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URI; // in-memory store

const { collection, scoped } = await import('../packages/database/store.js');
const { closeQueues, getQueue } = await import('../packages/queue/index.js');
const { classifySendError, classifyEvent } = await import('../packages/deliverability/index.js');
const { deliverOne, tokenFallbacksFor } = await import('../apps/api/src/workers/campaignRunner.js');
const { startWebhookProcessor } = await import('../apps/api/src/workers/webhookProcessor.js');
const { __setMockSendFailure } = await import('../packages/providers/mock.js');

const ORG = `org-bnc-${Date.now()}`;
const ctx = { organizationId: ORG };
const wait = ms => new Promise(r => setTimeout(r, ms));
const ALL_DAY = { timezone: 'UTC', schedule: { startTime: '00:00', endTime: '24:00', daysOfWeek: [1, 2, 3, 4, 5, 6, 7] } };

after(async () => { __setMockSendFailure(null); await closeQueues(); });

test('classifySendError: only a refused address bounces — policy and soft get their own kinds', () => {
  // Historical contract (human-pacer + e2e) — must not regress.
  assert.equal(classifySendError(new Error('Invalid login: 535 5.7.8 Error: authentication failed: (reason unavailable)')), 'auth');
  assert.equal(classifySendError(new Error('550 5.4.6 Sender Hourly Bounce Limit Exceeded ... till [time=2026-11-25 23:36:48 UTC]')), 'account');
  assert.equal(classifySendError(new Error('451 try again later')), 'account');
  assert.equal(classifySendError(new Error('550 5.5.1 Recipient rejected - OXSEU001_403')), 'rejected');
  assert.equal(classifySendError(new Error('550 user unknown')), 'rejected');
  assert.equal(classifySendError(new Error('ETIMEDOUT connection timed out')), 'unknown');

  // NEW: sender/content policy refusals are NOT recipient bounces.
  assert.equal(classifySendError(new Error('550 5.7.1 Message rejected due to content policy')), 'policy');
  assert.equal(classifySendError(new Error('550 5.7.1 Sender not authorized')), 'policy');
  assert.equal(classifySendError(new Error('550 5.7.260 Access denied: message content not allowed')), 'policy');
  assert.equal(classifySendError(new Error('550 Access denied, your IP reputation is poor')), 'policy');

  // NEW: temporary recipient-side conditions are retryable, never suppressed.
  assert.equal(classifySendError(new Error('552 5.2.2 Mailbox full, try again later')), 'soft');
  assert.equal(classifySendError(new Error('550 mailbox full')), 'soft');
  assert.equal(classifySendError(new Error('550 5.2.3 over quota')), 'soft');

  // NEW: enhanced codes still win — a real unknown user is a bounce even when
  // the text is verbose, and 5.7.x never falls into the generic 55x bucket.
  assert.equal(classifySendError(new Error('550 5.1.1 User unknown in virtual mailbox table')), 'rejected');
  assert.equal(classifySendError(new Error('554 5.7.1 Policy failure — sender not on allowlist')), 'policy');
});

test('classifyEvent: provider soft-bounce subtypes map to deferred, hard to bounced', () => {
  assert.equal(classifyEvent({ type: 'bounce', bounceType: 'transient', bounceSubType: 'MailboxFull' }).type, 'deferred');
  assert.equal(classifyEvent({ type: 'bounce', bounceType: 'permanent' }).type, 'bounced');
  assert.equal(classifyEvent({ type: 'bounce', bounceSubType: 'General' }).type, 'unknown');
  assert.equal(classifyEvent({ type: 'complaint' }).type, 'complained');
});

test('deliverOne: policy refusal holds the lead — no suppression, no contact flip, no bounce count', async () => {
  await collection('organizations').create({ _id: ORG, name: 'BNC', plan: 'growth', cycle: '2026-11', addons: {} });
  await scoped('sending_accounts', ctx).create({
    _id: 'acc-bnc', fromEmail: 's@x.test', fromName: 'S', status: 'active',
    authMethod: 'mock', stream: 'outreach', warmup: false, sentToday: 0,
    createdAt: new Date().toISOString()
  });
  await scoped('templates', ctx).create({
    _id: 'tpl-bnc', name: 'T', subject: 'Hi', mode: 'code', html: '<p>Hi</p>', version: 1
  });
  await scoped('campaigns', ctx).create({
    _id: 'camp-bnc', name: 'Bounce accuracy', status: 'queued', sendMode: 'human',
    stream: 'outreach', templateId: 'tpl-bnc', accountPool: ['acc-bnc'],
    rotation: 'round_robin', listIds: ['l-bnc'], stats: { sent: 0, bounced: 0 },
    sendPolicy: { dailyCap: 50, ...ALL_DAY }, createdAt: new Date().toISOString()
  });
  const tokenFallbacks = await tokenFallbacksFor(ctx);
  const account = await scoped('sending_accounts', ctx).findOne({ _id: 'acc-bnc' });
  const template = await scoped('templates', ctx).findOne({ _id: 'tpl-bnc' });
  const campaign = await scoped('campaigns', ctx).findOne({ _id: 'camp-bnc' });
  const sendPolicy = { dailyCap: 50, ...ALL_DAY };

  const mkLead = async (id, email) => {
    await scoped('contacts', ctx).create({ _id: id, email, status: 'active', listIds: ['l-bnc'], createdAt: new Date().toISOString() });
    await scoped('campaign_recipients', ctx).create({
      _id: `camp-bnc:${id}`, organizationId: ORG, campaignId: 'camp-bnc',
      contactId: id, email, status: 'queued', createdAt: new Date().toISOString()
    });
    return { id, email, recipientId: `camp-bnc:${id}` };
  };

  // ── Policy refusal ──
  const p = await mkLead('ct-policy', 'policy@x.test');
  __setMockSendFailure(new Error('550 5.7.1 Message rejected due to content policy'));
  const pr = await deliverOne({ organizationId: ORG, campaignId: 'camp-bnc', recipientId: p.recipientId,
    account, template, campaign, sendPolicy, tokenFallbacks });
  __setMockSendFailure(null);
  assert.equal(pr.policy, true, `expected policy result, got ${JSON.stringify(pr)}`);
  const pRow = await scoped('campaign_recipients', ctx).findOne({ _id: p.recipientId });
  assert.equal(pRow.status, 'paused');
  assert.equal(pRow.reason, 'policy_rejection', 'held for a content/domain fix, visible on the page');
  const pContact = await scoped('contacts', ctx).findOne({ _id: p.id });
  assert.equal(pContact.status, 'active', 'the contact is still valid — never flipped to bounced');
  assert.equal(await scoped('suppressions', ctx).findOne({ email: p.email }), null, 'no suppression for a policy refusal');
  const pAcc = await scoped('sending_accounts', ctx).findOne({ _id: 'acc-bnc' });
  assert.match(pAcc.lastError || '', /Policy refusal \(not a bounce\)/);
  assert.equal(pAcc.status, 'active', 'a content refusal does not cool the mailbox down');
  const pEvent = await scoped('delivery_events', ctx).findOne({ email: p.email, type: 'deferred' });
  assert.ok(pEvent, 'the hold is visible on the campaign page as a deferred event');
  assert.match(pEvent.scope || '', /content policy/);

  // ── Mailbox full (temporary) ──
  const s = await mkLead('ct-soft', 'full@x.test');
  __setMockSendFailure(new Error('552 5.2.2 Mailbox full, try again later'));
  const sr = await deliverOne({ organizationId: ORG, campaignId: 'camp-bnc', recipientId: s.recipientId,
    account, template, campaign, sendPolicy, tokenFallbacks });
  __setMockSendFailure(null);
  assert.equal(sr.soft, true, `expected soft result, got ${JSON.stringify(sr)}`);
  const sRow = await scoped('campaign_recipients', ctx).findOne({ _id: s.recipientId });
  assert.equal(sRow.status, 'paused');
  assert.equal(sRow.reason, 'mailbox_full');
  const sContact = await scoped('contacts', ctx).findOne({ _id: s.id });
  assert.equal(sContact.status, 'active', 'a full mailbox is still a valid address');
  assert.equal(await scoped('suppressions', ctx).findOne({ email: s.email }), null, 'never suppressed for being temporarily full');
  let camp = await scoped('campaigns', ctx).findOne({ _id: 'camp-bnc' });
  assert.equal(camp.stats?.bounced || 0, 0, 'policy + soft must not move the bounce counter');

  // ── Hard bounce (existing behaviour preserved) ──
  const h = await mkLead('ct-hard', 'gone@x.test');
  __setMockSendFailure(new Error('550 5.1.1 User unknown in virtual mailbox table'));
  const hr = await deliverOne({ organizationId: ORG, campaignId: 'camp-bnc', recipientId: h.recipientId,
    account, template, campaign, sendPolicy, tokenFallbacks });
  __setMockSendFailure(null);
  assert.equal(hr.bounced, true, `a refused address must still bounce, got ${JSON.stringify(hr)}`);
  const hRow = await scoped('campaign_recipients', ctx).findOne({ _id: h.recipientId });
  assert.equal(hRow.status, 'bounced');
  const hContact = await scoped('contacts', ctx).findOne({ _id: h.id });
  assert.equal(hContact.status, 'bounced');
  assert.ok(await scoped('suppressions', ctx).findOne({ email: h.email }), 'hard bounce still suppresses');
  camp = await scoped('campaigns', ctx).findOne({ _id: 'camp-bnc' });
  assert.equal(camp.stats.bounced, 1, 'exactly one bounce counted — the real one');
  assert.equal(camp.stats.deferred, 2, 'the two holds count as deferred, not bounced');
  assert.equal(camp.sentToday, 0, 'every failure refunded its daily slot — only real sends count');
  // Bounces NEVER stop the sending: no circuit breaker, no mailbox auto-pause.
  assert.equal(camp.status, 'queued', 'the campaign keeps running through bounces');
  const hAcc = await scoped('sending_accounts', ctx).findOne({ _id: 'acc-bnc' });
  assert.equal(hAcc.status, 'active', 'the mailbox is never auto-paused by bounces');
  assert.equal(hAcc.bounceWindow, undefined, 'the 5-per-hour bounce window no longer exists');
  assert.equal(hAcc.bounceTotal, 1, 'bounceTotal still counts for reporting');
});

test('webhooks: transient/MailboxFull bounce → deferred (no suppression); permanent → full bounce', async () => {
  startWebhookProcessor();
  await scoped('contacts', ctx).create({ _id: 'ct-soft-w', email: 'soft@w.test', status: 'active', listIds: [], createdAt: new Date().toISOString() });
  await scoped('contacts', ctx).create({ _id: 'ct-hard-w', email: 'hard@w.test', status: 'active', listIds: [], createdAt: new Date().toISOString() });

  // SES-style soft bounce: the address is fine, the mailbox was temporarily full.
  await getQueue('webhook').add('provider.event', {
    provider: 'ses',
    event: { id: 'wv-soft-1', type: 'bounce', bounceType: 'transient', bounceSubType: 'MailboxFull',
      email: 'soft@w.test', organizationId: ORG }
  }, { jobId: 'wv-soft-1' });
  await wait(300);

  assert.equal(await scoped('suppressions', ctx).findOne({ email: 'soft@w.test' }), null,
    'a transient bounce must never suppress the address');
  const softContact = await scoped('contacts', ctx).findOne({ _id: 'ct-soft-w' });
  assert.equal(softContact.status, 'active', 'contact stays valid');
  const softEvent = await scoped('delivery_events', ctx).findOne({ dedupeKey: 'wv-soft-1' });
  assert.ok(softEvent, 'the event is still recorded');
  assert.equal(softEvent.type, 'deferred', 'recorded as deferred, not bounced');

  // SES-style hard bounce keeps the full treatment.
  await getQueue('webhook').add('provider.event', {
    provider: 'ses',
    event: { id: 'wv-hard-1', type: 'bounce', bounceType: 'permanent',
      email: 'hard@w.test', organizationId: ORG }
  }, { jobId: 'wv-hard-1' });
  await wait(300);

  assert.ok(await scoped('suppressions', ctx).findOne({ email: 'hard@w.test', reason: 'bounced' }),
    'permanent bounce still suppresses');
  const hardContact = await scoped('contacts', ctx).findOne({ _id: 'ct-hard-w' });
  assert.equal(hardContact.status, 'bounced');
  const hardEvent = await scoped('delivery_events', ctx).findOne({ dedupeKey: 'wv-hard-1' });
  assert.equal(hardEvent.type, 'bounced');
});
