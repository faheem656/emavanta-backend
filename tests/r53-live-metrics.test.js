import test,{after} from 'node:test';
import assert from 'node:assert/strict';
process.env.NODE_ENV='test';process.env.DEMO_MODE='true';delete process.env.MONGODB_URI;
const Fastify=(await import('fastify')).default;
const {collection,scoped}=await import('../packages/database/store.js');
const {contextPlugin}=await import('../apps/api/src/plugins/context.js');
const {errorPlugin}=await import('../apps/api/src/plugins/errors.js');
const {campaignDashboardSummary,dashboardLive}=await import('../apps/api/src/services/dashboardLive.js');
const {buildCampaignLiveSnapshot}=await import('../apps/api/src/services/campaignLive.js');
const {closeQueues}=await import('../packages/queue/index.js');
const app=Fastify();await app.register(errorPlugin);await app.register(contextPlugin);
await app.register((await import('../apps/api/src/routes/analytics.js')).default,{prefix:'/api/v1'});
await app.register((await import('../apps/api/src/routes/campaigns.js')).default,{prefix:'/api/v1'});
after(async()=>{await app.close();await closeQueues();});

test('R53 distribution uses exact campaign streams; active includes queued; no guessed ratios',()=>{
 const campaigns=[{_id:'a',stream:'outreach',status:'queued',stats:{sent:999}},{_id:'b',stream:'marketing',status:'running',stats:{sent:8}},{_id:'c',stream:'transactional',status:'paused',stats:{sent:2}},{_id:'d',status:'launching',stats:{sent:1}},{_id:'e',status:'scheduled'}];
 const r=campaignDashboardSummary(campaigns,[{_id:'a',n:10},{_id:'deleted',n:3}]);
 assert.equal(r.campaigns,5);assert.equal(r.activeCampaigns,3);assert.deepEqual(r.distribution,{marketing:8,outreach:10,transactional:2,unattributed:4});assert.equal(r.sent,24);
 assert.equal(Object.values(r.distribution).reduce((a,b)=>a+b,0),r.sent);
 const zero=campaignDashboardSummary([],[]);assert.equal(zero.sent,0);assert.equal(zero.activeCampaigns,0);
});

test('R53 live dashboard endpoint is scoped, excludes tests/verification/queued events and updates after cache expiry',async()=>{
 const ctx={organizationId:'r53-live'},other={organizationId:'r53-other'};
 for(const c of [{_id:'live-a',stream:'outreach',status:'queued'},{_id:'live-b',stream:'marketing',status:'paused'}])await scoped('campaigns',ctx).create(c);
 await scoped('campaigns',other).create({_id:'other',stream:'marketing',status:'running',stats:{sent:90000}});
 for(let i=0;i<7;i++)await scoped('delivery_events',ctx).create({campaignId:'live-a',type:'sent'});
 for(const type of ['test_sent','queued','verification','test_delivered'])await scoped('delivery_events',ctx).create({campaignId:'live-a',type});
 const one=await dashboardLive(ctx);assert.equal(one.campaigns,2);assert.equal(one.activeCampaigns,1);assert.equal(one.distribution.outreach,7);assert.equal(one.sent,7);
 await scoped('campaigns',ctx).updateOne({_id:'live-a'},{$set:{status:'completed'}});
 const now=Date.now;try{Date.now=()=>now()+11000;const two=await dashboardLive(ctx);assert.equal(two.activeCampaigns,0);}finally{Date.now=now;}
 const empty=await dashboardLive({organizationId:'r53-empty'});assert.equal(empty.campaigns,0);assert.equal(empty.sent,0);
});

test('R53 campaign live snapshot counts accepted sends and separates estimated vs confirmed delivery',async()=>{
 const ctx={organizationId:'r53-progress'};
 const campaign={_id:'progress',status:'queued',stream:'outreach',intake:{status:'running',total:100},stats:{sent:999},sendPolicy:{dailyCap:25}};
 for(const status of ['sent','delivered','bounced','queued','sending','paused'])await scoped('campaign_recipients',ctx).create({campaignId:'progress',status});
 for(let i=0;i<10;i++)await scoped('delivery_events',ctx).create({campaignId:'progress',type:'sent'});
 for(const event of [{type:'bounced',bounceType:'soft'},{type:'bounced'},{type:'delivered'},{type:'test_sent'},{type:'test_delivered'}])await scoped('delivery_events',ctx).create({campaignId:'progress',...event});
 await scoped('campaign_batches',ctx).create({campaignId:'progress',status:'done'});
 let r=await buildCampaignLiveSnapshot(ctx,campaign);
 assert.equal(r.summary.sent,10);assert.equal(r.summary.bounced,2);assert.equal(r.summary.delivered,8);assert.equal(r.confirmedDelivered,1);assert.equal(r.summary.softBounced,1);
 assert.equal(r.progress.queued,1);assert.equal(r.progress.sending,1);assert.equal(r.progress.doneBatches,1);
 assert.equal(r.percentages.progress,3,'unfinished intake cannot show 100% merely because copied recipients were processed');
 await scoped('delivery_events',ctx).create({campaignId:'progress',type:'sent'});
 r=await buildCampaignLiveSnapshot(ctx,campaign);assert.equal(r.summary.sent,11);assert.equal(r.summary.delivered,9);
});

test('R53 live endpoints retain auth and tenant boundaries, return no mailbox credentials',async()=>{
 await scoped('campaigns',{organizationId:'demo-org'}).create({_id:'r53-api',status:'queued',stream:'outreach',intake:{status:'done',total:0}});
 let r=await app.inject('/api/v1/campaigns/r53-api/live');assert.equal(r.statusCode,200,r.body);assert.equal(r.json().campaign._id,'r53-api');assert.equal(r.json().progress.total,0);assert.doesNotMatch(r.body,/encryptedCredentials|tracking.config|smtpPassword/);
 assert.equal((await app.inject('/api/v1/campaigns/other/live')).statusCode,404);
 r=await app.inject('/api/v1/analytics/live');assert.equal(r.statusCode,200);assert.ok(Number.isFinite(r.json().activeCampaigns));
 process.env.DEMO_MODE='false';try{assert.equal((await app.inject('/api/v1/analytics/live')).statusCode,401);assert.equal((await app.inject('/api/v1/campaigns/r53-api/live')).statusCode,401);}finally{process.env.DEMO_MODE='true';}
});
