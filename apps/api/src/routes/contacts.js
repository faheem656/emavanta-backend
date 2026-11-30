import { scoped, collection } from '../../../../packages/database/store.js';
import { assertPermission, PERMISSIONS } from '../../../../packages/security/rbac.js';
import { contactSchema, normalizeContactRow } from '../../../../packages/validation/index.js';
import { newId, stableHash } from '../../../../packages/shared/utils.js';
import { badRequest, notFound } from '../../../../packages/shared/errors.js';
import { getQueue } from '../../../../packages/queue/index.js';
import { createContacts } from '../../../../packages/entitlements/contacts.js';
import { recordAutomationTriggers } from '../../../../packages/automations/triggers.js';
import { PLANS } from '../../../../packages/entitlements/definitions.js';
import { isFresh, normalizeEmail, verifyEmail, VERIFICATION_VERSION } from '../../../../packages/email-verification/index.js';
import { getEngineConfig, recordEngineUse } from '../services/verificationEngine.js';

const listName = value => {
  const name = String(value || '').trim();
  if (name.length < 2 || name.length > 80) throw badRequest('List name must be 2–80 characters');
  return name;
};

export default async function contactRoutes(app) {
  const validLists = async (ctx, ids) => {
    if (!Array.isArray(ids) || ids.length > 100 || ids.some(x => typeof x !== 'string')) throw badRequest('Choose valid lists.');
    const unique = [...new Set(ids)];
    for (const id of unique) if (!await scoped('contact_lists', ctx).findOne({_id:id})) throw badRequest('Choose lists from this workspace.');
    return unique;
  };
  app.get('/contacts', async req => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100)), skip = Math.max(0, Number(req.query.skip) || 0);
    const filter = { deleted: { $ne:true } };
    if (req.query.listId) filter.listIds = String(req.query.listId);
    if (req.query.search) { const q = String(req.query.search).slice(0,100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rx = new RegExp(q,'i'); filter.$or = [{email:rx},{company:rx},{firstName:rx},{lastName:rx}]; }
    // Verification filter (contacts page): a status, or UNVERIFIED = never checked.
    if (req.query.verification) {
      const v = String(req.query.verification);
      if (v === 'UNVERIFIED') (filter.$and ||= []).push({ $or: [{ verification: { $exists: false } }, { verification: null }] });
      else if (['PENDING','VALID','INVALID','CATCH_ALL','RISKY','UNKNOWN','ERROR'].includes(v)) filter['verification.status'] = v;
    }
    const total = await scoped('contacts', req.ctx).countDocuments(filter);
    const items = await scoped('contacts', req.ctx).find(filter, {limit,skip,sort:{createdAt:-1}});
    return { items, total, skip, limit };
  });

  app.post('/contacts', async req => {
    assertPermission(req.ctx, PERMISSIONS.CONTACTS_WRITE);
    const input = contactSchema.parse(normalizeContactRow(req.body));
    input.listIds = await validLists(req.ctx, input.listIds);
    const result=await createContacts(req.ctx,[{ ...input, consentIp: req.ip }]);
    const contact=result.created[0] || await scoped('contacts',req.ctx).findOne({email:input.email.toLowerCase().trim(),deleted:{$ne:true}});
    return { ...contact, existing: !result.created.length, addedToLists: result.addedToLists };
  });

  app.patch('/contacts/:id', async req => {
    assertPermission(req.ctx, PERMISSIONS.CONTACTS_WRITE);
    const previous=await scoped('contacts',req.ctx).findOne({_id:req.params.id,deleted:{$ne:true}});
    if(!previous)throw notFound('Contact not found');
    if(req.body?.email!==undefined&&String(req.body.email).trim().toLowerCase()!==previous.email)
      throw badRequest('Contact email cannot be changed. Create a new contact instead.');
    const allowed=['firstName','lastName','company','customFields','phone','city','country','title','tags','listIds'];
    const changes=Object.fromEntries(Object.entries(req.body||{}).filter(([key])=>allowed.includes(key)));
    if(changes.listIds!==undefined)changes.listIds=await validLists(req.ctx,changes.listIds);
    if(changes.tags!==undefined){if(!Array.isArray(changes.tags)||changes.tags.length>50||changes.tags.some(t=>typeof t!=='string'||t.trim().length>80))throw badRequest('Choose at most 50 valid tags.');changes.tags=[...new Set(changes.tags.map(t=>t.trim()).filter(Boolean))];}
    await scoped('contacts',req.ctx).updateOne({_id:req.params.id},{$set:changes});
    const addedLists=(changes.listIds||[]).filter(id=>!(previous.listIds||[]).includes(id));
    const addedTags=(changes.tags||[]).filter(tag=>!(previous.tags||[]).some(old=>String(old).toLowerCase()===tag.toLowerCase()));
    if(addedLists.length)await recordAutomationTriggers({organizationId:req.ctx.organizationId,trigger:'contact_added',contactId:previous._id,listIds:addedLists,source:'contact_list_added'});
    if(addedTags.length)await recordAutomationTriggers({organizationId:req.ctx.organizationId,trigger:'tag_added',contactId:previous._id,tags:addedTags,source:'contact_tag_added'});
    return { ok: true };
  });

  app.delete('/contacts/:id', async req => {
    assertPermission(req.ctx, PERMISSIONS.CONTACTS_WRITE);
    await scoped('contacts', req.ctx).updateOne({ _id: req.params.id }, { $set: { deleted: true, deletedAt:new Date().toISOString(), listIds:[] } });
    return { ok: true };
  });

  // Actions operate only on explicitly selected IDs in the current workspace.
  app.post('/contacts/bulk-action', async req => {
    assertPermission(req.ctx, PERMISSIONS.CONTACTS_WRITE);
    const { action } = req.body || {};
    const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids)] : [];
    if (!ids.length || ids.length > 1000 || ids.some(x => typeof x !== 'string')) throw badRequest('Select between 1 and 1000 contacts.');
    if (!['delete','add_to_list'].includes(action)) throw badRequest('Choose a valid action.');
    let count=0;
    if(action==='add_to_list') await validLists(req.ctx,[req.body.listId]);
    for (const id of ids) {
      const before=action==='add_to_list'?await scoped('contacts',req.ctx).findOne({_id:id,deleted:{$ne:true}}):null;
      const result=await scoped('contacts',req.ctx).updateOne({ _id:id, deleted:{$ne:true} }, action==='delete'
        ? { $set:{deleted:true,deletedAt:new Date().toISOString(),listIds:[]} }
        : { $addToSet:{listIds:req.body.listId} });
      count+=result.matchedCount||0;
      if(before&&!((before.listIds||[]).includes(req.body.listId)))await recordAutomationTriggers({organizationId:req.ctx.organizationId,
        trigger:'contact_added',contactId:id,listIds:[req.body.listId],source:'contact_list_added'});
    }
    return {ok:true,matched:count};
  });

  /** Explicit category assignment — listIds come from the UI, never trust orgId from the client. */
  /**
   * Bulk contact write — used by CSV import and large seeds. One round trip per batch,
   * deterministic ids so a retried batch cannot create duplicates.
   */
  app.post('/contacts/bulk', async req => {
    assertPermission(req.ctx, PERMISSIONS.CONTACTS_WRITE);
    const rows = Array.isArray(req.body?.contacts) ? req.body.contacts : [];
    if (!rows.length) throw badRequest('No contacts in the request');
    if (rows.length > 10_000) throw badRequest('Send at most 10,000 contacts per batch');
    await validLists(req.ctx, [...new Set(rows.flatMap(row => Array.isArray(row.listIds) ? row.listIds : []))]);
    const now = new Date().toISOString();
    const docs = [];
    let skipped = 0;
    for (const row of rows.map(normalizeContactRow)) {
      const email = String(row.email || '').trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { skipped += 1; continue; }
      docs.push({ _id: stableHash(req.ctx.organizationId, email), organizationId: req.ctx.organizationId,
        email, firstName: row.firstName || '', lastName: row.lastName || '', company: row.company || '',
        customFields: row.customFields || {},
        tags:Array.isArray(row.tags)?[...new Set(row.tags.filter(x=>typeof x==='string').map(x=>x.trim()).filter(x=>x&&x.length<=80))].slice(0,50):[],
        listIds: Array.isArray(row.listIds) ? row.listIds : [], dedupeKey: stableHash(req.ctx.organizationId, email),
        consentSource: 'import', consentIp: req.ip,
        createdAt: now, updatedAt: now });
    }
    const result=await createContacts(req.ctx,docs);
    return { ok: true, added: result.created.length, skipped: skipped+result.duplicates };
  });

  app.post('/contacts/:id/lists', async req => {
    assertPermission(req.ctx, PERMISSIONS.CONTACTS_WRITE);
    const contact=await scoped('contacts',req.ctx).findOne({_id:req.params.id,deleted:{$ne:true}});
    if(!contact)throw notFound('Contact not found');
    const ids=await validLists(req.ctx,req.body.listIds||[]);
    await scoped('contacts',req.ctx).updateOne({_id:req.params.id},{$set:{listIds:ids}});
    const added=ids.filter(id=>!(contact.listIds||[]).includes(id));
    if(added.length)await recordAutomationTriggers({organizationId:req.ctx.organizationId,trigger:'contact_added',contactId:contact._id,
      listIds:added,source:'contact_list_added'});
    return {ok:true,listIds:ids};
  });

  app.post('/contacts/import', async req => {
    assertPermission(req.ctx, PERMISSIONS.CONTACTS_WRITE);
    const rows = Array.isArray(req.body.contacts) ? req.body.contacts : [];
    if (!rows.length) throw badRequest('contacts array required');
    const listIds = await validLists(req.ctx, req.body.listIds || []);
    if (rows.length > 50000) throw badRequest('Import at most 50,000 rows at a time.');
    if (rows.some(row => row.listIds !== undefined && !Array.isArray(row.listIds))) throw badRequest('Choose valid lists.');
    await validLists(req.ctx, [...new Set(rows.flatMap(row => row.listIds || []))]);
    // Small/medium CSV files are written synchronously so the UI can show the result immediately.
    if ((req.body.immediate === true && rows.length <= 2000) || rows.length <= 500) {
      let skipped = 0; const valid=[];
      for (const row of rows) {
        const parsed = contactSchema.safeParse({ ...normalizeContactRow(row), listIds: [...new Set([...(row.listIds || []), ...listIds])] });
        if (!parsed.success) { skipped++; continue; }
        valid.push({ ...parsed.data, consentSource: 'import', consentIp: req.ip });
      }
      const result=await createContacts(req.ctx,valid);
      return { accepted: rows.length, created: result.created.length, existing: result.duplicates, addedToLists: result.addedToLists, restored: result.restored, invalid: skipped, skipped, job: 'done' };
    }
    const q = getQueue('import');
    await q.add('csv-import', { organizationId: req.ctx.organizationId, rows, listIds, consentIp: req.ip },
      { jobId: newId() });
    return { accepted: rows.length, job: 'queued' };
  });

  /**
   * FULL-DETAIL export — every field the workspace has on a contact:
   * profile, lists, tags, consent, verification (incl. TRAP RISK), suppression
   * and custom personalization fields. Same filters as GET /contacts.
   * Returns { csv, filename, total } — the dashboard builds the download.
   */
  app.get('/contacts/export', async req => {
    const filter = { deleted: { $ne: true } };
    if (req.query.listId) filter.listIds = String(req.query.listId);
    if (req.query.search) { const q = String(req.query.search).slice(0,100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rx = new RegExp(q,'i'); filter.$or = [{email:rx},{company:rx},{firstName:rx},{lastName:rx}]; }
    if (req.query.verification) {
      const v = String(req.query.verification);
      if (v === 'UNVERIFIED') (filter.$and ||= []).push({ $or: [{ verification: { $exists: false } }, { verification: null }] });
      else if (['PENDING','VALID','INVALID','CATCH_ALL','RISKY','UNKNOWN','ERROR'].includes(v)) filter['verification.status'] = v;
    }
    // Cursor batches — a million-contact workspace streams without one big scan.
    const rows = [];
    let after = null;
    for (;;) {
      const batch = await scoped('contacts', req.ctx).find(
        { ...filter, ...(after ? { _id: { $gt: after } } : {}) },
        { limit: 2000, sort: { _id: 1 } });
      if (!batch.length) break;
      rows.push(...batch);
      after = batch[batch.length - 1]._id;
      if (rows.length >= 100000 || batch.length < 2000) break;
    }
    const lists = await scoped('contact_lists', req.ctx).find({});
    const listName = id => lists.find(l => l._id === id)?.name || id;
    // Suppression ledger for the export (one $in per 1000 emails).
    const suppressed = new Map();
    for (let i = 0; i < rows.length; i += 1000) {
      const slice = rows.slice(i, i + 1000);
      try {
        const sup = await scoped('suppressions', req.ctx).find(
          { email: { $in: slice.map(r => String(r.email || '').toLowerCase()) }, status: { $ne: 'expired' } },
          { limit: 5000 });
        for (const s of sup) suppressed.set(String(s.email || '').toLowerCase(), s);
      } catch { /* ledger optional */ }
    }
    const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const columns = ['id','email','firstName','lastName','company','phone','city','country','title',
      'status','lists','tags','consentSource','verificationStatus','verificationReason',
      'verificationConfidence','trapRisk','riskFlags','verifiedAt','suppressed','suppressionReason',
      'customFields','createdAt','updatedAt'];
    const lines = [columns.join(',')];
    for (const c of rows) {
      const v = c.verification || {};
      const flags = v.riskFlags || [];
      const trap = v.trapRisk || (flags.includes('trap_risk_high') ? 'high'
        : flags.includes('trap_risk_medium') ? 'medium' : '');
      const rec = {
        _id: c._id, email: c.email, firstName: c.firstName || '', lastName: c.lastName || '',
        company: c.company || '', phone: c.phone || '', city: c.city || '', country: c.country || '',
        title: c.title || '', status: c.status || 'subscribed',
        lists: (c.listIds || []).map(listName).join(' | '),
        tags: (c.tags || []).join(' | '), consentSource: c.consentSource || '',
        verificationStatus: v.status || 'UNVERIFIED', verificationReason: v.reason || '',
        verificationConfidence: v.confidence || '', trapRisk: trap,
        riskFlags: (v.riskFlags || []).join(' | '), verifiedAt: v.verifiedAt || '',
        suppressed: suppressed.has(String(c.email || '').toLowerCase()) ? 'yes' : 'no',
        suppressionReason: suppressed.get(String(c.email || '').toLowerCase())?.reason || '',
        customFields: c.customFields && Object.keys(c.customFields).length ? JSON.stringify(c.customFields) : '',
        createdAt: c.createdAt || '', updatedAt: c.updatedAt || ''
      };
      lines.push(columns.map(k => esc(rec[k])).join(','));
    }
    const stamp = new Date().toISOString().slice(0, 10);
    return { csv: lines.join('\n'), filename: `contacts-export-${stamp}.csv`, total: rows.length };
  });

  /**
   * ONE contact, full detail — profile + verification (TRAP RISK) + lists +
   * suppression + delivery stats + recent activity. Powers the detail panel.
   */
  app.get('/contacts/:id', async req => {
    const contact = await scoped('contacts', req.ctx).findOne({ _id: req.params.id, deleted: { $ne: true } });
    if (!contact) throw notFound('Contact not found');
    const lists = await scoped('contact_lists', req.ctx).find({});
    const listName = id => lists.find(l => l._id === id)?.name || id;
    let suppression = null;
    try { suppression = await scoped('suppressions', req.ctx).findOne(
      { email: String(contact.email || '').toLowerCase(), status: { $ne: 'expired' } }); } catch { /* optional */ }
    const eventFilter = { organizationId: req.ctx.organizationId,
      $or: [{ contactId: contact._id }, { email: contact.email }] };
    let events = [];
    try { events = await scoped('delivery_events', req.ctx).find(eventFilter, { limit: 20, sort: { createdAt: -1 } }); }
    catch { events = []; }
    const countType = async type => {
      try { return await scoped('delivery_events', req.ctx).countDocuments({ ...eventFilter, type }); }
      catch { return 0; }
    };
    const [sent, opened, clicked, bounced] = await Promise.all(
      ['sent','opened','clicked','bounced'].map(countType));
    return {
      contact,
      lists: (contact.listIds || []).map(id => ({ id, name: listName(id) })),
      suppression,
      events,
      stats: { sent, opened, clicked, bounced }
    };
  });

  /** Lists with live contact counts — used as categories in the Contacts workspace. */
  app.get('/contacts/lists', async req => {
    const lists = await scoped('contact_lists', req.ctx).find({});
    // One indexed count per list — never load the audience to size it.
    return Promise.all(lists.map(async l => ({ ...l,
      count: await scoped('contacts', req.ctx).countDocuments({ deleted: { $ne: true }, listIds: l._id }) })));
  });

  app.post('/contacts/lists', async req => {
    assertPermission(req.ctx, PERMISSIONS.CONTACTS_WRITE);
    const name = listName(req.body.name);
    return scoped('contact_lists', req.ctx).create({ _id: newId(), name,
      description: String(req.body.description || '').slice(0, 240), color: req.body.color || '#2563eb' });
  });

  app.patch('/contacts/lists/:id', async req => {
    assertPermission(req.ctx, PERMISSIONS.CONTACTS_WRITE);
    const set = {};
    if (req.body.name !== undefined) set.name = listName(req.body.name);
    if (req.body.description !== undefined) set.description = String(req.body.description).slice(0, 240);
    if (req.body.color !== undefined) set.color = String(req.body.color);
    await scoped('contact_lists', req.ctx).updateOne({ _id: req.params.id }, { $set: set });
    return { ok: true };
  });

  app.delete('/contacts/lists/:id', async req => {
    assertPermission(req.ctx, PERMISSIONS.CONTACTS_WRITE);
    await scoped('contact_lists', req.ctx).deleteOne({ _id: req.params.id });
    await scoped('contacts', req.ctx).updateMany({ listIds: req.params.id }, { $pull: { listIds: req.params.id } });
    return { ok: true };
  });

  /* ── Email verification (DB-first shared knowledge base) ── */

  /** Counts by verification status + credit balances (dashboard panel). */
  app.get('/contacts/verification-stats', async req => {
    const statuses = ['PENDING', 'VALID', 'INVALID', 'RISKY', 'CATCH_ALL', 'UNKNOWN', 'ERROR'];
    const counts = {};
    let covered = 0;
    for (const s of statuses) {
      counts[s] = await scoped('contacts', req.ctx).countDocuments({ deleted: { $ne: true }, 'verification.status': s });
      covered += counts[s];
    }
    const total = await scoped('contacts', req.ctx).countDocuments({ deleted: { $ne: true } });
    counts.UNVERIFIED = Math.max(0, total - covered);
    const org = (await collection('organizations').findOne({ _id: req.ctx.organizationId })) || {};
    const allowance = Number(PLANS[org.plan || 'free']?.limits?.verification_credits ?? 0);
    const usedDoc = await collection('usage_counters').findOne({ _id: `${req.ctx.organizationId}:${org.cycle || 'monthly'}` });
    const cycleUsed = Number(usedDoc?.verification_credits || 0);
    const packBalance = Number(org.verifyCredits || 0);
    let kbSize = 0;
    try { kbSize = await collection('email_verifications').countDocuments({}); } catch { /* optional stat */ }
    // Verification engine status (never the key itself) — for the pill/badge.
    const engine = await getEngineConfig().catch(() => null);
    return {
      counts, total, kbSize, plan: org.plan || 'free',
      engine: engine
        ? { mode: engine.mode, configured: engine.configured, active: engine.active,
            balance: engine.balance, spentCredits: engine.spentCredits,
            lowBalance: engine.lowBalance, keyMasked: engine.keyMasked }
        : { mode: 'local', configured: false, active: false,
            balance: null, spentCredits: 0, lowBalance: false, keyMasked: null },
      credits: {
        planAllowance: allowance, cycleUsed,
        planRemaining: allowance === -1 ? -1 : Math.max(0, allowance - cycleUsed),
        packBalance,
        remaining: (allowance === -1 ? -1 : Math.max(0, allowance - cycleUsed)) + packBalance
      }
    };
  });

  /**
   * Manual / bulk verify: marks contacts PENDING (the gate holds them) and
   * enqueues DB-first verification. Fresh verdicts are skipped for free —
   * force=true re-checks them (charged, per the locked credit rules).
   */
  app.post('/contacts/verify', async req => {
    assertPermission(req.ctx, PERMISSIONS.CONTACTS_WRITE);
    const { contactIds, listIds, force = false, limit = 5000, unverifiedOnly = false } = req.body || {};
    const filter = { deleted: { $ne: true } };
    if (Array.isArray(contactIds) && contactIds.length) {
      if (contactIds.length > 5000) throw badRequest('Verify up to 5,000 contacts per run.');
      filter._id = { $in: contactIds };
    } else if (Array.isArray(listIds) && listIds.length) {
      filter.listIds = { $in: listIds };
    } else if (unverifiedOnly) {
      // "Verify everything not checked yet" — scoped by the same5,000/run cap.
    } else {
      throw badRequest('Choose contacts, lists, or enable “unverified only”.');
    }
    // Never-checked only: skip contacts that already carry a record (fresh
    // ones are skipped inside the loop anyway — this just narrows the scan).
    if (unverifiedOnly && !(Array.isArray(contactIds) && contactIds.length)) {
      (filter.$and ||= []).push({ $or: [{ verification: { $exists: false } }, { verification: null }] });
    }
    // Friendly pre-flight: if there is no credit anywhere (Free plan has ZERO
    // included credits and no pack balance), say so BEFORE queueing — the
    // worker would otherwise hold every contact in PENDING quota_exceeded.
    {
      const org = (await collection('organizations').findOne({ _id: req.ctx.organizationId })) || {};
      const allowance = Number(PLANS[org.plan || 'free']?.limits?.verification_credits ?? 0);
      const usedDoc = await collection('usage_counters').findOne({ _id: `${req.ctx.organizationId}:${org.cycle || 'monthly'}` });
      const cycleUsed = Number(usedDoc?.verification_credits || 0);
      const packBalance = Number(org.verifyCredits || 0);
      const remaining = allowance === -1 ? -1 : Math.max(0, allowance - cycleUsed) + packBalance;
      if (remaining === 0) {
        throw badRequest('No verification credits left — plans do not include any (packs only). Buy a credit pack in Billing → Verification credit packs, or ask the platform owner to grant credits on the System page.');
      }
    }
    const rows = await scoped('contacts', req.ctx).find(filter, { limit: Math.min(5000, Number(limit) || 5000) });
    const nowIso = new Date().toISOString();
    const { enqueueVerificationBatch } = await import('../workers/emailVerificationWorker.js');
    let skippedFresh = 0;
    const toQueue = [];
    for (const c of rows) {
      const em = normalizeEmail(c.email);
      if (!em) continue;
      if (!force && c.verification && isFresh(c.verification)) { skippedFresh += 1; continue; }
      toQueue.push({ id: c._id, email: em });
    }
    let queued = 0;
    if (toQueue.length) {
      // One PENDING flip for the whole run + batched queue jobs: 5,000 contacts
      // become ~125 jobs (40 each) spread over parallel worker lanes — instead
      // of 5,000 single-row writes and 5,000 separate queue inserts.
      await scoped('contacts', req.ctx).updateMany(
        { _id: { $in: toQueue.map(t => t.id) } },
        { $set: { verification: { status: 'PENDING', reason: 'manual', queuedAt: nowIso, version: 1 } } });
      queued = await enqueueVerificationBatch({
        organizationId: req.ctx.organizationId, source: 'manual',
        items: toQueue.map(t => ({ email: t.email, contactId: t.id })),
        nonce: String(Date.now())
      });
    }
    return { ok: true, queued, skippedFresh, total: rows.length,
      note: `${queued} queued for verification${skippedFresh ? ` · ${skippedFresh} already fresh (no re-check needed)` : ''}.` };
  });

  /**
   * DEEP multi-method check for ONE address — every signal combined into an
   * explicit SEND / BOUNCE / REVIEW verdict:
   *   · bounce history (suppression ledger · IMAP/webhook-derived delivery
   *     events · campaign send ledger) → answered FREE (no probe work)
   *   · otherwise the full live pipeline: syntax → dictionaries → DNS MX/A →
   *     per-domain catch-all probe → address-level SMTP RCPT
   * Costs 1 credit exactly like the worker (UNKNOWN/ERROR refunded).
   */
  app.post('/contacts/check', async req => {
    assertPermission(req.ctx, PERMISSIONS.CONTACTS_WRITE);
    const email = normalizeEmail(req.body?.email);
    if (!email || !email.includes('@')) throw badRequest('Enter a valid email address to check.');
    const ctx = req.ctx;
    const { chargeCredit, refundTo } = await import('../workers/emailVerificationWorker.js');

    // A) Bounce / complaint history — three independent sources (free, instant).
    const history = [];
    const contact = await scoped('contacts', ctx).findOne({ email, deleted: { $ne: true } });
    if (contact?.status === 'bounced' || contact?.status === 'complained') {
      history.push({ source: 'contact record', detail: `contact status is ${contact.status}` });
    }
    try {
      const sup = await scoped('suppressions', ctx).findOne({ email, status: { $ne: 'expired' } });
      if (sup) history.push({ source: 'suppression ledger', detail: `reason: ${sup.reason || 'bounced'}` });
    } catch { /* ledger optional */ }
    try {
      const events = await collection('delivery_events').find(
        { organizationId: ctx.organizationId, email, type: { $in: ['bounced', 'complained'] } },
        { limit: 5, sort: { createdAt: -1 } });
      for (const e of events) history.push({
        source: e.type === 'complained' ? 'complaint event' : 'bounce event (IMAP / webhook)',
        detail: `${e.type} · ${String(e.createdAt || '').slice(0, 10)}` });
    } catch { /* events optional */ }
    try {
      const recips = await scoped('campaign_recipients', ctx).find({ email, status: 'bounced' }, { limit: 3 });
      for (const r of recips) history.push({
        source: 'campaign send ledger', detail: `a real send bounced · ${String(r.bouncedAt || '').slice(0, 10)}` });
    } catch { /* ledger optional */ }

    if (history.length) {
      // Authoritative: never send again — no probes needed, ALWAYS FREE.
      if (contact) {
        await scoped('contacts', ctx).updateOne({ _id: contact._id },
          { $set: { verification: { status: 'INVALID', reason: 'suppressed_history', confidence: 'high',
            riskFlags: ['bounce_or_complaint_history'], verifiedAt: new Date().toISOString(), version: VERIFICATION_VERSION } } });
      }
      return { email, status: 'INVALID', reason: 'suppressed_history', confidence: 'high',
        outcome: 'bounce', charged: false, freeReason: 'bounce_history', history,
        riskFlags: ['bounce_or_complaint_history'], checks: {},
        methods: [{ name: 'Bounce history (suppression · IMAP/events · sends)', ok: false,
          detail: history.map(h => `${h.source}: ${h.detail}`).join(' · ') }] };
    }

    // B) One credit — every deep check (same charge sources as the worker).
    const org = (await collection('organizations').findOne({ _id: ctx.organizationId })) || {};
    const chargedTo = await chargeCredit(ctx.organizationId, org);
    if (!chargedTo) {
      throw badRequest('No verification credits left — plans do not include any (packs only). Buy a credit pack in Billing → Verification credit packs.');
    }

    try {
      // C) Full live pipeline (DNS + catch-all + address-level SMTP RCPT +
      //    TRAP RISK: typo · domain age · MX shape · patterns · history).
      //    MailVeri deep proof runs first when the platform engine is active —
      //    definitive answers short-circuit the local probes; UNKNOWN/errors
      //    fall back to them for free (never a dead end).
      const engineCfg = await getEngineConfig({ includeKey: true }).catch(() => null);
      const opts = { useAge: true };
      if (engineCfg?.active) opts.mailveri = { apiKey: engineCfg.apiKey };
      const verdict = await verifyEmail(email, opts);
      if (verdict.mailveri) {
        await recordEngineUse({ credits: verdict.mailveri.creditsUsed ?? 0,
          balance: verdict.mailveri.balance ?? null }).catch(() => {});
      }
      if (contact) {
        await scoped('contacts', ctx).updateOne({ _id: contact._id },
          { $set: { verification: { status: verdict.status, reason: verdict.reason, confidence: verdict.confidence,
            confidenceScore: verdict.confidenceScore ?? null,
            riskFlags: verdict.riskFlags || [], verifiedAt: new Date().toISOString(),
            trapRisk: verdict.checks?.trapRisk?.level || null,
            engine: verdict.engine === 'mailveri' ? 'mailveri' : 'local',
            qualityScore: verdict.mailveri?.qualityScore ?? null,
            version: VERIFICATION_VERSION } } });
      }
      const checks = verdict.checks || {};
      const r = String(verdict.reason || '');
      const outcome = verdict.status === 'INVALID' ? 'bounce'
        : verdict.status === 'VALID' && checks.mailboxProven === true ? 'send_confirmed'
          : verdict.status === 'VALID' ? 'send_likely' : 'review';
      const methods = [
        ...(verdict.mailveri ? [{ name: 'MailVeri deep check (paid engine)', ok: true,
          detail: `${verdict.mailveri.status}${verdict.mailveri.qualityScore != null ? ` · quality ${verdict.mailveri.qualityScore}/100` : ''}` }] : []),
        { name: 'Syntax & format', ok: !!checks.syntaxValid, detail: checks.syntaxValid ? 'valid address shape' : r },
        { name: 'Disposable · role · typo dictionaries',
          ok: !checks.disposable && !checks.roleBased && !['disposable', 'domain_typo'].includes(r),
          detail: checks.disposable ? 'disposable domain' : checks.roleBased ? 'role / group inbox'
            : r === 'domain_typo' ? 'near-miss of a real provider domain' : 'clean' },
        { name: 'DNS · MX / A lookup', ok: !!checks.domainValid,
          detail: checks.mxFound ? 'MX record found' : checks.aFallback ? 'A-record fallback (weaker)' : r || 'no answer' },
        (() => {
          const auth = verdict.domainAuth;
          if (!auth || (auth.spf == null && auth.dmarc == null)) {
            return { name: 'DNS auth · SPF / DMARC', ok: true, detail: 'not available (lookup skipped or failed)' };
          }
          const spf = auth.spf?.present ? (auth.spf.all === '+' ? 'SPF +all (open!)' : 'SPF present') : auth.spf ? 'no SPF' : 'SPF unknown';
          const dmarc = auth.dmarc?.present ? `DMARC p=${auth.dmarc.policy || '?'}` : auth.dmarc ? 'no DMARC' : 'DMARC unknown';
          const bad = auth.spf?.present === false && auth.dmarc?.present === false;
          return { name: 'DNS auth · SPF / DMARC', ok: !bad,
            detail: `${spf} · ${dmarc}${bad ? ' — classic trap/harvest setup' : ''}` };
        })(),
        { name: 'TRAP RISK · typo + domain age + MX shape + patterns + bounce history',
          ok: (checks.trapRisk?.level || 'low') !== 'high',
          detail: checks.trapRisk
            ? `${String(checks.trapRisk.level).toUpperCase()} (score ${checks.trapRisk.score}) — ${checks.trapRisk.signals.join(', ') || 'no risk signals'}`
            : 'low — no risk signals' },
        { name: 'SMTP catch-all probe (per domain)', ok: checks.catchAll !== true,
          detail: checks.catchAll ? 'domain accepts ANY local part (catch-all)'
            : verdict.probeRan ? 'strict — server rejects unknown local parts' : 'inconclusive / skipped' },
        { name: 'SMTP RCPT · mailbox proof (direct to receiving server)',
          ok: checks.mailboxProven === true,
          detail: checks.mailboxProven === true ? 'receiving server ACCEPTED this mailbox'
            : checks.mailboxProven === false ? 'receiving server REJECTED this mailbox (5xx)'
              : 'no direct proof — domain-level verdict only' },
        { name: 'Confidence engine (0–100 · all signals combined)',
          ok: (verdict.confidenceScore ?? 0) >= 60,
          detail: `${verdict.confidenceScore ?? '—'}/100 · ${verdict.confidenceBand || '—'}`
            + (verdict.confidenceReasons?.length ? ` — ${verdict.confidenceReasons.join(' · ')}` : '') },
        { name: 'Bounce history (suppression · IMAP/events · sends)', ok: true, detail: 'clean — nothing on record' }
      ];
      const failed = verdict.status === 'UNKNOWN' || verdict.status === 'ERROR';
      if (failed) await refundTo(ctx.organizationId, org, chargedTo);
      return { email, status: verdict.status, reason: verdict.reason, confidence: verdict.confidence,
        confidenceScore: verdict.confidenceScore ?? null, confidenceBand: verdict.confidenceBand ?? null,
        confidenceReasons: verdict.confidenceReasons || [],
        engine: verdict.engine === 'mailveri' ? 'mailveri' : 'local',
        qualityScore: verdict.mailveri?.qualityScore ?? null,
        mailBalance: verdict.mailveri?.balance ?? null,
        riskFlags: verdict.riskFlags || [], checks, outcome, methods, history,
        charged: !failed, refunded: failed };
    } catch (e) {
      await refundTo(ctx.organizationId, org, chargedTo).catch(() => {});
      throw e;
    }
  });
}
