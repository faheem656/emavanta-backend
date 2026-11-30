import test, { after } from 'node:test';
import assert from 'node:assert/strict';
process.env.NODE_ENV='test'; process.env.DEMO_MODE='true'; delete process.env.MONGODB_URI;
const Fastify=(await import('fastify')).default;
const {collection,scoped}=await import('../packages/database/store.js');
const {installJsonParser}=await import('../apps/api/src/plugins/json-body.js');
const {errorPlugin}=await import('../apps/api/src/plugins/errors.js');
const {contextPlugin}=await import('../apps/api/src/plugins/context.js');
const {closeQueues,getQueue}=await import('../packages/queue/index.js');
const {jitterDelay,pacingFor,isWithinWindow}=await import('../packages/email-engine/cadence.js');
const app=Fastify({logger:false}); installJsonParser(app);
await app.register(errorPlugin); await app.register(contextPlugin);
for(const file of ['contacts','campaigns']) await app.register((await import(`../apps/api/src/routes/${file}.js`)).default,{prefix:'/api/v1'});
const ctx={organizationId:'demo-org'};
await collection('organizations').create({_id:ctx.organizationId,plan:'free'});
after(async()=>{await app.close();await closeQueues();});
const get=async url=>{const r=await app.inject({url:'/api/v1'+url});assert.equal(r.statusCode,200,r.body);return r.json();};
const patch=async(id,payload)=>app.inject({method:'PATCH',url:`/api/v1/campaigns/${id}/pacing`,payload});

test('R46 list facets combine list + literal search, exclude deleted and other tenants; status does not narrow facets',async()=>{
 for(const [id,list,status,company,extra] of [
  ['a','one','VALID','A.B',{}],['b','one','INVALID','A.B',{}],['c','one',null,'Else',{}],
  ['d','two','VALID','A.B',{}],['e','one','VALID','A.B',{deleted:true}],
  ['f','one','VALID','A.B',{organizationId:'other'}],['g','one','VALID','AxB',{}]
 ]) await scoped('contacts',{organizationId:extra.organizationId || ctx.organizationId}).create({_id:'r46-'+id,email:id+'@r46.test',listIds:[list],company,
   ...(status?{verification:{status}}:{}),...extra});
 const stats=await get('/contacts/verification-stats?listId=one&search=A.B&verification=VALID');
 assert.equal(stats.total,2);assert.equal(stats.counts.VALID,1);assert.equal(stats.counts.INVALID,1);assert.equal(stats.counts.UNVERIFIED,0);
 const valid=await get('/contacts?listId=one&search=A.B&verification=VALID');assert.equal(valid.total,1);
 const all=await get('/contacts/verification-stats?listId=one');assert.equal(all.total,4);assert.equal(all.counts.UNVERIFIED,1);
 assert.equal((await get('/contacts?listId=one&verification=UNVERIFIED')).total,all.counts.UNVERIFIED);
 const empty=await get('/contacts/verification-stats?listId=missing');assert.equal(empty.total,0);assert.equal(empty.counts.INVALID,0);
 assert.equal((await get('/contacts/verification-stats?listId=two')).total,1);
});

test('R46 pace PATCH persists human mode, campaign cap, gap and timezone/window without resuming paused campaign',async()=>{
 await scoped('campaigns',ctx).create({_id:'r46-pace',status:'paused',sendMode:'blast',sendPolicy:{pauseOnReply:true,dailyCap:5000}});
 const schedule={startTime:'09:00',endTime:'18:00',daysOfWeek:[1,2,3,4,5]};
 const r=await patch('r46-pace',{sendMode:'human',dailyCap:87,gapSeconds:3600,timezone:'Asia/Karachi',schedule});
 assert.equal(r.statusCode,200,r.body);
 const c=await scoped('campaigns',ctx).findOne({_id:'r46-pace'});
 assert.equal(c.status,'paused');assert.equal(c.sendMode,'human');assert.equal(c.gapSeconds,3600);assert.equal(c.sendPolicy.dailyCap,87);assert.equal(c.sendPolicy.pauseOnReply,true);assert.deepEqual(c.sendPolicy.schedule,schedule);
 const policy=pacingFor(c);assert.equal(policy.dailyCap,87);
 assert.equal(isWithinWindow(policy,new Date('2026-11-26T05:00:00Z')),true);
 assert.equal(isWithinWindow(policy,new Date('2026-11-26T20:00:00Z')),false);
 for(const payload of [{dailyCap:0},{gapSeconds:3601},{timezone:'Not/AZone'},{schedule:{...schedule,endTime:'08:00'}},{schedule:{...schedule,daysOfWeek:[]}}]){
  const bad=await patch(c._id,payload);assert.equal(bad.statusCode,422,bad.body);
 }
});

test('R46 changing paused human campaign to blast never enqueues its batches',async()=>{
 await scoped('campaigns',ctx).create({_id:'r46-paused',status:'paused',sendMode:'human'});
 await scoped('campaign_batches',ctx).create({_id:'r46-pbatch',campaignId:'r46-paused',status:'queued',recipientIds:['r']});
 const r=await patch('r46-paused',{sendMode:'blast'});assert.equal(r.statusCode,200,r.body);assert.equal(r.json().handedOff,0);
 assert.equal((await getQueue('campaign').getWaiting()).some(j=>j.data?.campaignId==='r46-paused'),false);
});

test('R46 long human gaps are not silently truncated to fifteen minutes; zero jitter respected',()=>{
 assert.equal(jitterDelay(pacingFor({sendMode:'human',gapSeconds:3600}),0.5),3600000);
 assert.equal(jitterDelay({minDelaySec:100,maxDelaySec:100,jitterPct:0},1),100000);
});

test('R46 stale blast job follows live human mode without replacing a healthy pacer',async()=>{
 const {startCampaignRunner}=await import('../apps/api/src/workers/campaignRunner.js');
 await scoped('templates',ctx).create({_id:'r46-tpl',subject:'Hello',html:'<p>Hello</p>'});
 await scoped('campaigns',ctx).create({_id:'r46-livehuman',status:'queued',sendMode:'human',templateId:'r46-tpl'});
 await scoped('campaign_batches',ctx).create({_id:'r46-livebatch',campaignId:'r46-livehuman',status:'queued',recipientIds:['r46-lead']});
 await getQueue('outreach').add('outreach.pacer',{organizationId:ctx.organizationId,campaignId:'r46-livehuman',marker:'preserve-gap'},
  {jobId:'pacer-r46-livehuman',delay:60000});
 startCampaignRunner();
 await getQueue('campaign').add('campaign.batch',{organizationId:ctx.organizationId,campaignId:'r46-livehuman',batchId:'r46-livebatch',recipientIds:['r46-lead'],sendMode:'blast'}, {jobId:'r46-stale-blast'});
 await new Promise(resolve=>setTimeout(resolve,200));
 const pending=(await getQueue('outreach').getWaiting()).filter(j=>j.id==='pacer-r46-livehuman');
 assert.equal(pending.length,1);assert.equal(pending[0].data.marker,'preserve-gap');
 assert.equal((await scoped('campaign_batches',ctx).findOne({_id:'r46-livebatch'})).status,'queued');
});
