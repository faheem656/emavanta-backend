/**
 * Campaign intake at scale.
 *
 * A launch never loads the audience into memory. The API counts the audience with
 * countDocuments, then a worker copies it into campaign_recipients one chunk at a
 * time. Each chunk is idempotent:
 *
 *   recipient._id  = `${campaignId}:${contactId}`   -> re-running a chunk cannot duplicate
 *   chunk._id      = `${campaignId}:${offset}`      -> a finished chunk is skipped
 *   event.dedupeKey= `queued:${recipientId}`        -> one "queued" event per recipient, ever
 *
 * Batches stay small (streamConfig size), so a job is at most a few hundred sends and
 * a crash only costs that batch (checkpointed).
 */
import { collection, scoped } from '../database/store.js';
import { writeWithOutbox } from '../database/outbox.js';
import { streamConfig } from '../deliverability/index.js';
import { newId } from '../shared/utils.js';
import { getQueue } from '../queue/index.js';
import { verificationGate } from '../email-verification/index.js';
import { reserve, usageLedgerId } from '../entitlements/metering.js';
import { effectiveAddons } from '../entitlements/definitions.js';

export const INTAKE_CHUNK = Math.max(200, Number(process.env.INTAKE_CHUNK || 2000));

/** Audience size without touching the rows. `valid_only` counts only contacts
 *  whose latest verification is VALID (campaigns that send to verified leads). */
export const countAudience = async ({ organizationId, listIds, audienceFilter }) => {
  if (!listIds?.length) return 0;
  const filter = {
    deleted: { $ne: true },
    listIds: { $in: listIds }
  };
  if (audienceFilter === 'valid_only') filter['verification.status'] = 'VALID';
  return scoped('contacts', { organizationId }).countDocuments(filter);
};

/**
 * Copy one page of contacts into recipients + batches + one outbox event.
 * Returns how many rows were added and whether the audience is exhausted.
 */
export const intakeChunk = async ({
  organizationId, campaignId, listIds = [], offset = 0, after = null, limit = INTAKE_CHUNK,
  accountPool = [], rotation, stream = 'marketing', sendMode = 'human', gapSeconds,
  sendPolicy, traceId, dryRun = false, audienceFilter = 'all'
}) => {
  const ctx = { organizationId };
  if (!listIds.length) return { added: 0, offset, done: true, batchIds: [] };

  // Cursor pagination: `after` is the last _id seen. Deep `skip` is O(offset) and would
  // crawl once the audience is in the hundreds of thousands.
  const filter = { deleted: { $ne: true }, listIds: { $in: listIds } };
  // valid_only: only verified-VALID contacts are ever copied into the queue.
  if (audienceFilter === 'valid_only') filter['verification.status'] = 'VALID';
  if (after) filter._id = { $gt: after };
  const contacts = await scoped('contacts', ctx).find(filter, { limit, sort: { _id: 1 } });
  if (!contacts.length) return { added: 0, offset, done: true, batchIds: [], nextAfter: after };

  const now = new Date().toISOString();
  const batchSize = Math.max(25, Math.min(500, streamConfig(stream).batchSize || 250));

  // Never let an unsubscribed, bounced or suppressed address into the queue:
  // it is stored as a PAUSED lead with the exact reason, and a "skipped" event
  // makes that reason visible in the per-lead stream.
  const emails = contacts.map(ct => String(ct.email || '').toLowerCase().trim()).filter(Boolean);
  const supRows = emails.length
    ? await scoped('suppressions', ctx).find({ email: { $in: emails }, status: { $ne: 'expired' } }, { limit: 5000 })
    : [];
  const supByEmail = new Map(supRows.map(s => [String(s.email || '').toLowerCase().trim(), s]));
  const skipReasonFor = ct => {
    if (ct.status === 'unsubscribed') return 'unsubscribed';
    if (ct.status === 'bounced') return 'already_bounced';
    const sup = supByEmail.get(String(ct.email || '').toLowerCase().trim());
    if (sup) {
      const r = String(sup.reason || '').toLowerCase();
      if (r.includes('unsub')) return 'unsubscribed';
      if (r.includes('bounc')) return 'already_bounced';
      return 'suppressed';
    }
    // Verification gate (DB-first): INVALID blocks, PENDING waits, UNKNOWN /
    // CATCH_ALL hold per campaign policy — never silently sent (plan rule).
    const gate = verificationGate(ct, sendPolicy);
    if (gate) return gate.reason;
    return null;
  };
  const recipients = contacts.map(ct => {
    const reason = skipReasonFor(ct);
    return {
      _id: `${campaignId}:${ct._id}`,
      organizationId, campaignId, contactId: ct._id, email: ct.email,
      status: reason ? 'paused' : 'queued', ...(reason ? { reason } : {}), createdAt: now
    };
  });

  const batches = [];
  for (let i = 0; i < recipients.length; i += batchSize) {
    const slice = recipients.slice(i, i + batchSize);
    batches.push({
      _id: `batch-${campaignId}-${offset + i}`,
      organizationId, campaignId, index: offset + i, status: 'queued', checkpoint: 0,
      total: slice.length, recipientIds: slice.map(r => r._id), createdAt: now
    });
  }

  // Deterministic event id as well as dedupeKey: a retried chunk must not add a second
  // "queued" row for the same recipient.
  const events = recipients.map(r => r.status === 'paused'
    ? { _id: `ev-skipped-${r._id}`, organizationId, type: 'skipped', dedupeKey: `skipped:${r._id}`,
        campaignId, contactId: r.contactId, email: r.email, note: r.reason || 'suppressed', createdAt: now }
    : { _id: `ev-queued-${r._id}`, organizationId, type: 'queued', dedupeKey: `queued:${r._id}`,
        campaignId, contactId: r.contactId, email: r.email, createdAt: now });

  const nextAfter = contacts[contacts.length - 1]._id;
  if (dryRun) return { added: recipients.length, offset, done: false, nextAfter, batchIds: batches.map(b => b._id) };

  // Re-running a chunk (pause → Launch again) must not clobber live rows: a full
  // replace used to flip already-sent recipients back to `queued` and reset batch
  // checkpoints, which re-sent the whole list. Only rows that do not exist yet
  // are written; sent / paused statuses and finished batches survive a relaunch.
  const existingIds = new Set((await collection('campaign_recipients')
    .find({ _id: { $in: recipients.map(r => r._id) } }, { projection: { _id: 1 } })).map(r => r._id));
  const freshRecipients = recipients.filter(r => !existingIds.has(r._id));
  const existingBatches = new Set((await collection('campaign_batches')
    .find({ _id: { $in: batches.map(b => b._id) } }, { projection: { _id: 1 } })).map(b => b._id));
  const freshBatches = batches.filter(b => !existingBatches.has(b._id));
  if (freshRecipients.length) await collection('campaign_recipients').bulkCreate(freshRecipients);
  if (freshBatches.length) await collection('campaign_batches').bulkCreate(freshBatches);
  // Chunk markers are idempotent: a relaunch (new epoch, same offset) re-runs
  // chunk 0 over already-copied contacts — that must never fail the intake job
  // and leave the campaign stuck on "Copying your audience…".
  const chunkId = `${campaignId}:${offset}`;
  if (!(await collection('campaign_chunks').findOne({ _id: chunkId }))) {
    await collection('campaign_chunks').bulkCreate([{
      _id: chunkId, organizationId, campaignId, offset, size: recipients.length, createdAt: now
    }]);
  }
  // Queued events exist once per recipient, ever — only new recipients get one.
  const freshEvents = events.filter(e => !existingIds.has(String(e.dedupeKey || '').replace(/^(queued|skipped):/, '')));
  if (freshEvents.length) await collection('delivery_events').bulkCreate(freshEvents);

  // The relay turns this event into batch jobs; the writers never touch the send queues.
  const { event } = await writeWithOutbox({
    organizationId,
    docs: [],
    event: {
      type: 'campaign.execute', queue: 'outbox',
      payload: {
        campaignId, organizationId, offset, batchIds: batches.map(b => b._id),
        accountPool, rotation, stream, sendMode, gapSeconds, sendPolicy, traceId
      }
    }
  });
  await getQueue('outbox').add('outbox.publish', { eventId: event._id }, { jobId: `outbox-${event._id}` });

  return { added: recipients.length, freshAdded: freshRecipients.length, offset,
    done: contacts.length < limit, nextAfter, batchIds: batches.map(b => b._id) };
};

/* ── LIVE AUDIENCE — human-paced campaigns keep pulling their lists ──────
 * User directive: a launched human-paced campaign stays running until the
 * user pauses it, and new contacts from its lists (newly imported, tagged in
 * later, or freshly verified VALID under `valid_only`) join the queue by
 * themselves. Blast campaigns never sync — they are one-shot.
 *
 * Safety rails: throttled per campaign · quota reserved for every fresh
 * contact (same send allowance as launch) · recipient ids stay
 * `${campaignId}:${contactId}` so re-scans can never duplicate a send.
 */
const LIVE_OFFSET_BASE = 10_000_000_000_000;   // batch/chunk ids never collide with intake offsets
const LIVE_SYNC_THROTTLE_MS = Math.max(5000, Number(process.env.LIVE_SYNC_THROTTLE_MS || 15000));
const LIVE_SYNC_PAGE = Math.max(50, Number(process.env.LIVE_SYNC_PAGE || 1000));

/**
 * One throttled live-sync pass for a running human-paced campaign.
 * @returns {Promise<{added:number, upgraded?:number, reason?:string}>}
 */
export const syncLiveAudience = async ({ organizationId, campaignId } = {}) => {
  if (!organizationId || !campaignId) return { added: 0, reason: 'bad_args' };
  const ctx = { organizationId };
  const campaign = await scoped('campaigns', ctx).findOne({ _id: campaignId });
  if (!campaign) return { added: 0, reason: 'gone' };
  if (campaign.status !== 'queued') return { added: 0, reason: `status:${campaign.status}` };
  if ((campaign.sendMode || 'human') === 'blast') return { added: 0, reason: 'blast' };
  const intake = campaign.intake || {};
  if (intake.status === 'running') return { added: 0, reason: 'intake_running' };
  if (intake.status === 'cancelled') return { added: 0, reason: 'intake_cancelled' };

  const now = Date.now();
  const live = campaign.liveSync || {};
  if (live.at && now - Date.parse(live.at) < LIVE_SYNC_THROTTLE_MS) {
    return { added: 0, reason: 'throttled', at: live.at };
  }
  // Atomic claim: two callers (pacer tick + verification hook) can never run
  // the same window — the conditional updateOne only matches when the throttle
  // has actually expired (or nothing was ever synced).
  const claim = await scoped('campaigns', ctx).updateOne(
    { _id: campaignId, status: 'queued',
      $or: [{ 'liveSync.at': { $exists: false } },
        { 'liveSync.at': { $lte: new Date(now - LIVE_SYNC_THROTTLE_MS).toISOString() } }] },
    { $set: { 'liveSync.at': new Date(now).toISOString() } });
  if (!claim.matchedCount) return { added: 0, reason: 'throttled' };

  const listIds = campaign.listIds || [];
  if (!listIds.length) return { added: 0, reason: 'no_lists' };
  const audienceFilter = campaign.audienceFilter === 'valid_only' ? 'valid_only' : 'all';
  const pageCursor = live.cursor || null;

  // ── Upgrade pass: contacts paused at intake (PENDING/UNKNOWN/…) whose
  //    latest check is now VALID rejoin the queue. They were already reserved
  //    at launch, so no new quota is needed. Their batch may be closed — the
  //    pacer's loose-recipient path picks them up once open batches drain.
  let upgraded = 0;
  try {
    const paused = await scoped('campaign_recipients', ctx).find(
      { campaignId, status: 'paused',
        reason: { $in: ['verification_pending', 'verification_unknown', 'verification_catch_all',
          'verification_invalid', 'verification_error', 'verification_risky', 'not_valid_only'] } },
      { limit: 200 });
    if (paused.length) {
      const ctIds = paused.map(r => r.contactId).filter(Boolean);
      const validNow = new Set((await scoped('contacts', ctx).find(
        { _id: { $in: ctIds }, 'verification.status': 'VALID' }, { projection: { _id: 1 } })).map(c => c._id));
      for (const r of paused) {
        if (!validNow.has(r.contactId)) continue;
        const res = await scoped('campaign_recipients', ctx).updateOne(
          { _id: r._id, status: 'paused' }, { $set: { status: 'queued', reason: null } });
        if (!res.matchedCount) continue;
        upgraded += 1;
        try {
          await collection('delivery_events').bulkCreate([{
            _id: `ev-queued-${r._id}`, organizationId, type: 'queued', dedupeKey: `queued:${r._id}`,
            campaignId, contactId: r.contactId, email: r.email, note: 'verification_upgraded',
            createdAt: new Date().toISOString()
          }]);
        } catch { /* event is best-effort */ }
      }
    }
  } catch { /* upgrade pass is best-effort */ }

  // ── One page of the audience (same rules the launch-time intake uses:
  //    live rows only, subscribed contacts only, valid_only → latest check VALID).
  const filter = { deleted: { $ne: true }, listIds: { $in: listIds }, status: 'subscribed' };
  if (audienceFilter === 'valid_only') filter['verification.status'] = 'VALID';
  if (pageCursor) filter._id = { $gt: pageCursor };
  const page = await scoped('contacts', ctx).find(filter, { limit: LIVE_SYNC_PAGE, sort: { _id: 1 } });
  if (!page.length) {
    // End of the list — next pass laps from the start (catches contacts that
    // were tagged into the list later with older ids).
    await scoped('campaigns', ctx).updateOne({ _id: campaignId },
      { $set: { 'liveSync.cursor': null, 'liveSync.lappedAt': new Date().toISOString() } });
    return { added: 0, upgraded, reason: 'lap_done' };
  }

  // ── Fresh rows only: recipient._id is `${campaignId}:${contactId}`.
  const ids = page.map(ct => `${campaignId}:${ct._id}`);
  const existing = new Set((await collection('campaign_recipients')
    .find({ _id: { $in: ids } }, { projection: { _id: 1 } })).map(r => r._id));
  const freshCount = ids.filter(id => !existing.has(id)).length;

  // ── Quota BEFORE the write: live contacts consume the same send allowance
  //    as launch-time audience. When it runs out the campaign waits (cursor
  //    untouched) — the next pass retries the same page.
  if (freshCount > 0) {
    const org = await collection('organizations').findOne({ _id: organizationId }) || {};
    const plan = ctx.demo ? 'growth' : org?.plan || 'free';
    const addons = effectiveAddons(org);
    const cycle = org.cycle || new Date().toISOString().slice(0, 7);
    const ledgerId = usageLedgerId(organizationId, cycle);
    const ledger = await collection('usage_counters').findOne({ _id: ledgerId });
    const used = { sends: Math.max(Number(ledger?.sends || 0), 0) };
    const quota = reserve({ plan, addons, dimension: 'sends', quantity: freshCount, used });
    if (!quota.ok) return { added: 0, upgraded, reason: 'quota' };
    const filterQ = { _id: ledgerId, ...(quota.limit < 0 ? {} : { sends: { $lte: quota.limit - freshCount } }) };
    const got = ledger
      ? await collection('usage_counters').updateOne(filterQ, { $inc: { sends: freshCount } })
      : await collection('usage_counters').create({ _id: ledgerId, organizationId, cycle, sends: freshCount });
    if (got && got.matchedCount === 0) return { added: 0, upgraded, reason: 'quota' };

    // ── Copy through the SAME intake path (skip rules, batches, events,
    //    outbox fan-out) with a namespaced offset so ids never collide.
    const offset = LIVE_OFFSET_BASE + now;
    await intakeChunk({
      organizationId, campaignId, listIds,
      after: pageCursor, limit: LIVE_SYNC_PAGE, offset,
      accountPool: campaign.accountPool || [], rotation: campaign.rotation,
      stream: campaign.stream || 'marketing', sendMode: campaign.sendMode || 'human',
      gapSeconds: campaign.gapSeconds, sendPolicy: campaign.sendPolicy,
      traceId: 'live-sync', audienceFilter
    });
  }

  await scoped('campaigns', ctx).updateOne({ _id: campaignId }, { $set: {
    'liveSync.cursor': page.length < LIVE_SYNC_PAGE ? null : page[page.length - 1]._id,
    'liveSync.total': Number(live.total || 0) + freshCount,
    'liveSync.lastRunAt': new Date().toISOString()
  } });
  return { added: freshCount, upgraded };
};

/** Progress counters straight from the database — never a full scan into memory. */
export const campaignProgress = async ({ organizationId, campaignId }) => {
  const ctx = { organizationId };
  const [total, queued, sent, paused, batches, doneBatches] = await Promise.all([
    scoped('campaign_recipients', ctx).countDocuments({ campaignId }),
    scoped('campaign_recipients', ctx).countDocuments({ campaignId, status: 'queued' }),
    scoped('campaign_recipients', ctx).countDocuments({ campaignId, status: 'sent' }),
    scoped('campaign_recipients', ctx).countDocuments({ campaignId, status: 'paused' }),
    scoped('campaign_batches', ctx).countDocuments({ campaignId }),
    scoped('campaign_batches', ctx).countDocuments({ campaignId, status: 'done' })
  ]);
  return { total, queued, sent, paused, batches, doneBatches,
    percent: total ? Math.round((sent / total) * 1000) / 10 : 0 };
};
