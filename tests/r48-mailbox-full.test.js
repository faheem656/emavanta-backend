import test,{after} from 'node:test';
import assert from 'node:assert/strict';
process.env.NODE_ENV='test';process.env.DEMO_MODE='true';delete process.env.MONGODB_URI;
const {collection,scoped}=await import('../packages/database/store.js');
const {encryptCredentials}=await import('../packages/providers/index.js');
const {getQueue,closeQueues}=await import('../packages/queue/index.js');
const {parseBounceReports,parseBounceSource,pollTrackingChannels,__setImapFactory}=await import('../apps/api/src/workers/trackingPoller.js');
const {processProviderEvent}=await import('../apps/api/src/workers/webhookProcessor.js');
const {classifyEvent,classifySendError}=await import('../packages/deliverability/index.js');
const ORG='demo-org',ctx={organizationId:ORG};
const prose="Delivery has failed to these recipients or groups:\n\nabc@hotmail.com\nThe recipient's mailbox is full and can't accept messages now. Please try resending your message later, or contact the recipient directly.";
const mime=body=>`From: postmaster@hotmail.com\r\nTo: sender@r48.test\r\nSubject: Undeliverable: Hello\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`;
const dsn=(email,action,status,reason)=>`Final-Recipient: rfc822; ${email}\nAction: ${action}\nStatus: ${status}\nDiagnostic-Code: smtp; ${reason}`;
after(async()=>{__setImapFactory(null);await closeQueues();});

test('R48 exact Outlook prose is a final soft bounce, not an untracked or still-pending delivery',()=>{
 const [r]=parseBounceReports(prose);assert.equal(r.email,'abc@hotmail.com');assert.equal(r.type,'bounced');assert.equal(r.bounceType,'soft');assert.equal(r.deliveryFailed,true);assert.match(r.reason,/mailbox is full/);
 assert.equal(classifyEvent(r).type,'bounced');assert.equal(classifyEvent(r).action,'hold_recipient');
 assert.equal(classifySendError(new Error("The recipient's mailbox is full")),'soft');
});

test('R48 HTML-only, base64 and quoted-printable Outlook notices are decoded',async()=>{
 const html='<p><b>Delivery has failed to these recipients or groups:</b></p><p><a href="mailto:abc@hotmail.com">abc@hotmail.com</a></p><p>The recipient\'s mailbox is full and can\'t accept messages now.</p>';
 for(const [kind,encoding,body] of [['text/html','8bit',html],['text/plain','base64',Buffer.from(prose).toString('base64')],['text/plain','quoted-printable',prose.replaceAll('@','=40')]]){
  const raw=`From: postmaster@hotmail.com\r\nTo: sender@r48.test\r\nSubject: Undeliverable\r\nMIME-Version: 1.0\r\nContent-Type: ${kind}; charset=utf-8\r\nContent-Transfer-Encoding: ${encoding}\r\n\r\n${body}`;
  const reports=(await parseBounceSource(raw)).reports;assert.equal(reports.length,1);assert.equal(reports[0].email,'abc@hotmail.com');assert.equal(reports[0].type,'bounced');assert.equal(reports[0].bounceType,'soft');
 }
});

test('R48 mixed final 5.2.2 / delayed 4.2.2 / unknown address / positive receipt keep distinct outcomes',()=>{
 const reports=parseBounceReports([
  dsn('full@r48.test','failed','5.2.2','552 mailbox is full'),
  dsn('pending@r48.test','delayed','4.2.2','452 mailbox is full; still retrying'),
  dsn('gone@r48.test','failed','5.1.1','550 user unknown'),
  dsn('good@r48.test','delivered','2.0.0','250 delivered')
 ].join('\n\n'));
 assert.deepEqual(reports.map(r=>[r.email,r.type,r.bounceType||'hard']),[['full@r48.test','bounced','soft'],['pending@r48.test','deferred','soft'],['gone@r48.test','bounced','hard']]);
 assert.equal(classifyEvent({type:'bounce',bounceType:'Transient',bounceSubType:'MailboxFull'}).type,'deferred','unfinalized provider transient semantics remain unchanged');
});

test('R48 prose never extracts outer To, diagnostic/quoted CC recipients, or ordinary full-mailbox discussion',async()=>{
 const reports=(await parseBounceSource(mime(prose+'\n\nDiagnostic information for administrators:\nOriginal message headers:\nTo: quoted@r48.test\nCc: cc@r48.test'))).reports;
 assert.deepEqual(reports.map(r=>r.email),['abc@hotmail.com']);
 assert.deepEqual(parseBounceReports('From: person@r48.test\nTo: sender@r48.test\n\nMy mailbox is full; contact support@r48.test.'),[]);
});

test('R48 upgrade rescan tracks final soft bounce exactly once, retains API verdict, keeps suppression separate, exposes reason/count',async()=>{
 await collection('organizations').create({_id:ORG,plan:'free'});
 await scoped('campaigns',ctx).create({_id:'r48-campaign',accountPool:['r48-account'],stats:{sent:1,deferred:1}});
 await scoped('delivery_events',ctx).create({_id:'r48-old-deferred',campaignId:'r48-campaign',email:'abc@hotmail.com',type:'deferred',dedupeKey:'dsn:r48-account:r48-recipient:deferred'});
 const verdict={status:'VALID',reason:'upstream verdict',confidence:null};
 await scoped('contacts',ctx).create({_id:'r48-contact',email:'abc@hotmail.com',status:'active',verification:verdict});
 await scoped('campaign_recipients',ctx).create({_id:'r48-recipient',campaignId:'r48-campaign',contactId:'r48-contact',email:'abc@hotmail.com',sendingAccountId:'r48-account',status:'deferred'});
 await scoped('sending_accounts',ctx).create({_id:'r48-account',fromEmail:'sender@r48.test',tracking:{method:'imap',status:'verified',config:encryptCredentials({host:'imap.r48.test',user:'u',pass:'p'}),state:{imap:{INBOX:{uidValidity:'1',lastUid:100,receiptVersion:2}}}}});
 let fetches=0;
 __setImapFactory(()=>({connect:async()=>{},logout:async()=>{},list:async()=>[],mailbox:{uidValidity:'1'},getMailboxLock:async()=>({release(){}}),search:async()=>[7,8],fetch:async function*(selector){fetches++;yield {envelope:{subject:'Undeliverable',from:[{address:'postmaster@hotmail.com'}]},source:Buffer.from(mime(selector==='7'?prose:prose.replaceAll('abc@hotmail.com','unmatched@r48.test')))};}}));
 const scan=await pollTrackingChannels({organizationId:ORG,force:true});assert.equal(scan.errors.length,0);assert.equal(scan.bounced,1);assert.equal(fetches,2);
 const jobs=(await getQueue('webhook').getWaiting()).filter(j=>j.data.event.campaignId==='r48-campaign');assert.equal(jobs.length,1);
 await Promise.all([processProviderEvent(jobs[0].data),processProviderEvent(jobs[0].data)]);
 await processProviderEvent(jobs[0].data);
 const recipient=await scoped('campaign_recipients',ctx).findOne({_id:'r48-recipient'});assert.equal(recipient.status,'bounced');assert.equal(recipient.bounceType,'soft');
 const contact=await scoped('contacts',ctx).findOne({_id:'r48-contact'});assert.equal(contact.status,'active');assert.deepEqual(contact.verification,verdict);
 assert.equal(await scoped('suppressions',ctx).countDocuments({}),0);
 assert.equal((await scoped('campaigns',ctx).findOne({_id:'r48-campaign'})).stats.bounced,1);
 const event=await scoped('delivery_events',ctx).findOne({campaignId:'r48-campaign',type:'bounced'});assert.equal(event.bounceType,'soft');assert.match(event.reason,/mailbox is full/);
 assert.equal((await pollTrackingChannels({organizationId:ORG,force:true})).bounced,0);assert.equal(fetches,2);
 const Fastify=(await import('fastify')).default,app=Fastify();
 await app.register((await import('../apps/api/src/plugins/context.js')).contextPlugin);
 await app.register((await import('../apps/api/src/routes/campaigns.js')).default,{prefix:'/api/v1'});
 try{const r=await app.inject({url:'/api/v1/campaigns/r48-campaign/tracking?includeEvents=0'});assert.equal(r.statusCode,200,r.body);const data=r.json();assert.equal(data.summary.bounced,1);assert.equal(data.summary.softBounced,1);assert.equal(data.summary.delivered,0);assert.match(data.problems.find(e=>e.type==='bounced').reason,/mailbox is full/);assert.equal(data.events.length,0);}finally{await app.close();}
});

test('R48 SendGrid array, Postmark SoftBounce and Mailgun final quota failures reach the common processor',async()=>{
 const c={organizationId:'r48-mailapi'},now=new Date().toISOString(),originalFetch=globalThis.fetch;
 for(const provider of ['sendgrid','postmark','mailgun']){
  await scoped('campaigns',c).create({_id:`r48-${provider}`,stats:{sent:1}});
  await scoped('sending_accounts',c).create({_id:`r48-${provider}-account`,fromEmail:`sender@${provider}.test`,tracking:{status:'verified',method:'mailapi',config:encryptCredentials({provider,apiKey:'test-only-key',domain:'sender.test'})}});
  await scoped('campaign_recipients',c).create({_id:`r48-${provider}-recipient`,campaignId:`r48-${provider}`,sendingAccountId:`r48-${provider}-account`,email:`full@${provider}.test`,status:'sent'});
 }
 globalThis.fetch=async url=>({ok:true,json:async()=>String(url).includes('sendgrid')?[{email:'full@sendgrid.test',reason:'552 5.2.2 mailbox is full',created:Math.floor(Date.now()/1000)}]:String(url).includes('postmark')?{Bounces:[{Type:'SoftBounce',EmailAddress:'full@postmark.test',Description:'Mailbox is full',BouncedAt:now}]}:{items:[{address:'full@mailgun.test',reason:'552 5.2.2 mailbox is full',created_at:now}]}});
 try{
  const scan=await pollTrackingChannels({organizationId:c.organizationId,force:true});assert.deepEqual(scan.errors,[]);assert.equal(scan.bounced,3);
  const jobs=(await getQueue('webhook').getWaiting()).filter(j=>j.data.event.organizationId===c.organizationId);assert.equal(jobs.length,3);
  for(const job of jobs)await processProviderEvent(job.data);
  assert.equal(await scoped('delivery_events',c).countDocuments({type:'bounced',bounceType:'soft'}),3);
  assert.equal(await scoped('suppressions',c).countDocuments({}),0);
 }finally{globalThis.fetch=originalFetch;}
});

test('R48 legacy Hostinger reads decoded final mailbox-full reports rather than silently dropping them',async()=>{
 const c={organizationId:'r48-hostinger'},originalFetch=globalThis.fetch;
 await scoped('campaigns',c).create({_id:'r48-hm',stats:{sent:1}});
 await scoped('sending_accounts',c).create({_id:'r48-hm-account',fromEmail:'sender@r48.test',tracking:{status:'verified',method:'hostinger',config:encryptCredentials({token:'test-only-token',mailboxResourceId:'test-mailbox'}),state:{seenUids:['7'],reportVersion:2}}});
 await scoped('campaign_recipients',c).create({_id:'r48-hm-recipient',campaignId:'r48-hm',sendingAccountId:'r48-hm-account',email:'abc@hotmail.com',status:'sent'});
 globalThis.fetch=async url=>({ok:true,text:async()=>JSON.stringify({data:String(url).endsWith('/source')?mime(prose):[{uid:7,date:new Date().toISOString(),from:'postmaster@hotmail.com',subject:'Undeliverable'}]})});
 try{
  const scan=await pollTrackingChannels({organizationId:c.organizationId,force:true});assert.deepEqual(scan.errors,[]);assert.equal(scan.bounced,1);
  const job=(await getQueue('webhook').getWaiting()).find(j=>j.data.event.organizationId===c.organizationId);assert.ok(job);await processProviderEvent(job.data);
  assert.equal((await scoped('campaigns',c).findOne({_id:'r48-hm'})).stats.bounced,1);
  assert.equal(await scoped('suppressions',c).countDocuments({}),0);
 }finally{globalThis.fetch=originalFetch;}
});
