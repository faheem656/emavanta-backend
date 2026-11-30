import { scoped } from '../../../../packages/database/store.js';
import { newId, stableHash } from '../../../../packages/shared/utils.js';
import { badRequest } from '../../../../packages/shared/errors.js';
import { collection } from '../../../../packages/database/store.js';
import { assertPermission, PERMISSIONS } from '../../../../packages/security/rbac.js';
import { normalizeEmail, isFresh, VERIFICATION_VERSION } from '../../../../packages/email-verification/index.js';
import { PLANS } from '../../../../packages/entitlements/definitions.js';

const resultFields = v => ({
  status: v.status, reason: v.reason || null, confidence: v.confidence || null,
  confidenceScore: v.confidenceScore ?? null, engine: v.engine || 'local',
  qualityScore: v.qualityScore ?? null
});

export default async function advanced3Routes(app) {
  // The same paid live pipeline as contact verification; never simulate MX or
  // declare an address VALID just because its syntax looks correct.
  app.post('/verification/check', async req => {
    assertPermission(req.ctx, PERMISSIONS.CONTACTS_WRITE);
    const { emails, force = false, mode = 'auto' } = req.body || {};
    if (!Array.isArray(emails) || !emails.length || emails.length > 5000 ||
        emails.some(e => typeof e !== 'string' || !e.trim() || e.length > 1024)) {
      throw badRequest('emails must be an array of 1–5,000 non-empty strings (maximum 1,024 characters each).');
    }
    if (typeof force !== 'boolean') throw badRequest('force must be a boolean.');
    if (!['auto', 'sync', 'queue'].includes(mode)) throw badRequest('mode must be auto, sync, or queue.');
    const unique = [...new Set(emails.map(normalizeEmail))];
    const configuredCap = Number(process.env.VERIFY_API_SYNC_CAP);
    const cap = Math.min(500, Math.max(1, Number.isFinite(configuredCap) && configuredCap > 0 ? Math.floor(configuredCap) : 100));
    if (mode === 'sync' && unique.length > cap) throw badRequest(`Synchronous verification supports up to ${cap} unique emails. Use mode: "queue" for larger batches.`);
    const queuedMode = mode === 'queue' || (mode === 'auto' && unique.length > cap);
    const contacts = await scoped('contacts', req.ctx).find(
      { email: { $in: unique }, deleted: { $ne: true } }, { limit: 5000 });
    const byEmail = new Map(contacts.map(c => [c.email, c]));
    const resultsByEmail = new Map();
    const items = [];
    for (const email of unique) {
      const contact = byEmail.get(email);
      if (!force && isFresh(contact?.verification)) {
        resultsByEmail.set(email, { email, ...resultFields(contact.verification),
          charged: false, cached: true, contactMarked: true });
      } else items.push({ email, contactId: contact?._id || null });
    }
    const skippedFresh = resultsByEmail.size;
    if (items.length) {
      const org = await collection('organizations').findOne({ _id: req.ctx.organizationId }) || {};
      const allowance = Number(PLANS[org.plan || 'free']?.limits?.verification_credits ?? 0);
      const used = await collection('usage_counters').findOne({ _id: `${req.ctx.organizationId}:${org.cycle || 'monthly'}` });
      const remaining = allowance === -1 ? -1 : Math.max(0, allowance - Number(used?.verification_credits || 0)) + Number(org.verifyCredits || 0);
      if (remaining === 0) throw badRequest('No verification credits left — plans do not include any (packs only). Buy a credit pack in Billing → Verification credit packs, or ask the platform owner to grant credits on the System page.');
    }
    const { processVerificationBatch, enqueueVerificationBatch } = await import('../workers/emailVerificationWorker.js');
    let queued = 0;
    if (queuedMode && items.length) {
      const ids = items.map(i => i.contactId).filter(Boolean);
      if (ids.length) await scoped('contacts', req.ctx).updateMany({ _id: { $in: ids } },
        { $set: { verification: { status: 'PENDING', reason: 'api', queuedAt: new Date().toISOString(), version: VERIFICATION_VERSION } } });
      const enqueued = await enqueueVerificationBatch({ organizationId: req.ctx.organizationId,
        items, source: 'api', nonce: newId(), detailed: true });
      queued = enqueued.queued;
      const failed = new Set(enqueued.failedEmails);
      const failedIds = items.filter(i => failed.has(i.email) && i.contactId).map(i => i.contactId);
      if (failedIds.length) await scoped('contacts', req.ctx).updateMany({ _id: { $in: failedIds } },
        { $set: { 'verification.reason': 'enqueue_failed' } });
      for (const item of items) resultsByEmail.set(item.email, { email: item.email,
        ...resultFields({ status: 'PENDING', reason: failed.has(item.email) ? 'enqueue_failed' : 'queued' }), charged: false,
        cached: false, contactMarked: !!item.contactId });
    } else if (items.length) {
      const batch = await processVerificationBatch({ organizationId: req.ctx.organizationId, items, source: 'api' });
      batch.results.forEach((r, i) => {
        const verdict = r?.quota ? { status: 'PENDING', reason: 'quota_exceeded', charged: false }
          : r?.error ? { status: 'ERROR', reason: 'verification_error', charged: false } : r;
        resultsByEmail.set(items[i].email, { email: items[i].email, ...resultFields(verdict),
          charged: !!verdict.charged, cached: false, contactMarked: !!items[i].contactId });
      });
    }
    const results = unique.map(email => resultsByEmail.get(email));
    const counts = { total: results.length, valid: 0, invalid: 0, risky: 0, catchAll: 0,
      unknown: 0, error: 0, pending: 0, charged: 0, skippedFresh };
    const countKeys = { VALID: 'valid', INVALID: 'invalid', RISKY: 'risky', CATCH_ALL: 'catchAll', UNKNOWN: 'unknown', ERROR: 'error', PENDING: 'pending' };
    for (const r of results) {
      if (countKeys[r.status]) counts[countKeys[r.status]]++;
      if (r.charged) counts.charged++;
    }
    const resolvedMode = queuedMode ? 'queued' : 'sync';
    await scoped('verification_runs', req.ctx).create({ _id: newId(), mode: resolvedMode,
      ...counts, queued, createdAt: new Date().toISOString() }).catch(() => {});
    return { mode: resolvedMode, ...counts, ...(queuedMode ? { queued,
      note: `${queued} queued${items.length > queued ? `; ${items.length - queued} could not be queued — retry those marked enqueue_failed` : ''}; credits are charged when the worker checks each address. Poll /verification/result?email= for the stored verdict.` } : {}), results };
  });

  app.get('/verification/result', async req => {
    if (typeof req.query.email !== 'string' || !req.query.email.trim() || req.query.email.length > 1024) {
      throw badRequest('email query parameter required (maximum 1,024 characters).');
    }
    const email = normalizeEmail(req.query.email);
    const contact = await scoped('contacts', req.ctx).findOne({ email, deleted: { $ne: true } });
    // A tenant PENDING verdict must not be replaced by an older global result.
    const v = contact?.verification || await collection('email_verifications').findOne({ emailNormalized: email });
    if (!v) return { found: false, email };
    return { found: true, email, source: contact?.verification ? 'contact' : 'knowledge_base',
      ...resultFields(v), verifiedAt: v.verifiedAt || null, fresh: isFresh(v) };
  });

  // Consent / evidence log
  app.get('/consent', async req => scoped('consent_records', req.ctx).find({}, { sort: { createdAt: -1 }, limit: 200 }));
  app.post('/consent', async req => {
    if (!req.body.email || !req.body.source) throw badRequest('email and source required');
    return scoped('consent_records', req.ctx).create({ _id: newId(), ...req.body,
      evidenceHash: stableHash(req.ctx.organizationId, req.body.email, req.body.source, String(req.body.textVersion || '')),
      createdAt: new Date().toISOString() });
  });

  // Outbound webhook delivery logs
  app.get('/webhooks-out/:id/logs', async req => scoped('webhook_deliveries', req.ctx)
    .find({ webhookId: req.params.id }, { sort: { createdAt: -1 }, limit: 100 }));

  // Saved segments with preview
  app.get('/segments', async req => scoped('segments', req.ctx).find({}));
  app.post('/segments', async req => scoped('segments', req.ctx).create({ _id: newId(), name: req.body.name,
    filters: req.body.filters || [], status: 'active' }));
  app.post('/segments/draft/preview', async req => {
    const rows = await scoped('contacts', req.ctx).find({}, { limit: 5000 });
    const filters = req.body.filters || [];
    const matched = rows.filter(c => filters.every(f => {
      const value = f.field === 'email' ? c.email : f.field === 'company' ? c.company : c.customFields?.[f.field];
      if (f.op === 'contains') return String(value || '').toLowerCase().includes(String(f.value || '').toLowerCase());
      if (f.op === 'equals') return String(value || '') === String(f.value || '');
      if (f.op === 'exists') return !!value;
      return true;
    }));
    return { count: matched.length, sample: matched.slice(0, 10).map(c => c.email) };
  });
  app.patch('/segments/:id', async req => {
    const set = {};
    if (req.body.name !== undefined) set.name = String(req.body.name).slice(0, 120);
    if (Array.isArray(req.body.filters)) set.filters = req.body.filters;
    if (req.body.status !== undefined) set.status = req.body.status;
    await scoped('segments', req.ctx).updateOne({ _id: req.params.id }, { $set: set });
    return { ok: true };
  });
  app.delete('/segments/:id', async req => {
    await scoped('segments', req.ctx).deleteOne({ _id: req.params.id });
    return { ok: true };
  });
  app.post('/segments/:id/preview', async req => {
    const seg = await scoped('segments', req.ctx).findOne({ _id: req.params.id });
    if (!seg) throw badRequest('Segment not found');
    const rows = await scoped('contacts', req.ctx).find({}, { limit: 5000 });
    const matched = rows.filter(c => (seg.filters || []).every(f => {
      const value = f.field === 'email' ? c.email : f.field === 'company' ? c.company : c.customFields?.[f.field];
      if (f.op === 'contains') return String(value || '').toLowerCase().includes(String(f.value || '').toLowerCase());
      if (f.op === 'equals') return String(value || '') === String(f.value || '');
      if (f.op === 'exists') return !!value;
      return true;
    }));
    return { segmentId: seg._id, count: matched.length, sample: matched.slice(0, 10).map(c => c.email) };
  });

  // Per-account send policy (cadence editor)
  // Mark all notifications read
  app.post('/notifications/read-all', async req => {
    await scoped('notifications', req.ctx).updateMany({ read: { $ne: true } }, { $set: { read: true } });
    return { ok: true };
  });
}
