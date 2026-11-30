/** Accept the provider's full Authorization value or a bare token. Never log it. */
export const normalizeMailveriKey = value => {
  const key = String(value || '').trim().replace(/^(?:Bearer\s+)+/i, '').trim();
  // Shipped templates are intentionally inactive until a real token is supplied.
  if (!key || /^Bearer$/i.test(key) || /^YOUR_API_KEY$/i.test(key) || /\s/.test(key)) return '';
  return key;
};
