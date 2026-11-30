import { checkSyntax, normalizeEmail } from './syntax.js';
import { isDisposable } from './disposable.js';
import { isRoleAccount } from './role.js';
import { suggestDomain } from './typo.js';
import { resolveDomain } from './dns.js';
import { probeCatchAllMulti, probeAddressMulti } from './smtpProbe.js';
import { assessTrapRisk } from './trapRisk.js';
import { scoreConfidence } from './confidence.js';
import { verifyMailVeri } from './mailveri.js';

/**
 * The engine. Pure decision flow — no storage, no billing (the worker owns
 * those). Every branch maps to a stable status + reason code:
 *
 *   INVALID    — definite: syntax, disposable, NXDOMAIN (± typo), no MX/A, private IP
 *   VALID      — domain-level truth: MX (or A-fallback) exists, not disposable.
 *                HONEST NAMING: mailbox existence is UNPROVEN without SMTP RCPT.
 *   CATCH_ALL  — the domain accepted a random local part (probe, per-domain cached)
 *   RISKY      — role account (receives, but is a group inbox)
 *   UNKNOWN    — inconclusive server answer (greylisting etc.) — held, never INVALID
 *   ERROR      — temporary infrastructure failure (DNS SERVFAIL/timeout) — retried
 *
 * `opts.domainResult` / `opts.catchAll` come from the per-domain cache — when
 * present, NO DNS and NO SMTP probe runs (one lookup serves thousands).
 *
 * ADVANCED LAYERS (v2): SPF/DMARC auth hygiene → TRAP RISK · multi-MX
 * failover (DNS-priority order) · SMTP reply-code intelligence (stage-aware:
 * sender-policy ≠ recipient) · controlled retry with backoff on temporary 4xx
 * · per-domain behaviour intel (own delivery stats) · 0–100 confidence score.
 */
export const VERIFICATION_VERSION = 2;

const finish = (base, status, reason, confidence, extra = {}) => {
  const result = {
    ...base, status, reason, confidence,
    checks: { ...base.checks, ...(extra.checks || {}) },
    riskFlags: [...base.riskFlags, ...(extra.riskFlags || [])],
    durationMs: Date.now() - base._startedAt
  };
  // Confidence engine — one 0–100 number + band + human reasons on every verdict.
  const eng = scoreConfidence(result);
  return { ...result, confidenceScore: eng.score, confidenceBand: eng.band, confidenceReasons: eng.reasons };
};

/**
 * @param {string} email
 * @param {{domainResult?: object, catchAll?: boolean|null, probe?: boolean,
 *          resolver?: function}} opts
 */
export const verifyEmail = async (email, opts = {}) => {
  const _startedAt = Date.now();
  const normalized = normalizeEmail(email);
  const base = { email: normalized, checks: { syntaxValid: false, domainValid: false, mxFound: false,
    disposable: false, roleBased: false, catchAll: false, aFallback: false },
    riskFlags: [], verificationVersion: VERIFICATION_VERSION, _startedAt };

  //1) Syntax — instant, free.
  const syntax = checkSyntax(normalized);
  if (!syntax.ok) return finish(base, 'INVALID', syntax.reason === 'empty' ? 'empty' : 'syntax_invalid', 'high');
  base.checks.syntaxValid = true;
  const { local, domain } = syntax;

  //2) Disposable — instant, free.
  if (isDisposable(domain)) {
    base.checks.disposable = true;
    return finish(base, 'INVALID', 'disposable', 'high');
  }

  //3) Domain / DNS (cached by the caller when possible).
  let dns = opts.domainResult || null;
  let domainInfo = null;
  if (!dns) {
    dns = await (opts.resolver || resolveDomain)(domain);
    if (dns.state === 'ok') domainInfo = { mx: dns.mx, a: dns.a, private: !!dns.private };
  }
  if (domainInfo) base.domainInfo = domainInfo; // the worker caches this per-domain
  if (dns.state === 'error') {
    // Temporary infrastructure failure — NEVER classified as INVALID (spec rule).
    return finish(base, 'ERROR', `dns_${String(dns.code || 'error').toLowerCase()}`, 'none');
  }
  if (dns.state === 'nxdomain') {
    const suggestion = suggestDomain(domain);
    if (suggestion) {
      base.riskFlags.push(`typo:did you mean ${suggestion.domain}?`);
      return finish(base, 'INVALID', 'domain_typo', 'high');
    }
    return finish(base, 'INVALID', 'domain_not_found', 'high');
  }
  if (dns.state === 'no_records') return finish(base, 'INVALID', 'no_mx', 'high');
  if (dns.private) return finish(base, 'INVALID', 'private_ip_domain', 'high');

  base.checks.domainValid = true;
  const hasMx = Array.isArray(dns.mx) && dns.mx.length > 0;
  const hasA = Array.isArray(dns.a) && dns.a.length > 0;
  if (!hasMx && !hasA) return finish(base, 'INVALID', 'no_mx', 'high');
  base.checks.mxFound = hasMx;
  if (!hasMx && hasA) {
    // A/AAAA fallback: allowed with a risk flag (plan rule) — confidence low.
    base.checks.aFallback = true;
    base.riskFlags.push('a_record_fallback');
  }
  // Auth hygiene + MX host for the confidence engine (fresh DNS or cache row).
  base.domainAuth = { spf: dns.spf ?? null, dmarc: dns.dmarc ?? null };
  base.mxHost = hasMx ? String(dns.mx[0]?.exchange || '').toLowerCase() : null;
  // MX set in DNS-priority order (dns.js sorts; cache rows keep that order).
  const mxHosts = hasMx ? [...new Set(dns.mx.map(m => String(m?.exchange || '').toLowerCase()).filter(Boolean))] : [];

  //3b) TRAP RISK — every free signal combined (typo · domain age · MX shape ·
  //     local-part/TLD patterns · SPF/DMARC hygiene · caller history). Never
  //     INVALID on its own; a HIGH score downgrades an unproven domain-level
  //     VALID to RISKY below. SMTP mailbox proof outranks it.
  const trap = await assessTrapRisk({
    local, domain, mx: dns.mx || [], aFallback: !hasMx && hasA,
    ageDays: opts.ageDays, useAge: opts.useAge === true,
    historySignals: opts.historySignals,
    spf: dns.spf ?? null, dmarc: dns.dmarc ?? null
  });
  base.checks.trapRisk = trap; // { level, score, signals }
  if (trap.level === 'high') base.riskFlags.push('trap_risk_high');
  else if (trap.level === 'medium') base.riskFlags.push('trap_risk_medium');

  //4) Role account — RISKY (receives mail, group inbox), never INVALID.
  if (isRoleAccount(local)) {
    base.checks.roleBased = true;
    return finish(base, 'RISKY', 'role_account', 'medium');
  }

  //4b) MAILVERI deep proof (paid engine — configured by the platform owner).
  //     Definitive answers short-circuit the local SMTP probes below; UNKNOWN /
  //     errors fall through, so the FREE local pipeline is always the fallback.
  //     Local stages above still run first: obvious junk never costs a credit.
  if (opts.mailveri?.apiKey) {
    const mv = await verifyMailVeri(normalized, opts.mailveri);
    if (mv.decided) {
      base.engine = 'mailveri';
      base.mailveri = { status: mv.mvStatus, qualityScore: mv.qualityScore ?? null,
        balance: mv.balance ?? null, creditsUsed: mv.creditsUsed ?? 1,
        durationMs: mv.durationMs ?? null };
      if (mv.qualityScore != null) base.checks.mailveriQuality = mv.qualityScore;
      // Seed the per-domain cache from their verdicts (tri-state contract).
      if (mv.mvStatus === 'CATCH_ALL') base.catchAllHint = true;
      if (mv.mvStatus === 'VALID') base.catchAllHint = false; // a real mailbox ⇒ not catch-all
      switch (mv.mvStatus) {
        case 'VALID':
          // Local risk still outranks a foreign "valid" — HIGH trap risk keeps
          // the address on review (honesty: no engine overrides our own risk).
          if (trap.level === 'high') return finish(base, 'RISKY', 'trap_risk_high', 'medium');
          base.checks.mailboxProven = true;
          return finish(base, 'VALID', 'mailveri_verified', 'high', { checks: { mailboxProven: true } });
        case 'INVALID':
          base.checks.mailboxProven = false;
          return finish(base, 'INVALID', 'mailbox_not_found', 'high', { checks: { mailboxProven: false } });
        case 'DISPOSABLE':
          base.checks.disposable = true;
          return finish(base, 'INVALID', 'disposable', 'high');
        case 'ROLE_ACCOUNT':
          base.checks.roleBased = true;
          return finish(base, 'RISKY', 'role_account', 'medium');
        case 'CATCH_ALL':
          base.checks.catchAll = true;
          return finish(base, 'CATCH_ALL', 'catch_all', 'medium', { riskFlags: ['catch_all'] });
        case 'FULL_INBOX':
          return finish(base, 'RISKY', 'mailbox_full', 'medium');
      }
    }
    // mv.decided === false → fall through to the local probes (free fallback).
  }

  //5) Catch-all probe (per-domain, only when the caller didn't supply a cached
  //   answer and probing is allowed). MULTI-MX: walks the MX set in DNS
  //   priority order — a definitive answer from any MX wins. Fail-soft →
  //   inconclusive keeps VALID.
  let catchAll = opts.catchAll;
  let probeRan = false;
  if (catchAll === undefined && opts.probe !== false && hasMx) {
    probeRan = true;
    const probeMulti = await probeCatchAllMulti(domain, mxHosts, { retries: opts.retries, backoffMs: opts.backoffMs });
    base.probeMx = probeMulti.mx;
    base.probeTried = probeMulti.tried;
    // probeCatchAll speaks strings; the classifier speaks booleans (tri-state:
    // true/false/undefined). Inconclusive → no verdict change at all.
    const probeResult = probeMulti.result;
    catchAll = probeResult === 'inconclusive' || probeResult === 'tempfail' || probeResult === 'sender_policy' ? undefined
      : probeResult === 'catch_all' ? true
        : probeResult === 'rejects_unknown' ? false
          : undefined;
  }
  base.probeRan = probeRan;
  // Tri-state hint for the per-domain cache: true/false when known, null when a
  // probe ran but was inconclusive, undefined when nothing ran.
  base.catchAllHint = probeRan
    ? (typeof catchAll === 'boolean' ? catchAll : null)
    : (typeof opts.catchAll === 'boolean' ? opts.catchAll : undefined);
  if (catchAll === true) {
    base.checks.catchAll = true;
    return finish(base, 'CATCH_ALL', 'catch_all', 'medium', { riskFlags: ['catch_all'] });
  }

  //5b) ADDRESS probe — the accuracy layer. On a strict domain (the server
  //     actively rejects unknown local parts), ask it about the ACTUAL address:
  //       250 → mailbox exists  (VALID, confidence high — this is the90%+ path)
  //       5xx → mailbox missing (INVALID — definitive)
  //       4xx/timeout → no verdict change (fail-soft, never INVALID)
  //     Skipped when: probing is off, no MX, catch-all already decided, or the
  //     domain probe itself just failed (same connection would fail too).
  const skipAddressProbe = opts.probe === false || opts.addressProbe !== undefined && !opts.addressProbe
    || !hasMx || catchAll === true || (probeRan && catchAll === undefined);
  if (!skipAddressProbe) {
    base.probeAddressRan = true;
    const addrMulti = await probeAddressMulti(domain, mxHosts, normalized,
      { retries: opts.retries, backoffMs: opts.backoffMs });
    const addressResult = addrMulti.result;
    base.probeAddressMx = addrMulti.mx;
    base.probeAddressTried = addrMulti.tried;
    if (addressResult === 'exists') {
      base.checks.mailboxProven = true;
      return finish(base, 'VALID', 'smtp_rcpt_verified', 'high', { checks: { mailboxProven: true } });
    }
    if (addressResult === 'rejects') {
      base.checks.mailboxProven = false;
      return finish(base, 'INVALID', 'mailbox_not_found', 'high', { checks: { mailboxProven: false } });
    }
    // sender_policy = the server blocked OUR probe identity at MAIL FROM —
    // that says nothing about the recipient. Keep the domain verdict + note.
    if (addressResult === 'sender_policy') base.probeNote = 'sender_policy_blocked';
    // tempfail / inconclusive → keep the domain-level verdict below.
  }

  //6) Domain-level VALID — mailbox honestly unproven without SMTP RCPT.
  //    "high" is reserved for real mailbox proof (smtp_rcpt_verified above).
  //    HIGH trap risk on an unproven address → RISKY (review), never INVALID.
  const confidence = hasMx ? 'medium' : 'low';
  if (trap.level === 'high') {
    return finish(base, 'RISKY', 'trap_risk_high', 'medium');
  }
  return finish(base, 'VALID', hasMx ? 'domain_mx_ok' : 'a_record_fallback', confidence);
};
