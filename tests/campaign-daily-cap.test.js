/**
 * Campaign-level daily limit (user directive): "the campaign's daily limit is
 * how many emails THAT campaign sends per day" — across its whole mailbox
 * pool, not per mailbox.
 *  - acquireCampaignDailySlot: atomic cap + self-reset on a new UTC day,
 *  - deliverOne refuses past the cap (recipient stays queued),
 *  - blast runBatch parks the batch with blockedReason 'daily_cap',
 *  - a send under the cap consumes exactly one campaign slot.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URI; // in-memory store

const { collection, scoped } = await import('../packages/database/store.js');
const { closeQueues, getQueue } = await import('../packages/queue/index.js');
const { acquireCampaignDailySlot, deliverOne, dailyCapDelay,
  startCampaignRunner, tokenFallbacksFor } = await import('../apps/api/src/workers/campaignRunner.js');

const ORG = `org-dailycap-${Date.now()}`;
const ctx = { organizationId: ORG };
const wait = ms => new Promise(r => setTimeout(r, ms));
const ALL_DAY = { timezone: 'UTC', schedule: { startTime: '00:00', endTime: '24:00', daysOfWeek: [1, 2, 3, 4, 5, 6, 7] } };
const today = () => new Date().toISOString().slice(0, 10);

after(async () => { await closeQueues(); });

test('acquireCampaignDailySlot: caps per campaign day and self-resets next UTC day', async () => {
  await collection('organizations').create({ _id: ORG, name: 'DC', plan: 'growth', cycle: '2026-11' });
  await scoped('campaigns', ctx).create({
    _id: 'camp-dc', name: 'Daily cap', status: 'queued', sendMode: 'human',
    createdAt: new Date().toISOString()
  });

  // Three slots with cap 3 — all succeed…
  for (let i = 0; i < 3; i++) {
    const r = await acquireCampaignDailySlot({ organizationId: ORG, campaignId: 'camp-dc', dailyCap: 3 });
    assert.equal(r.ok, true, `slot ${i + 1} must be granted`);
  }
  // …the fourth is refused with the daily_cap reason.
  const blocked = await acquireCampaignDailySlot({ organizationId: ORG, campaignId: 'camp-dc', dailyCap: 3 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'daily_cap');
  let row = await scoped('campaigns', ctx).findOne({ _id: 'camp-dc' });
  assert.equal(row.sentToday, 3, 'exactly cap slots were taken');

  // Raising the cap mid-day admits more slots immediately (live policy).
  const raised = await acquireCampaignDailySlot({ organizationId: ORG, campaignId: 'camp-dc', dailyCap: 5 });
  assert.equal(raised.ok, true, 'a raised cap takes effect without waiting for midnight');

  // A new UTC day resets the counter with no sweep involvement.
  await scoped('campaigns', ctx).updateOne({ _id: 'camp-dc' }, { $set: { sentTodayResetAt: '2000-01-01' } });
  const nextDay = await acquireCampaignDailySlot({ organizationId: ORG, campaignId: 'camp-dc', dailyCap: 3 });
  assert.equal(nextDay.ok, true, "yesterday's count must not block today");
  row = await scoped('campaigns', ctx).findOne({ _id: 'camp-dc' });
  assert.equal(row.sentToday, 1, 'the new day starts from a fresh count');
  assert.equal(row.sentTodayResetAt, today());
});

test('deliverOne: refuses past the campaign cap — recipient stays queued, nothing sent', async () => {
  await scoped('sending_accounts', ctx).create({
    _id: 'acc-dc', fromEmail: 's@x.test', fromName: 'S', status: 'active',
    authMethod: 'mock', stream: 'outreach', warmup: false, sentToday: 0,
    createdAt: new Date().toISOString()
  });
  await scoped('templates', ctx).create({
    _id: 'tpl-dc', name: 'T', subject: 'Hi', mode: 'code', html: '<p>Hi</p>', version: 1
  });
  await scoped('contacts', ctx).create({
    _id: 'ct-dc', email: 'lead@x.test', status: 'subscribed', firstName: 'L',
    listIds: ['l-dc'], createdAt: new Date().toISOString()
  });
  await scoped('campaigns', ctx).updateOne({ _id: 'camp-dc' },
    { $set: { templateId: 'tpl-dc', accountPool: ['acc-dc'] } });
  await scoped('campaign_recipients', ctx).create({
    _id: 'camp-dc:ct-dc', organizationId: ORG, campaignId: 'camp-dc',
    contactId: 'ct-dc', email: 'lead@x.test', status: 'queued',
    createdAt: new Date().toISOString()
  });

  // Counter sits at 1 of 1 for today (left by the helper test above).
  const account = await scoped('sending_accounts', ctx).findOne({ _id: 'acc-dc' });
  const template = await scoped('templates', ctx).findOne({ _id: 'tpl-dc' });
  const campaign = await scoped('campaigns', ctx).findOne({ _id: 'camp-dc' });
  const tokenFallbacks = await tokenFallbacksFor(ctx);
  const before = await scoped('messages', ctx).countDocuments({});

  const res = await deliverOne({
    organizationId: ORG, campaignId: 'camp-dc', recipientId: 'camp-dc:ct-dc',
    account, template, campaign, sendPolicy: { dailyCap: 1, ...ALL_DAY }, tokenFallbacks
  });
  assert.equal(res.capped, true, `expected a capped result, got ${JSON.stringify(res)}`);
  assert.equal(res.reason, 'daily_cap');

  const row = await scoped('campaign_recipients', ctx).findOne({ _id: 'camp-dc:ct-dc' });
  assert.equal(row.status, 'queued', 'the recipient waits for the next day instead of being lost');
  assert.equal(await scoped('messages', ctx).countDocuments({}), before, 'nothing was sent past the cap');
});

test('deliverOne: a send under the cap consumes exactly one campaign slot', async () => {
  const account = await scoped('sending_accounts', ctx).findOne({ _id: 'acc-dc' });
  const template = await scoped('templates', ctx).findOne({ _id: 'tpl-dc' });
  const campaign = await scoped('campaigns', ctx).findOne({ _id: 'camp-dc' });
  const tokenFallbacks = await tokenFallbacksFor(ctx);

  const res = await deliverOne({
    organizationId: ORG, campaignId: 'camp-dc', recipientId: 'camp-dc:ct-dc',
    account, template, campaign, sendPolicy: { dailyCap: 5, ...ALL_DAY }, tokenFallbacks
  });
  assert.ok(res.ok, `expected a successful send, got ${JSON.stringify(res)}`);

  const after1 = await scoped('campaigns', ctx).findOne({ _id: 'camp-dc' });
  assert.equal(after1.sentToday, 2, 'one send = one campaign slot (1 from the helper test + this)');
  const row = await scoped('campaign_recipients', ctx).findOne({ _id: 'camp-dc:ct-dc' });
  assert.equal(row.status, 'sent');
});

test('blast runBatch parks on daily_cap and retries after the reset', async () => {
  // Fresh mailbox: the shared acc-dc already spent its own mailbox slot above,
  // which would park the batch in the older mailbox-cap branch instead of the
  // campaign-level cap this test exercises.
  await scoped('sending_accounts', ctx).create({
    _id: 'acc-blast', fromEmail: 'b@x.test', fromName: 'B', status: 'active',
    authMethod: 'mock', stream: 'outreach', warmup: false, sentToday: 0,
    createdAt: new Date().toISOString()
  });
  await scoped('contacts', ctx).create({
    _id: 'ct-blast', email: 'blast@x.test', status: 'subscribed',
    listIds: ['l-dc'], createdAt: new Date().toISOString()
  });
  await scoped('campaigns', ctx).create({
    _id: 'camp-dc-blast', name: 'Blast cap', status: 'queued', sendMode: 'blast',
    stream: 'outreach', templateId: 'tpl-dc', accountPool: ['acc-blast'],
    rotation: 'round_robin', listIds: ['l-dc'],
    sendPolicy: { dailyCap: 1, ...ALL_DAY, minDelaySec: 1, maxDelaySec: 2, jitterPct: 0 },
    createdAt: new Date().toISOString()
  });
  // Today's single slot for THIS campaign is already spent.
  await scoped('campaigns', ctx).updateOne({ _id: 'camp-dc-blast' },
    { $set: { sentToday: 1, sentTodayResetAt: today() } });
  await scoped('campaign_recipients', ctx).create({
    _id: 'camp-dc-blast:ct-blast', organizationId: ORG, campaignId: 'camp-dc-blast',
    contactId: 'ct-blast', email: 'blast@x.test', status: 'queued',
    createdAt: new Date().toISOString()
  });
  await scoped('campaign_batches', ctx).create({
    _id: 'batch-dc-1', organizationId: ORG, campaignId: 'camp-dc-blast', index: 0,
    status: 'queued', checkpoint: 0, total: 1,
    recipientIds: ['camp-dc-blast:ct-blast'], createdAt: new Date().toISOString()
  });

  startCampaignRunner();
  await getQueue('campaign').add('campaign.batch', {
    organizationId: ORG, campaignId: 'camp-dc-blast', batchId: 'batch-dc-1',
    recipientIds: ['camp-dc-blast:ct-blast'], accountPool: ['acc-blast'],
    rotation: 'round_robin', stream: 'outreach', sendMode: 'blast',
    sendPolicy: { dailyCap: 999, ...ALL_DAY, minDelaySec: 1, maxDelaySec: 2, jitterPct: 0 }
  }, { jobId: 'batch-dc-1' });
  await wait(400);

  const batch = await scoped('campaign_batches', ctx).findOne({ _id: 'batch-dc-1' });
  assert.equal(batch.blockedReason, 'daily_cap', 'the batch parks with the cap reason');
  assert.equal(batch.status, 'queued', 'the batch is NOT dropped or marked done');
  const row = await scoped('campaign_recipients', ctx).findOne({ _id: 'camp-dc-blast:ct-blast' });
  assert.equal(row.status, 'queued', 'no email went out past the cap');

  // The retry job exists with a bounded delay (reset or a raised cap).
  const jobs = await getQueue('campaign').getWaiting();
  const retry = jobs.find(j => String(j.id || '').includes('dailycap'));
  assert.ok(retry, 'a delayed retry job was scheduled');
  assert.ok(retry.opts.delay >= 1000 && retry.opts.delay <= 900000,
    `delay bounded to [1s, 15min], got ${retry.opts.delay}`);
});

test('dailyCapDelay: wakes at the earlier of the next UTC day and 15 minutes', () => {
  const d = dailyCapDelay();
  assert.ok(d >= 1000 && d <= 900000, `delay must be bounded, got ${d}`);
});
