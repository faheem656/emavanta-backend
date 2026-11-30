/**
 * Platform verification-engine settings (MailVeri key, mode, balance, spend).
 * One platform-wide document in `platform_settings` — the key is encrypted at
 * rest (encryptSecret) and never leaves the admin API in full (masked only).
 * A short module cache keeps the hot verification path off the database.
 *
 * effective mode: explicit MAILVERI_MODE wins, then doc.mode; with no doc, an env key
 * (MAILVERI_API_KEY) implies 'mailveri' (ops intent), otherwise 'local'.
 */
import { collection } from '../../../../packages/database/store.js';
import { encryptSecret, decryptSecret } from '../../../../packages/security/encryption.js';

import { normalizeMailveriKey } from '../../../../packages/email-verification/mailveri-key.js';

const DOC_ID = 'verification_engine';
const CACHE_MS = 30000;
const LOW_BALANCE = 500;

let cache = { at: 0, doc: undefined };

export const maskKey = key => {
  const s = String(key || '');
  if (s.length <= 8) return '••••';
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
};

const envKey = () => normalizeMailveriKey(process.env.MAILVERI_API_KEY);

const build = (doc, includeKey = false) => {
  let dbKey = '';
  try {
    dbKey = doc?.apiKey ? normalizeMailveriKey(decryptSecret(doc.apiKey)) : '';
  } catch { dbKey = ''; } // corrupt row → fall back to env/none
  // Explicit environment mode is an operator override, useful on existing
  // installs with an older saved local mode or stale DB credential.
  const envMode = String(process.env.MAILVERI_MODE || '').trim().toLowerCase();
  const envOverride = ['local', 'mailveri'].includes(envMode);
  const useEnvKey = envOverride && envMode === 'mailveri' && !!envKey();
  const key = useEnvKey ? envKey() : dbKey || envKey();
  const mode = envOverride ? envMode : doc?.mode === 'mailveri' || doc?.mode === 'local'
    ? doc.mode
    : (envKey() ? 'mailveri' : 'local');
  const balance = doc?.balance != null && Number.isFinite(Number(doc.balance)) ? Number(doc.balance) : null;
  return {
    mode,
    configured: !!key,
    active: mode === 'mailveri' && !!key,
    keySource: useEnvKey ? 'env' : dbKey ? 'db' : envKey() ? 'env' : 'none',
    keyMasked: key ? maskKey(key) : null,
    // The raw key is returned ONLY to internal callers that explicitly ask
    // (worker / deep-check / admin test) — never in a response payload.
    ...(includeKey ? { apiKey: key || null } : {}),
    balance,
    spentCredits: Number(doc?.spentCredits || 0),
    calls: Number(doc?.calls || 0),
    lowBalance: balance !== null && balance > 0 && balance < LOW_BALANCE,
    lowBalanceSince: doc?.lowBalanceSince || null,
    lastUsedAt: doc?.lastUsedAt || null,
    updatedAt: doc?.updatedAt || null
  };
};

export const getEngineConfig = async ({ fresh = false, includeKey = false } = {}) => {
  if (!fresh && cache.doc !== undefined && Date.now() - cache.at < CACHE_MS) return build(cache.doc, includeKey);
  let doc = null;
  try { doc = await collection('platform_settings').findOne({ _id: DOC_ID }); }
  catch { doc = null; }
  cache = { at: Date.now(), doc };
  return build(doc, includeKey);
};

/** Save settings. `apiKey` is stored encrypted; `clearKey` removes it. */
export const saveEngineConfig = async ({ mode, apiKey, clearKey = false } = {}) => {
  if (mode !== undefined && mode !== 'local' && mode !== 'mailveri') {
    throw new Error('Mode must be "local" or "mailveri".');
  }
  const $set = { updatedAt: new Date().toISOString() };
  const $unset = {};
  if (mode) $set.mode = mode;
  if (typeof apiKey === 'string' && apiKey.trim()) {
    const key = normalizeMailveriKey(apiKey);
    if (key.length < 8) throw new Error('API key looks too short — paste the full key from app.mailveri.com.');
    $set.apiKey = encryptSecret(key);
    if (!mode) $set.mode = 'mailveri'; // saving a key turns the engine on
  }
  if (clearKey) $unset.apiKey = '';
  const update = { $set };
  if (Object.keys($unset).length) update.$unset = $unset;
  const existing = await collection('platform_settings').findOne({ _id: DOC_ID });
  if (existing) await collection('platform_settings').updateOne({ _id: DOC_ID }, update);
  else await collection('platform_settings').insertIfAbsent({ _id: DOC_ID, ...update.$set });
  cache = { at: 0, doc: undefined }; // invalidate immediately
  return getEngineConfig({ fresh: true });
};

/**
 * Record one engine call: known spend + the provider's balance snapshot.
 * Safe to fire per verdict — $inc is atomic and balance is last-write-wins.
 */
export const recordEngineUse = async ({ credits = 0, balance = null } = {}) => {
  const now = new Date().toISOString();
  const $set = { lastUsedAt: now };
  const $inc = { calls: 1 };
  if (Number(credits) > 0) $inc.spentCredits = Number(credits);
  if (balance !== null && balance !== undefined && Number.isFinite(Number(balance)) && Number(balance) >= 0) $set.balance = Number(balance);
  const update = { $set, $inc };
  const existing = await collection('platform_settings').findOne({ _id: DOC_ID });
  if (existing) {
    // Low-balance sticky note: once we cross below the threshold, remember when.
    if ($set.balance !== undefined && $set.balance > 0 && $set.balance < 500 && !existing.lowBalanceSince) {
      $set.lowBalanceSince = now;
    }
    if ($set.balance !== undefined && $set.balance >= 500) delete $set.lowBalanceSince;
    await collection('platform_settings').updateOne({ _id: DOC_ID }, update);
  } else {
    await collection('platform_settings').insertIfAbsent({ _id: DOC_ID, ...$set, ...Object.fromEntries(Object.entries($inc).map(([k, v]) => [k, v])) });
  }
  cache = { at: 0, doc: undefined };
};
