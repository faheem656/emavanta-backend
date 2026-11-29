/**
 * Campaign test-send contract — the "undefined API" guard rails:
 *  - a valid campaign answers 200 with to/subject/messageId/account,
 *  - an undefined campaign id is a clean 404 (never a500),
 *  - a campaign without a sender pool is a clear 400,
 *  - a campaign without a template is a clear 400.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.DEMO_MODE = 'true';
delete process.env.MONGODB_URI; // in-memory store

const Fastify = (await import('fastify')).default;
const { installJsonParser } = await import('../apps/api/src/plugins/json-body.js');
const { errorPlugin } = await import('../apps/api/src/plugins/errors.js');
const { contextPlugin } = await import('../apps/api/src/plugins/context.js');
const { collection, scoped } = await import('../packages/database/store.js');
const { closeQueues } = await import('../packages/queue/index.js');

after(async () => { await closeQueues(); });

const ORG = 'demo-org';
const ctx = { organizationId: ORG };

const app = Fastify({ logger: false });
installJsonParser(app);
await app.register(errorPlugin);
await app.register(contextPlugin);
await app.register((await import('../apps/api/src/routes/campaigns.js')).default, { prefix: '/api/v1' });

await collection('organizations').create({ _id: ORG, name: 'Demo', plan: 'growth', cycle: '2026-11', addons: {} });
await scoped('sending_accounts', ctx).create({
  _id: 'acc-ts', fromEmail: 'info@mse.email', fromName: 'Info', status: 'active',
  authMethod: 'mock', stream: 'outreach', warmup: false, createdAt: new Date().toISOString()
});
await scoped('templates', ctx).create({
  _id: 'tpl-ts', name: 'T', subject: 'Hi {{firstName}}', mode: 'code',
  html: '<p>Hi {{firstName}}</p>', version: 1
});
await scoped('campaigns', ctx).create({
  _id: 'camp-ts', status: 'draft', sendMode: 'human', stream: 'outreach',
  templateId: 'tpl-ts', accountPool: ['acc-ts'], rotation: 'round_robin',
  listIds: ['list-ts'], name: 'Test-send camp', createdAt: new Date().toISOString()
});
await scoped('campaigns', ctx).create({
  _id: 'camp-ts-nopool', status: 'draft', sendMode: 'human', stream: 'outreach',
  templateId: 'tpl-ts', accountPool: [], rotation: 'round_robin',
  listIds: ['list-ts'], name: 'No pool', createdAt: new Date().toISOString()
});
await scoped('campaigns', ctx).create({
  _id: 'camp-ts-notpl', status: 'draft', sendMode: 'human', stream: 'outreach',
  templateId: 'missing-template', accountPool: ['acc-ts'], rotation: 'round_robin',
  listIds: ['list-ts'], name: 'No template', createdAt: new Date().toISOString()
});

test('test-send: valid campaign → 200 with to/subject/messageId/account', async () => {
  const r = await app.inject({ method: 'POST', url: '/api/v1/campaigns/camp-ts/test-send',
    payload: { email: 'me@mycompany.com' } });
  assert.equal(r.statusCode, 200);
  const body = JSON.parse(r.body);
  assert.equal(body.ok, true);
  assert.equal(body.to, 'me@mycompany.com');
  assert.ok(body.subject, 'subject must be present');
  assert.ok(body.messageId, 'messageId must be present');
  assert.equal(body.account, 'info@mse.email');
});

test('test-send: undefined campaign id → clean 404, never a500', async () => {
  const r = await app.inject({ method: 'POST', url: '/api/v1/campaigns/undefined/test-send',
    payload: { email: 'me@mycompany.com' } });
  assert.equal(r.statusCode, 404);
  const body = JSON.parse(r.body);
  assert.equal(body.error.code, 'NOT_FOUND');
});

test('test-send: no sender pool → clear 400 with an actionable message', async () => {
  const r = await app.inject({ method: 'POST', url: '/api/v1/campaigns/camp-ts-nopool/test-send',
    payload: { email: 'me@mycompany.com' } });
  assert.equal(r.statusCode, 400);
  assert.match(JSON.parse(r.body).error.message, /mailbox/i);
});

test('test-send: missing template → clear 400', async () => {
  const r = await app.inject({ method: 'POST', url: '/api/v1/campaigns/camp-ts-notpl/test-send',
    payload: { email: 'me@mycompany.com' } });
  assert.equal(r.statusCode, 400);
  assert.match(JSON.parse(r.body).error.message, /template/i);
});

test('test-send: invalid recipient email → clear 400', async () => {
  const r = await app.inject({ method: 'POST', url: '/api/v1/campaigns/camp-ts/test-send',
    payload: { email: 'not-an-email' } });
  assert.equal(r.statusCode, 400);
  assert.match(JSON.parse(r.body).error.message, /test recipient/i);
});
