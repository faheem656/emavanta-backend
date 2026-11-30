import { collection, scoped } from '../../../../packages/database/store.js';
import { registerWorker } from '../../../../packages/queue/index.js';
import { newId, stableHash } from '../../../../packages/shared/utils.js';
import { classifyEvent } from '../../../../packages/deliverability/index.js';

const classify = e => {
  const t = String(e.type || e.event || '').toLowerCase();
  if (t.includes('hard') || t.includes('bounce') || /undeliver|delivery_failed/.test(t)) return 'bounced';
  if (t.includes('complaint') || t.includes('spam')) return 'complained';
  if (t.includes('deferred') || t.includes('defer')) return 'deferred';
  if (t.includes('delivered')) return 'delivered';
  if (t.includes('open')) return 'opened';
  if (t.includes('click')) return 'clicked';
  if (t.includes('reply')) return 'replied';
  return 'unknown';
};

/**
 * Providers echo back their own message id (or ours) but they never know our
 * organizationId / campaignId. Recover attribution from the message row stored
 * at send time — without this every "delivered" webhook was silently dropped
 * and the campaign page never showed delivery.
 */
const findMessage = async ref => {
  if (!ref) return null;
  try {
    return await collection('messages').findOne({ $or: [{ _id: ref }, { id: ref }, { providerMessageId: ref }] });
  } catch {
    return null;
  }
};

export const processProviderEvent = async ({ provider, event }) => {
  let type = classify(event);
  const ref = event.messageId || event.metadata?.messageId || event.providerMessageId || null;
  const msg = await findMessage(ref);
  const organizationId = event.organizationId || event.metadata?.organizationId || msg?.organizationId;
  if (!organizationId) return;
  const ctx = { organizationId };
  const campaignId = event.campaignId || event.metadata?.campaignId || msg?.campaignId || null;
  const contactId = event.contactId || msg?.contactId || null;
  const sendingAccountId = event.sendingAccountId || msg?.sendingAccountId || null;
  const email = String(event.email || msg?.to || '').toLowerCase().trim() || null;
  const classified = classifyEvent(event);
  // Pending/transient notices stay deferred. Final mailbox-full NDRs count
  // as soft bounces (failed message), without invalidating/suppressing the address.
  if (type === 'bounced' && classified.type === 'deferred') type = 'deferred';
  const softBounce = type === 'bounced' && classified.action === 'hold_recipient';
  if (type === 'delivered' && msg?.status === 'test_sent') type = 'test_delivered';
  // One confirmed delivery per recipient/send, across duplicate success DSNs
  // and provider callbacks. A late success must never resurrect a hard bounce.
  if (type === 'delivered' && campaignId && email) {
    const target = await scoped('campaign_recipients', ctx).findOne({ campaignId, email });
    if (target && ['bounced', 'complained', 'unsubscribed'].includes(target.status)) return;
    // Older receipt events used provider-specific dedupe ids. Respect those
    // too, so upgrading does not count a replay as a second confirmation.
    if (await scoped('delivery_events', ctx).findOne({ campaignId, email, type: 'delivered' })) return;
  }
  const dedupeKey = type === 'delivered' && campaignId && email
    ? `confirmed-delivery:${campaignId}:${email}`
    : event.id || event.eventId || `${provider}:${ref || email || 'unknown'}:${type}`;
  if (await scoped('delivery_events', ctx).findOne({ dedupeKey })) return; // provider retries are a no-op
  const inserted = await collection('delivery_events').insertIfAbsent({ _id: stableHash('provider-event', organizationId, dedupeKey), organizationId, type, provider,
    dedupeKey, classification: classified.action, providerEventId: event.id,
    reason: String(event.reason || '').slice(0, 300),
    ...(type === 'bounced' ? { bounceType: softBounce ? 'soft' : 'hard' } : {}),
    messageId: msg?.id || ref, campaignId, contactId, sendingAccountId, email,
    occurredAt: event.occurredAt || null, createdAt: new Date().toISOString() });
  if (!inserted.inserted) return; // atomic dedupe across concurrent worker lanes
  if (campaignId && email && ['bounced', 'deferred', 'delivered'].includes(type)) {
    const filter = { campaignId, email, status: { $in: ['sent', 'delivered', 'sending', 'deferred'] } };
    await scoped('campaign_recipients', ctx).updateOne(filter, { $set: {
      ...(type === 'bounced' ? { bounceType: softBounce ? 'soft' : 'hard', deliveryError: String(event.reason || '').slice(0,300) } : {}),
      status: type === 'bounced' ? 'bounced' : type === 'deferred' ? 'deferred' : 'delivered',
      [`${type === 'bounced' ? 'bounced' : type === 'deferred' ? 'deferred' : 'delivered'}At`]: new Date().toISOString()
    } });
  }
  if (((type === 'bounced' && !softBounce) || type === 'complained') && email) {
    await scoped('suppressions', ctx).create({ _id: newId(), email, reason: type,
      createdAt: new Date().toISOString() });
  }
  if (type === 'bounced' && !softBounce && email) {
    // The CONTACT flips to bounced too — visible on the contacts page (the
    // unsubscribe status is the stronger user signal and is never overwritten).
    // Keep the saved API verification verdict unchanged; delivery status and
    // suppression still prevent another send independently.
    await scoped('contacts', ctx).updateOne({ email, status: { $ne: 'unsubscribed' } },
      { $set: { status: 'bounced', bouncedAt: new Date().toISOString() } });

  }
  if (type === 'bounced' && sendingAccountId) {
    // User directive: bounces never stop the sending — no 5-per-hour mailbox
    // auto-pause. Just count the bounce on the mailbox for reporting.
    await scoped('sending_accounts', ctx).updateOne({ _id: sendingAccountId },
      { $inc: { bounceTotal: 1 } });
  }
  if (type === 'replied' && (email || contactId)) {
    await scoped('sequence_pauses', ctx).create({ _id: newId(), email, contactId,
      accountId: event.accountId || sendingAccountId, campaignId, createdAt: new Date().toISOString() });
    if (event.conversationId) await scoped('conversations', ctx).updateOne({ _id: event.conversationId }, { $set: { status: 'replied', sequencePaused: true } });
  }
  if (campaignId && ['delivered','opened','clicked','replied','bounced','complained','deferred'].includes(type)) {
    // Bounce rates are recorded but never pause the campaign (user directive).
    await collection('campaigns').updateOne({ _id: campaignId }, { $inc: { [`stats.${type}`]: 1 } });
  }
};

export const startWebhookProcessor = () => registerWorker('webhook', processProviderEvent);
