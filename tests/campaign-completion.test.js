/**
 * Campaign completion + stuck-intake recovery (user report: a 133/133 blast
 * stayed `queued` with the banner stuck on "Copying your audience… 0 of 138").
 * Locks down:
 *  - intakeChunk is idempotent — a relaunch re-running chunk 0 never throws,
 *  - the sweep re-kicks a STALE blast intake chain (human mode already had
 *    the pacer's recovery; blast had nobody),
 *  - completeFinishedCampaigns: a live copy (fresh beat) still blocks, but a
 *    STUCK copy where every contact already has a recipient row no longer
 *    pins the campaign at "queued" forever,
 *  - normal completion rules (open batches / queued leads) still hold.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URI; // in-memory store

const { collection, scoped } = await import('../packages/database/store.js');
const { closeQueues, getQueue } = await import('../packages/queue/index.js');
const { intakeChunk } = await import('../packages/scale/intake.js');
const { reviveStalledPacers } = await import('../apps/api/src/workers/schedulerSweep.js');
const { completeFinishedCampaigns } = await import('../apps/api/src/workers/campaignRunner.js');

const ORG = `org-done-${Date.now()}`;
const ctx = { organizationId: ORG };
const old = () => new Date(Date.now() - 600000).toISOString(); // 10 min ago

after(async () => { await closeQueues(); });

const seedBase = async () => {
  await scoped('organizations', ctx).create({ _id: ORG, name: 'Done', plan: 'growth', cycle: '2026-11', addons: {} });
  for (const [id, email] of [['c-a', 'a@d.test'], ['c-b', 'b@d.test'], ['c-c', 'c@d.test']]) {
    await scoped('contacts', ctx).create({ _id: id, email, status: 'subscribed', listIds: ['l-done'], createdAt: new Date().toISOString() });
  }
};

test('intakeChunk is idempotent — re-running the same offset never throws', async () => {
  await seedBase();
  await scoped('campaigns', ctx).create({
    _id: 'camp-idem', status: 'queued', sendMode: 'blast', stream: 'outreach',
    listIds: ['l-done'], createdAt: new Date().toISOString()
  });
  const args = { organizationId: ORG, campaignId: 'camp-idem', listIds: ['l-done'],
    offset: 0, limit: 50, sendMode: 'blast', stream: 'outreach' };

  const first = await intakeChunk(args);
  assert.equal(first.done, true, 'small list exhausts in one chunk');
  const second = await intakeChunk(args); // relaunch re-runs chunk 0
  assert.ok(second, 'second run completes without throwing');

  const recipients = await scoped('campaign_recipients', ctx).find({ campaignId: 'camp-idem' });
  const chunks = await collection('campaign_chunks').find({ campaignId: 'camp-idem' });
  const batches = await scoped('campaign_batches', ctx).find({ campaignId: 'camp-idem' });
  assert.equal(recipients.length, 3, 'no duplicate recipient rows');
  assert.equal(chunks.length, 1, 'chunk marker written exactly once');
  assert.equal(batches.length, 1, 'no duplicate batches');
});

test('sweep re-kicks a STALE blast intake chain but leaves a live one alone', async () => {
  await scoped('campaigns', ctx).create({
    _id: 'camp-stale', status: 'queued', sendMode: 'blast', stream: 'outreach',
    listIds: ['l-done'], accountPool: [], rotation: 'round_robin',
    intake: { status: 'running', done: 0, total: 3, chunkSize: 2000, epoch: 111, startedAt: old() },
    createdAt: new Date().toISOString()
  });
  await scoped('campaigns', ctx).create({
    _id: 'camp-live', status: 'queued', sendMode: 'blast', stream: 'outreach',
    listIds: ['l-done'], accountPool: [], rotation: 'round_robin',
    intake: { status: 'running', done: 1, total: 3, chunkSize: 2000, epoch: 222,
      startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
    createdAt: new Date().toISOString()
  });

  await reviveStalledPacers();

  const stale = await scoped('campaigns', ctx).findOne({ _id: 'camp-stale' });
  assert.notEqual(stale.intake.epoch, 111, 'stale chain gets a fresh epoch');
  assert.ok(Date.parse(stale.intake.updatedAt) > Date.now() - 10000, 'beat refreshed');
  const jobs = await getQueue('campaign_intake').getWaiting();
  assert.ok(jobs.some(j => String(j.id || '').includes('camp-stale')), 'recovery intake job queued');

  const live = await scoped('campaigns', ctx).findOne({ _id: 'camp-live' });
  assert.equal(live.intake.epoch, 222, 'a live copy is not disturbed');
});

test('completeFinishedCampaigns: stuck copy finishes, live copy waits', async () => {
  const mk = async (id, intake, recipients, batchStatus = null) => {
    await scoped('campaigns', ctx).create({
      _id: id, status: 'queued', sendMode: 'blast', stream: 'outreach',
      listIds: ['l-done'], intake, createdAt: new Date().toISOString()
    });
    for (let i = 0; i < recipients; i++) {
      await scoped('campaign_recipients', ctx).create({
        _id: `${id}:r${i}`, organizationId: ORG, campaignId: id,
        contactId: `r${i}`, email: `r${i}@d.test`, status: 'sent',
        createdAt: new Date().toISOString()
      });
    }
    if (batchStatus) {
      await scoped('campaign_batches', ctx).create({
        _id: `${id}:b`, organizationId: ORG, campaignId: id, index: 0,
        status: batchStatus, recipientIds: [], createdAt: new Date().toISOString()
      });
    }
  };

  // Their exact bug: intake stuck 'running', copy actually finished → completes.
  await mk('camp-stuck', { status: 'running', done: 0, total: 3, startedAt: old() }, 3);
  assert.equal(await completeFinishedCampaigns({ campaignId: 'camp-stuck' }), 1);
  assert.equal((await scoped('campaigns', ctx).findOne({ _id: 'camp-stuck' })).status, 'completed');

  // A LIVE copy (fresh beat) still blocks completion.
  await mk('camp-wait', { status: 'running', done: 1, total: 3,
    startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, 3);
  assert.equal(await completeFinishedCampaigns({ campaignId: 'camp-wait' }), 0);
  assert.equal((await scoped('campaigns', ctx).findOne({ _id: 'camp-wait' })).status, 'queued');

  // Stale chain that only copied part of the audience → wait for the sweep's
  // re-kick to finish copying (never drop the remaining contacts).
  await mk('camp-mid', { status: 'running', done: 3, total: 10, startedAt: old() }, 3);
  assert.equal(await completeFinishedCampaigns({ campaignId: 'camp-mid' }), 0);
  assert.equal((await scoped('campaigns', ctx).findOne({ _id: 'camp-mid' })).status, 'queued');

  // Normal rules still hold: a queued lead or an open batch blocks completion.
  await mk('camp-left', { status: 'done', done: 3, total: 3 }, 3);
  await scoped('campaign_recipients', ctx).create({
    _id: 'camp-left:rl', organizationId: ORG, campaignId: 'camp-left',
    contactId: 'rl', email: 'rl@d.test', status: 'queued', createdAt: new Date().toISOString()
  });
  assert.equal(await completeFinishedCampaigns({ campaignId: 'camp-left' }), 0);

  await mk('camp-batch', { status: 'done', done: 3, total: 3 }, 3, 'queued');
  assert.equal(await completeFinishedCampaigns({ campaignId: 'camp-batch' }), 0);

  // Intake 'cancelled' (paused for later resume) never auto-completes.
  await mk('camp-cxl', { status: 'cancelled', done: 3, total: 3 }, 3);
  assert.equal(await completeFinishedCampaigns({ campaignId: 'camp-cxl' }), 0);
});
