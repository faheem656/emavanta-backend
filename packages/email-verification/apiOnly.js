import { normalizeEmail } from './syntax.js';
import { verifyMailVeri } from './mailveri.js';
import { VERIFICATION_VERSION } from './classifier.js';

/** Production verifier: exactly one upstream request, no local DNS/SMTP/dictionaries. */
export const verifyEmailViaApi = async (email, { apiKey, timeoutMs } = {}) => {
  const started = Date.now();
  const normalized = normalizeEmail(email);
  const mv = await verifyMailVeri(normalized, { apiKey, timeoutMs, passThrough: true });
  const status = mv.mvStatus || 'ERROR';
  const reason = mv.mvStatus ? 'api_result'
    : mv.error === 'not_configured' ? 'verification_unavailable' : 'verification_service_error';
  const confidence = null; // the API does not supply this; never invent a score
  return { email: normalized, status, reason, confidence, confidenceScore: null,
    engine: 'mailveri', verificationVersion: VERIFICATION_VERSION,
    checks: { externalVerification: true },
    riskFlags: [],
    mailveri: { status: mv.mvStatus || 'UNKNOWN', qualityScore: mv.qualityScore ?? null,
      balance: mv.balance ?? null, creditsUsed: mv.creditsUsed ?? 0 },
    durationMs: Date.now() - started };
};

/** Public contact verdicts intentionally omit infrastructure/provider metadata. */
export const publicVerification = v => v ? ({
  status: v.status, reason: v.reason === 'mailveri_verified' ? 'verified' : v.reason,
  confidence: v.confidence ?? null, verifiedAt: v.verifiedAt ?? null,
  queuedAt: v.queuedAt ?? null, version: v.version ?? v.verificationVersion,
  riskFlags: (v.riskFlags || []).filter(flag => !/mailveri/i.test(flag))
}) : v;
export const publicContact = c => c && ({ ...c, ...(c.verification ? { verification: publicVerification(c.verification) } : {}) });
