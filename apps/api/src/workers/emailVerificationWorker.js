import { collection, scoped } from '../../../../packages/database/store.js';
import { registerWorker, getQueue } from '../../../../packages/queue/index.js';
import { PLANS } from '../../../../packages/entitlements/definitions.js';
import { normalizeEmail, ttlMs, VERIFICATION_VERSION } from '../../../../packages/email-verification/index.js';
import { verifyEmailViaApi } from '../../../../packages/email-verification/apiOnly.js';
import { syncLiveAudience } from '../../../../packages/scale/intake.js';
import { getEngineConfig, recordEngineUse } from '../services/verificationEngine.js';

/**
 * Verification worker (queue: `verify`) — DB-FIRST knowledge base + credits.
 *
 * Credit rules (updated — "kuch free me ni hoga"):
 *   EVERY run = 1 credit (no free duplicates, no fresh-serve, no shared KB
 *   reads) · no local verification bypass · UNKNOWN and
 *   ERROR = refunded (work produced no verdict) · credits come from one-time
 *   packs only (plans include none).
 *
 * The KB (`email_verifications`) is GLOBAL: one live run serves every tenant.
 * Only verdicts are shared — firstSeenBy is audit metadata, never exposed.
 *
 * CREDITS = PACKS ONLY (user directive): no plan includes verification credits.
 * The cycle-allowance branch below stays as a defensive no-op (allowance is0
 * for every plan) — it only fires if an admin ever grants a cycle allowance.
 */
export const chargeCredit = async (organizationId, org) => {
  const cycle = String(org?.cycle || 'monthly');
  const ledgerId = `${organizationId}:${cycle}`;
  const allowance = Number(PLANS[org?.plan || 'free']?.limits?.verification_credits ?? 0);

  // Cycle allowance — ATOMIC (conditional increment): parallel batch workers
  // can never overshoot the allowance in a race.
  if (allowance === -1 || allowance > 0) {
    const usedDoc = await collection('usage_counters').findOne({ _id: ledgerId });
    const cycleUsed = Number(usedDoc?.verification_credits || 0);
    if (allowance === -1 || cycleUsed < allowance) {
      const guard = allowance === -1 ? {} : { verification_credits: { $lt: allowance } };
      let got = null;
      if (usedDoc) {
        got = await collection('usage_counters').updateOne({ _id: ledgerId, ...guard },
          { $inc: { verification_credits: 1 } });
      } else {
        try {
          got = await collection('usage_counters').create(
            { _id: ledgerId, organizationId, cycle, verification_credits: 1 });
        } catch { got = null; } // unique-index race → conditional increment below
        if (!got || got.inserted === false) {
          got = await collection('usage_counters').updateOne({ _id: ledgerId, ...guard },
            { $inc: { verification_credits: 1 } });
        }
      }
      const charged = got && got.inserted !== false && (allowance === -1 || !!got.matchedCount);
      if (charged) return 'cycle';
      // Raced to the allowance limit → fall through to the pack balance.
    }
  }

  // Pack balance — ATOMIC conditional decrement: with N verifications in
  // flight the balance can reach exactly 0, never negative, and the extra
  // runs report quota_exceeded exactly like the serial path did.
  const pack = await collection('organizations').updateOne(
    { _id: organizationId, verifyCredits: { $gt: 0 } }, { $inc: { verifyCredits: -1 } });
  if (pack?.matchedCount) return 'pack';
  return null; // quota exceeded
};

/** Refund back to the exact source the charge came from. */
export const refundTo = async (organizationId, org, source) => {
  if (source === 'cycle') {
    const ledgerId = `${organizationId}:${String(org?.cycle || 'monthly')}`;
    await collection('usage_counters').updateOne(
      { _id: ledgerId, verification_credits: { $gt: 0 } }, { $inc: { verification_credits: -1 } });
  } else if (source === 'pack') {
    await collection('organizations').updateOne({ _id: organizationId }, { $inc: { verifyCredits: 1 } });
  }
};

/** Global KB upsert — verdicts only, permanent INVALID never expires. */
const writeKb = async (verdict, organizationId) => {
  const now = new Date().toISOString();
  const ttl = ttlMs(verdict.status);
  const expiresAt = ttl === null ? null : new Date(Date.now() + ttl).toISOString();
  const row = {
    emailNormalized: verdict.email, status: verdict.status, reason: verdict.reason,
    confidence: verdict.confidence, confidenceScore: verdict.confidenceScore ?? null,
    confidenceBand: verdict.confidenceBand ?? null,
    engine: verdict.engine === 'mailveri' ? 'mailveri' : 'local',
    qualityScore: verdict.mailveri?.qualityScore ?? null,
    checks: verdict.checks || {}, riskFlags: verdict.riskFlags || [],
    verificationVersion: VERIFICATION_VERSION, source: 'live',
    verifiedAt: now, expiresAt, updatedAt: now
  };
  try {
    const existing = await collection('email_verifications').findOne({ emailNormalized: verdict.email });
    if (existing) {
      await collection('email_verifications').updateOne({ _id: existing._id },
        { $set: { ...row, firstSeenBy: existing.firstSeenBy || organizationId }, $inc: { verifyCount: 1 } });
      return;
    }
    const r = await collection('email_verifications').create({
      _id: `kv:${verdict.email}`, ...row, firstSeenBy: organizationId, verifyCount: 1, sharedCount: 0, createdAt: now
    });
    if (r?.inserted === false) {
      await collection('email_verifications').updateOne({ emailNormalized: verdict.email },
        { $set: row, $inc: { verifyCount: 1 } });
    }
  } catch { /* unique-index race → next run reconciles */ }
};

const writeTenantVerdict = async (organizationId, contact, verdict) => {
  const doc = {
    status: verdict.status, reason: verdict.reason, confidence: verdict.confidence,
    confidenceScore: verdict.confidenceScore ?? null,
    riskFlags: verdict.riskFlags || [], verifiedAt: new Date().toISOString(),
    trapRisk: verdict.checks?.trapRisk?.level || null,
    // Internal provider audit metadata; stripped from all customer responses.
    engine: verdict.engine === 'mailveri' ? 'mailveri' : 'local',
    qualityScore: verdict.mailveri?.qualityScore ?? null,
    version: VERIFICATION_VERSION
  };
  if (contact?._id) {
    await scoped('contacts', { organizationId }).updateOne({ _id: contact._id }, { $set: { verification: doc } });
  } else {
    await scoped('contacts', { organizationId }).updateOne(
      { email: verdict.email, deleted: { $ne: true } }, { $set: { verification: doc } });
  }
};

/** The handler — exported so tests can drive it directly (no queue pumping). */
export const processVerificationJob = async ({ organizationId, email, contactId, source = 'api' }) => {
  const normalized = normalizeEmail(email);
  if (!normalized) return { skipped: 'empty' };
  const ctx = { organizationId };

  // Load the tenant target only. Fresh records and suppression history never
  // bypass an explicitly requested API verification or its charge.
  const contact = contactId
    ? await scoped('contacts', ctx).findOne({ _id: contactId })
    : await scoped('contacts', ctx).findOne({ email: normalized, deleted: { $ne: true } });

  // 2) EVERY run costs1 credit — no free duplicates, no free re-checks, no
  //    serving old results (user directive: "kuch free me ni hoga, her bar
  //    charge kia jay ga"). Only UNKNOWN/ERROR are refunded afterwards.
  const org = await collection('organizations').findOne({ _id: organizationId }) || {};
  const chargedTo = await chargeCredit(organizationId, org);
  if (!chargedTo) {
    // Out of credits: keep the contact held (PENDING + quota reason) — never a
    // silent pass, never a charge.
    await writeTenantVerdict(organizationId, contact, { status: 'PENDING', reason: 'quota_exceeded' });
    return { quota: 'exceeded', charged: false };
  }

  try {
    // API-only: no local syntax, dictionaries, DNS, SMTP or cached verdicts.
    const cfg = await getEngineConfig({ includeKey: true });
    const verdict = await verifyEmailViaApi(normalized, { apiKey: cfg.active ? cfg.apiKey : null });
    if (cfg.active) await recordEngineUse({ credits: verdict.mailveri?.creditsUsed ?? 0,
      balance: verdict.mailveri?.balance ?? null }).catch(() => {});
    await writeKb(verdict, organizationId);

    // 4) Tenant view + refund rules.
    await writeTenantVerdict(organizationId, contact, verdict);
    let charged = true;
    if (verdict.status === 'UNKNOWN' || verdict.status === 'ERROR') {
      await refundTo(organizationId, org, chargedTo);
      charged = false;
    }

    // 5) LIVE campaigns — a freshly checked contact joins its human-paced
    //    campaigns right away (valid_only queues pick up the new VALID lead;
    //    paused-pending recipients are upgraded). Best-effort + throttled
    //    inside syncLiveAudience, so a bulk verify stays cheap.
    try {
      const lists = contact?.listIds || [];
      if (lists.length && verdict.status && verdict.status !== 'PENDING') {
        const camps = await scoped('campaigns', ctx).find(
          { status: 'queued', listIds: { $in: lists } }, { limit: 50 });
        for (const cp of camps) {
          if ((cp.sendMode || 'human') === 'blast') continue;
          await syncLiveAudience({ organizationId, campaignId: cp._id });
        }
      }
    } catch { /* live sync is best-effort — the pacer retries on its next tick */ }

    return { status: verdict.status, reason: verdict.reason, charged, fromKb: !!verdict.fromKb, source,
      confidence: verdict.confidence, confidenceScore: verdict.confidenceScore ?? null,
      engine: verdict.engine === 'mailveri' ? 'mailveri' : 'local',
      qualityScore: verdict.mailveri?.qualityScore ?? null };
  } catch (e) {
    // Unexpected failure → refund (never charge for work that didn't happen)
    // and leave the contact PENDING so the gate keeps holding it.
    await refundTo(organizationId, org, chargedTo).catch(() => {});
    const failed = { email: normalized, status: 'ERROR', reason: 'verification_error', confidence: 'low' };
    await writeTenantVerdict(organizationId, contact, failed).catch(() => {});
    await writeKb(failed, organizationId).catch(() => {});
    throw e;
  }
};

/* ── THROUGHPUT: batch jobs + bounded parallelism ────────────────────────
 * One queue job now carries VERIFY_BATCH_SIZE contacts and runs them through
 * a small pool. The semaphore is PROCESS-WIDE: every lane and every batch
 * job together never exceeds VERIFY_CONCURRENCY live verifications, so probes
 * stay polite while thousands of addresses move at once. Each item runs the
 * EXACT single-address pipeline (same checks, same order, same gates) —
 * speed comes from parallelism and shared domain reads, never from skipping
 * work. */
export const VERIFY_BATCH_SIZE = Math.max(5, Math.min(200, Number(process.env.VERIFY_BATCH_SIZE) || 40));
const BATCH_POOL = Math.max(2, Math.min(16, Number(process.env.VERIFY_BATCH_POOL) || 8));
const VERIFY_CONCURRENCY = Math.max(2, Math.min(32, Number(process.env.VERIFY_CONCURRENCY) || 16));

let activeVerifies = 0;
const verifyWaiters = [];
const acquireVerifySlot = () => new Promise(resolve => {
  if (activeVerifies < VERIFY_CONCURRENCY) { activeVerifies += 1; resolve(); }
  else verifyWaiters.push(resolve);
});
const releaseVerifySlot = () => {
  const next = verifyWaiters.shift();
  if (next) next(); // slot transfers to the waiter — the active count stays put
  else activeVerifies = Math.max(0, activeVerifies - 1);
};

/** Run `worker` over `items` with a bounded pool; per-item failures are
 *  captured in the results (one bad address never sinks the batch). */
const mapPool = async (items, worker) => {
  const results = new Array(items.length);
  let next = 0;
  const lanes = Math.min(items.length, BATCH_POOL);
  await Promise.all(Array.from({ length: lanes }, async () => {
    while (next < items.length) {
      const i = next++;
      await acquireVerifySlot();
      try { results[i] = await worker(items[i]); }
      catch (e) { results[i] = { error: String(e?.message || e) }; }
      finally { releaseVerifySlot(); }
    }
  }));
  return results;
};

/** One batch job → many addresses, verified in parallel, summarized. */
export const processVerificationBatch = async ({ organizationId, items = [], source = 'batch' }) => {
  if (!organizationId || !Array.isArray(items) || !items.length) return { processed: 0 };
  const results = await mapPool(items, item =>
    processVerificationJob({ organizationId, email: item?.email, contactId: item?.contactId || null, source }));
  const summary = { processed: results.length, ok: 0, quota: 0, errors: 0, statuses: {} };
  for (const r of results) {
    if (r?.error) summary.errors += 1;
    else if (r?.quota === 'exceeded') summary.quota += 1;
    else {
      summary.ok += 1;
      const k = r?.status || 'unknown';
      summary.statuses[k] = (summary.statuses[k] || 0) + 1;
    }
  }
  return { ...summary, results };
};

/** Verification runs on the hot path: several lanes in Mongo mode (each lane
 *  pulls its own job), and batch jobs overlap in memory mode. VERIFY_WORKERS
 *  overrides; otherwise at least 4 lanes (or the global WORKER_CONCURRENCY
 *  when it is higher). */
export const startEmailVerificationWorker = () => {
  const lanes = Number(process.env.VERIFY_WORKERS)
    || Math.max(4, Number(process.env.WORKER_CONCURRENCY) || 1);
  return registerWorker('verify', async payload => {
    if (payload && Array.isArray(payload.items)) return processVerificationBatch(payload);
    return processVerificationJob(payload);
  }, { concurrency: Math.min(16, lanes) });
};

/** Bulk enqueue: N contacts → ceil(N/VERIFY_BATCH_SIZE) jobs instead of N
 *  separate queue rows. `nonce` gives each job a stable id per request, so a
 *  double-submit dedupes exactly like the single-address jobId did. */
export const enqueueVerificationBatch = async ({
  organizationId, items, source = 'api', nonce = null, batchSize = VERIFY_BATCH_SIZE, detailed = false
}) => {
  const clean = (Array.isArray(items) ? items : [])
    .map(it => ({ email: normalizeEmail(it?.email || ''), contactId: it?.contactId || null }))
    .filter(it => it.email);
  let queued = 0;
  const queuedEmails = [], failedEmails = [];
  for (let i = 0; i < clean.length; i += batchSize) {
    const slice = clean.slice(i, i + batchSize);
    const idx = Math.floor(i / batchSize);
    try {
      await getQueue('verify').add('verify.batch',
        { organizationId, items: slice, source },
        { jobId: nonce ? `verify-b:${organizationId}:${nonce}:${idx}` : undefined });
      queued += slice.length;
      queuedEmails.push(...slice.map(item => item.email));
    } catch { failedEmails.push(...slice.map(item => item.email)); }
  }
  return detailed ? { queued, queuedEmails, failedEmails } : queued;
};

/** Enqueue a verification (import, manual button, API). Stable jobId per
 *  tenant+address dedupes concurrent requests; `nonce` forces a fresh run
 *  (TTL refresh / manual re-check). */
export const enqueueVerification = async ({ organizationId, email, contactId, source = 'api', nonce = null }) => {
  const normalized = normalizeEmail(email);
  if (!normalized) return false;
  try {
    await getQueue('verify').add('verify.contact',
      { organizationId, email: normalized, contactId: contactId || null, source },
      { jobId: nonce ? `verify:${organizationId}:${normalized}:${nonce}` : `verify:${organizationId}:${normalized}` });
    return true;
  } catch { return false; }
};
