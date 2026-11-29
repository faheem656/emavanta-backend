/**
 * DOMAIN INTEL — our own per-domain delivery behaviour, free and private.
 *
 * Every verdict bumps counters on the domain's cache row (email_domain_checks):
 * lifetime totals + a rolling 30-day window. Two pure helpers turn those
 * counters into TRAP RISK history signals:
 *
 *   domain_low_yield     — this domain has accepted almost nothing of ours
 *                          (≥10 checks, <25% VALID) → recycled/trap-like.
 *   domain_behaviour_shift — used to be healthy, last 30 days collapsed
 *                          (lifetime ≥40% VALID, window ≤15% on ≥8 checks)
 *                          → the domain's server policy changed under us.
 *
 * No cross-tenant sharing, no raw addresses — only aggregate counters that
 * already live in the tenant's own cache row. Pure & deterministic (tested).
 */

const WINDOW_MS = 30 * 86400000;

/** Fold one verdict into the domain's stats (immutable — returns a new object). */
export const bumpDomainStats = (prev, status, now = Date.now()) => {
  const s = prev && typeof prev === 'object' ? { ...prev } : {
    total: 0, valid: 0, invalid: 0, risky: 0, unknown: 0,
    windowStart: now, wTotal: 0, wValid: 0
  };
  if (!Number.isFinite(s.windowStart)) s.windowStart = now;
  if (now - s.windowStart > WINDOW_MS) { // roll the 30-day window
    s.windowStart = now; s.wTotal = 0; s.wValid = 0;
  }
  s.total = (Number(s.total) || 0) + 1;
  s.wTotal = (Number(s.wTotal) || 0) + 1;
  if (status === 'VALID') { s.valid = (Number(s.valid) || 0) + 1; s.wValid = (Number(s.wValid) || 0) + 1; }
  else if (status === 'INVALID') s.invalid = (Number(s.invalid) || 0) + 1;
  else if (status === 'RISKY' || status === 'CATCH_ALL') s.risky = (Number(s.risky) || 0) + 1;
  else s.unknown = (Number(s.unknown) || 0) + 1;
  s.updatedAt = new Date(now).toISOString();
  return s;
};

/** Stats → trap-risk history signals ([] when we know nothing yet). */
export const domainHistorySignals = stats => {
  const out = [];
  if (!stats || typeof stats !== 'object') return out;
  const total = Number(stats.total) || 0;
  if (total < 10) return out;                      // not enough evidence
  const valid = Number(stats.valid) || 0;
  const rate = valid / total;
  if (rate < 0.25) out.push('domain_low_yield');
  const wTotal = Number(stats.wTotal) || 0;
  if (wTotal >= 8 && rate >= 0.4 && (Number(stats.wValid) || 0) / wTotal <= 0.15) {
    out.push('domain_behaviour_shift');
  }
  return out;
};
