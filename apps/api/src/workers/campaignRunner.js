import { collection, scoped, isMemoryMode } from '../../../../packages/database/store.js';
import { registerWorker, getQueue, hasPendingJob } from '../../../../packages/queue/index.js';
import { selectAccount } from '../../../../packages/email-engine/selection.js';
import { renderMessage } from '../../../../packages/email-engine/render.js';
import { VERIFICATION_VERSION } from '../../../../packages/email-verification/index.js';
import { sendMessage } from '../../../../packages/providers/index.js';
import { classifySendError } from '../../../../packages/deliverability/index.js';
import { newId } from '../../../../packages/shared/utils.js';
import { expireCryptoSubscription } from '../payments/crypto-service.js';
import { whiteLabelFor } from '../../../../packages/entitlements/branding.js';
import { pacingFor, isWithinWindow, nextSendAt } from '../../../../packages/email-engine/cadence.js';
import { verificationGate } from '../../../../packages/email-verification/index.js';

/**
 * BLAST_SENDERS — how many batch jobs the campaign queue runs in parallel
 * (the "multiple sender workers" the user asked for). Blast itself has NO
 * rate limiter anymore: lanes run at whatever the mailboxes accept.
 * Env `BLAST_SENDERS` overrides (clamped 1..10); default 5.
 */
export const BLAST_SENDERS = Math.max(1, Math.min(10, Number(process.env.BLAST_SENDERS) || 5));

/**
 * Hand every unfinished batch of a blast campaign to the fast batch path.
 * Used when a campaign is (or becomes) blast: one job per batch, each resuming
 * from its checkpoint, so a switched campaign drains in minutes — not at the
 * human gap. Skips batches whose job is already pending so a healthy retry
 * delay is never reset.
 */
export const fanoutBlastBatches = async ({ organizationId, campaign }) => {
  const ctx = { organizationId };
  const campaignId = campaign._id;
  const batches = await scoped('campaign_batches', ctx).find({ campaignId, status: { $ne: 'done' } });
  let queued = 0;
  for (const batch of batches) {
    if (!batch.recipientIds?.length) continue;
    if (await hasPendingJob('campaign', `batch-${batch._id}`)) continue;
    await getQueue('campaign').add('campaign.batch', {
      organizationId, campaignId, batchId: batch._id, recipientIds: batch.recipientIds,
      accountPool: campaign.accountPool || [], rotation: campaign.rotation,
      stream: campaign.stream, sendMode: 'blast', sendPolicy: pacingFor(campaign)
    }, { jobId: `batch-${batch._id}`, replace: true });
    queued += 1;
  }
  return queued;
};

/** UTC calendar day — the key the campaign-level daily cap resets on. */
const dayKey = () => new Date().toISOString().slice(0, 10);

/**
 * Campaign-level daily slot (user directive: "the campaign's daily limit is
 * how many emails THIS campaign sends per day" — across all its mailboxes,
 * not per mailbox). Atomic compare-and-increment: parallel blast batches can
 * never both take the last slot, and a new UTC day self-heals with no sweep.
 */
export const acquireCampaignDailySlot = async ({ organizationId, campaignId, dailyCap }) => {
  const cap = Number(dailyCap) > 0 ? Number(dailyCap) : 50;
  const today = dayKey();
  const ctx = { organizationId };
  // 1) Normal path: today's counter, only while still under the cap.
  let res = await scoped('campaigns', ctx).updateOne(
    { _id: campaignId, sentTodayResetAt: today, sentToday: { $lt: cap } },
    { $inc: { sentToday: 1 } });
  if (res.matchedCount) return { ok: true, cap };
  const c = await scoped('campaigns', ctx).findOne({ _id: campaignId });
  if (!c) return { ok: false, reason: 'gone' };
  const used = c.sentTodayResetAt === today ? Number(c.sentToday || 0) : 0;
  if (used >= cap) return { ok: false, reason: 'daily_cap', used, cap };
  // 2) New day (or the campaign's first send): reset the dated counter, take a slot.
  await scoped('campaigns', ctx).updateOne(
    { _id: campaignId, $or: [{ sentTodayResetAt: { $ne: today } }, { sentTodayResetAt: { $exists: false } }] },
    { $set: { sentToday: 0, sentTodayResetAt: today } });
  res = await scoped('campaigns', ctx).updateOne(
    { _id: campaignId, sentTodayResetAt: today, sentToday: { $lt: cap } },
    { $inc: { sentToday: 1 } });
  return res.matchedCount ? { ok: true, cap } : { ok: false, reason: 'daily_cap', cap };
};

/**
 * Give a daily slot back when nothing was actually sent (provider refused,
 * connection died, auth broken, recipient held). Retries and holds must never
 * burn the campaign's daily allowance — only real sends count.
 */
export const releaseCampaignDailySlot = async ({ organizationId, campaignId }) => {
  const ctx = { organizationId };
  await scoped('campaigns', ctx).updateOne(
    { _id: campaignId, sentToday: { $gt: 0 } },
    { $inc: { sentToday: -1 } });
};

/**
 * When a capped campaign may try again: the earlier of the next UTC day
 * (counter reset) and 15 minutes — so a cap the user raises mid-day re-arms
 * quickly instead of sleeping until midnight.
 */
export const dailyCapDelay = () => {
  const now = new Date();
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.min(900000, Math.max(1000, midnight - now.getTime() + 1500));
};

export const deliverOne = async ({ organizationId, campaignId, recipientId, account, template, campaign, sendPolicy, tokenFallbacks }) => {
  const ctx = { organizationId };
  const effectiveSendPolicy = sendPolicy || pacingFor(campaign || {});
  const scheduleNow = new Date();
  if (!isWithinWindow(effectiveSendPolicy, scheduleNow)) {
    return {
      deferred: true,
      reason: 'outside_campaign_schedule',
      nextSendAt: nextSendAt(effectiveSendPolicy, scheduleNow).toISOString()
    };
  }
  let org = await collection('organizations').findOne({ _id: organizationId });
  if (!isMemoryMode()) {
    org = await expireCryptoSubscription(organizationId);
    if (['crypto_expired','stripe_expired','platform_manual_override_expired'].includes(org?.planChangeSource) && Date.parse(campaign?.createdAt || 0) <= Date.parse(org.planExpiresAt || 0)) {
      const e=new Error('Subscription expired; this previously queued campaign is paused.'); e.code='PLAN_EXPIRED'; throw e;
    }
  }
  const recipient = await scoped('campaign_recipients', ctx).findOne({ _id: recipientId });
  if (!recipient || recipient.status !== 'queued') return { skipped: true };
  const suppressed = await scoped('suppressions', ctx).findOne({ email: recipient.email });
  if (suppressed) {
    await scoped('campaign_recipients', ctx).updateOne({ _id: recipientId, status:'queued' }, { $set: { status: 'paused', reason: 'suppressed' } });
    return { skipped: true, reason: 'suppressed' };
  }
  const pause = await scoped('sequence_pauses', ctx).findOne({ contactId: recipient.contactId, accountId: account._id });
  if (pause) {
    await scoped('campaign_recipients', ctx).updateOne({ _id: recipientId, status:'queued' }, { $set: { status: 'paused', reason: 'reply' } });
    return { skipped: true, reason: 'reply' };
  }
  // Personalization needs the CONTACT record — the recipient row only has the
  // address. Prefer the stored contactId, fall back to the address.
  const contact = await scoped('contacts', ctx).findOne({ $or: [
    ...(recipient.contactId ? [{ _id: recipient.contactId }] : []),
    { email: recipient.email }
  ] });
  // Never resend to a bounced/complained address — even if the suppression row
  // is missing (legacy rows, cross-worker races). Bounce protection is absolute.
  if (contact && ['bounced', 'complained'].includes(String(contact.status || ''))) {
    await scoped('campaign_recipients', ctx).updateOne({ _id: recipientId, status:'queued' },
      { $set: { status: 'paused', reason: 'already_bounced' } });
    return { skipped: true, reason: 'already_bounced' };
  }
  // Final verification gate — bypass-proof: even if a recipient slipped past
  // intake (paused→relaunch, API injection), INVALID never sends, PENDING waits,
  // UNKNOWN/CATCH_ALL hold per campaign policy (one policy engine: policy.js).
  const vGate = verificationGate(contact, effectiveSendPolicy);
  if (vGate) {
    await scoped('campaign_recipients', ctx).updateOne({ _id: recipientId, status: 'queued' },
      { $set: { status: 'paused', reason: vGate.reason } });
    return { skipped: true, reason: vGate.reason };
  }
  // valid_only campaigns: ONLY a current VALID verdict may send — even if the
  // contact slipped through an older queue row (re-verification downgraded it).
  if (campaign?.audienceFilter === 'valid_only' && contact?.verification?.status !== 'VALID') {
    await scoped('campaign_recipients', ctx).updateOne({ _id: recipientId, status: 'queued' },
      { $set: { status: 'paused', reason: 'not_valid_only' } });
    return { skipped: true, reason: 'not_valid_only' };
  }
  // Campaign-level daily limit: THIS campaign sends at most dailyCap emails
  // per UTC day across its whole mailbox pool. The slot is taken atomically
  // BEFORE the claim, so parallel blast batches cannot overshoot — the
  // recipient stays queued and retries after the reset (or a raised cap).
  const daySlot = await acquireCampaignDailySlot({
    organizationId, campaignId, dailyCap: Number(effectiveSendPolicy?.dailyCap) || 50 });
  if (!daySlot.ok) return { capped: true, reason: 'daily_cap' };
  const message = renderMessage({ template, recipient, account, campaign, organizationId, includeEmavantaBrand: !whiteLabelFor(org), tokenFallbacks, contact });
  // Atomic claim stops concurrent workers from sending the same queued recipient.
  const claim=await scoped('campaign_recipients', ctx).updateOne({ _id: recipientId, status:'queued' }, { $set: { status:'sending', sendingStartedAt:new Date().toISOString() } });
  if(!claim.matchedCount)return {skipped:true,reason:'already_claimed'};
  try {
    const result = await sendMessage(account, message);
    await collection('messages').create({ ...message, organizationId, status: 'sent', providerMessageId: result.providerMessageId,
      sentAt: new Date().toISOString() });
    // Rendered snapshot for audit/debug. In production PII fields are sealed with envelope encryption + TTL.
    await scoped('message_snapshots', ctx).create({ _id: newId(), messageId: message.id, campaignId,
      subject: message.subject, html: message.html, templateVersion: message.templateVersion, createdAt: new Date().toISOString() });
    const eventBase = { organizationId, campaignId, messageId: message.id, contactId: recipient.contactId || recipient._id,
      email: recipient.email, sendingAccountId: account._id, provider: account.authMethod };
    await collection('delivery_events').create({ _id: newId(), ...eventBase, type: 'sent',
      dedupeKey: `sent:${message.id}`, providerMessageId: result.providerMessageId, createdAt: new Date().toISOString() });
    // Provider acceptance is not an inbox delivery confirmation. Only isolated mock tests synthesize delivery.
    if (account.authMethod === 'mock' && process.env.NODE_ENV==='test') {
      await collection('delivery_events').create({ _id: newId(), ...eventBase, type: 'delivered',
        dedupeKey: `delivered:${message.id}`, note: 'test mock provider accepted', createdAt: new Date().toISOString() });
      await collection('campaigns').updateOne({ _id: campaignId }, { $inc: { 'stats.delivered': 1 } });
    }
    await scoped('campaign_recipients', ctx).updateOne({ _id: recipientId }, { $set: { status: 'sent', sendingAccountId: account._id } });
    await collection('campaigns').updateOne({ _id: campaignId }, { $inc: { 'stats.sent': 1 } });
    await scoped('sending_accounts', ctx).updateOne({ _id: account._id }, { $inc: { sentToday: 1, sentWeek: 1 } });
    return { ok: true, messageId: message.id };
  } catch (err) {
    // React to the failure the way the provider meant it — see classifySendError:
    //  - rejected → the ADDRESS itself refused: a definite bounce (suppress+count);
    //  - policy   → sender/content refusal: recipient never judged — hold only;
    //  - soft     → mailbox full / quota: temporary — hold only, never suppress;
    //  - auth     → the mailbox cannot log in: nothing was sent, keep the recipient
    //               queued and flag the mailbox for reconnect (auto-resumes after);
    //  - account  → provider is holding the whole mailbox (hourly limits): cool it
    //               down with a deadline, recipient stays queued;
    //  - unknown  → ambiguous mid-send outcome: manual review, mailbox cools down.
    const kind = classifySendError(err);
    const attempts = (recipient.attempts || 0) + 1;

    if (kind === 'rejected') {
      const at = new Date().toISOString();
      const email = String(recipient.email || '').toLowerCase().trim();
      await scoped('campaign_recipients', ctx).updateOne({ _id: recipientId },
        { $set: { status: 'bounced', error: err.message, attempts, bouncedAt: at } });
      if (email && !(await scoped('suppressions', ctx).findOne({ email }))) {
        await scoped('suppressions', ctx).create({ _id: newId(), email, reason: 'bounced', createdAt: at });
      }
      if (email) {
        // The CONTACT flips too (unsubscribe is the stronger signal and wins).
        // The verification verdict flips with it — bounce history beats any
        // earlier DNS/SMTP "valid" (free protection, never re-sends).
        await scoped('contacts', ctx).updateOne({ email, status: { $ne: 'unsubscribed' } },
          { $set: { status: 'bounced', bouncedAt: at,
            verification: { status: 'INVALID', reason: 'bounced', confidence: 'high',
              riskFlags: ['bounced_after_send'], verifiedAt: at, version: VERIFICATION_VERSION } } });
      }
      await collection('delivery_events').create({ _id: newId(), organizationId, campaignId,
        contactId: recipient.contactId || recipient._id, email, sendingAccountId: account._id,
        provider: account.authMethod, type: 'bounced', dedupeKey: `bounced:${recipientId}`, createdAt: at });
      await collection('campaigns').updateOne({ _id: campaignId }, { $inc: { 'stats.bounced': 1 } });
      // User directive: bounces NEVER stop the sending — no 5-per-hour mailbox
      // auto-pause, no campaign circuit breaker. The bounce is recorded
      // (suppression + counters) and the very next recipient keeps going.
      await scoped('sending_accounts', ctx).updateOne({ _id: account._id },
        { $inc: { bounceTotal: 1 } });
      await releaseCampaignDailySlot({ organizationId, campaignId });
      return { ok: false, bounced: true };
    }

    if (kind === 'policy') {
      // Sender/content/IP policy refusal — the RECIPIENT was never judged.
      // Hold the lead for a fix (content, domain, IP warm-up): never suppress,
      // never flip the contact, never count a bounce. The hold still shows up
      // on the campaign page as a deferred event so leads never vanish silently.
      await scoped('campaign_recipients', ctx).updateOne({ _id: recipientId },
        { $set: { status: 'paused', reason: 'policy_rejection', error: err.message, attempts } });
      await scoped('sending_accounts', ctx).updateOne({ _id: account._id },
        { $set: { lastError: `Policy refusal (not a bounce): ${err.message}` } });
      await scoped('delivery_events', ctx).create({
        campaignId, contactId: recipient.contactId, email: recipient.email, type: 'deferred',
        scope: 'held: content policy refusal', classification: err.message,
        provider: account.provider || 'unknown', dedupeKey: `hold:policy:${recipientId}:${attempts}:${Date.now()}`,
        createdAt: new Date().toISOString()
      });
      await scoped('campaigns', ctx).updateOne({ _id: campaignId }, { $inc: { 'stats.deferred': 1 } });
      await releaseCampaignDailySlot({ organizationId, campaignId });
      return { ok: false, policy: true };
    }

    if (kind === 'soft') {
      // Temporary recipient-side condition (mailbox full etc.): a full mailbox
      // is still a valid address — hold it, never suppress it. A relaunch
      // retries these once the mailbox has space again.
      await scoped('campaign_recipients', ctx).updateOne({ _id: recipientId },
        { $set: { status: 'paused', reason: 'mailbox_full', error: err.message, attempts } });
      await scoped('delivery_events', ctx).create({
        campaignId, contactId: recipient.contactId, email: recipient.email, type: 'deferred',
        scope: 'held: mailbox full (temporary)', classification: err.message,
        provider: account.provider || 'unknown', dedupeKey: `hold:soft:${recipientId}:${attempts}:${Date.now()}`,
        createdAt: new Date().toISOString()
      });
      await scoped('campaigns', ctx).updateOne({ _id: campaignId }, { $inc: { 'stats.deferred': 1 } });
      await releaseCampaignDailySlot({ organizationId, campaignId });
      return { ok: false, soft: true };
    }

    // ── No sending limits (user directive) ─────────────────────────────────
    // From here on NOTHING parks the mailbox and NOTHING stalls the campaign:
    // the recipient goes back to queued, the daily slot is refunded, and the
    // caller runs another pass shortly (or moves to the next mailbox).

    if (kind === 'auth') {
      // Login is broken — flag the mailbox for reconnect (the banner asks the
      // user to fix it), but no cooldown: other mailboxes keep sending now.
      await scoped('sending_accounts', ctx).updateOne({ _id: account._id },
        { $set: { status: 'reauth_required', lastError: err.message } });
      await scoped('campaign_recipients', ctx).updateOne({ _id: recipientId },
        { $set: { status: 'queued', error: 'Mailbox needs reconnect — this email sends after it is fixed.' } });
      await releaseCampaignDailySlot({ organizationId, campaignId });
      return { ok: false, retry: true };
    }

    if (kind === 'account') {
      // Provider throttling / hourly limit: nothing was sent, the recipient is
      // fine. Note the error on the mailbox and keep going — never `limited`.
      await scoped('sending_accounts', ctx).updateOne({ _id: account._id },
        { $set: { lastError: err.message } });
      await scoped('campaign_recipients', ctx).updateOne({ _id: recipientId },
        { $set: { status: 'queued', error: 'Provider busy — this email retries shortly.' } });
      await releaseCampaignDailySlot({ organizationId, campaignId });
      return { ok: false, retry: true };
    }

    // unknown: ambiguous outcome (TLS socket dropped, connection reset…).
    // No mailbox park, no manual-review dead-end — back to queued for the
    // next pass, slot refunded so retries never eat the daily allowance.
    await scoped('campaign_recipients', ctx).updateOne({ _id: recipientId },
      { $set: { status: 'queued', error: 'Connection interrupted — this email retries shortly.' } });
    await releaseCampaignDailySlot({ organizationId, campaignId });
    return { ok: false, retry: true };
  }
};

/** Registry fallbacks for {{tokens}} without an inline pipe — one read per job/tick. */
export const tokenFallbacksFor = async ctx => {
  try {
    const rows = await scoped('personalization_tokens', ctx).find({});
    return Object.fromEntries(rows.map(t => [t.token, t.fallback || '']));
  } catch { return {}; }
};

const loadCampaign = async ({ organizationId, campaignId, templateId }) => {
  const ctx = { organizationId };
  const campaign = await scoped('campaigns', ctx).findOne({ _id: campaignId });
  if (!campaign) return {};
  const template = await scoped('templates', ctx).findOne({ _id: templateId || campaign.templateId });
  const accounts = await scoped('sending_accounts', ctx).find({});
  return { campaign, template, accounts };
};

/** One job = 25–250 recipients. Claims reduce duplicate sends; ambiguous outcomes need manual review. */
const runBatch = async payload => {
  const { organizationId, campaignId, batchId, recipientIds = [], accountPool = [], rotation, stream } = payload;
  const ctx = { organizationId };
  const [campaign, template, allAccounts, batch] = await Promise.all([
    scoped('campaigns', ctx).findOne({ _id: campaignId }),
    scoped('templates', ctx).findOne({ _id: (await scoped('campaigns', ctx).findOne({ _id: campaignId }))?.templateId }),
    scoped('sending_accounts', ctx).find({}),
    scoped('campaign_batches', ctx).findOne({ _id: batchId })
  ]);
  const tokenFallbacks = await tokenFallbacksFor(ctx);
  if (!campaign || !template || !batch) return;
  if (batch.status === 'done') return;
  // A completed campaign must NEVER send again — even if the queue redelivers
  // this job after the completion flip (at-least-once delivery).
  if (['paused', 'draft', 'completed'].includes(campaign.status)) return; // Resume re-fans this batch out via the sweep.
  const blast = (payload.sendMode || campaign.sendMode) === 'blast';
  if (!blast) {
    // The campaign was switched back to human while this batch job was queued:
    // retire the fast path and re-arm the one-at-a-time pacer instead.
    await getQueue('outreach').add('outreach.pacer', {
      organizationId, campaignId, accountPool: campaign.accountPool || [],
      rotation: campaign.rotation, stream: campaign.stream, sendPolicy: pacingFor(campaign)
    }, { jobId: `pacer-${campaignId}`, replace: true });
    return;
  }
  const sendPolicy = pacingFor({ ...campaign, sendPolicy: payload.sendPolicy || campaign.sendPolicy });
  // Live pool wins (mid-flight sender swap), launch payload is the fallback.
  const livePool = Array.isArray(campaign.accountPool) && campaign.accountPool.length
    ? campaign.accountPool : accountPool;
  // Blast honours the campaign's blast daily cap (default 5 000), not the
  // mailbox's small human-mode cap — otherwise a blast stalls at 50 sends.
  const accounts = (livePool.length ? allAccounts.filter(a => livePool.includes(a._id)) : allAccounts)
    .filter(a => a.status === 'active')
    .map(a => ({ ...a, dailyCap: Number(sendPolicy.dailyCap) || a.dailyCap }));
  if (!accounts.length) {
    // No mailbox can send right now: keep the batch queued and retry, never drop it.
    await scoped('campaign_batches', ctx).updateOne({ _id: batchId },
      { $set: { blockedAt: new Date().toISOString(), blockedReason: 'no_active_account' } });
    await getQueue('campaign').add('campaign.batch', { ...payload, batchId },
      { jobId: `batch-${batchId}`, replace: true, delay: 600000 });
    return;
  }
  const checkpoint = batch.checkpoint || 0;
  let state = campaign.accountState || {};
  // No rate limiter here (user directive): blast sends at whatever the
  // mailboxes accept — several parallel lanes, no token buckets.
  let retryPass = false;   // leads went back to queued mid-pass → rescan soon
  let sentThisPass = 0;    // real sends this pass (cheap-abort when none yet)
  if (batch.blockedReason) {
    // We are moving again — clear the parked reason so the campaign page stops
    // showing a stale "sending paused" banner.
    await scoped('campaign_batches', ctx).updateOne({ _id: batchId },
      { $set: { blockedAt: null, blockedReason: null } });
  }

    for (let i = checkpoint; i < recipientIds.length; i++) {
    // Re-check the campaign often: a manual pause must stop a long blast loop
    // mid-batch, not just at job start.
    if (i > checkpoint && (i - checkpoint) % 10 === 0) {
      const fresh = await scoped('campaigns', ctx).findOne({ _id: campaignId });
      if (fresh && ['paused', 'draft'].includes(fresh.status)) {
        await scoped('campaign_batches', ctx).updateOne({ _id: batchId },
          { $set: { checkpoint: i, blockedAt: new Date().toISOString(), blockedReason: 'paused' } });
        return; // no re-add — the sweep re-fans this batch out after Resume
      }
    }
    const scheduleNow = new Date();
    if (!isWithinWindow(sendPolicy, scheduleNow)) {
      const retryAt = nextSendAt(sendPolicy, scheduleNow);
      await scoped('campaign_batches', ctx).updateOne({ _id: batchId },
        { $set: { checkpoint: i, blockedAt: scheduleNow.toISOString(), blockedReason: 'campaign_schedule' } });
      await getQueue('campaign').add('campaign.batch', { ...payload, batchId },
        { jobId: `batch-${batchId}`, replace: true,
          delay: Math.max(1000, retryAt.getTime() - Date.now()) });
      return;
    }
    const recipientId = recipientIds[i];
    const recipient = await scoped('campaign_recipients', ctx).findOne({ _id: recipientId });
    if (!recipient || recipient.status !== 'queued') {
      await scoped('campaign_batches', ctx).updateOne({ _id: batchId }, { $set: { checkpoint: i + 1 } });
      continue;
    }
    const { account, state: next } = selectAccount({ accounts, strategy: rotation, contactId: recipientId, state, stream });
    state = next;
    if (!account) {
      // No eligible mailbox right now (reconnect needed / warmup / pool empty).
      // Park the batch and come back shortly — silently skipping here used to
      // mark the batch done and lose the rest of the list.
      await scoped('campaigns', ctx).updateOne({ _id: campaignId }, { $set: { accountState: state } });
      await scoped('campaign_batches', ctx).updateOne({ _id: batchId },
        { $set: { checkpoint: i, blockedAt: new Date().toISOString(), blockedReason: 'no_active_account' } });
      await getQueue('campaign').add('campaign.batch', { ...payload, batchId },
        { jobId: `batch-${batchId}-noacct-${Math.floor(Date.now() / 60000)}`, delay: 60000 });
      return;
    }
    try {
      const result = await deliverOne({ organizationId, campaignId, recipientId, account, template, campaign, sendPolicy, tokenFallbacks });
      if (result?.capped) {
        // Campaign daily limit reached — park the batch at this checkpoint and
        // come back at the reset (or sooner if the user raises the cap).
        await scoped('campaign_batches', ctx).updateOne({ _id: batchId },
          { $set: { checkpoint: i, blockedAt: new Date().toISOString(), blockedReason: 'daily_cap' } });
        await getQueue('campaign').add('campaign.batch', { ...payload, batchId },
          { jobId: `batch-${batchId}-dailycap-${Math.floor(Date.now() / 86400000)}`,
            delay: dailyCapDelay() });
        return;
      }
      if (result?.deferred) {
        const retryAt = nextSendAt(sendPolicy, new Date());
        await scoped('campaign_batches', ctx).updateOne({ _id: batchId },
          { $set: { checkpoint: i, blockedAt: new Date().toISOString(), blockedReason: 'campaign_schedule' } });
        await getQueue('campaign').add('campaign.batch', { ...payload, batchId },
          { jobId: `batch-${batchId}-schedule-${Math.floor(Date.now() / 60000)}`,
            delay: Math.max(1000, retryAt.getTime() - Date.now()) });
        return;
      }
      if (result?.retry) {
        // Nothing sent, nothing parked — the lead went back to queued. If THIS
        // pass has produced no real send yet, abort cheaply and retry from this
        // exact recipient shortly (network/provider blip costs one attempt).
        if (sentThisPass === 0) {
          await scoped('campaigns', ctx).updateOne({ _id: campaignId }, { $set: { accountState: state } });
          await scoped('campaign_batches', ctx).updateOne({ _id: batchId },
            { $set: { checkpoint: i, blockedAt: new Date().toISOString(), blockedReason: null } });
          await getQueue('campaign').add('campaign.batch', { ...payload, batchId },
            { jobId: `batch-${batchId}`, replace: true, delay: 30000 });
          return;
        }
        // Mid-pass blip: keep draining the rest of the batch, rescan after.
        retryPass = true;
      } else if (result?.ok) {
        sentThisPass += 1;
      }
    } catch (err) {
      await scoped('campaign_batches', ctx).updateOne({ _id: batchId },
        { $set: { checkpoint: i, error: err.message } });
      throw err;
    }
    await scoped('campaign_batches', ctx).updateOne({ _id: batchId }, { $set: { checkpoint: i + 1 } });
  }
  await scoped('campaigns', ctx).updateOne({ _id: campaignId }, { $set: { accountState: state } });
  if (retryPass) {
    // Some leads went back to queued mid-pass (provider busy / connection
    // blip): rescan from the top in a moment instead of marking the batch done.
    await scoped('campaign_batches', ctx).updateOne({ _id: batchId },
      { $set: { checkpoint: 0, blockedAt: null, blockedReason: null } });
    await getQueue('campaign').add('campaign.batch', { ...payload, batchId },
      { jobId: `batch-${batchId}`, replace: true, delay: 30000 });
    return;
  }
  await scoped('campaign_batches', ctx).updateOne({ _id: batchId }, { $set: { status: 'done', completedAt: new Date().toISOString() } });
  // Fast path: the last batch of a blast campaign flips it to completed right
  // away (human campaigns are completed by the pacer — blast has no pacer).
  await completeFinishedCampaigns({ campaignId }).catch(err =>
    console.error('[campaign] completion check failed', campaignId, String(err?.message || err)));
};

/**
 * A campaign is finished when the audience copy is done, every batch is done
 * and no recipient is still queued. The human-mode pacer has always done this;
 * blast mode had nobody — campaigns stayed "queued" forever after the last
 * email. Called after every batch, after the last intake chunk, and by the
 * scheduler sweep as a safety net for races.
 */
export async function completeFinishedCampaigns({ campaignId = null, limit = 25 } = {}) {
  const nowIso = new Date().toISOString();
  const candidates = campaignId
    ? await collection('campaigns').find({ _id: campaignId, status: 'queued' }, { limit: 1 })
    : await collection('campaigns').find({ status: 'queued' }, { limit, sort: { queuedAt: 1 } });
  let completed = 0;
  for (const c of candidates) {
    // LIVE human-paced campaigns never auto-complete (user directive): they
    // keep pulling fresh audience from their lists until the user pauses them.
    // Blast completes exactly as before (the fast path relies on this).
    if ((c.sendMode || 'human') !== 'blast') continue;
    const intake = c.intake || {};
    if (intake.status === 'cancelled') continue;
    const ctx = { organizationId: c.organizationId };
    if (intake.status === 'running') {
      // A LIVE copy is still adding audience (fresh beat → wait for it). A
      // STUCK chain must not pin the campaign at "queued" forever with the
      // banner on "Copying your audience…": once every contact already has a
      // recipient row, there is nothing left to copy — finish anyway (the
      // sweep also re-kicks the stale intake so big lists keep copying).
      const beat = Date.parse(intake.updatedAt || intake.startedAt || '') || 0;
      if (beat && Date.now() - beat < 90000) continue;
      const copied = await scoped('campaign_recipients', ctx)
        .countDocuments({ campaignId: c._id });
      if (!(Number(intake.total) > 0 && copied >= Number(intake.total))) continue;
    }
    const openBatches = await scoped('campaign_batches', ctx)
      .countDocuments({ campaignId: c._id, status: { $ne: 'done' } });
    if (openBatches > 0) continue;
    const left = await scoped('campaign_recipients', ctx)
      .countDocuments({ campaignId: c._id, status: 'queued' });
    if (left > 0) continue;
    const res = await scoped('campaigns', ctx).updateOne({ _id: c._id, status: 'queued' },
      { $set: { status: 'completed', completedAt: nowIso } });
    if (res.matchedCount) completed += 1;
  }
  return completed;
}

export const startCampaignRunner = () => registerWorker('campaign', async (payload, job) => {
  if (job?.name === 'campaign.batch' || payload.batchId) return runBatch(payload);
  const { campaignId, organizationId, recipientIds = [], accountPool = [], rotation, stream } = payload;
  const ctx = { organizationId };
  const { campaign, template, accounts: allAccounts } = await loadCampaign(payload);
  const tokenFallbacks = await tokenFallbacksFor(ctx);
  if (!campaign || !template) return;
  const accounts = (accountPool.length ? allAccounts.filter(a => accountPool.includes(a._id)) : allAccounts);

  // Everything paces UNLESS the campaign is explicitly blast — the user's mode
  // choice wins on every stream (outreach included). Human stays the default.
  const paced = (campaign.sendMode || payload.sendMode) !== 'blast';
  if (paced) {
    // ONE pacer per campaign, discovered batches, stable job id. The previous
    // design enqueued one pacer per batch, so every intake chunk added another
    // parallel "sender" and large lists went out in a blast instead of one-by-one.
    // Re-arm only when no pacer is already pending: replacing a healthy (or
    // in-flight) job would cancel its human gap and let a second tick race ahead.
    if (!(await hasPendingJob('outreach', `pacer-${campaignId}`))) {
      const selectedPool = campaign.accountPool?.length ? campaign.accountPool : accountPool;
      await getQueue('outreach').add('outreach.pacer', {
        organizationId, campaignId,
        accountPool: selectedPool,
        rotation: campaign.rotation || rotation || 'round_robin',
        stream: campaign.stream || stream,
        sendPolicy: pacingFor(campaign)
      }, { jobId: `pacer-${campaignId}`, replace: true });
    }
    return;
  }

  // Launched as human, switched to blast mid-flight: the relay still paces the
  // incoming chunks (its payload predates the switch), so fan their batches out
  // here from the live campaign document instead of dropping them.
  if (payload.batchIds?.length) {
    for (const batchId of payload.batchIds) {
      if (await hasPendingJob('campaign', `batch-${batchId}`)) continue;
      const batch = await scoped('campaign_batches', ctx).findOne({ _id: batchId });
      if (!batch || batch.status === 'done' || !batch.recipientIds?.length) continue;
      await getQueue('campaign').add('campaign.batch',
        { ...payload, batchId, recipientIds: batch.recipientIds, sendMode: 'blast' },
        { jobId: `batch-${batchId}`, replace: true });
    }
    return;
  }

  // Fallback for events created before batching existed.
  let state = campaign.accountState || {};
  for (let i = 0; i < recipientIds.length; i++) {
    const recipientId = recipientIds[i];
    const { account, state: next } = selectAccount({ accounts, strategy: rotation, contactId: recipientId, state, stream });
    state = next;
    if (!account) continue;
    const sendPolicy = pacingFor({ ...campaign, sendPolicy: payload.sendPolicy || campaign.sendPolicy });
    const result = await deliverOne({ organizationId, campaignId, recipientId, account, template, campaign, sendPolicy, tokenFallbacks });
    if (result?.capped) {
      // Campaign daily limit reached — retry after the reset / a raised cap.
      await getQueue('campaign').add('campaign.execute',
        { ...payload, recipientIds: recipientIds.slice(i), offset: (Number(payload.offset) || 0) + i },
        { jobId: `campaign-${campaignId}-dailycap-${Math.floor(Date.now() / 86400000)}`,
          delay: dailyCapDelay() });
      return;
    }
    if (result?.deferred) {
      const retryAt = nextSendAt(sendPolicy, new Date());
      await getQueue('campaign').add('campaign.execute',
        { ...payload, recipientIds: recipientIds.slice(i), offset: (Number(payload.offset) || 0) + i },
        { jobId: `campaign-${campaignId}-schedule-${Math.floor(Date.now() / 60000)}`,
          delay: Math.max(1000, retryAt.getTime() - Date.now()) });
      return;
    }
  }
  await scoped('campaigns', ctx).updateOne({ _id: campaignId }, { $set: { accountState: state } });
  // BLAST_SENDERS parallel lanes: several batch/execute jobs run at once, so
  // big blasts drain in minutes instead of waiting on one slow lane.
}, { concurrency: BLAST_SENDERS });
