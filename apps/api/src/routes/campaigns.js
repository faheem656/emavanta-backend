import {campaignLiveSnapshot} from '../services/campaignLive.js';
import { effectiveAddons } from '../../../../packages/entitlements/definitions.js';
import { scoped, collection, nativeDatabase, isMemoryMode } from '../../../../packages/database/store.js';
import { assertPermission, PERMISSIONS, canAccessWorkspace } from '../../../../packages/security/rbac.js';
import { campaignSchema, campaignDraftSchema, campaignPacingSchema } from '../../../../packages/validation/index.js';
import { pacingFor, estimate } from '../../../../packages/email-engine/cadence.js';
import { blocksToHtml } from '../../../../packages/email-engine/template.js';
import { preflight } from '../../../../packages/email-engine/preflight.js';
import { reserve, checkQuota, usageLedgerId } from '../../../../packages/entitlements/metering.js';
import { acquireStream } from '../../../../packages/rate-limiter/index.js';
import { getQueue } from '../../../../packages/queue/index.js';
import { countAudience, campaignProgress, INTAKE_CHUNK } from '../../../../packages/scale/intake.js';
import { writeWithOutbox } from '../../../../packages/database/outbox.js';
import { streamConfig, throughputFor } from '../../../../packages/deliverability/index.js';
import { newId, stableHash } from '../../../../packages/shared/utils.js';
import { badRequest, notFound, tooMany } from '../../../../packages/shared/errors.js';
import { audit } from '../plugins/audit.js';
import { fanoutBlastBatches, tokenFallbacksFor } from '../workers/campaignRunner.js';
import { whiteLabelFor } from '../../../../packages/entitlements/branding.js';
import { renderMessage } from '../../../../packages/email-engine/render.js';
import { sendMessage } from '../../../../packages/providers/index.js';
import { launchCampaign, scheduleLaunch, cancelSchedule, selectedSenderPool } from '../services/campaignLaunch.js';

export default async function campaignRoutes(app) {
  app.get('/campaigns', async req => scoped('campaigns', req.ctx).find({}, { sort: { createdAt: -1 } }));

  /* ---------------------------------------------------------------- */
  /* Autosave for the campaign wizard                                  */
  /*                                                                   */
  /* The browser writes its whole form state here every couple of      */
  /* seconds, so a reload, a dropped connection or a power cut resumes */
  /* exactly where it stopped instead of starting over.                */
  /* ---------------------------------------------------------------- */

  const draftKey = ctx => ({ organizationId: ctx.organizationId, userId: ctx.userId || 'owner' });

  app.get('/campaigns/drafts/current', async req => {
    const draft = await scoped('campaign_drafts', req.ctx).findOne(draftKey(req.ctx));
    return draft ? { draft } : { draft: null };
  });

  app.post('/campaigns/drafts', async req => {
    const input = campaignDraftSchema.parse(req.body || {});
    const key = draftKey(req.ctx);
    const existing = await scoped('campaign_drafts', req.ctx).findOne(key);
    const now = new Date().toISOString();
    if (existing) {
      await scoped('campaign_drafts', req.ctx).updateOne({ _id: existing._id },
        { $set: { state: input.state, campaignId: input.campaignId || null, updatedAt: now } });
      return { ok: true, draftId: existing._id, savedAt: now };
    }
    const created = await scoped('campaign_drafts', req.ctx).create({ _id: newId(), ...key,
      state: input.state, campaignId: input.campaignId || null, createdAt: now, updatedAt: now });
    return { ok: true, draftId: created._id, savedAt: now };
  });

  app.delete('/campaigns/drafts', async req => {
    const draft = await scoped('campaign_drafts', req.ctx).findOne(draftKey(req.ctx));
    if (draft) await scoped('campaign_drafts', req.ctx).deleteOne({ _id: draft._id });
    return { ok: true };
  });

  app.post('/campaigns', async req => {
    assertPermission(req.ctx, PERMISSIONS.CAMPAIGNS_WRITE);
    const input = campaignSchema.parse(req.body);
    // Default stays human-paced; an explicit blast choice is honoured on any stream.
    const campaign = await scoped('campaigns', req.ctx).create({ _id: newId(), ...input, status: 'draft',
      sendMode: input.sendMode || 'human', gapSeconds: input.gapSeconds,
      accountSelection: { rotation: input.rotation, stickyByContact: input.rotation === 'sticky_by_contact' },
      stats: { queued: 0, sent: 0, delivered: 0, bounced: 0, replied: 0 } });
    await audit(req.ctx, 'campaign.create', 'campaign', { name: input.name });
    return campaign;
  });

  // Only editable while a campaign remains a draft; update before preflight or launch.
  app.patch('/campaigns/:id', async req => {
    assertPermission(req.ctx, PERMISSIONS.CAMPAIGNS_WRITE);
    const c = await scoped('campaigns', req.ctx).findOne({ _id: req.params.id });
    if (!c) throw notFound('Campaign not found');
    if (c.status !== 'draft') throw badRequest('Only draft campaigns can be edited');
    const input = campaignSchema.parse(req.body);
    const result = await scoped('campaigns', req.ctx).updateOne({ _id: c._id, status: 'draft' }, { $set: {
      ...input, sendMode: input.sendMode || 'human',
      accountSelection: { rotation: input.rotation, stickyByContact: input.rotation === 'sticky_by_contact' }
    }, ...(input.startAt ? {} : { $unset: { startAt: '' } }) });
    if (!result.matchedCount) throw badRequest('Campaign is no longer a draft');
    // startAt is intentionally not supported until scheduled launch exists.
    return { ...c, ...input, sendMode: input.sendMode || 'human', status: 'draft' };
  });

  /**
   * Live pacing edits: mode, daily cap, pause between emails, schedule, timezone.
   * Allowed while the campaign is queued/paused — the pacer reloads the campaign
   * document on every tick, so the new numbers apply to the very next email.
   * Flipping to blast hands the remaining batches to the fast path immediately.
   */
  app.patch('/campaigns/:id/pacing', async req => {
    assertPermission(req.ctx, PERMISSIONS.CAMPAIGNS_WRITE);
    const c = await scoped('campaigns', req.ctx).findOne({ _id: req.params.id });
    if (!c) throw notFound('Campaign not found');
    const input = campaignPacingSchema.parse(req.body || {});
    const { gapSeconds, sendMode, ...policyUpdate } = input;
    const $set = { sendPolicy: { ...(c.sendPolicy || {}), ...policyUpdate } };
    if (gapSeconds !== undefined) $set.gapSeconds = gapSeconds;
    if (sendMode !== undefined) $set.sendMode = sendMode;
    await scoped('campaigns', req.ctx).updateOne({ _id: c._id }, { $set });
    const updated = { ...c, ...$set, sendPolicy: $set.sendPolicy };
    const pacing = pacingFor(updated);
    const mode = updated.sendMode || 'human';
    const pace = estimate({ recipients: 0, mode,
      gapSeconds: updated.gapSeconds || pacing.minDelaySec, dailyCap: pacing.dailyCap });
    // Mode switch while running: blast drains now, human re-arms the pacer.
    let handedOff = 0;
    if (mode === 'blast' && (c.sendMode || 'human') !== 'blast' && c.status === 'queued') {
      handedOff = await fanoutBlastBatches({ organizationId: req.ctx.organizationId, campaign: updated });
    } else if (mode === 'human' && c.sendMode === 'blast' && c.status === 'queued') {
      await getQueue('outreach').add('outreach.pacer', {
        organizationId: req.ctx.organizationId, campaignId: c._id,
        accountPool: updated.accountPool || [], rotation: updated.rotation,
        stream: updated.stream, sendPolicy: pacing
      }, { jobId: `pacer-${c._id}`, replace: true });
    }
    await audit(req.ctx, 'campaign.pacing_update', 'campaign',
      { sendMode: mode, dailyCap: pacing.dailyCap, gapSeconds: updated.gapSeconds ?? null,
        timezone: pacing.timezone || null, handedOff });
    return { ok: true, sendMode: mode, sendPolicy: pacing, gapSeconds: updated.gapSeconds ?? c.gapSeconds ?? null,
      pace, handedOff,
      message: mode === 'blast'
        ? (handedOff ? `Blast on — ${handedOff} batch(es) draining now.` : 'Blast mode saved.')
        : 'Pacing saved. Queued sending uses these settings on its next worker tick; paused campaigns stay paused.' };
  });

  /**
   * Swap the sender mailboxes of a campaign that is already running or paused.
   * The pacer and the batch runner read the LIVE pool on every tick, so the very
   * next email goes from the new mailbox set — no pause, no relaunch.
   */
  app.patch('/campaigns/:id/senders', async req => {
    assertPermission(req.ctx, PERMISSIONS.CAMPAIGNS_WRITE);
    const c = await scoped('campaigns', req.ctx).findOne({ _id: req.params.id });
    if (!c) throw notFound('Campaign not found');
    if (!['queued', 'paused'].includes(c.status)) throw badRequest('Only running or paused campaigns can change senders mid-flight.');
    const ids = [...new Set((Array.isArray(req.body?.accountPool) ? req.body.accountPool : []).map(String))];
    if (!ids.length) throw badRequest('Pick at least one mailbox.');
    const updated = { ...c, accountPool: ids };
    // Same rules as launch: active, verified, in this workspace.
    await selectedSenderPool(req.ctx, updated);
    const result = await scoped('campaigns', req.ctx).updateOne({ _id: c._id, status: c.status },
      { $set: { accountPool: ids } });
    if (!result.matchedCount) throw badRequest('Campaign status changed; refresh and try again.');
    await audit(req.ctx, 'campaign.senders_update', 'campaign', { id: c._id, accountPool: ids });
    return { ok: true, accountPool: ids,
      message: `Sender pool updated — the next email goes from ${ids.length} mailbox(es).` };
  });

  app.get('/campaigns/:id', async req => {
    const c = await scoped('campaigns', req.ctx).findOne({ _id: req.params.id });
    if (!c) throw notFound('Campaign not found');
    return c;
  });

  app.get('/campaigns/:id/recipients', async req => scoped('campaign_recipients', req.ctx)
    .find({ campaignId: req.params.id }, { limit: Number(req.query.limit || 100) }));

  app.post('/campaigns/:id/preflight', async req => {
    const c = await scoped('campaigns', req.ctx).findOne({ _id: req.params.id });
    if (!c) throw notFound('Campaign not found');
    const t = await scoped('templates', req.ctx).findOne({ _id: c.templateId });
    if (!t) throw badRequest('Template missing');
    return preflight({ subject: t.subject, html: t.mode === 'code' ? t.html : blocksToHtml(t.blocks, t.styles),
      tokens: req.body.tokens || {}, unsubscribeUrl: `https://track.emavanta.com/u/${c._id}` });
  });

  app.post('/campaigns/:id/tracking/sync', async req => {
    assertPermission(req.ctx, PERMISSIONS.CAMPAIGNS_WRITE);
    const campaign = await scoped('campaigns', req.ctx).findOne({ _id: req.params.id });
    if (!campaign) throw notFound('Campaign not found');
    const { pollTrackingChannels } = await import('../workers/trackingPoller.js');
    // Tenant-scoped only. Other campaigns in this tenant can also benefit
    // from the mailbox's scan; a report is attributed to its original message.
    return pollTrackingChannels({ organizationId: req.ctx.organizationId, force: true });
  });

  app.get('/campaigns/:id/live', async req=>{
    const campaign=await scoped('campaigns',req.ctx).findOne({_id:req.params.id});
    if(!campaign)throw notFound('Campaign not found');
    return campaignLiveSnapshot(req.ctx,campaign);
  });

  /** Everything about one campaign in one call: stats, percentages, timeline and events. */
  app.get('/campaigns/:id/tracking', async req => {
    const campaign = await scoped('campaigns', req.ctx).findOne({ _id: req.params.id });
    if (!campaign) throw notFound('Campaign not found');
    const types = ['queued','sent','delivered','opened','clicked','replied','bounced','complained','deferred','unsubscribed','test_sent','test_delivered'];
    // Counts cover the WHOLE campaign (indexed countDocuments). The old code
    // counted a 500-event sample, which silently undercounted busy campaigns.
    const summary = {};
    for (const t of types) summary[t] = await scoped('delivery_events', req.ctx).countDocuments({ campaignId: campaign._id, type: t });
    summary.softBounced = await scoped('delivery_events', req.ctx).countDocuments({ campaignId: campaign._id, type: 'bounced', bounceType: 'soft' });
    // Paged event stream: one page at a time — a campaign with millions of
    // events never ships (or renders) everything in a single response.
    const includeEvents = req.query?.includeEvents !== '0';
    const eventLimit = Math.min(500, Math.max(20, Number(req.query?.eventLimit) || 100));
    const eventSkip = Math.max(0, Number(req.query?.eventSkip) || 0);
    const [events, eventsTotal, accounts, recipientTotal, queuedNow, unknown, stalled] = await Promise.all([
      includeEvents ? scoped('delivery_events', req.ctx).find({ campaignId: campaign._id }, { sort: { createdAt: -1 }, limit: eventLimit, skip: eventSkip }) : Promise.resolve([]),
      scoped('delivery_events', req.ctx).countDocuments({ campaignId: campaign._id }),
      scoped('sending_accounts', req.ctx).find({}),
      scoped('campaign_recipients', req.ctx).countDocuments({ campaignId: campaign._id }),
      scoped('campaign_recipients', req.ctx).countDocuments({ campaignId: campaign._id, status: 'queued' }),
      scoped('campaign_recipients', req.ctx).find({ campaignId: campaign._id, status: 'delivery_unknown' }, { limit: 25 }),
      scoped('campaign_recipients', req.ctx).find({ campaignId: campaign._id, status: 'sending', sendingStartedAt: { $lt: new Date(Date.now() - 300000).toISOString() } }, { limit: 25 })
    ]);
    const reviewNeeded = [...unknown, ...stalled].map(r => ({ id: r._id, email: r.email, status: r.status }));
    const n = (a, b) => b ? Math.round((a / b) * 1000) / 10 : 0;
    const sent = summary.sent || Number(campaign.stats?.sent || 0);
    summary.sent = sent;
    const explicitDelivered = summary.delivered || 0;
    // User-selected display: retain actual receipts separately; never relabel
    // the sent-minus-bounced estimate as confirmed delivery.
    const delivered = Math.max(0, sent - Number(summary.bounced || 0));
    const deliveryEstimated = true;
    const deliveryUnconfirmed = Math.max(0, sent - explicitDelivered - Number(summary.bounced || 0));
    const engagementBase = delivered || sent;
    // The queued EVENT never disappears after a send, so the card shows the
    // recipients still waiting right now instead of the all-time count.
    summary.queued = queuedNow;
    summary.delivered = delivered; // the card reads summary, not the percentages
    const percentages = {
      delivery: n(delivered, sent),
      open: n(summary.opened, engagementBase),
      // Clicks can exceed opens (link scanners, blocked pixels) — the old
      // clicks/opens denominator produced impossible values like "200% of opens".
      click: n(summary.clicked, engagementBase),
      bounce: n(summary.bounced, sent),
      complaint: n(summary.complained, sent),
      unsubscribe: n(summary.unsubscribed, sent),
      // Progress = recipients processed / total. queued EVENTS never go away,
      // so sent/(sent+queuedEvents) froze around 50% forever.
      progress: recipientTotal ? n(recipientTotal - queuedNow, recipientTotal) : 0
    };
    // Last 7 days of sends for the chart — one indexed count per day.
    const timeline = {};
    const dayMs = 86400000;
    const todayStart = new Date();
    todayStart.setUTCHours(0, 0, 0, 0);
    for (let i = 6; i >= 0; i--) {
      const start = new Date(todayStart.getTime() - i * dayMs);
      const end = new Date(start.getTime() + dayMs);
      timeline[start.toISOString().slice(0, 10)] = { sent: await scoped('delivery_events', req.ctx).countDocuments({
        campaignId: campaign._id, type: 'sent',
        createdAt: { $gte: start.toISOString(), $lt: end.toISOString() } }) };
    }
    // Per-mailbox breakdown via indexed counts (the old one read the same
    // 500-event sample and missed mailboxes on busy campaigns).
    const accountIds = Array.isArray(campaign.accountPool) && campaign.accountPool.length
      ? campaign.accountPool : accounts.map(a => a._id);
    const byAccount = {};
    await Promise.all(accounts.filter(a => accountIds.includes(a._id)).map(async acc => {
      const row = { sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0 };
      await Promise.all(Object.keys(row).map(async t => {
        row[t] = await scoped('delivery_events', req.ctx)
          .countDocuments({ campaignId: campaign._id, sendingAccountId: acc._id, type: t });
      }));
      row.confirmedDelivered = row.delivered;
      row.delivered = Math.max(0, row.sent - row.bounced);
      byAccount[acc.fromEmail || acc._id] = row;
    }));
    const problems = await scoped('delivery_events', req.ctx).find(
      { campaignId: campaign._id, type: { $in: ['bounced', 'complained', 'unsubscribed', 'deferred'] } },
      { sort: { createdAt: -1 }, limit: 100 });
    // How it ACTUALLY sent: first/last send and the achieved gap — feeds the
    // read-only "Sending pace" card (pace is viewed here, never edited).
    const [firstSentRows, lastSentRows] = await Promise.all([
      scoped('delivery_events', req.ctx).find({ campaignId: campaign._id, type: 'sent' }, { sort: { createdAt: 1 }, limit: 1 }),
      scoped('delivery_events', req.ctx).find({ campaignId: campaign._id, type: 'sent' }, { sort: { createdAt: -1 }, limit: 1 })
    ]);
    const firstAt = firstSentRows[0]?.createdAt || null;
    const lastAt = lastSentRows[0]?.createdAt || null;
    const spanMs = firstAt && lastAt ? Math.max(0, Date.parse(lastAt) - Date.parse(firstAt)) : 0;
    const paceActual = {
      firstAt, lastAt, sent,
      avgGapSec: sent > 1 && spanMs > 0 ? Math.max(1, Math.round(spanMs / 1000 / (sent - 1))) : null,
      perHour: sent > 1 && spanMs >= 60000 ? Math.round(sent / (spanMs / 3600000)) : null
    };
    const openBatch = await scoped('campaign_batches', req.ctx)
      .findOne({ campaignId: campaign._id, status: { $ne: 'done' } });
    const poolIds = Array.isArray(campaign.accountPool) ? campaign.accountPool : [];
    const mailboxIssues = accounts
      .filter(a => (!poolIds.length || poolIds.includes(a._id)) && a.status && a.status !== 'active')
      .map(a => ({ fromEmail: a.fromEmail, status: a.status,
        lastError: a.lastError || null, limitedUntil: a.limitedUntil || null }));
    const blocked = openBatch?.blockedReason
      ? { reason: openBatch.blockedReason, at: openBatch.blockedAt || null } : null;
    return { campaign, summary, percentages, timeline, events, eventsTotal, reviewNeeded,
      recipients: recipientTotal, deliveryEstimated, deliveryUnconfirmed, confirmedDelivered: explicitDelivered, deliveryStatus: 'estimated', engagementBasis: delivered ? 'estimated delivered' : 'sent',
      bounceTracking: accounts.filter(a => accountIds.includes(a._id)).map(a => ({ accountId: a._id, email: a.fromEmail, method: a.tracking?.method || null, status: a.tracking?.status || 'not_configured', lastPolledAt: a.tracking?.lastPolledAt || null, hasError: !!a.tracking?.lastError })), blocked, mailboxIssues, byAccount, problems, paceActual };
  });

  /** Send a real tracked test through a connected account (mock in demo mode). */
  app.delete('/campaigns/:id', async req => {
    assertPermission(req.ctx, PERMISSIONS.CAMPAIGNS_WRITE);
    const c = await scoped('campaigns', req.ctx).findOne({ _id: req.params.id });
    if (!c) throw notFound('Campaign not found');
    if (['running', 'launching'].includes(c.status)) throw badRequest('Pause the campaign before deleting it');
    await scoped('campaigns', req.ctx).deleteOne({ _id: c._id });
    await audit(req.ctx, 'campaign.delete', 'campaign', {});
    return { ok: true };
  });

  app.post('/campaigns/:id/test-send', async req => {
    assertPermission(req.ctx, PERMISSIONS.CAMPAIGNS_SEND);
    const c = await scoped('campaigns', req.ctx).findOne({ _id: req.params.id });
    if (!c) throw notFound('Campaign not found');
    const to = String(req.body.email || req.body.to || '').toLowerCase().trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to) || to.length > 254) throw badRequest('Valid test recipient required');
    const template = await scoped('templates', req.ctx).findOne({ _id: c.templateId });
    if (!template) throw badRequest('Template missing');
    const accounts = await selectedSenderPool(req.ctx, c);
    if (req.body.accountId && !accounts.some(a => a._id === req.body.accountId))
      throw badRequest('Choose a mailbox from this campaign’s selected sender pool.');
    const account = req.body.accountId ? accounts.find(a => a._id === req.body.accountId) : accounts[0];
    // Never let an undefined mailbox reach sendMessage — a clear400 beats a
    // mysterious500 (this is the "undefined api" class of failure).
    if (!account) throw badRequest('No eligible sending mailbox for this test — open the campaign and fix the sender pool.');
    const recipient = { _id: `test-${stableHash('recipient', c._id, to)}`, email: to };
    // Real contact data when the test address exists in the workspace — the
    // test then shows exactly what a personalized send looks like.
    const contact = await scoped('contacts', req.ctx).findOne({ email: to })
      || { firstName: 'Test', lastName: '', company: 'Test preview', customFields: {} };
    const org=await collection('organizations').findOne({_id:req.ctx.organizationId});
    const message = renderMessage({ template, recipient, account, campaign: c, organizationId: req.ctx.organizationId,
      messageId: stableHash('campaign-test', c._id, to, newId()),
      includeEmavantaBrand: !whiteLabelFor(org), tokenFallbacks: await tokenFallbacksFor(req.ctx), contact });
    const tp=throughputFor(org?.plan||'growth'), stream=c.stream||'marketing';
    const limit=await acquireStream({organizationId:req.ctx.organizationId,stream,accountId:account._id,domain:String(account.fromEmail||'').split('@')[1]||'unknown',
      streamCapacity:stream==='outreach'?60:tp.burst,streamRefill:stream==='outreach'?1:tp.refillPerSec,
      accountCapacity:stream==='outreach'?10:Math.max(30,Math.round(tp.burst/4)),accountRefill:stream==='outreach'?.2:tp.refillPerSec,
      domainCapacity:stream==='outreach'?120:tp.burst*2,domainRefill:stream==='outreach'?2:tp.refillPerSec*2});
    if(!limit.ok)throw tooMany('Sending is temporarily rate limited. Please try again later.');
    const result = await sendMessage(account, message);
    const now = new Date().toISOString();
    const base = { organizationId: req.ctx.organizationId, campaignId: c._id, messageId: message.id,
      email: to, sendingAccountId: account._id, provider: account.authMethod };
    await collection('messages').create({ ...message, organizationId: req.ctx.organizationId,
      status: 'test_sent', providerMessageId: result.providerMessageId, sentAt: now });
    await collection('delivery_events').create({ _id: newId(), ...base, type: 'test_sent',
      dedupeKey: `test-sent:${message.id}:${Date.now()}`, createdAt: now });
    if (account.authMethod === 'mock' && process.env.NODE_ENV==='test' && result.accepted) await collection('delivery_events').create({ _id: newId(), ...base, type: 'test_delivered',
      dedupeKey: `test-delivered:${message.id}:${Date.now()}`, createdAt: now });
    await audit(req.ctx, 'campaign.test_send', 'campaign', { to, accountId: account._id });
    return { ok: true, to, subject: message.subject, messageId: message.id,
      providerMessageId: result.providerMessageId, account: account.fromEmail };
  });

  app.post('/campaigns/:id/launch', async req => {
    assertPermission(req.ctx, PERMISSIONS.CAMPAIGNS_SEND);
    const c = await scoped('campaigns', req.ctx).findOne({ _id: req.params.id });
    if (!c) throw notFound('Campaign not found');
    if (!['draft','paused','scheduled'].includes(c.status)) throw badRequest(`Campaign is ${c.status}`);
    // Explicit startAt → arm a scheduled launch instead of sending now.
    if (req.body?.startAt) return scheduleLaunch(req.ctx, c, req.body.startAt);
    return launchCampaign(req.ctx, c, { confirm: req.body?.confirm === true, traceId: req.id });
  });

  /** Cancel a scheduled launch — back to draft (or paused if it had launched before). */
  app.delete('/campaigns/:id/schedule', async req => {
    assertPermission(req.ctx, PERMISSIONS.CAMPAIGNS_WRITE);
    const c = await scoped('campaigns', req.ctx).findOne({ _id: req.params.id });
    if (!c) throw notFound('Campaign not found');
    return cancelSchedule(req.ctx, c);
  });

  /** Live counters for the launch banner — counts only, no row loading. */
  app.get('/campaigns/:id/progress', async req => {
    const c = await scoped('campaigns', req.ctx).findOne({ _id: req.params.id });
    if (!c) throw notFound('Campaign not found');
    const progress = await campaignProgress({ organizationId: req.ctx.organizationId, campaignId: c._id });
    const org = await collection('organizations').findOne({ _id: req.ctx.organizationId });
    // The stored intake accumulator can lag (relaunch reset, a lost chunk) —
    // the recipient rows are the live truth for "contacts added". The
    // denominator grows too when live sync adds beyond the launch total.
    const intake = c.intake ? {
      ...c.intake,
      done: progress.total,
      total: Math.max(Number(c.intake.total || 0), progress.total)
    } : null;
    const today = new Date().toISOString().slice(0, 10);
    const daily = {
      sent: c.sentTodayResetAt === today ? Number(c.sentToday || 0) : 0,
      cap: Number(pacingFor(c).dailyCap) || 50
    };
    return { ok: true, campaignId: c._id, status: c.status, intake, daily,
      throughput: throughputFor(req.ctx.demo ? 'growth' : org?.plan || 'free'), ...progress };
  });

  /** Stop a running intake (pause already stops sends). */
  app.post('/campaigns/:id/intake/cancel', async req => {
    assertPermission(req.ctx, PERMISSIONS.CAMPAIGNS_WRITE);
    const c = await scoped('campaigns', req.ctx).findOne({ _id: req.params.id });
    if (!c) throw notFound('Campaign not found');
    await scoped('campaigns', req.ctx).updateOne({ _id: c._id }, { $set: { 'intake.status': 'cancelled' } });
    return { ok: true, intake: { ...(c.intake || {}), status: 'cancelled' } };
  });

  app.post('/campaigns/:id/pause', async req => {
    assertPermission(req.ctx, PERMISSIONS.CAMPAIGNS_WRITE);
    // Only a RUNNING campaign can be paused — completed/draft/scheduled ones
    // must never flip back to a state that could send again.
    const res = await scoped('campaigns', req.ctx).updateOne(
      { _id: req.params.id, status: 'queued' },
      { $set: { status: 'paused', 'intake.status': 'cancelled' } });
    if (!res.matchedCount) throw badRequest('Only a running campaign can be paused.');
    // Intake stops too: a paused campaign must not keep copying recipients in the background.
    await scoped('campaign_recipients', req.ctx).updateMany({ campaignId: req.params.id, status: 'queued' }, { $set: { status: 'paused' } });
    return { ok: true };
  });
}
