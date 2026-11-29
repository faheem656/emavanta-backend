/**
 * TRAP RISK — a free, multi-signal spam-trap / trap-domain heuristic.
 *
 * Combines every free signal we can compute without paid APIs:
 *   1. typo        — near-miss of a big provider domain (typo dictionary)
 *   2. domain-age  — RDAP registration date (free IANA bootstrap, fail-soft)
 *   3. MX shape    — self-MX / single-MX / A-fallback patterns
 *   4. pattern     — local-part + TLD shapes traps actually use
 *   5. history     — recycled-bounce / prior-risk signals passed by the caller
 *
 * Output: { level: 'low'|'medium'|'high', score, signals: [...] }.
 * This NEVER marks an address INVALID by itself — it downgrades an unproven
 * VALID to RISKY when the combined score is high (honest: review it), and is
 * always surfaced as a flag + method row. SMTP mailbox proof outranks it.
 */
import { suggestDomain } from './typo.js';

/** TLDs that show up far more in trap/harvest lists than real business mail. */
const SUSPICIOUS_TLDS = new Set([
  'xyz', 'top', 'tk', 'icu', 'buzz', 'click', 'loan', 'work', 'gq', 'ml',
  'cf', 'ga', 'ru', 'info', 'rest', 'cfd', 'sbs', 'bond', 'monster'
]);

/** Local-part shapes: long digit runs, repeated chars, pure digits, gibberish. */
export const localPartPattern = local => {
  const l = String(local || '').toLowerCase();
  const signals = [];
  if (/^\d{4,}$/.test(l)) signals.push('pure_digits');
  if (/\d{5,}/.test(l)) signals.push('long_digit_run');
  if (/(.)\1{4,}/.test(l)) signals.push('repeated_chars');
  if (l.length >= 12 && !/[aeiouy]/.test(l)) signals.push('no_vowels_long');
  if (/^(test|testing|asdf|qwer|zzz|abc123|user\d+|contact\d+)/.test(l)) signals.push('test_like');
  return signals;
};

/* ── RDAP domain age (free, no key) ─────────────────────────────────────── */
let rdapLookup = null;       // injectable: tests set a stub, null = built-in
const ageCache = new Map();  // domain → { ageDays, at } (24h — age barely moves)
const RDAP_TIMEOUT_MS = 1800;
const AGE_TTL = 24 * 3600 * 1000;

/** Tests inject `async () => null` to stay offline; `null` restores built-in. */
export const __setRdapLookup = fn => { rdapLookup = fn; };

const builtInRdap = async domain => {
  try {
    const res = await fetch(`https://rdap.org/domain/${encodeURIComponent(domain)}`,
      { redirect: 'follow', signal: AbortSignal.timeout?.(RDAP_TIMEOUT_MS) });
    if (!res.ok) return null;
    const body = await res.json();
    const reg = (body?.events || []).find(e => e?.eventAction === 'registration' && e?.eventDate);
    const t = Date.parse(reg.eventDate);
    if (!Number.isFinite(t)) return null;
    return Math.max(0, Math.floor((Date.now() - t) / 86400000));
  } catch { return null; } // offline / timeout / not in RDAP → unknown, no signal
};

/** Domain age in days, or null when unknown (never throws, never blocks). */
export const domainAgeDays = async domain => {
  const d = String(domain || '').toLowerCase();
  if (!d) return null;
  const hit = ageCache.get(d);
  if (hit && Date.now() - hit.at < AGE_TTL) return hit.ageDays;
  let ageDays = null;
  try {
    ageDays = rdapLookup ? await rdapLookup(d) : await builtInRdap(d);
  } catch { ageDays = null; }
  ageCache.set(d, { ageDays, at: Date.now() });
  return ageDays;
};

/**
 * Score every free signal. Pure except the optional domain-age lookup.
 * @param {{local:string, domain:string, mx?:Array, aFallback?:boolean,
 *          ageDays?:number|null, historySignals?:string[],
 *          spf?:object|null, dmarc?:object|null}} input
 *   spf/dmarc: null = unknown (no signal), {present:false} = record missing,
 *   {present:true, all} / {present:true, policy} = parsed auth record.
 * @returns {{level:string, score:number, signals:string[]}}
 */
export const scoreTrapRisk = ({ local, domain, mx = [], aFallback = false, ageDays = null,
  historySignals = [], spf = null, dmarc = null }) => {
  const signals = [];
  let score = 0;

  //1) Typo — near-miss of a provider domain that still resolves (or not).
  const suggestion = suggestDomain(domain);
  if (suggestion) { score += 3; signals.push(`typo_near:${suggestion.domain}`); }

  //2) Domain age — young domains carry the trap/recycled risk.
  if (typeof ageDays === 'number' && Number.isFinite(ageDays)) {
    if (ageDays < 30) { score += 3; signals.push(`age:${ageDays}d`); }
    else if (ageDays < 180) { score += 2; signals.push(`age:${ageDays}d`); }
    else if (ageDays < 365) { score += 1; signals.push(`age:${ageDays}d`); }
  }

  //3) MX shape — self-MX (domain points at itself) and A-fallback are the
  //   classic freshly-registered trap setup; single bare MX adds a little.
  const mxHosts = (mx || []).map(m => String(m?.exchange || '').toLowerCase().replace(/\.$/, ''));
  if (mxHosts.some(h => h === String(domain || '').toLowerCase())) { score += 2; signals.push('self_mx'); }
  if (aFallback) { score += 2; signals.push('a_record_only'); }
  else if (mxHosts.length === 1) { score += 1; signals.push('single_mx'); }

  //4) Pattern — local-part + TLD shapes.
  const tld = String(domain || '').split('.').pop().toLowerCase();
  if (SUSPICIOUS_TLDS.has(tld)) { score += 2; signals.push(`tld:.${tld}`); }
  for (const p of localPartPattern(local)) { score += p === 'pure_digits' || p === 'long_digit_run' ? 2 : 1; signals.push(p); }

  //5) Caller history — recycled-bounce / prior risk flags (worker & deep check).
  for (const h of historySignals || []) { score += 4; signals.push(`history:${h}`); }

  //6) DNS auth hygiene — a real business domain publishes SPF and DMARC;
  //   trap/harvest setups rarely bother. null = unknown → no signal.
  //   spf.all is the single qualifier character: '+', '~', '-', '?' (or null).
  if (spf && spf.present === false) { score += 1; signals.push('no_spf'); }
  else if (spf?.present === true && spf.all === '+') { score += 2; signals.push('spf_all_open'); }
  if (dmarc && dmarc.present === false) { score += 1; signals.push('no_dmarc'); }

  const level = score >= 4 ? 'high' : score >= 2 ? 'medium' : 'low';
  return { level, score, signals };
};

/**
 * Full assessment (async — fetches domain age when not supplied).
 * `opts.ageDays` short-circuits the lookup (tests, cached callers).
 */
export const assessTrapRisk = async ({ local, domain, mx, aFallback, ageDays, historySignals,
  spf = null, dmarc = null, useAge = true }) => {
  const age = typeof ageDays === 'number' ? ageDays
    : useAge ? await domainAgeDays(domain) : null;
  return scoreTrapRisk({ local, domain, mx, aFallback, ageDays: age, historySignals, spf, dmarc });
};
