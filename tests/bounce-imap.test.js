import test, { after } from 'node:test';
import assert from 'node:assert/strict';
process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URI;
const { collection, scoped } = await import('../packages/database/store.js');
const { encryptCredentials } = await import('../packages/providers/index.js');
const { getQueue, closeQueues } = await import('../packages/queue/index.js');
const { parseBounceReports, parseBounceSource, __setImapFactory, pollTrackingChannels } = await import('../apps/api/src/workers/trackingPoller.js');
const { processProviderEvent } = await import('../apps/api/src/workers/webhookProcessor.js');
const org = 'imap-regression';
const ctx = { organizationId: org };
after(async () => { __setImapFactory(null); await closeQueues(); });
const dsn = (email, status = '5.1.1', action = 'failed') => `From: Mail Delivery System <mailer-daemon@example.test>\r\nTo: sender@example.test\r\nSubject: Mail delivery failed: returning message to sender\r\nMIME-Version: 1.0\r\nContent-Type: text/plain\r\n\r\nFinal-Recipient: rfc822; ${email}\r\nAction: ${action}\r\nStatus: ${status}\r\nDiagnostic-Code: smtp; ${status.startsWith('5.1') ? '550 user unknown' : '451 temporary failure'}\r\n`;

test('DSN parser: cPanel Exim, mixed recipients, delayed/success reports and encoded MIME', async () => {
  const exim = 'From: mailer-daemon@example.test\nTo: sender@example.test\nSubject: Mail delivery failed\nX-Failed-Recipients: victim@corp.test,\n second@corp.test\n\nThis message was created automatically by mail delivery software.\nA message that you sent could not be delivered. This is a permanent error.\n';
  assert.deepEqual(parseBounceReports(exim).map(r => r.email), ['victim@corp.test', 'second@corp.test']);
  const plain = 'A message you sent could not be delivered. This is a permanent error.\n\n  missing@corp.test\n    host mx.corp.test [1.2.3.4]\n    SMTP error after RCPT TO: 550 5.1.1 user unknown\n';
  assert.equal(parseBounceReports(plain)[0]?.email, 'missing@corp.test');
  const mixed = [dsn('bad@corp.test'), 'Final-Recipient: rfc822; later@corp.test\nAction: delayed\nStatus: 4.2.0', 'Final-Recipient: rfc822; good@corp.test\nAction: delivered\nStatus: 2.0.0'].join('\n\n');
  const reports = parseBounceReports(mixed);
  assert.deepEqual(reports.map(r => [r.email, r.type]), [['bad@corp.test','bounced'], ['later@corp.test','deferred']]);
  assert.ok(!reports.some(r => r.email === 'sender@example.test'));
  const encoded = `From: mailer-daemon@example.test\r\nTo: sender@example.test\r\nSubject: Undelivered Mail Returned to Sender\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from('Final-Recipient: rfc822; encoded@corp.test\r\nAction: failed\r\nStatus: 5.1.1').toString('base64')}`;
  assert.equal((await parseBounceSource(encoded)).reports[0]?.email, 'encoded@corp.test');
});

test('IMAP: >12 notices, Junk scan, correct UID selectors, durable cursor, bounce counters and suppression', async () => {
  await collection('organizations').create({ _id: org, plan: 'free' });
  await scoped('campaigns', ctx).create({ _id: 'imap-campaign', stats: { sent: 22, bounced: 0, delivered: 0 } });
  await scoped('sending_accounts', ctx).create({ _id: 'imap-sender', fromEmail: 'sender@example.test', status: 'cooldown', tracking: {
    method: 'imap', status: 'verified', config: encryptCredentials({ host: 'imap.example.test', user: 'sender@example.test', pass: 'fake', port: 993 })
  } });
  for (let i = 1; i <= 22; i++) {
    const email = `victim${i}@corp.test`;
    await scoped('contacts', ctx).create({ _id: `imap-contact-${i}`, email, status: 'active' });
    await scoped('campaign_recipients', ctx).create({ _id: `imap-recipient-${i}`, campaignId: 'imap-campaign', email, contactId: `imap-contact-${i}`, sendingAccountId: 'imap-sender', status: 'sent' });
  }
  let folder = '', fetches = 0, uidValidity = '77';
  const selectors = [];
  __setImapFactory(() => ({
    connect: async () => {}, logout: async () => {},
    list: async () => [{ path: 'INBOX' }, { path: 'Junk', specialUse: '\\Junk' }],
    mailbox: { get uidValidity() { return uidValidity; } },
    getMailboxLock: async name => { folder = name; return { release() {} }; },
    search: async (query, opts) => {
      assert.equal(opts.uid, true); selectors.push(query);
      return folder === 'INBOX' ? Array.from({ length: 21 }, (_, i) => i + 1) : [22];
    },
    fetch: async function* (selector, query, opts) {
      assert.equal(typeof selector, 'string'); assert.equal(opts.uid, true); assert.equal(query.source, true); fetches++;
      const uid = Number(selector);
      yield { uid, envelope: { subject: 'Mail delivery failed', from: [{ address: 'mailer-daemon@example.test' }], date: new Date() },
        source: Buffer.from(dsn(`victim${uid}@corp.test`, uid === 21 ? '4.2.0' : '5.1.1', uid === 21 ? 'delayed' : 'failed')) };
    }
  }));
  const r = await pollTrackingChannels({ organizationId: org, force: true });
  assert.equal(r.errors.length, 0); assert.equal(r.processed, 1); assert.equal(r.bounced, 22); assert.equal(fetches, 22);
  const jobs = (await getQueue('webhook').getWaiting()).filter(j => j.data.event.organizationId === org);
  assert.equal(jobs.length, 22);
  for (const job of jobs) await processProviderEvent(job.data);
  const cp = await scoped('campaigns', ctx).findOne({ _id: 'imap-campaign' });
  assert.equal(cp.stats.bounced, 21);
  assert.equal(await scoped('suppressions', ctx).countDocuments({}), 21);
  assert.equal((await scoped('campaign_recipients', ctx).findOne({ _id: 'imap-recipient-22' })).status, 'bounced');
  assert.equal((await scoped('contacts', ctx).findOne({ _id: 'imap-contact-22' })).verification, undefined, 'delivery feedback must not invent an API verification verdict');
  assert.equal((await scoped('campaign_recipients', ctx).findOne({ _id: 'imap-recipient-21' })).status, 'deferred');
  assert.equal((await scoped('contacts', ctx).findOne({ _id: 'imap-contact-21' })).status, 'active');
  const stored = await scoped('sending_accounts', ctx).findOne({ _id: 'imap-sender' });
  assert.equal(stored.tracking.state.imap.INBOX.lastUid, 21); assert.equal(stored.tracking.state.imap.Junk.lastUid, 22);
  const repeat = await pollTrackingChannels({ organizationId: org, force: true });
  assert.equal(repeat.bounced, 0); assert.equal(fetches, 22, 'cursor must prevent refetches');
  for (const job of jobs) await processProviderEvent(job.data);
  assert.equal((await scoped('campaigns', ctx).findOne({ _id: 'imap-campaign' })).stats.bounced, 21, 'retries must not inflate stats');
  assert.ok(selectors.some(s => s.uid === '22:*'));
  // A mailbox rebuild invalidates UIDs; stable recipient event ids avoid double counting.
  uidValidity = '88';
  const rebuilt = await pollTrackingChannels({ organizationId: org, force: true });
  assert.equal(rebuilt.bounced, 0);
});

test('IMAP: failure does not advance cursors and is visible to callers', async () => {
  const before = (await scoped('sending_accounts', ctx).findOne({ _id: 'imap-sender' })).tracking.state.imap;
  __setImapFactory(() => ({ connect: async () => { throw new Error('login rejected'); }, logout: async () => {} }));
  const r = await pollTrackingChannels({ organizationId: org, force: true });
  assert.equal(r.errors.length, 1);
  const stored = await scoped('sending_accounts', ctx).findOne({ _id: 'imap-sender' });
  assert.deepEqual(stored.tracking.state.imap, before); assert.match(stored.tracking.lastError, /login rejected/);
});

test('IMAP: backlog larger than scan cap resumes next page rather than skipping older reports', async () => {
  const orgId = 'backlog-org', accountId = 'backlog-account';
  await scoped('sending_accounts', { organizationId: orgId }).create({ _id: accountId, fromEmail: 'sender@backlog.test', tracking: { method: 'imap', status: 'verified', config: encryptCredentials({ host: 'imap.backlog.test', user: 'u', pass: 'p' }) } });
  let fetched = [];
  __setImapFactory(() => ({
    connect: async () => {}, logout: async () => {}, list: async () => [], mailbox: { uidValidity: '1' },
    getMailboxLock: async () => ({ release() {} }),
    search: async () => Array.from({ length: 205 }, (_, i) => i + 1),
    fetch: async function* (selector, query, opts) { fetched.push(Number(selector)); yield { uid: Number(selector), envelope: { subject: 'Normal message', from: [{ address: 'person@test.test' }] }, source: Buffer.from('Subject: hello\n\nNormal message') }; }
  }));
  await pollTrackingChannels({ organizationId: orgId, force: true }); assert.equal(fetched.length, 200);
  await pollTrackingChannels({ organizationId: orgId, force: true }); assert.equal(fetched.length, 205);
  assert.equal(new Set(fetched).size, 205);
});

test('IMAP: original message id attributes bounce to correct campaign, not the latest same-email campaign', async () => {
  const orgId = 'attribution-org', c = { organizationId: orgId }, accountId = 'attribution-account', email = 'same@recipient.test';
  await scoped('sending_accounts', c).create({ _id: accountId, fromEmail: 'sender@attribution.test', tracking: { method: 'imap', status: 'verified', config: encryptCredentials({ host: 'imap.test.test', user: 'u', pass: 'p' }) } });
  for (const id of ['old','new']) {
    await scoped('campaigns', c).create({ _id: `attribution-${id}`, stats: { sent: 1 } });
    await scoped('campaign_recipients', c).create({ _id: `attribution-recipient-${id}`, campaignId: `attribution-${id}`, sendingAccountId: accountId, email, status: 'sent', sentAt: id === 'new' ? '2026-11-26T10:00:00Z' : '2026-11-25T10:00:00Z' });
  }
  await scoped('messages', c).create({ _id: 'original-message', providerMessageId: '<original@test.test>', sendingAccountId: accountId, campaignId: 'attribution-old', to: email });
  __setImapFactory(() => ({
    connect: async () => {}, logout: async () => {}, list: async () => [], mailbox: { uidValidity: '1' },
    getMailboxLock: async () => ({ release() {} }), search: async () => [1],
    fetch: async function* () { yield { uid: 1, envelope: { subject: 'Undelivered', from: [{ address: 'mailer-daemon@test.test' }] }, source: Buffer.from(dsn(email) + '\r\nOriginal-Message-ID: <original@test.test>\r\n') }; }
  }));
  await pollTrackingChannels({ organizationId: orgId, force: true });
  const job = (await getQueue('webhook').getWaiting()).find(j => j.data.event.organizationId === orgId);
  assert.ok(job); assert.equal(job.data.event.campaignId, 'attribution-old');
  await processProviderEvent(job.data);
  assert.equal((await scoped('campaign_recipients', c).findOne({ _id: 'attribution-recipient-old' })).status, 'bounced');
  assert.equal((await scoped('campaign_recipients', c).findOne({ _id: 'attribution-recipient-new' })).status, 'sent');
});
