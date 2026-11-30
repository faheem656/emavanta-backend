import test, { after } from 'node:test';
import assert from 'node:assert/strict';
process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URI;
delete process.env.MAILVERI_API_KEY;
delete process.env.MAILVERI_MODE;
const { normalizeMailveriKey } = await import('../packages/email-verification/mailveri-key.js');
const { verifyMailVeri, __setMailveriFetch } = await import('../packages/email-verification/mailveri.js');
const { getEngineConfig, saveEngineConfig } = await import('../apps/api/src/services/verificationEngine.js');
const { parseEnv } = await import('../packages/shared/env.js');
after(() => { __setMailveriFetch(null); delete process.env.MAILVERI_API_KEY; delete process.env.MAILVERI_MODE; });

test('MailVeri: full Bearer value or raw token generates exactly the documented request', async () => {
  for (const apiKey of ['real_test_token_123', 'Bearer real_test_token_123', ' bearer real_test_token_123 ', 'Bearer Bearer real_test_token_123']) {
    let calls = 0;
    __setMailveriFetch(async (url, opts) => {
      calls++;
      assert.equal(url, 'https://api.mailveri.com/v1/verify-mail/');
      assert.equal(opts.method, 'POST');
      assert.equal(opts.headers.Authorization, 'Bearer real_test_token_123');
      assert.equal(opts.headers['Content-Type'], 'application/x-www-form-urlencoded');
      assert.deepEqual([...new URLSearchParams(opts.body)], [['mail', 'example@gmail.com']]);
      return { ok: true, status: 200, json: async () => ({ error: 0, status: 'VALID', mail: 'example@gmail.com', email: 'example@gmail.com', balance: 999, credits_used: 1, quality_score: 92, is_forwarding: false }) };
    });
    const r = await verifyMailVeri('example@gmail.com', { apiKey });
    assert.equal(calls, 1); assert.equal(r.decided, true); assert.equal(r.qualityScore, 92);
    assert.equal(r.balance, 999); assert.equal(r.creditsUsed, 1); assert.equal(r.isForwarding, false);
  }
});

test('MailVeri: shipped placeholder and invalid headers never make external calls', async () => {
  __setMailveriFetch(async () => { assert.fail('placeholder must not be sent'); });
  for (const apiKey of ['', 'Bearer YOUR_API_KEY', 'YOUR_API_KEY', 'Bearer', 'abc\r\nInjected: x']) {
    assert.equal(normalizeMailveriKey(apiKey), '');
    assert.equal((await verifyMailVeri('x@y.test', { apiKey })).error, 'not_configured');
  }
});

test('MailVeri: quoted .env Bearer value activates engine despite old DB local mode', async () => {
  await saveEngineConfig({ mode: 'local', clearKey: true });
  const parsed = parseEnv('MAILVERI_API_KEY="Bearer real_env_token_123"\nMAILVERI_MODE=mailveri\n');
  Object.assign(process.env, parsed);
  let cfg = await getEngineConfig({ fresh: true, includeKey: true });
  assert.equal(cfg.active, true); assert.equal(cfg.keySource, 'env');
  assert.equal(cfg.apiKey, 'real_env_token_123');
  await saveEngineConfig({ apiKey: 'Bearer old_database_token_123' });
  cfg = await getEngineConfig({ fresh: true, includeKey: true });
  assert.equal(cfg.apiKey, 'real_env_token_123'); assert.equal(cfg.keySource, 'env');
  const safe = await getEngineConfig(); assert.ok(!('apiKey' in safe));
  process.env.MAILVERI_MODE = 'local';
  assert.equal((await getEngineConfig()).active, false);
  delete process.env.MAILVERI_API_KEY; delete process.env.MAILVERI_MODE;
  cfg = await getEngineConfig({ fresh: true, includeKey: true });
  assert.equal(cfg.keySource, 'db'); assert.equal(cfg.apiKey, 'old_database_token_123');
  await saveEngineConfig({ mode: 'local', clearKey: true });
});
