import test,{after} from 'node:test';
import assert from 'node:assert/strict';
process.env.NODE_ENV='test';process.env.DEMO_MODE='true';delete process.env.MONGODB_URI;
const Fastify=(await import('fastify')).default;
const {collection,scoped}=await import('../packages/database/store.js');
const {contextPlugin}=await import('../apps/api/src/plugins/context.js');
const {estimateDelivered}=await import('../apps/api/src/services/analyticsSummary.js');
const app=Fastify();await app.register(contextPlugin);await app.register((await import('../apps/api/src/routes/analytics.js')).default,{prefix:'/api/v1'});
const ctx={organizationId:'demo-org'};
const get=async path=>{const r=await app.inject({url:'/api/v1'+path});assert.equal(r.statusCode,200,r.body);return r.json();};
after(async()=>{await app.close();});

test('R49 overview and tracking match campaign estimate: 322 sent − 10 bounced = 312; receipt truth stays separate',async()=>{
 await collection('organizations').create({_id:'demo-org',verifyCredits:123});
 await scoped('campaigns',ctx).create({_id:'r49-legacy',name:'Legacy',status:'queued',stats:{sent:322,bounced:10,delivered:9999}});
 for(let i=0;i<10;i++)await scoped('delivery_events',ctx).create({_id:'r49-bounce-'+i,campaignId:'r49-legacy',type:'bounced',bounceType:i===0?'soft':'hard'});
 for(let i=0;i<2;i++)await scoped('delivery_events',ctx).create({_id:'r49-delivered-'+i,campaignId:'r49-legacy',type:'delivered'});
 await scoped('delivery_events',ctx).create({_id:'r49-test-receipt',campaignId:'r49-legacy',type:'test_delivered'});
 await scoped('contacts',ctx).create({_id:'r49-contact',email:'api@r49.test',verification:{status:'VALID',reason:'upstream'},status:'active'});
 await scoped('sequences',ctx).create({_id:'r49-sequence',status:'active'});
 const [overview,tracking]=await Promise.all([get('/analytics/overview'),get('/analytics/tracking?includeEvents=0&includeCampaigns=0&days=14')]);
 for(const r of [overview,tracking]){const stats=r.stats||r.summary;assert.equal(stats.sent,322);assert.equal(stats.bounced,10);assert.equal(stats.delivered,312);assert.equal(stats.confirmedDelivered,2);assert.equal(r.deliveryEstimated,true);}
 assert.equal(overview.automationsActive,1);assert.deepEqual(tracking.events,[]);assert.deepEqual(tracking.campaigns,[]);assert.equal(tracking.timelineDays,14);
 assert.equal(estimateDelivered(3,10),0);assert.equal(estimateDelivered(0,0),0);
});

test('R49 observed events beat stale counters, campaign filters isolate totals and other tenants never leak',async()=>{
 await scoped('campaigns',ctx).create({_id:'r49-observed',stats:{sent:9999,bounced:555}});
 for(let i=0;i<4;i++)await scoped('delivery_events',ctx).create({_id:'r49-sent-'+i,campaignId:'r49-observed',type:'sent'});
 await scoped('delivery_events',ctx).create({_id:'r49-observed-bounce',campaignId:'r49-observed',type:'bounced'});
 await scoped('delivery_events',{organizationId:'other-org'}).create({_id:'r49-foreign',campaignId:'r49-observed',type:'sent',email:'private@other.test'});
 const r=await get('/analytics/tracking?campaignId=r49-observed&days=14');
 assert.equal(r.summary.sent,4);assert.equal(r.summary.bounced,1);assert.equal(r.summary.delivered,3);assert.equal(r.summary.confirmedDelivered,0);assert.equal(r.total,5);
 assert.equal(r.events.some(e=>e.organizationId!=='demo-org'),false);assert.equal(r.campaigns.length,1);
});

test('R49 timeline is bounded but totals stay all-time; daily displayed delivery is estimated and clamped',async()=>{
 await scoped('campaigns',ctx).create({_id:'r49-history',stats:{}});
 const old=new Date(Date.now()-100*86400000).toISOString(),today=new Date().toISOString();
 for(const [id,type,date] of [['old','sent',old],['recent','sent',today],['receipt','delivered',today],['bounce-a','bounced',today],['bounce-b','bounced',today]])await scoped('delivery_events',ctx).create({_id:'r49-h-'+id,campaignId:'r49-history',type,createdAt:date});
 const r=await get('/analytics/tracking?campaignId=r49-history&days=14&includeEvents=0');
 assert.equal(r.summary.sent,2);assert.equal(r.summary.bounced,2);assert.equal(r.summary.delivered,0);assert.equal(r.summary.confirmedDelivered,1);assert.equal(r.total,5);
 assert.equal(r.timeline[old.slice(0,10)],undefined);assert.equal(r.timeline[today.slice(0,10)].delivered,0);assert.equal(r.timeline[today.slice(0,10)].confirmedDelivered,1);
 assert.equal((await get('/analytics/tracking?days=9999&limit=-1')).timelineDays,365);
});

test('R49 reporting reads do not mutate verification, credits, campaign pace or automation state',async()=>{
 const snapshot=async()=>({org:await collection('organizations').findOne({_id:'demo-org'}),contacts:await scoped('contacts',ctx).find({}),campaigns:await scoped('campaigns',ctx).find({}),sequences:await scoped('sequences',ctx).find({}),recipients:await scoped('campaign_recipients',ctx).find({})});
 const before=await snapshot();
 await Promise.all([get('/analytics/overview'),get('/analytics/tracking?includeEvents=0'),get('/analytics/by-account')]);
 assert.deepEqual(await snapshot(),before);
});
