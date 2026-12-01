import test,{after} from 'node:test';
import assert from 'node:assert/strict';
process.env.NODE_ENV='test';process.env.DEMO_MODE='true';delete process.env.MONGODB_URI;
const Fastify=(await import('fastify')).default;
const {collection,scoped}=await import('../packages/database/store.js');
const {contextPlugin}=await import('../apps/api/src/plugins/context.js');
const {errorPlugin}=await import('../apps/api/src/plugins/errors.js');
const {installJsonParser}=await import('../apps/api/src/plugins/json-body.js');
const {closeQueues}=await import('../packages/queue/index.js');
const {subscriptionInterval,sendingCycleWindow}=await import('../apps/api/src/services/billingDisplay.js');
const {ADDONS,OFFERED_ADDONS,RETIRED_ADDON_CODES,limitFor,effectiveAddons}=await import('../packages/entitlements/definitions.js');
const app=Fastify();installJsonParser(app);await app.register(errorPlugin);await app.register(contextPlugin);
await app.register((await import('../apps/api/src/routes/billing.js')).default,{prefix:'/api/v1'});
const ctx={organizationId:'demo-org'},now=new Date(),cycle=now.toISOString().slice(0,7),start=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),1)),end=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()+1,1));
await collection('organizations').create({_id:'demo-org',plan:'growth',cycle:'cycle-'+cycle,planInterval:'year',verifyCredits:20,addons:{clients5:1,events100k:2}});
const get=async url=>{const r=await app.inject({url:'/api/v1'+url});assert.equal(r.statusCode,200,r.body);return r.json();};
const post=(url,payload)=>app.inject({method:'POST',url:'/api/v1'+url,payload});
after(async()=>{await app.close();await closeQueues();});

test('R50 term normalizes month/year aliases and legacy duration; annual test checkout lasts a year',async()=>{
 for(const raw of ['annual','year','yearly','annually'])assert.equal(subscriptionInterval({plan:'growth',planInterval:raw}),'annual');
 for(const raw of ['month','monthly'])assert.equal(subscriptionInterval({plan:'growth',planInterval:raw}),'monthly');
 assert.equal(subscriptionInterval({plan:'free'}),null);
 assert.equal(subscriptionInterval({plan:'growth',planStartedAt:'2026-01-01',planExpiresAt:'2027-01-01'}),'annual');
 assert.equal(subscriptionInterval({plan:'growth'}),'monthly');
 assert.equal((await get('/billing/subscription')).interval,'annual');
 const before=process.env.CRYPTO_TEST_MODE;process.env.CRYPTO_TEST_MODE='true';
 try{const r=await post('/billing/session',{kind:'plan',plan:'growth',interval:'annual'});assert.equal(r.statusCode,200,r.body);
 const org=await collection('organizations').findOne({_id:'demo-org'});assert.ok(Date.parse(org.planExpiresAt)-Date.parse(org.planStartedAt)>360*86400000);assert.equal(org.planInterval,'year');
 }finally{if(before===undefined)delete process.env.CRYPTO_TEST_MODE;else process.env.CRYPTO_TEST_MODE=before;}
});

test('R50 Sends this cycle counts actual accepted emails, not reservations, all-time rows, tests or verification requests',async()=>{
 await collection('usage_counters').create({_id:`demo-org:cycle-${cycle}`,sends:99999,verification_credits:77});
 const rows=[['sent','sent',now.toISOString()],['delivered','delivered',now.toISOString()],['bounced','bounced',now.toISOString()],['legacy','sent',now.toISOString()],['test','test_sent',now.toISOString()],['queued','queued',now.toISOString()],['verify','verified',now.toISOString()],['old','sent',new Date(start.getTime()-1000).toISOString()],['future','sent',end.toISOString()]];
 for(const [id,status,date]of rows)await scoped('messages',ctx).create({_id:'r50-'+id,status,...(id==='legacy'?{}:{sentAt:date}),createdAt:date});
 await scoped('messages',{organizationId:'foreign'}).create({_id:'r50-foreign',status:'sent',sentAt:now.toISOString()});
 const usage=await get('/billing/usage');assert.equal(usage.used.sends,4);assert.equal(usage.used.verification_credits,77);
 const ledger=await collection('usage_counters').findOne({_id:`demo-org:cycle-${cycle}`});assert.equal(ledger.sends,99999,'quota reservations must not be modified by display reads');
 assert.deepEqual(sendingCycleWindow({cycle:'cycle-2026-12'}),{start:'2026-12-01T00:00:00.000Z',end:'2027-01-01T00:00:00.000Z'});
});

test('R50 retired add-ons disappear from new sales but purchased entitlements survive',async()=>{
 const plans=await get('/billing/plans');
 for(const code of RETIRED_ADDON_CODES){assert.ok(ADDONS[code]);assert.equal(OFFERED_ADDONS[code],undefined);assert.equal(plans.addons[code],undefined);
 const r=await post('/billing/session',{kind:'addon',code,quantity:1});assert.equal(r.statusCode,400,r.body);}
 assert.ok(plans.addons.verify2k);assert.ok(plans.addons.sends25k);assert.ok(plans.addons.mailbox5);
 const org=await collection('organizations').findOne({_id:'demo-org'});assert.equal(org.addons.clients5,1);assert.equal(limitFor('growth','client_workspaces',effectiveAddons(org)),7);
});

test('R50 definitive verification consumes only verification balance and leaves actual send usage unchanged',async()=>{
 const {__setMailveriFetch}=await import('../packages/email-verification/index.js');
 const {processVerificationJob}=await import('../apps/api/src/workers/emailVerificationWorker.js');
 const previous=process.env.MAILVERI_API_KEY;process.env.MAILVERI_API_KEY='test-only-key';
 __setMailveriFetch(async()=>({ok:true,status:200,json:async()=>({error:0,status:'VALID'})}));
 const before=(await get('/billing/usage')).used.sends;
 try{const result=await processVerificationJob({organizationId:'demo-org',email:'verify-only@r50.test'});assert.equal(result.status,'VALID');assert.equal(result.charged,true);
 assert.equal((await get('/billing/usage')).used.sends,before);
 }finally{__setMailveriFetch(null);if(previous===undefined)delete process.env.MAILVERI_API_KEY;else process.env.MAILVERI_API_KEY=previous;}
});
