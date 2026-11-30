import test, { after } from 'node:test';
import assert from 'node:assert/strict';
process.env.NODE_ENV = 'test'; process.env.DEMO_MODE = 'true'; delete process.env.MONGODB_URI;
const nodemailer = (await import('nodemailer')).default;
const { sendViaSmtp } = await import('../packages/providers/smtp.js');
const { parseDeliveryReports, parseBounceSource, pollTrackingChannels, __setImapFactory } = await import('../apps/api/src/workers/trackingPoller.js');
const { processProviderEvent } = await import('../apps/api/src/workers/webhookProcessor.js');
const { collection, scoped } = await import('../packages/database/store.js');
const { encryptCredentials } = await import('../packages/providers/index.js');
const { getQueue, closeQueues } = await import('../packages/queue/index.js');
const Fastify = (await import('fastify')).default;
const { installJsonParser } = await import('../apps/api/src/plugins/json-body.js');
const { errorPlugin } = await import('../apps/api/src/plugins/errors.js');
const { contextPlugin } = await import('../apps/api/src/plugins/context.js');
const app = Fastify({ logger: false }); installJsonParser(app);
await app.register(errorPlugin); await app.register(contextPlugin);
await app.register((await import('../apps/api/src/routes/campaigns.js')).default, { prefix: '/api/v1' });
await app.register((await import('../apps/api/src/routes/analytics.js')).default, { prefix: '/api/v1' });
const ctx = { organizationId: 'demo-org' };
const email = 'recipient@delivery.test';
const raw = [
  'From: Mail Delivery System <mailer-daemon@delivery.test>', 'To: sender@delivery.test',
  'Subject: Delivery Status Notification (Success)', 'MIME-Version: 1.0',
  'Content-Type: multipart/report; report-type=delivery-status; boundary="receipt"', '',
  '--receipt', 'Content-Type: text/plain', '', 'Delivery to the recipient mailbox completed.', '',
  '--receipt', 'Content-Type: message/delivery-status', '',
  'Reporting-MTA: dns; mx.delivery.test', 'Original-Envelope-Id: delivery-original-id', '',
  `Final-Recipient: rfc822; ${email}`, 'Action: delivered', 'Status: 2.0.0', '',
  '--receipt--', ''
].join('\r\n');
after(async () => { await app.close(); await closeQueues(); __setImapFactory(null); });

test('SMTP requests success/failure/delay DSNs without claiming acceptance is delivery', async t => {
  let calls = 0;
  const mock = t.mock.method(nodemailer, 'createTransport', () => ({ sendMail: async mail => {
    calls++; assert.deepEqual(mail.dsn, { id: 'delivery-original-id', return: 'headers', notify: ['success', 'failure', 'delay'] });
    assert.equal(mail.headers['X-Campaign-Message'], 'delivery-original-id');
    return { accepted: [email], messageId: '<smtp-result@delivery.test>' };
  } }));
  try {
    const r = await sendViaSmtp({ credentials: { host: 'smtp.delivery.test', user: 'u', pass: 'p' } },
      { id: 'delivery-original-id', from: 'sender@delivery.test', to: email, subject: 'Hello', html: '<p>Hello</p>' });
    assert.equal(calls, 1); assert.equal(r.accepted, true); assert.equal(r.delivered, undefined);
    assert.equal(await scoped('delivery_events', ctx).countDocuments({ type: 'delivered' }), 0);
  } finally { mock.mock.restore(); }
});

test('success DSNs require delivered + 2.x; relays, read receipts and bare SMTP 250 do not count', async () => {
  const reports = (await parseBounceSource(raw)).reports;
  assert.equal(reports.length, 1); assert.equal(reports[0].type, 'delivered'); assert.equal(reports[0].email, email);
  assert.ok((await parseBounceSource(raw)).refs.includes('delivery-original-id'));
  for (const block of [
    `Final-Recipient: rfc822; ${email}\nAction: relayed\nStatus: 2.0.0`,
    `Final-Recipient: rfc822; ${email}\nAction: expanded\nStatus: 2.0.0`,
    `Final-Recipient: rfc822; ${email}\nStatus: 2.0.0`,
    `Final-Recipient: rfc822; ${email}\nDisposition: manual-action/MDN-sent-manually; displayed`,
    '250 OK queued successfully'
  ]) assert.deepEqual(parseDeliveryReports(block), [], block);
});

test('IMAP backfills positive receipts and confirms correct recipient without suppression', async () => {
  await scoped('campaigns', ctx).create({ _id: 'receipt-confirm-campaign', name: 'Receipts', accountPool: ['receipt-account'], stats: { sent: 2, delivered: 999 } });
  await scoped('contacts', ctx).create({ _id: 'receipt-contact', email, status: 'active' });
  await scoped('campaign_recipients', ctx).create({ _id: 'receipt-recipient', campaignId: 'receipt-confirm-campaign', email,
    sendingAccountId: 'receipt-account', contactId: 'receipt-contact', status: 'sent' });
  await scoped('messages', ctx).create({ _id: 'delivery-original-id', id: 'delivery-original-id', to: email, campaignId: 'receipt-confirm-campaign', sendingAccountId: 'receipt-account', providerMessageId: '<smtp-result@delivery.test>' });
  await scoped('sending_accounts', ctx).create({ _id: 'receipt-account', fromEmail: 'sender@delivery.test', tracking: {
    method: 'imap', status: 'verified', config: encryptCredentials({ host: 'imap.delivery.test', user: 'u', pass: 'p' }),
    state: { imap: { INBOX: { uidValidity: '1', lastUid: 100 } } }
  } });
  __setImapFactory(() => ({
    connect: async () => {}, logout: async () => {}, list: async () => [], mailbox: { uidValidity: '1' },
    getMailboxLock: async () => ({ release() {} }),
    search: async query => { assert.equal(query.uid, undefined, 'upgrade must backfill receipts once'); return [7]; },
    fetch: async function* () { yield { uid: 7, envelope: { subject: 'Delivery Status Notification (Success)', from: [{ address: 'mailer-daemon@delivery.test' }] }, source: Buffer.from(raw) }; }
  }));
  const sync = await pollTrackingChannels({ organizationId: ctx.organizationId, force: true });
  assert.equal(sync.errors.length, 0); assert.equal(sync.bounced, 1, 'legacy counter is number of queued reports');
  const job = (await getQueue('webhook').getWaiting()).find(j => j.data.event.type === 'delivered');
  assert.ok(job); assert.equal(job.data.event.campaignId, 'receipt-confirm-campaign');
  await processProviderEvent(job.data);
  assert.equal((await scoped('campaign_recipients', ctx).findOne({ _id: 'receipt-recipient' })).status, 'delivered');
  assert.equal(await scoped('suppressions', ctx).countDocuments({}), 0);
  assert.equal((await scoped('contacts', ctx).findOne({ _id: 'receipt-contact' })).status, 'active');
  assert.equal(await scoped('delivery_events', ctx).countDocuments({ type: 'delivered' }), 1);
  const saved = await scoped('sending_accounts', ctx).findOne({ _id: 'receipt-account' });
  assert.equal(saved.tracking.state.imap.INBOX.receiptVersion, 3);
  // Alternate id for the same successful send must not inflate confirmation.
  await processProviderEvent({ provider: 'smtp', event: { ...job.data.event, id: 'different-success-id' } });
  assert.equal(await scoped('delivery_events', ctx).countDocuments({ type: 'delivered' }), 1);
});

test('campaign delivery uses requested sent-minus-bounced estimate; receipts remain separate', async () => {
  for (let i = 0; i < 2; i++) await scoped('delivery_events', ctx).create({ _id: `real-send-${i}`, type: 'sent', email, campaignId: 'receipt-confirm-campaign', sendingAccountId: 'receipt-account' });
  await scoped('delivery_events', ctx).create({ _id: 'test-only-delivered', type: 'test_delivered', campaignId: 'receipt-confirm-campaign' });
  const r = await app.inject('/api/v1/campaigns/receipt-confirm-campaign/tracking');
  assert.equal(r.statusCode, 200, r.body);
  const b = r.json(); assert.equal(b.summary.delivered, 2); assert.equal(b.summary.sent, 2); assert.equal(b.confirmedDelivered, 1);
  assert.equal(b.percentages.delivery, 100); assert.equal(b.deliveryStatus, 'estimated'); assert.equal(b.deliveryEstimated, true);
  const overview = (await app.inject('/api/v1/analytics/overview')).json(); assert.equal(overview.stats.delivered, 2); assert.equal(overview.stats.confirmedDelivered, 1); assert.equal(overview.deliveryEstimated, true);
});

test('unmatched positive DSNs cannot confirm a send by guessing its address', async () => {
  const account = await scoped('sending_accounts', ctx).findOne({ _id: 'receipt-account' });
  await scoped('sending_accounts', ctx).updateOne({ _id: account._id }, { $set: { 'tracking.state': {} } });
  const noReference = raw.replace('Original-Envelope-Id: delivery-original-id', 'Original-Envelope-Id: unknown-send');
  __setImapFactory(() => ({
    connect: async () => {}, logout: async () => {}, list: async () => [], mailbox: { uidValidity: '2' },
    getMailboxLock: async () => ({ release() {} }), search: async () => [1],
    fetch: async function* () { yield { uid: 1, envelope: { subject: 'Success', from: [{ address: 'mailer-daemon@delivery.test' }] }, source: Buffer.from(noReference) }; }
  }));
  assert.equal((await pollTrackingChannels({ organizationId: ctx.organizationId, force: true })).bounced, 0);
});

test('late success after a hard bounce never revives recipient or increments delivered', async () => {
  await scoped('campaign_recipients', ctx).updateOne({ _id: 'receipt-recipient' }, { $set: { status: 'bounced' } });
  const before = await scoped('delivery_events', ctx).countDocuments({ type: 'delivered' });
  await processProviderEvent({ provider: 'imap', event: { id: 'late-success', type: 'delivered', organizationId: ctx.organizationId, campaignId: 'receipt-confirm-campaign', email } });
  assert.equal((await scoped('campaign_recipients', ctx).findOne({ _id: 'receipt-recipient' })).status, 'bounced');
  assert.equal(await scoped('delivery_events', ctx).countDocuments({ type: 'delivered' }), before);
});

test('provider test-send receipts stay separate from production delivered metrics', async () => {
  await scoped('messages', ctx).create({ _id: 'isolated-test-id', id: 'isolated-test-id', providerMessageId: '<test-only@delivery.test>',
    to: email, campaignId: 'receipt-confirm-campaign', sendingAccountId: 'receipt-account', status: 'test_sent' });
  const before = await scoped('delivery_events', ctx).countDocuments({ type: 'delivered' });
  await processProviderEvent({ provider: 'smtp', event: { id: 'test-positive-dsn', type: 'delivered', messageId: '<test-only@delivery.test>' } });
  assert.equal(await scoped('delivery_events', ctx).countDocuments({ type: 'delivered' }), before);
  assert.ok(await scoped('delivery_events', ctx).findOne({ providerEventId: 'test-positive-dsn', type: 'test_delivered' }));
});

test('SMTP wire negotiation: DSN requested only when relay advertises support; never resends', async () => {
  const net = await import('node:net');
  for (const supportsDsn of [true, false]) {
    const commands = [], sockets = new Set();
    const server = net.createServer(socket => {
      sockets.add(socket); socket.on('close', () => sockets.delete(socket));
      socket.write('220 local.test ESMTP\r\n');
      let buffer = '', inData = false;
      socket.on('data', chunk => {
        buffer += chunk.toString();
        while (buffer.includes('\r\n')) {
          const idx = buffer.indexOf('\r\n'), line = buffer.slice(0, idx); buffer = buffer.slice(idx + 2);
          if (inData) { if (line === '.') { inData = false; socket.write('250 accepted by relay\r\n'); } continue; }
          commands.push(line);
          if (/^EHLO/.test(line)) socket.write(`250-local.test\r\n${supportsDsn ? '250-DSN\r\n' : ''}250 PIPELINING\r\n`);
          else if (/^DATA/.test(line)) { inData = true; socket.write('354 send content\r\n'); }
          else if (/^QUIT/.test(line)) { socket.end('221 goodbye\r\n'); }
          else socket.write('250 OK\r\n');
        }
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const result = await sendViaSmtp({ credentials: { host: '127.0.0.1', port: server.address().port, secure: false } },
        { id: 'wire-receipt-id', from: 'sender@delivery.test', to: email, subject: 'Receipt test', html: '<p>Fixture</p>' });
      assert.equal(result.accepted, true); assert.equal(result.delivered, undefined);
      const mail = commands.find(line => /^MAIL FROM/.test(line)), rcpt = commands.find(line => /^RCPT TO/.test(line));
      if (supportsDsn) {
        assert.match(mail, /ENVID=wire-receipt-id/); assert.match(mail, /RET=HDRS/);
        assert.match(rcpt, /NOTIFY=SUCCESS,FAILURE,DELAY/);
      } else { assert.ok(!/ENVID=|RET=/.test(mail)); assert.ok(!/NOTIFY=/.test(rcpt)); }
      assert.equal(commands.filter(line => /^MAIL FROM/.test(line)).length, 1, 'no automatic duplicate send');
    } finally { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); }
  }
});
