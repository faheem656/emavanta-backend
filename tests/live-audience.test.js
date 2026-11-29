/**
 * LIVE audience for human-paced campaigns (user directive):
 *  - syncLiveAudience pulls new list contacts into a RUNNING human campaign
 *    (valid_only → only latest-VALID contacts; throttle; quota reserved),
 *  - paused-pending recipients UPGRADE to queued once their check is VALID,
 *  - blast campaigns never sync,
 *  - completeFinishedCampaigns never completes a human campaign (it stays
 *    live until the user pauses) but still completes blasts.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URI; // in-memory store

const { collection, scoped } = await import('../packages/database/store.js');
const { closeQueues, hasPendingJob } = await import('../packages/queue/index.js');
const { syncLiveAudience } = await import('../packages/scale/intake.js');
const { completeFinishedCampaigns } = await import('../apps/api/src/workers/campaignRunner.js');

const suffix = Date.now();
const ORG = `org-live-${suffix}`;
const ctx = { organizationId: ORG };
after(async () => { await closeQueues(); });

const seed = async () => {
  await collection('organizations').create({ _id: ORG, name: 'Live', plan: 'growth', cycle: '2026-11', addons: {}, verifyCredits: 0 });
  await scoped('sending_accounts', ctx).create({
    _id: 'acc-l', fromEmail: 's@x.test', fromName: 'S', status: 'active',
    authMethod: 'mock', stream: 'outreach', warmup: false, createdAt: new Date().toISOString()
  });
  await scoped('templates', ctx).create({ _id: 'tpl-l', name: 'T', subject: 'Hi', mode: 'code', html: '<p>Hi</p>', version: 1 });
  // Campaign: running human valid_only over list-L.
  await scoped('campaigns', ctx).create({
    _id: 'camp-live', status: 'queued', sendMode: 'human', stream: 'outreach',
    templateId: 'tpl-l', accountPool: ['acc-l'], rotation: 'round_robin',
    listIds: ['list-L'], audienceFilter: 'valid_only', intake: { status: 'done', total: 0 },
    sendPolicy: { minDelaySec: 10, maxDelaySec: 15, jitterPct: 0, dailyCap: 500, weeklyCap: 3000,
      timezone: 'UTC', schedule: { startTime: '00:00', endTime: '24:00', daysOfWeek: [1, 2, 3, 4, 5, 6, 7] } },
    createdAt: new Date().toISOString()
  });
  // Contacts: one VALID (fresh), one unverified, one pending-paused recipient.
  await scoped('contacts', ctx).create({
    _id: 'ct-valid', email: 'valid@x.test', status: 'subscribed', listIds: ['list-L'],
    verification: { status: 'VALID', reason: 'smtp_rcpt_verified', confidence: 'high', version: 2 },
    createdAt: new Date().toISOString()
  });
  await scoped('contacts', ctx).create({
    _id: 'ct-unverified', email: 'unverified@x.test', status: 'subscribed', listIds: ['list-L'],
    createdAt: new Date().toISOString()
  });
  await scoped('contacts', ctx).create({
    _id: 'ct-pending', email: 'pending@x.test', status: 'subscribed', listIds: ['list-L'],
    verification: { status: 'PENDING', reason: 'queued', version: 2 },
    createdAt: new Date().toISOString()
  });
  // Paused recipient from launch time (verification pending) — must upgrade later.
  await scoped('campaign_recipients', ctx).create({
    _id: 'camp-live:ct-pending', organizationId: ORG, campaignId: 'camp-live',
    contactId: 'ct-pending', email: 'pending@x.test', status: 'paused',
    reason: 'verification_pending', createdAt: new Date().toISOString()
  });
};

const ageLiveSync = async () => {
  // Push the throttle claim far into the past so the next call may run.
  await scoped('campaigns', ctx).updateOne({ _id: 'camp-live' },
    { $set: { 'liveSync.at': new Date(Date.now() - 3600_000).toISOString() } });
};

test('live audience: valid_only human campaign picks up new VALID contacts only', async () => {
  await seed();

  // First pass: only the VALID contact is fresh (unverified is filtered out,
  // pending already exists as a paused recipient).
  const first = await syncLiveAudience({ organizationId: ORG, campaignId: 'camp-live' });
  assert.equal(first.added, 1, `expected 1 fresh VALID contact, got ${JSON.stringify(first)}`);
  const added = await scoped('campaign_recipients', ctx).findOne({ _id: 'camp-live:ct-valid' });
  assert.ok(added, 'the VALID contact must be queued as a recipient');
  assert.equal(added.status, 'queued');
  // Unverified contact must NOT exist as a recipient under valid_only.
  const unverified = await scoped('campaign_recipients', ctx).findOne({ _id: 'camp-live:ct-unverified' });
  assert.equal(unverified, null, 'unverified contacts never enter a valid_only queue');

  // Quota was reserved for the fresh contact (growth plan, ledger starts at 0).
  const ledger = await collection('usage_counters').findOne({ _id: `${ORG}:2026-11` });
  assert.ok(ledger && Number(ledger.sends) >= 1, 'live contacts reserve send allowance');

  // Throttled immediately after — a second call must not double-add.
  const second = await syncLiveAudience({ organizationId: ORG, campaignId: 'camp-live' });
  assert.equal(second.added, 0);
  assert.equal(second.reason, 'throttled');

  // After the throttle expires: nothing new yet (same page, all existing).
  await ageLiveSync();
  const third = await syncLiveAudience({ organizationId: ORG, campaignId: 'camp-live' });
  assert.equal(third.added, 0);
});

test('live audience: a contact verified later joins the same running campaign', async () => {
  await ageLiveSync();
  // The unverified contact gets checked and comes back VALID.
  await scoped('contacts', ctx).updateOne({ _id: 'ct-unverified' },
    { $set: { verification: { status: 'VALID', reason: 'domain_mx_ok', confidence: 'medium', version: 2 } } });
  const r = await syncLiveAudience({ organizationId: ORG, campaignId: 'camp-live' });
  assert.equal(r.added, 1, `freshly verified contact must join, got ${JSON.stringify(r)}`);
  const row = await scoped('campaign_recipients', ctx).findOne({ _id: 'camp-live:ct-unverified' });
  assert.equal(row?.status, 'queued');
});

test('live audience: paused-pending recipient upgrades to queued when VALID', async () => {
  await ageLiveSync();
  await scoped('contacts', ctx).updateOne({ _id: 'ct-pending' },
    { $set: { verification: { status: 'VALID', reason: 'smtp_rcpt_verified', confidence: 'high', version: 2 } } });
  const r = await syncLiveAudience({ organizationId: ORG, campaignId: 'camp-live' });
  assert.ok(r.upgraded >= 1, `pending recipient must upgrade, got ${JSON.stringify(r)}`);
  const row = await scoped('campaign_recipients', ctx).findOne({ _id: 'camp-live:ct-pending' });
  assert.equal(row.status, 'queued');
  assert.ok(!row.reason, 'the hold reason clears on upgrade');
});

test('live audience: blast campaigns never sync; paused campaigns never sync', async () => {
  await scoped('campaigns', ctx).create({
    _id: 'camp-blast-live', status: 'queued', sendMode: 'blast', stream: 'outreach',
    templateId: 'tpl-l', accountPool: ['acc-l'], rotation: 'round_robin',
    listIds: ['list-L'], intake: { status: 'done' }, createdAt: new Date().toISOString()
  });
  const blast = await syncLiveAudience({ organizationId: ORG, campaignId: 'camp-blast-live' });
  assert.equal(blast.reason, 'blast');

  await scoped('campaigns', ctx).updateOne({ _id: 'camp-live' }, { $set: { status: 'paused' } });
  const paused = await syncLiveAudience({ organizationId: ORG, campaignId: 'camp-live' });
  assert.equal(paused.reason, 'status:paused');
  await scoped('campaigns', ctx).updateOne({ _id: 'camp-live' }, { $set: { status: 'queued' } });
});

test('live audience: quota exhausted → sync stops and waits (no free sends)', async () => {
  // Growth plan allows 30 000 sends — fill the ledger to the brim.
  await collection('usage_counters').updateOne({ _id: `${ORG}:2026-11` },
    { $set: { sends: 30_000 } });
  await scoped('contacts', ctx).create({
    _id: 'ct-late', email: 'late@x.test', status: 'subscribed', listIds: ['list-L'],
    verification: { status: 'VALID', reason: 'smtp_rcpt_verified', confidence: 'high', version: 2 },
    createdAt: new Date().toISOString()
  });
  await ageLiveSync();
  const r = await syncLiveAudience({ organizationId: ORG, campaignId: 'camp-live' });
  assert.equal(r.reason, 'quota');
  assert.equal(r.added, 0);
  const row = await scoped('campaign_recipients', ctx).findOne({ _id: 'camp-live:ct-late' });
  assert.equal(row, null, 'quota-blocked contacts are not written');
});

test('completion: human campaigns stay live until paused; blasts still complete', async () => {
  // Finished human campaign → stays queued (LIVE).
  await scoped('campaigns', ctx).create({
    _id: 'camp-human-done', status: 'queued', sendMode: 'human', organizationId: ORG,
    intake: { status: 'done' }, createdAt: new Date().toISOString()
  });
  await scoped('campaign_batches', ctx).create({ _id: 'b-hd', organizationId: ORG, campaignId: 'camp-human-done', status: 'done' });
  const h = await completeFinishedCampaigns({ campaignId: 'camp-human-done' });
  assert.equal(h, 0, 'a finished human campaign must NOT complete — it stays live');
  assert.equal((await scoped('campaigns', ctx).findOne({ _id: 'camp-human-done' })).status, 'queued');

  // Finished blast campaign → completed (unchanged behaviour).
  await scoped('campaigns', ctx).create({
    _id: 'camp-blast-done', status: 'queued', sendMode: 'blast', organizationId: ORG,
    intake: { status: 'done' }, createdAt: new Date().toISOString()
  });
  await scoped('campaign_batches', ctx).create({ _id: 'b-bd', organizationId: ORG, campaignId: 'camp-blast-done', status: 'done' });
  const b = await completeFinishedCampaigns({ campaignId: 'camp-blast-done' });
  assert.equal(b, 1, 'finished blasts still complete');
  assert.equal((await scoped('campaigns', ctx).findOne({ _id: 'camp-blast-done' })).status, 'completed');
});
