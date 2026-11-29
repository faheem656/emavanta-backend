import net from 'node:net';
import tls from 'node:tls';

/**
 * SMTP probes — the layer that turns "the domain exists" into high-confidence
 * mailbox truth (this is what paid verifiers charge for):
 *
 *   1. CATCH-ALL probe (per-domain, cached): RCPT TO:<random>@domain
 *        250 = the domain accepts ANY local part → CATCH_ALL (never proof)
 *        5xx = it actively rejects unknown mailboxes → strict domain
 *   2. ADDRESS probe (per-address): RCPT TO:<actual address>
 *        250 = the mailbox exists            → VALID, confidence high
 *        5xx = the mailbox does not exist    → INVALID (mailbox_not_found)
 *        4xx / timeout / greylist           → inconclusive (fail-soft, never
 *                                             INVALID, never a charge refund)
 *
 * RESPONSE INTELLIGENCE (advanced layer):
 *   - Every reply code is classified (250/421/450/550/551/553/…) with the
 *     STAGE it happened at — a rejection at MAIL FROM is a SENDER-POLICY
 *     answer about OUR probe identity, never a verdict about the recipient.
 *   - Temporary 4xx answers get a controlled retry with exponential backoff
 *     (greylist/tarpit often clears on the next attempt).
 *   - MULTI-MX FAILOVER: probes walk the domain's MX set in DNS-priority
 *     order; a definitive answer from any MX wins over soft failures.
 *
 * Fail-soft by design: port 25 is blocked on many hosts — when a probe cannot
 * run, the classifier keeps its domain-level verdict (no UNKNOWN spam).
 * NEVER used to enumerate real addresses: the catch-all probe uses random
 * garbage local parts; the address probe only asks about the address the user
 * already gave us.
 */
export const PROBE_TIMEOUT_MS = 5000;
export const DEFAULT_RETRIES = 1;      // controlled retry on temporary 4xx
export const DEFAULT_BACKOFF_MS = 900; // exponential: 900ms, 1800ms, …

let transport = null; // tests inject a fake conversation
export const __setSmtpTransport = fn => { transport = fn; };

const randomLocal = () => `probe-${Math.random().toString(36).slice(2, 10)}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * Classify a reply code for its stage — the "advanced SMTP intelligence"
 * mapping. Pure helper (also used by tests and method-detail rows).
 *   stage: 'greeting' | 'ehlo' | 'mail' | 'rcpt'
 * @returns {{kind: 'ok'|'temp'|'reject'|'sender_policy'|'infra', label: string}}
 */
export const classifySmtpCode = (code, stage = 'rcpt') => {
  const c = Number(code) || 0;
  if (stage === 'greeting' || stage === 'ehlo') {
    return { kind: 'infra', label: `${stage} ${c}` };
  }
  if (stage === 'mail') {
    // MAIL FROM rejected = sender policy (our probe identity), NOT about rcpt.
    if (c >= 500) return { kind: 'sender_policy', label: `MAIL FROM rejected (${c})` };
    if (c >= 400) return { kind: 'temp', label: `MAIL FROM temp (${c})` };
    if (c) return { kind: 'ok', label: 'MAIL FROM accepted' };
    return { kind: 'infra', label: 'no reply (timeout/socket)' };
  }
  // RCPT TO stage
  if (c === 250 || c === 251) return { kind: 'ok', label: 'recipient accepted' };
  if (c >= 500) {
    const label = c === 550 ? 'recipient unknown (550)'
      : c === 551 ? 'user not local (551)'
        : c === 553 ? 'mailbox name not allowed (553)'
          : c === 552 ? 'mailbox full (552)'
            : c === 554 ? 'transaction failed (554)'
              : `recipient rejected (${c})`;
    return { kind: 'reject', label };
  }
  if (c >= 400) return { kind: 'temp', label: `temporary (${c}) — greylist/tarpit` };
  return { kind: 'infra', label: `unexpected reply ${c}` };
};

/** Minimal SMTP state machine: greet → EHLO → MAIL → RCPT → QUIT.
 *  Resolves {ok, hard, code, stage, label} once the RCPT reply arrives (or fails). */
const rcptOnce = (mxHost, rcpt) => new Promise(resolve => {
  let settled = false;
  let buffer = '';
  let step = 0;
  const stageName = () => ['greeting', 'ehlo', 'mail', 'rcpt'][step] || 'rcpt';
  const done = result => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    try { socket.destroy(); } catch { /* already closed */ }
    try { socket.write('QUIT\r\n'); } catch { /* best effort */ }
    resolve(result);
  };
  const soft = (extra = {}) => {
    const cls = classifySmtpCode(extra.code ?? 0, extra.stage || stageName());
    done({ ok: false, hard: false, stage: extra.stage || stageName(), ...extra, label: cls.label });
  };
  const socket = net.connect({ host: mxHost, port: 25, servername: mxHost });
  const timer = setTimeout(() => soft({ reason: 'timeout' }), PROBE_TIMEOUT_MS);
  const send = line => socket.write(`${line}\r\n`);

  socket.on('data', chunk => {
    buffer += chunk.toString('utf8');
    if (!/\r\n$/.test(buffer)) return;
    const lines = buffer.split('\r\n').filter(Boolean);
    buffer = '';
    const last = lines[lines.length - 1] || '';
    const code = Number(last.slice(0, 3));
    const cont = last[3] === '-'; // multiline reply, keep reading
    if (cont) return;
    if (step === 0) {
      if (code !== 220) return soft({ stage: 'greeting', code, reason: `greeting ${code}` });
      step = 1; send('EHLO emavanta.invalid');
    } else if (step === 1) {
      if (code !== 250) return soft({ stage: 'ehlo', code, reason: `ehlo ${code}` });
      step = 2; send('MAIL FROM:<probe@emavanta.invalid>');
    } else if (step === 2) {
      if (code !== 250) return soft({ stage: 'mail', code, reason: `mail ${code}` });
      step = 3; send(`RCPT TO:<${rcpt}>`);
    } else if (step === 3) {
      const cls = classifySmtpCode(code, 'rcpt');
      if (cls.kind === 'ok') return done({ ok: true, hard: false, code, stage: 'rcpt', label: cls.label });
      if (cls.kind === 'reject') return done({ ok: false, hard: true, code, stage: 'rcpt', label: cls.label });
      return soft({ stage: 'rcpt', code, reason: `rcpt ${code}` });
    }
  });
  socket.on('error', e => soft({ reason: String(e?.code || e?.message || 'socket') }));
  socket.on('close', () => soft({ reason: 'closed' }));
  void tls; // reserved for implicit-TLS MXs if ever needed
});

const viaTransport = async (domain, mxHost, address, valid) => {
  const r = await transport(domain, mxHost, address);
  return valid.includes(r) ? r : 'inconclusive';
};

/** Temporary 4xx on the wire → worth one controlled retry (greylist clears). */
const isRetryable = mapped => mapped === 'tempfail';

/**
 * Run one probe attempt fn with controlled retry + exponential backoff on
 * temporary 4xx. Real sockets wait (backoff × 2^attempt); injected test
 * transports retry instantly (delay 0) so suites stay fast.
 */
const withRetry = async (attempt, classify, opts = {}) => {
  const retries = Number.isFinite(opts.retries) ? Math.max(0, opts.retries) : DEFAULT_RETRIES;
  const backoff = Number.isFinite(opts.backoffMs) ? opts.backoffMs : DEFAULT_BACKOFF_MS;
  let mapped = classify(await attempt());
  let n = 0;
  while (n < retries && isRetryable(mapped)) {
    await sleep(transport ? 0 : backoff * 2 ** n);
    n += 1;
    mapped = classify(await attempt());
  }
  return mapped;
};

/** Per-domain catch-all probe — ONE conversation per domain (cached). */
export const probeCatchAll = async (domain, mxHost, opts = {}) => {
  const d = String(domain || '').toLowerCase();
  const mx = String(mxHost || '').toLowerCase();
  if (!d || !mx) return 'inconclusive';
  try {
    const attempt = async () => {
      if (transport) return viaTransport(d, mx, undefined, ['catch_all', 'rejects_unknown', 'tempfail', 'inconclusive', 'sender_policy']);
      return rcptOnce(mx, randomLocal().replace('@emavanta.invalid', `@${d}`));
    };
    const classify = r => {
      if (typeof r === 'string') return r === 'tempfail' ? 'tempfail' : r; // injected transport
      if (r.ok) return 'catch_all';
      if (r.hard) return 'rejects_unknown';
      if (r.stage === 'mail') return 'sender_policy'; // our identity blocked — unknown about domain
      return 'tempfail';
    };
    const mapped = await withRetry(attempt, classify, opts);
    // sender_policy on the catch-all probe = inconclusive (never a domain fact).
    return mapped === 'sender_policy' ? 'inconclusive' : mapped;
  } catch {
    return 'inconclusive';
  }
};

/**
 * Per-address SMTP probe — asks the mail server about the ACTUAL address.
 * This is the accuracy layer: strict domains give a definitive mailbox verdict.
 * Returns 'sender_policy' when the server blocked OUR MAIL FROM (not a
 * recipient verdict — the classifier keeps the domain-level verdict).
 * @returns {Promise<'exists'|'rejects'|'tempfail'|'sender_policy'|'inconclusive'>}
 */
export const probeAddress = async (domain, mxHost, address, opts = {}) => {
  const d = String(domain || '').toLowerCase();
  const mx = String(mxHost || '').toLowerCase();
  const a = String(address || '').trim().toLowerCase();
  if (!d || !mx || !a || !a.includes('@')) return 'inconclusive';
  try {
    const attempt = async () => {
      if (transport) return viaTransport(d, mx, a, ['exists', 'rejects', 'tempfail', 'inconclusive', 'sender_policy']);
      return rcptOnce(mx, a);
    };
    const classify = r => {
      if (typeof r === 'string') return r;
      if (r.ok) return 'exists';
      if (r.hard) return 'rejects';
      if (r.stage === 'mail') return 'sender_policy';
      return 'tempfail';
    };
    return await withRetry(attempt, classify, opts);
  } catch {
    return 'inconclusive';
  }
};

/* ── MULTI-MX FAILOVER ───────────────────────────────────────────────────
 * Walk the domain's MX set in DNS-priority order. A DEFINITIVE answer from
 * any MX wins; soft answers (tempfail/inconclusive/sender_policy) fall
 * through to the next MX. One conversation per MX, stop at first truth. */

/**
 * @param {string} domain
 * @param {string[]} mxHosts — already DNS-priority sorted by the caller
 * @returns {Promise<{result: string, mx: string|null, tried: number}>}
 */
export const probeCatchAllMulti = async (domain, mxHosts, opts = {}) => {
  const hosts = [...new Set((mxHosts || []).map(h => String(h || '').toLowerCase()).filter(Boolean))];
  if (!hosts.length) return { result: 'inconclusive', mx: null, tried: 0 };
  let last = 'inconclusive';
  let tried = 0;
  for (const mx of hosts) {
    tried += 1;
    const r = await probeCatchAll(domain, mx, opts);
    if (r === 'catch_all' || r === 'rejects_unknown') return { result: r, mx, tried };
    last = r;
  }
  return { result: last, mx: hosts[hosts.length - 1], tried };
};

/**
 * @param {string} domain
 * @param {string[]} mxHosts — DNS-priority order
 * @param {string} address
 * @returns {Promise<{result: string, mx: string|null, tried: number}>}
 */
export const probeAddressMulti = async (domain, mxHosts, address, opts = {}) => {
  const hosts = [...new Set((mxHosts || []).map(h => String(h || '').toLowerCase()).filter(Boolean))];
  if (!hosts.length) return { result: 'inconclusive', mx: null, tried: 0 };
  let last = 'inconclusive';
  let lastMx = hosts[hosts.length - 1];
  let tried = 0;
  for (const mx of hosts) {
    tried += 1;
    const r = await probeAddress(domain, mx, address, opts);
    if (r === 'exists' || r === 'rejects') return { result: r, mx, tried };
    last = r; lastMx = mx;
  }
  return { result: last, mx: lastMx, tried };
};
