import { simpleParser } from 'mailparser';
import net from 'node:net';
import tls from 'node:tls';
import { collection, scoped } from '../../../../packages/database/store.js';
import { getQueue } from '../../../../packages/queue/index.js';
import { decryptCredentials } from '../../../../packages/providers/index.js';

/**
 * Polls verified tracking channels for bounce/complaint events:
 *   imap    — search the INBOX for DSN bounce messages, parse Final-Recipient
 *   pop3    — same over POP3 (UIDL-tracked so messages are read once)
 *   mailapi — pull bounce lists from SendGrid/Postmark/Mailgun REST APIs
 *
 * Every parsed bounce is enqueued into the SAME `webhook` queue the provider
 * webhooks use, so suppression, contact status, bounce-window cooldown and
 * campaign circuit-breakers behave identically no matter the channel.
 */

const REPORT_VERSION = 3; // Revisit previously scanned notices after parser upgrades.
const DUE_MS = 5 * 60 * 1000; // poll each mailbox at most every 5 minutes

const looksLikeBounce = (subject, from) =>
  /undeliver|returned|delivery status|mail delivery failed|undeliverable|failure notice|delivery has failed|returned mail|warning:|delivery problem/i.test(subject || '')
  || /mailer-daemon|postmaster|mail delivery subsystem|mail system/i.test(from || '');

// Read each DSN recipient separately: delayed/success notices must never be
// interpreted as permanent bounces, and the outer To: is the report owner.
export const parseBounceReports = (text, { includeDelivered = false } = {}) => {
  const reports = new Map();
  const push = (email, block, hard = true) => {
    email = String(email || '').toLowerCase().trim();
    if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email)) return;
    if (/Action:\s*(?:delivered|relayed|expanded)/i.test(block) || /Status:\s*2\./i.test(block)) {
      // relayed/expanded/accepted is NOT proof of final recipient delivery.
      if (includeDelivered && /Action:\s*delivered\b/i.test(block) && /Status:\s*2\.\d+\.\d+\b/i.test(block)
          && !/Action:\s*(?:failed|delayed|relayed|expanded)|Status:\s*[45]\./i.test(block)) {
        reports.set(email, { email, type: 'delivered', reason: 'Positive delivery status notification' });
      }
      return;
    }
    const mailboxFull = /[45]\.2\.[23]\b|mailbox(?:\s+is)?\s+full|over quota|quota exceeded|insufficient storage/i.test(block);
    // A final NDR is a failed delivery even when the address may recover later.
    // Only delayed/4.x pending attempts remain deferred. Never suppress for quota.
    const finalFailure = /Action:\s*failed\b|Status:\s*5\.|delivery has failed to (?:these|the following) recipients|delivery to (?:these|the following) recipients (?:has )?failed/i.test(block);
    const delayed = !finalFailure && (/Action:\s*delayed|Status:\s*4\./i.test(block) || !hard);
    const reason = block.match(/Diagnostic-Code:[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*/i)?.[0]
      || block.match(/[^\r\n]*(?:mailbox(?:\s+is)?\s+full|quota exceeded|over quota)[^\r\n]*/i)?.[0]
      || block.match(/Status:[^\r\n]*/i)?.[0]
      || (delayed ? 'Delivery temporarily delayed' : 'Delivery failed');
    reports.set(email, { email, type: delayed ? 'deferred' : 'bounced',
      ...(mailboxFull ? { bounceType: 'soft' } : {}),
      ...(finalFailure ? { deliveryFailed: true } : {}), reason: reason.slice(0, 300) });
  };
  const blocks = String(text).split(/\r?\n\s*\r?\n/);
  for (const block of blocks) {
    const recipients = [...block.matchAll(/(?:Final|Original)-Recipient:\s*(?:rfc822;\s*)?<?([^\s<>;,"']+@[^\s<>;,"']+)/gi)];
    // Ignore MDNs/read receipts and malformed DSNs without a delivery action/status.
    if (/Action:\s*(?:delivered|relayed|expanded|failed|delayed)|Status:\s*[245]\./i.test(block)) {
      for (const m of recipients) push(m[1], block);
    }
  }
  if (!reports.size) {
    const body = String(text);
    const heading = /delivery has failed to (?:these|the following) recipients(?: or groups)?\s*:|delivery to (?:these|the following) recipients (?:has )?failed\s*:/i.exec(body);
    if (heading) {
      // Stop before quoted original headers and administrator diagnostics; those
      // can contain senders and unrelated CC addresses, not failed recipients.
      const section = body.slice(heading.index + heading[0].length).split(/diagnostic information for administrators|original (?:message|headers)|generating server:|message\/rfc822/i)[0].slice(0, 12000);
      const blocks = section.trim().split(/\r?\n\s*\r?\n/);
      for (let i = 0; i < blocks.length; i++) {
        const block = blocks[i];
        const emails = [...block.matchAll(/(?:mailto:)?([a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,})/gi)];
        if (!emails.length) continue;
        const detail = block + '\n' + (blocks[i+1] && !/@/.test(blocks[i+1]) ? blocks[i+1] : '');
        for (const match of emails) push(match[1], 'Delivery has failed to these recipients:\n' + detail);
      }
    }
  }
  if (!reports.size) {
    const hard = /permanently failed|permanent (?:fatal )?error|mail delivery failed|undeliver|returned mail|550[ -]|5\.1\.1/i.test(text);
    // Exim/cPanel/Hostinger commonly use X-Failed-Recipients or an indented
    // address followed by the SMTP rejection, with no Final-Recipient field.
    for (const m of String(text).matchAll(/^X-Failed-Recipients:\s*(.+(?:\r?\n[ \t].+)*)/gim)) {
      for (const e of m[1].matchAll(/[^\s<>;,"']+@[^\s<>;,"']+\.[^\s<>;,"']+/g)) push(e[0], String(text), hard);
    }
    if (!reports.size && hard) {
      for (const m of String(text).matchAll(/(?:^|\n)[ \t]*<?([a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,})>?:?(?:[ \t]*\r?\n|[ \t]+)([^]*?)(?=\n\s*\n|$)/gi)) {
        if (/550|5\.[0-9]\.[0-9]|failed|not found|does not exist|unknown|rejected/i.test(m[2])) push(m[1], m[2]);
      }
    }
    // Only the attached original message's To is a recipient. Never use the
    // outer report To (it is usually the sender and used to suppress senders).
    if (!reports.size && hard) {
      const marker = String(text).search(/Original message|message\/rfc822/i);
      if (marker >= 0) for (const m of String(text).slice(marker).matchAll(/^To:\s*<?([^\s<>;,"']+@[^\s<>;,"']+)/gim)) push(m[1], text);
    }
  }
  return [...reports.values()];
};
export const parseDeliveryReports = text => parseBounceReports(text, { includeDelivered: true });
const extractBouncedEmails = text => parseBounceReports(text).filter(r => r.type === 'bounced').map(r => r.email);

export const parseBounceSource = async source => {
  const raw = Buffer.isBuffer(source) ? source : Buffer.from(String(source));
  const parsed = await simpleParser(raw, { skipHtmlToText: false, skipTextToHtml: true });
  const dsn = parsed.attachments.filter(a => /delivery-status/i.test(a.contentType)).map(a => a.content.toString('utf8'));
  // Decoded plain text handles base64/quoted-printable DSN explanations.
  const text = [raw.toString('utf8'), parsed.text || '', ...dsn].join('\n\n');
  const refs = [...text.matchAll(/(?:Original-Message-ID|Message-ID|X-Campaign-Message|Original-Envelope-Id):\s*(<[^>]+>|[^\s]+)/gi)].map(m => m[1]);
  const decodedReports = parseDeliveryReports([parsed.text || '', ...dsn].join('\n\n'));
  return { reports: decodedReports.length ? decodedReports : parseDeliveryReports(text), refs: [...new Set(refs.flatMap(ref => [ref, ref.replace(/^<|>$/g, '')]))] };
};

const resolveRecipient = async (acc, email, refs = [], requireReference = false) => {
  const ctx = { organizationId: acc.organizationId };
  if (refs.length) {
    const msg = await scoped('messages', ctx).findOne({ sendingAccountId: acc._id,
      $or: [{ providerMessageId: { $in: refs } }, { id: { $in: refs } }, { _id: { $in: refs } }] });
    if (msg?.campaignId && (!requireReference || (msg.status !== 'test_sent' && String(msg.to || '').toLowerCase() === email))) {
      const row = await scoped('campaign_recipients', ctx).findOne({ campaignId: msg.campaignId, email });
      if (row) return row;
    }
  }
  if (requireReference) return null; // success receipts must identify the original send
  const rows = await scoped('campaign_recipients', ctx).find({ email,
    status: { $in: ['sent', 'delivered', 'sending', 'deferred', 'bounced'] } }, { sort: { sentAt: -1, createdAt: -1 }, limit: 100 });
  // Do not attribute one sender's DSN to a more recent send by another sender.
  for (const row of rows) {
    if (row.sendingAccountId === acc._id || row.sentViaAccountId === acc._id) return row;
    const msg = await scoped('messages', ctx).findOne({ campaignId: row.campaignId, to: email, sendingAccountId: acc._id });
    if (msg) return row;
  }
  return null;
};

const enqueueBounce = async (acc, { email, reason, dedupeId, occurredAt, type = 'bounced', refs = [], bounceType, deliveryFailed }) => {
  if (!email || email === String(acc.fromEmail || '').toLowerCase()) return false;
  const ctx = { organizationId: acc.organizationId };
  const recipient = await resolveRecipient(acc, email, refs, type === 'delivered');
  if (!recipient) return false; // unmatched reports must not suppress arbitrary addresses
  dedupeId = `dsn:${acc._id}:${recipient._id}:${type}`;
  const storedKey = type === 'delivered' ? `confirmed-delivery:${recipient.campaignId}:${email}` : dedupeId;
  if (await scoped('delivery_events', ctx).findOne({ dedupeKey: storedKey })) return false;
  await getQueue('webhook').add('provider.event', {
    provider: acc.tracking.method,
    event: { id: dedupeId, type, email, organizationId: acc.organizationId,
      campaignId: recipient.campaignId, contactId: recipient.contactId || null,
      sendingAccountId: acc._id, bounceType, deliveryFailed, reason: String(reason || 'Permanent delivery failure').slice(0, 300),
      occurredAt: occurredAt || new Date().toISOString() }
  }, { jobId: dedupeId });
  // Only the shared processor mutates recipients/counters after classifying
  // the event; delayed reports never get preemptively marked bounced.
  return true;
};

/* ------------------------------- IMAP ------------------------------- */
let imapFactory = null;
export const __setImapFactory = fn => { imapFactory = fn; };
const pollImap = async (acc, cfg) => {
  const { ImapFlow } = await import('imapflow');
  const options = { host: String(cfg.host), port: Number(cfg.port) || 993,
    secure: cfg.secure ?? (Number(cfg.port) !== 143),
    auth: { user: String(cfg.user), pass: String(cfg.pass) }, logger: false,
    connectionTimeout: 12000, greetingTimeout: 12000, socketTimeout: 30000 };
  const client = imapFactory ? imapFactory(options) : new ImapFlow(options);
  let bounced = 0;
  const state = { ...(acc.tracking.state?.imap || {}) };
  try {
    await client.connect();
    const folders = ['INBOX'];
    const listed = await client.list();
    for (const f of listed) if (/junk|spam/i.test(f.path) || f.specialUse === '\\Junk') folders.push(f.path);
    for (const folder of [...new Set([...folders, ...(Array.isArray(cfg.folders) ? cfg.folders : [])])]) {
      const lock = await client.getMailboxLock(folder);
      try {
        const validity = String(client.mailbox.uidValidity);
        const old = state[folder];
        const cursor = old?.uidValidity === validity && old?.receiptVersion === REPORT_VERSION ? Number(old.lastUid || 0) : 0;
        const since = new Date(Date.now() - Math.max(1, Math.min(365, Number(process.env.BOUNCE_LOOKBACK_DAYS) || 30)) * 86400000);
        const uids = await client.search(cursor ? { uid: `${cursor + 1}:*`, since } : { since }, { uid: true });
        const list = (Array.isArray(uids) ? uids : []).filter(uid => uid > cursor).sort((a,b) => a-b).slice(0, 200);
        let lastUid = cursor;
        for (const uid of list) {
          // ImapFlow takes a UID sequence string + {uid:true}; {uid:[...]} in
          // the range argument is not a supported message selector.
          for await (const m of client.fetch(String(uid), { envelope: true, source: true }, { uid: true })) {
            const subject = String(m.envelope?.subject || '');
            const from = String(m.envelope?.from?.[0]?.address || '');
            const raw = m.source?.toString('utf8') || '';
            if (looksLikeBounce(subject, from) || /message\/delivery-status|Final-Recipient:|X-Failed-Recipients:/i.test(raw)) {
              const { reports, refs } = await parseBounceSource(raw);
              for (const report of reports) if (await enqueueBounce(acc, { ...report,
                dedupeId: `imap:${acc._id}:${folder}:${validity}:${uid}:${report.email}:${report.type}`,
                refs, occurredAt: m.envelope?.date ? new Date(m.envelope.date).toISOString() : undefined })) bounced++;
            }
          }
          lastUid = uid;
        }
        state[folder] = { uidValidity: validity, lastUid, receiptVersion: REPORT_VERSION };
        // Persist per folder only after successful enqueue; failures are retried.
        await collection('sending_accounts').updateOne({ _id: acc._id }, { $set: { 'tracking.state.imap': state } });
      } finally { lock.release(); }
    }
  } finally { await client.logout().catch(() => {}); }
  return bounced;
};

/* ------------------------------- POP3 ------------------------------- */

/**
 * POP3 poll: USER/PASS → LIST → UIDL → RETR unseen messages.
 * `seen` (stored in tracking.state) remembers processed UIDs across polls.
 */
const pollPop3 = async (acc, cfg, seenUids) => {
  const seen = new Set(Array.isArray(seenUids) ? seenUids : []);
  const results = { retr: [], uids: [] };
  await new Promise((resolve, reject) => {
    const host = String(cfg.host);
    const port = Number(cfg.port) || (cfg.secure === false ? 110 : 995);
    const secure = cfg.secure ?? (port !== 110);
    let settled = false;
    const done = (err, val) => { if (settled) return; settled = true; clearTimeout(timer); err ? reject(err) : resolve(val); };
    const socket = (secure ? tls : net).connect({ host, port, servername: host });
    const timer = setTimeout(() => { socket.destroy(); done(new Error('POP3 timed out')); }, 15000);
    let step = 0; // 0 greet,1 USER,2 PASS,3 LIST,4 UIDL,5+ RETR
    let buffer = '';
    let listLines = [];
    let uidlLines = [];
    let retrIdx = 0;
    let currentRetr = [];
    const send = l => socket.write(l + '\r\n');
    const multiDone = () => /\r\n\.\r?\n?$/.test(buffer);
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      if (step >= 3 && step < 99) {
        if (!multiDone()) return; // wait for the terminating dot
      } else if (!buffer.includes('\n')) return;
      const raw = buffer;
      buffer = '';
      if (!/^\+OK/i.test(raw)) { socket.destroy(); done(new Error(`POP3: ${raw.slice(0, 120)}`)); return; }
      if (step === 99) { socket.end(); done(null, true); return; }
      if (step === 0) { step = 1; send(`USER ${cfg.user}`); }
      else if (step === 1) { step = 2; send(`PASS ${cfg.pass}`); }
      else if (step === 2) { step = 3; send('LIST'); }
      else if (step === 3) {
        listLines = raw.split(/\r?\n/).slice(1).filter(l => l && l !== '.');
        step = 4; send('UIDL');
      } else if (step === 4) {
        uidlLines = raw.split(/\r?\n/).slice(1).filter(l => l && l !== '.');
        const pairs = uidlLines.map((l, i) => {
          const [msg, uid] = l.trim().split(/\s+/);
          const size = (listLines[i] || '').split(/\s+/)[1];
          return { uid, msg: msg || String(i + 1), size };
        }).filter(p => p.uid && !seen.has(p.uid));
        currentRetr = pairs.slice(0, 100);
        results.uids = currentRetr.map(p => p.uid); // cap per poll
        retrIdx = 0;
        if (!currentRetr.length) { step = 99; send('QUIT'); return; }
        step = 5; send(`RETR ${currentRetr[0].msg}`);
      } else if (step >= 5 && step < 99) {
        results.retr.push({ uid: currentRetr[retrIdx]?.uid, text: raw });
        retrIdx += 1;
        if (retrIdx < currentRetr.length) send(`RETR ${currentRetr[retrIdx].msg}`);
        else { step = 99; send('QUIT'); }
      }
    });
    socket.on('error', e => done(new Error(`POP3 connection failed — ${e.message}`)));
    socket.on('close', () => done(step === 99 ? null : new Error('POP3 connection closed before scan completed'), true));
  });

  let bounced = 0;
  for (const msg of results.retr) {
    if (!msg.text) continue;
    const subj = (msg.text.match(/^Subject:\s*(.*)$/mi) || [])[1] || '';
    const from = (msg.text.match(/^From:\s*(.*)$/mi) || [])[1] || '';
    if (!looksLikeBounce(subj, from)) continue;
    const { reports, refs } = await parseBounceSource(msg.text);
    for (const report of reports) {
      const email = report.email;
      const done = await enqueueBounce(acc, {
        ...report, refs,
        dedupeId: `pop3:${acc._id}:${msg.uid}:${email}`
      });
      if (done) bounced += 1;
    }
  }
  return { bounced, seenUids: [...seen, ...results.retr.map(m => m.uid)] };
};

/* ----------------------------- Mail API ----------------------------- */

const pollMailApi = async (acc, cfg) => {
  const provider = String(cfg.provider || '').toLowerCase();
  const key = String(cfg.apiKey || '');
  const auth = provider === 'mailgun'
    ? { authorization: `Basic ${Buffer.from('api:' + key).toString('base64')}` }
    : provider === 'postmark' ? { 'x-postmark-server-token': key } : { authorization: `Bearer ${key}` };
  let list = [];
  if (provider === 'sendgrid') {
    const res = await fetch('https://api.sendgrid.com/v3/suppressions/bounces?limit=100', { headers: auth, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`SendGrid responded ${res.status}`);
    const body = await res.json();
    list = (Array.isArray(body) ? body : body.bounces || []).map(b => ({ email: String(b.email || '').toLowerCase(), reason: b.reason || 'SendGrid bounce', at: b.created_at ?? b.created }));
  } else if (provider === 'postmark') {
    const res = await fetch('https://api.postmarkapp.com/bounces?count=100', { headers: auth, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`Postmark responded ${res.status}`);
    const body = await res.json();
    list = (body.Bounces || []).filter(b => ['HardBounce', 'SoftBounce'].includes(String(b.Type || '')))
      .map(b => ({ email: String(b.EmailAddress || '').toLowerCase(), reason: b.Description || 'Postmark bounce', bounceType: b.Type === 'SoftBounce' ? 'soft' : 'hard', at: b.BouncedAt }));
  } else if (provider === 'mailgun') {
    const res = await fetch(`https://api.mailgun.net/v3/${encodeURIComponent(cfg.domain)}/bounces?limit=100`, { headers: auth, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`Mailgun responded ${res.status}`);
    const body = await res.json();
    list = (body.items || []).map(b => ({ email: String(b.address || '').toLowerCase(), reason: b.reason || 'Mailgun bounce', at: b.created_at }));
  } else throw new Error(`unsupported provider ${provider}`);
  let bounced = 0;
  const now = Date.now();
  for (const item of list.slice(0, 60)) {
    if (!item.email) continue;
    // Only bounces that belong to this workspace's recipients.
    const recipient = await resolveRecipient(acc, item.email);
    if (!recipient) continue;
    const value = typeof item.at === 'number' || /^\d+$/.test(String(item.at || '')) ? Number(item.at) * (Number(item.at) < 1e12 ? 1000 : 1) : item.at;
    const date = value ? new Date(value) : new Date();
    if (!Number.isFinite(date.getTime())) continue;
    const at = date.toISOString();
    if (Date.parse(at) < now - 7 * 86400000) continue; // don't replay ancient suppressions
    const done = await enqueueBounce(acc, {
      email: item.email, reason: item.reason, bounceType: item.bounceType, deliveryFailed: true,
      dedupeId: `mailapi:${provider}:${acc._id}:${item.email}`, occurredAt: at
    });
    if (done) bounced += 1;
  }
  return bounced;
};

/* ----------------------------- Hostinger ---------------------------- */

const HOSTINGER_API = 'https://api.mail.hostinger.com';

const hostingerGet = async (path, token) => {
  let res;
  try {
    res = await fetch(HOSTINGER_API + path, {
      headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(12000)
    });
  } catch (e) { throw new Error(`Hostinger unreachable — ${e?.message || e}`); }
  const text = await res.text().catch(() => '');
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  if (!res.ok) {
    throw new Error(`Hostinger ${res.status}${json?.error ? ` — ${json.error}` : text ? ` — ${text.slice(0, 120)}` : ''}`);
  }
  return json;
};

/**
 * Hostinger push channel + pull safety-net: the hMail webhook only says
 * "message.received" — the actual DSN lives in the mailbox. List the newest
 * INBOX messages, fetch the source of bounce-looking ones and run them through
 * the SAME parser the IMAP poller uses. UIDs are remembered in tracking.state
 * so nothing is processed twice.
 */
const pollHostinger = async (acc, cfg, seenUids) => {
  const token = String(cfg?.token || '');
  const mb = String(cfg?.mailboxResourceId || '');
  if (!token || !mb) throw new Error('Hostinger tracking config missing (token/mailbox resource).');
  const seen = new Set((Array.isArray(seenUids) ? seenUids : []).map(String));
  const listBody = await hostingerGet(
    `/api/v1/mailboxes/${mb}/folders/${encodeURIComponent('INBOX')}/messages?perPage=25&sort=-date`, token);
  const msgs = Array.isArray(listBody?.data) ? listBody.data : [];
  let bounced = 0, candidates = 0;
  const nextSeen = [...seen];
  const floor = Date.now() - 2 * 86400000; // don't replay ancient inbox traffic
  for (const m of msgs) {
    const uid = String(m?.uid ?? m?.id ?? '');
    if (!uid || seen.has(uid)) continue;
    nextSeen.push(uid);
    const at = m?.date ? Date.parse(m.date) : NaN;
    if (Number.isFinite(at) && at < floor) continue; // old → remembered, not processed
    const from = typeof m?.from === 'string' ? m.from : String(m?.from?.address || m?.from?.name || '');
    const subj = String(m?.subject || '');
    if (!looksLikeBounce(subj, from)) continue;
    candidates += 1;
    const srcBody = await hostingerGet(
      `/api/v1/mailboxes/${mb}/folders/${encodeURIComponent('INBOX')}/messages/${encodeURIComponent(uid)}/source`, token);
    const raw = srcBody?.data;
    const text = typeof raw === 'string' ? raw : String(raw?.source || raw?.raw || raw?.content || '');
    if (!text) continue;
    const { reports, refs } = await parseBounceSource(text);
    for (const report of reports.filter(r => r.type !== 'delivered')) {
      const done = await enqueueBounce(acc, {
        ...report, refs,
        occurredAt: Number.isFinite(at) ? new Date(at).toISOString() : new Date().toISOString()
      });
      if (done) bounced += 1;
    }
  }
  return { bounced, seenUids: nextSeen.slice(-500) };
};

/* ------------------------------ Driver ------------------------------ */

/** Poll every due verified channel (≤5 min apart). Returns bounces found. */
export async function pollTrackingChannels({ limit = 40, organizationId = null, accountId = null, force = false } = {}) {
  const now = Date.now();
  const rows = await collection('sending_accounts').find({
    ...(organizationId ? { organizationId } : {}),
    ...(accountId ? { _id: accountId } : {}),
    'tracking.status': 'verified',
    'tracking.method': { $in: ['imap', 'pop3', 'mailapi', 'hostinger'] }
  }, { sort: { 'tracking.lastPolledAt': 1 }, limit: 200 });
  let processed = 0, bounced = 0;
  const errors = [];
  for (const acc of rows) {
    if (processed >= limit) break;
    const t = acc.tracking || {};
    if (!force && t.lastPolledAt && now - Date.parse(t.lastPolledAt) < DUE_MS) continue;
    processed += 1;
    const sinceIso = t.lastPolledAt || null;
    try {
      const cfg = decryptCredentials(t.config || '');
      let found = 0;
      if (t.method === 'imap') found = await pollImap(acc, cfg, sinceIso);
      else if (t.method === 'pop3') {
        const r = await pollPop3(acc, cfg, t.state?.seenUids);
        found = r.bounced;
        await collection('sending_accounts').updateOne({ _id: acc._id },
          { $set: { 'tracking.state': { seenUids: r.seenUids.slice(-500), reportVersion: REPORT_VERSION } } });
      } else if (t.method === 'hostinger') {
        const r = await pollHostinger(acc, cfg, t.state?.reportVersion === REPORT_VERSION ? t.state?.seenUids : []);
        found = r.bounced;
        await collection('sending_accounts').updateOne({ _id: acc._id },
          { $set: { 'tracking.state': { seenUids: r.seenUids, reportVersion: REPORT_VERSION } } });
      } else if (t.method === 'mailapi') found = await pollMailApi(acc, cfg);
      await collection('sending_accounts').updateOne({ _id: acc._id },
        { $set: { 'tracking.lastPolledAt': new Date().toISOString(), 'tracking.lastError': null } });
      bounced += found;
    } catch (e) {
      errors.push({ accountId: acc._id, message: 'Bounce sync failed. Check the mailbox tracking connection.' });
      await collection('sending_accounts').updateOne({ _id: acc._id },
        { $set: { 'tracking.lastPolledAt': new Date().toISOString(), 'tracking.lastError': String(e?.message || e).slice(0, 200) } })
        .catch(() => {});
    }
  }
  return { processed, bounced, errors };
}

export { looksLikeBounce, extractBouncedEmails };
