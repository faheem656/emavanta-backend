/**
 * CONFIDENCE ENGINE — one 0–100 number per verdict, with human reasons.
 *
 * The categorical confidence ('high'/'medium'/'low') stays as the stable
 * contract; this score is the advanced layer on top:
 *   - INVALID verdicts score CERTAINTY (93–99 = we are sure it will bounce).
 *   - VALID/RISKY score DELIVERABILITY confidence (how safe is a send).
 *   - Every modifier is a free signal: trap risk, SPF/DMARC hygiene,
 *     trusted-MX provider, SMTP mailbox proof.
 *
 * Bands: ≥85 high · ≥60 medium · ≥35 low · below = very_low.
 * Pure & deterministic — no I/O (tested directly).
 */

/** Known-good MX infrastructure (mailbox truth is far more reliable here). */
const TRUSTED_MX = [
  ['google.com', 'google'], ['googlemail.com', 'google'], ['gmail.com', 'google'],
  ['outlook.com', 'microsoft'], ['microsoft.com', 'microsoft'], ['protection.outlook.com', 'microsoft'],
  ['yahoodns.net', 'yahoo'], ['yahoo.com', 'yahoo'], ['ymail.com', 'yahoo'],
  ['protonmail.ch', 'proton'], ['proton.me', 'proton'],
  ['pphosted.com', 'proofpoint'], ['mimecast.com', 'mimecast'],
  ['zoho.com', 'zoho'], ['zoho.eu', 'zoho'], ['zoho.in', 'zoho'],
  ['gmx.com', 'gmx'], ['gmx.net', 'gmx'], ['mail.com', 'gmx'],
  ['icloud.com', 'apple'], ['me.com', 'apple'], ['fastmail.com', 'fastmail'],
  ['mx.cloudflare.net', 'cloudflare'], ['hostinger.com', 'hostinger'],
  ['godaddy.com', 'godaddy'], ['secureserver.net', 'godaddy'],
  ['emailsrvr.com', 'rackspace'], ['amazonses.com', 'aws'], ['ses.amazonaws.com', 'aws']
];

/** Which known provider owns this MX host (or null). Suffix match, longest first. */
export const mxProvider = mxHost => {
  const h = String(mxHost || '').toLowerCase().replace(/\.$/, '');
  if (!h) return null;
  let best = null;
  for (const [suffix, name] of TRUSTED_MX) {
    if (h === suffix || h.endsWith(`.${suffix}`)) {
      if (!best || suffix.length > best.len) best = { name, len: suffix.length };
    }
  }
  return best?.name || null;
};

/** Base score per reason — certainty for negatives, safety for positives. */
const REASON_BASE = {
  // Certainty it will bounce / must never be sent:
  empty: 99, syntax_invalid: 99, suppressed_history: 99,
  mailbox_not_found: 97, disposable: 96, domain_typo: 96, domain_not_found: 96,
  no_mx: 94, private_ip_domain: 93,
  // Deliverability safety for sendable addresses:
  smtp_rcpt_verified: 96, domain_mx_ok: 62, a_record_fallback: 40,
  catch_all: 45, role_account: 50, trap_risk_high: 35
};

const STATUS_BASE = { VALID: 60, RISKY: 45, CATCH_ALL: 45, INVALID: 90, UNKNOWN: 20, ERROR: 10, PENDING: 5 };

const clamp = n => Math.max(0, Math.min(100, Math.round(n)));

/**
 * @param {{status:string, reason:string, checks?:object, riskFlags?:string[],
 *          domainAuth?:{spf:object|null, dmarc:object|null}, mxHost?:string}} v
 * @returns {{score:number, band:string, reasons:string[]}}
 */
export const scoreConfidence = v => {
  const status = String(v?.status || 'UNKNOWN');
  const reason = String(v?.reason || '');
  const checks = v?.checks || {};
  const flags = v?.riskFlags || [];
  const reasons = [];
  let score = REASON_BASE[reason] ?? STATUS_BASE[status] ?? 30;
  reasons.push(`base ${reason || status}`);

  const proven = checks.mailboxProven === true;
  const unproven = ['VALID', 'RISKY', 'CATCH_ALL'].includes(status) && !proven;

  if (unproven) {
    // Trap risk directly erodes send safety.
    const trap = checks.trapRisk?.level;
    if (trap === 'high' && reason !== 'trap_risk_high') { score -= 12; reasons.push('trap risk high −12'); }
    else if (trap === 'medium') { score -= 6; reasons.push('trap risk medium −6'); }

    // SPF / DMARC hygiene (only when we KNOW — null = unknown, no modifier).
    const auth = v?.domainAuth;
    if (auth?.spf) {
      if (auth.spf.present === true) { score += 3; reasons.push('SPF present +3'); }
      else if (auth.spf.present === false) { score -= 3; reasons.push('no SPF −3'); }
      // spf.all = single qualifier char ('+' = accept-all → dangerous).
      if (auth.spf.present === true && auth.spf.all === '+') { score -= 8; reasons.push('SPF +all −8'); }
    }
    if (auth?.dmarc) {
      if (auth.dmarc.present === true) { score += 3; reasons.push('DMARC present +3'); }
      else if (auth.dmarc.present === false) { score -= 3; reasons.push('no DMARC −3'); }
    }

    // Trusted MX provider = the answer came from real mail infrastructure.
    const provider = mxProvider(v?.mxHost);
    if (provider) { score += 4; reasons.push(`trusted MX (${provider}) +4`); }

    if (flags.includes('a_record_fallback')) { score -= 5; reasons.push('A-record fallback −5'); }
  }

  if (proven) { score = Math.max(score, 90); reasons.push('SMTP mailbox proof (floor 90)'); }

  const finalScore = clamp(score);
  const band = finalScore >= 85 ? 'high' : finalScore >= 60 ? 'medium'
    : finalScore >= 35 ? 'low' : 'very_low';
  return { score: finalScore, band, reasons: reasons.slice(0, 4) };
};
