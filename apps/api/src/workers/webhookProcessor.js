import { collection, scoped } from '../../../../packages/database/store.js';
import { registerWorker } from '../../../../packages/queue/index.js';
import { newId } from '../../../../packages/shared/utils.js';
import { classifyEvent } from '../../../../packages/deliverability/index.js';
import { VERIFICATION_VERSION } from '../../../../packages/email-verification/index.js';

const classify = e => {
  const t = String(e.type || e.event || '').toLowerCase();
  if (t.includes('hard') || t.includes('bounce')) return 'bounced';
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

export const startWebhookProcessor = () => registerWorker('webhook', async ({ provider, event }) => {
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
  // Soft/transient bounces (mailbox full, try-later) are NOT recipient deaths:
  // record them as deferred — no suppression, no contact flip, no bounce
  // counters. Only hard/permanent bounces take the bounce path below.
  if (type === 'bounced' && classified.type === 'deferred') type = 'deferred';
  const dedupeKey = event.id || event.eventId || `${provider}:${ref || email || 'unknown'}:${type}`;
  if (await scoped('delivery_events', ctx).findOne({ dedupeKey })) return; // provider retries are a no-op
  await collection('delivery_events').create({ _id: event.id || newId(), organizationId, type, provider,
    dedupeKey, classification: classified.action, providerEventId: event.id,
    messageId: msg?.id || ref, campaignId, contactId, sendingAccountId, email,
    createdAt: new Date().toISOString() });
  if ((type === 'bounced' || type === 'complained') && email) {
    await scoped('suppressions', ctx).create({ _id: newId(), email, reason: type,
      createdAt: new Date().toISOString() });
  }
  if (type === 'bounced' && email) {
    // The CONTACT flips to bounced too — visible on the contacts page (the
    // unsubscribe status is the stronger user signal and is never overwritten).
    // The verification verdict flips with it: a bounced address is INVALID no
    // matter what an earlier check said (bounce history beats DNS/SMTP).
    await scoped('contacts', ctx).updateOne({ email, status: { $ne: 'unsubscribed' } },
      { $set: { status: 'bounced', bouncedAt: new Date().toISOString(),
        verification: { status: 'INVALID', reason: 'bounced', confidence: 'high',
          riskFlags: ['bounced_after_send'], verifiedAt: new Date().toISOString(),
          version: VERIFICATION_VERSION } } });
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
  if (campaignId && ['delivered','opened','clicked','replied','bounced','complained'].includes(type)) {
    // Bounce rates are recorded but never pause the campaign (user directive).
    await collection('campaigns').updateOne({ _id: campaignId }, { $inc: { [`stats.${type}`]: 1 } });
  }
});
