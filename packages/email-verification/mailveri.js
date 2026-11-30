import { normalizeMailveriKey } from './mailveri-key.js';
/**
 * MailVeri real-time verification client — the PAID deep-proof engine.
 * Pure HTTP only: config, billing counters and storage live in the app layer
 * (`services/verificationEngine.js`). Design rules from the integration plan:
 *  - a tiny global semaphore keeps us inside the standard ~5-concurrent limit,
 *  - UNKNOWN, timeouts, HTTP errors and unknown statuses all return
 *    `fallback: true` so the caller falls through to the FREE local SMTP
 *    probes — the engine is never a dead end,
 *  - definitive answers (VALID/INVALID/DISPOSABLE/ROLE/CATCH_ALL/FULL_INBOX)
 *    short-circuit the local probes.
 */
const ENDPOINT = 'https://api.mailveri.com/v1/verify-mail/';
/** Standard MailVeri accounts allow up to 5 concurrent checks — stay under. */
export const MAILVERI_MAX_CONCURRENCY = Math.max(1, Math.min(5, Number(process.env.MAILVERI_CONCURRENCY) || 4));
/** Statuses that end the pipeline. Anything else (incl. UNKNOWN) falls back. */
const DECIDED = new Set(['VALID', 'INVALID', 'DISPOSABLE', 'ROLE_ACCOUNT', 'CATCH_ALL', 'FULL_INBOX']);

let fetchImpl = typeof fetch === 'function' ? fetch.bind(globalThis) : null;
/** Tests inject a stub; production keeps the global fetch. */
export const __setMailveriFetch = fn => { fetchImpl = fn; };

// ── Global in-flight semaphore ──────────────────────────────────────────────
let inFlight = 0;
const waiters = [];
const acquire = () => {
  if (inFlight < MAILVERI_MAX_CONCURRENCY) { inFlight += 1; return Promise.resolve(); }
  return new Promise(res => waiters.push(() => { inFlight += 1; res(); }));
};
const release = () => {
  inFlight -= 1;
  const next = waiters.shift();
  if (next) next();
};
/** Test helper: how many calls are allowed at once. */
export const __mailveriInFlight = () => inFlight;

const num = v => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * Verify one address through MailVeri.
 * @returns {Promise<object>} decided+mvStatus on a definitive answer, or
 * `fallback: true` (with `error`) so the free local pipeline continues.
 */
export const verifyMailVeri = async (email, { apiKey, timeoutMs = 8000, passThrough = false } = {}) => {
  apiKey = normalizeMailveriKey(apiKey);
  if (!apiKey || !fetchImpl) {
    return { engine: 'mailveri', decided: false, fallback: true, error: 'not_configured' };
  }
  await acquire();
  const started = Date.now();
  let timer;
  try {
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
    // Exactly matches requests.post(..., data={"mail": email}).
    const body = new URLSearchParams({ mail: String(email) });
    const res = await fetchImpl(ENDPOINT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: String(body),
      signal: ctl?.signal
    });
    if (!res || !res.ok) {
      return { engine: 'mailveri', decided: false, fallback: true,
        error: `http_${res?.status || 'network'}`, durationMs: Date.now() - started };
    }
    const data = await Promise.resolve(res.json()).catch(() => null);
    if (!data || Number(data.error) !== 0 || !data.status) {
      return { engine: 'mailveri', decided: false, fallback: true,
        error: data?.message ? 'api_error' : 'bad_response',
        message: data?.message ? String(data.message).slice(0, 120) : undefined,
        durationMs: Date.now() - started };
    }
    const status = String(data.status).toUpperCase();
    const balance = num(data.balance);
    if (passThrough) {
      // Production API-only caller stores the upstream status as-is (no local
      // disposable/role/full-inbox reclassification). Legacy classifier callers
      // retain their old adapter contract, but are not production verifiers.
      if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(status)) return {
        engine: 'mailveri', decided: false, error: 'bad_response', durationMs: Date.now() - started };
      return { engine: 'mailveri', decided: !['UNKNOWN', 'ERROR'].includes(status),
        mvStatus: status, qualityScore: num(data.quality_score), balance,
        creditsUsed: num(data.credits_used) ?? 0, durationMs: Date.now() - started };
    }
    if (status === 'UNKNOWN') {
      // 0 credits their side — fall through to the local probes for free.
      return { engine: 'mailveri', decided: false, fallback: true, error: 'mailveri_unknown',
        balance, durationMs: Date.now() - started };
    }
    if (!DECIDED.has(status)) {
      return { engine: 'mailveri', decided: false, fallback: true,
        error: `status_${status.toLowerCase()}`, balance, durationMs: Date.now() - started };
    }
    return {
      engine: 'mailveri', decided: true, mvStatus: status,
      qualityScore: num(data.quality_score),
      isForwarding: data.is_forwarding === true,
      balance,
      creditsUsed: num(data.credits_used) ?? 1,
      durationMs: Date.now() - started,
      message: data.message ? String(data.message).slice(0, 160) : undefined
    };
  } catch (e) {
    return { engine: 'mailveri', decided: false, fallback: true,
      error: String(e?.name === 'AbortError' ? 'timeout' : (e?.message || 'network')).slice(0, 60),
      durationMs: Date.now() - started };
  } finally {
    if (timer) clearTimeout(timer);
    release();
  }
};
