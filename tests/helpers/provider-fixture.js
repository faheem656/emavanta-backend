import { __setMailveriFetch } from '../../packages/email-verification/index.js';
export const installProviderFixture = () => {
  process.env.MAILVERI_API_KEY = 'fixture-api-key-not-real';
  process.env.MAILVERI_MODE = 'mailveri';
  __setMailveriFetch(async (url, opts) => {
    const email = new URLSearchParams(opts.body).get('mail');
    if (/servfail|error-api/.test(email)) return { ok: false, status: 503 };
    const status = !email.includes('@') || /^nope/.test(email) ? 'INVALID'
      : email.endsWith('@mailinator.com') ? 'DISPOSABLE' : 'VALID';
    return { ok: true, status: 200, json: async () => ({ error: 0, status, mail: email,
      balance: 900, credits_used: 1, quality_score: 88 }) };
  });
};
