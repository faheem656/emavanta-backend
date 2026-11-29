/**
 * "Emavanta koi limit na lgay — sending krta rhy, sari limits htao."
 * The exact failures from the user's screenshot (TLS socket drop → mailbox
 * `limited` for an hour → "no mailbox is available" → campaign paused) must
 * be impossible now:
 *  - send errors (TLS/network, provider throttle, auth) NEVER set `limited`
 *    or `limitedUntil` on a mailbox,
 *  - the recipient goes back to queued and the caller retries shortly,
 *  - the daily slot is refunded (retries never eat the campaign's allowance),
 *  - eligibleAccounts no longer excludes a mailbox on volume caps.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URI; // in-memory store

const { scoped } = await import('../packages/database/store.js');
const { closeQueues } = await import('../packages/queue/index.js');
const { deliverOne, tokenFallbacksFor, releaseCampaignDailySlot } =
  await import('../apps/api/src/workers/campaignRunner.js');
const { eligibleAccounts } = await import('../packages/email-engine/selection.js');
const { __setMockSendFailure } = await import('../packages/providers/mock.js');

const ORG = `org-nolimit-${Date.now()}`;
const ctx = { organizationId: ORG };
const wait = ms => new Promise(r => setTimeout(r, ms));
const ALL_DAY = { timezone: 'UTC', schedule: { startTime: '00:00', endTime: '24:00', daysOfWeek: [1, 2, 3, 4, 5, 6, 7] } };

after(async () => { __setMockSendFailure(null); await closeQueues(); });

const seed = async () => {
  await scoped('organizations', ctx).create({ _id: ORG, name: 'NoLimit', plan: 'growth', cycle: '2026-11', addons: {} });
  await scoped('sending_accounts', ctx).create({
    _id: 'acc-nl', fromEmail: 's@nl.test', fromName: 'S', status: 'active',
    authMethod: 'mock', stream: 'outreach', warmup: false, sentToday: 0,
    createdAt: new Date().toISOString()
  });
  await scoped('templates', ctx).create({ _id: 'tpl-nl', name: 'T', subject: 'Hi', mode: 'code', html: '<p>Hi</p>', version: 1 });
  await scoped('campaigns', ctx).create({
    _id: 'camp-nl', name: 'No limits', status: 'queued', sendMode: 'blast',
    stream: 'outreach', templateId: 'tpl-nl', accountPool: ['acc-nl'],
    rotation: 'round_robin', listIds: ['l-nl'], stats: { sent: 0 },
    sendPolicy: { dailyCap: 50, ...ALL_DAY }, createdAt: new Date().toISOString()
  });
  const mk = async id => {
    await scoped('contacts', ctx).create({ _id: id, email: `${id}@nl.test`, status: 'active', listIds: ['l-nl'], createdAt: new Date().toISOString() });
    await scoped('campaign_recipients', ctx).create({
      _id: `camp-nl:${id}`, organizationId: ORG, campaignId: 'camp-nl',
      contactId: id, email: `${id}@nl.test`, status: 'queued', createdAt: new Date().toISOString()
    });
  };
  await mk('ct-tls'); await mk('ct-throttle'); await mk('ct-auth');
  return {
    account: await scoped('sending_accounts', ctx).findOne({ _id: 'acc-nl' }),
    template: await scoped('templates', ctx).findOne({ _id: 'tpl-nl' }),
    campaign: await scoped('campaigns', ctx).findOne({ _id: 'camp-nl' }),
    sendPolicy: { dailyCap: 50, ...ALL_DAY },
    tokenFallbacks: await tokenFallbacksFor(ctx)
  };
};

const run = async (env, recipientId) => deliverOne({
  organizationId: ORG, campaignId: 'camp-nl', recipientId,
  account: env.account, template: env.template, campaign: env.campaign,
  sendPolicy: env.sendPolicy, tokenFallbacks: env.tokenFallbacks
});

test('TLS socket drop: no mailbox park, recipient requeued, slot refunded', async () => {
  const env = await seed();

  // The exact error from the user's screenshot.
  __setMockSendFailure(new Error('Client network socket disconnected before secure TLS connection was established'));
  const res = await run(env, 'camp-nl:ct-tls');
  __setMockSendFailure(null);

  assert.equal(res.retry, true, `expected a retry result, got ${JSON.stringify(res)}`);
  const acc = await scoped('sending_accounts', ctx).findOne({ _id: 'acc-nl' });
  assert.equal(acc.status, 'active', 'the mailbox must stay active');
  assert.equal(acc.limitedUntil, undefined, 'no auto-resume deadline — there was no pause');
  const row = await scoped('campaign_recipients', ctx).findOne({ _id: 'camp-nl:ct-tls' });
  assert.equal(row.status, 'queued', 'the lead goes back to queued for the next pass');
  const camp = await scoped('campaigns', ctx).findOne({ _id: 'camp-nl' });
  assert.equal(camp.sentToday, 0, 'the daily slot was refunded — retries never burn the cap');
});

test('provider throttle (451): mailbox stays active, error is only recorded', async () => {
  const env = await seed();
  __setMockSendFailure(new Error('451 try again later — throttling'));
  const res = await run(env, 'camp-nl:ct-throttle');
  __setMockSendFailure(null);

  assert.equal(res.retry, true, `expected a retry result, got ${JSON.stringify(res)}`);
  const acc = await scoped('sending_accounts', ctx).findOne({ _id: 'acc-nl' });
  assert.equal(acc.status, 'active', 'no `limited` from a provider throttle');
  assert.equal(acc.limitedUntil, undefined);
  assert.match(acc.lastError || '', /451/, 'the error is still visible on the mailbox');
  const row = await scoped('campaign_recipients', ctx).findOne({ _id: 'camp-nl:ct-throttle' });
  assert.equal(row.status, 'queued');
});

test('auth failure still flags reconnect (not a cooldown) and retries', async () => {
  const env = await seed();
  __setMockSendFailure(new Error('Invalid login: 535 5.7.8 Error: authentication failed'));
  const res = await run(env, 'camp-nl:ct-auth');
  __setMockSendFailure(null);

  assert.equal(res.retry, true, `expected a retry result, got ${JSON.stringify(res)}`);
  const acc = await scoped('sending_accounts', ctx).findOne({ _id: 'acc-nl' });
  assert.equal(acc.status, 'reauth_required', 'broken login asks for a reconnect — it is not a limit');
  assert.equal(acc.limitedUntil, undefined, 'even auth failures carry no cooldown deadline');
  const row = await scoped('campaign_recipients', ctx).findOne({ _id: 'camp-nl:ct-auth' });
  assert.equal(row.status, 'queued');
});

test('eligibleAccounts: volume caps are gone — an exhausted mailbox still sends', () => {
  const accounts = [
    { _id: 'full', status: 'active', stream: 'outreach', dailyCap: 5, sentToday: 100, sentWeek: 9999 },
    { _id: 'warm', status: 'active', stream: 'outreach', warmup: true, createdAt: new Date().toISOString() }
  ];
  const eligible = eligibleAccounts(accounts, { stream: 'outreach', now: new Date() });
  assert.ok(eligible.some(a => a._id === 'full'), 'a mailbox over any old volume cap is still eligible');
  assert.ok(!eligible.some(a => a._id === 'warm'), 'warmup mailboxes still wait (mailbox protection, not a send limit)');
});

test('releaseCampaignDailySlot never drives the counter negative', async () => {
  await scoped('campaigns', ctx).create({
    _id: 'camp-rls', status: 'queued', sentToday: 0, createdAt: new Date().toISOString()
  });
  await releaseCampaignDailySlot({ organizationId: ORG, campaignId: 'camp-rls' });
  const c = await scoped('campaigns', ctx).findOne({ _id: 'camp-rls' });
  assert.equal(c.sentToday, 0, 'counter stays at zero');
  await wait(10);
});
