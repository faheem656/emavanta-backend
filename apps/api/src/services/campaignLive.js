import {scoped,isMemoryMode} from '../../../../packages/database/store.js';
import {pacingFor} from '../../../../packages/email-engine/cadence.js';

async function grouped(ctx,name,campaignId,field,values){
 const store=scoped(name,ctx);
 if(isMemoryMode()){
  const counts=await Promise.all(values.map(value=>store.countDocuments({campaignId,[field]:value})));
  const total=await store.countDocuments({campaignId});
  return {counts:Object.fromEntries(values.map((v,i)=>[v,counts[i]])),total};
 }
 const groups=await store.aggregate([{$match:{campaignId}},{$group:{_id:`$${field}`,count:{$sum:1}}}]);
 return {counts:Object.fromEntries(groups.map(g=>[g._id,g.count])),total:groups.reduce((n,g)=>n+g.count,0)};
}

// No SMTP/IMAP connection, event history, mailbox fan-out or per-day queries.
// Live page reads grouped indexed counters; full details refresh separately.
export async function buildCampaignLiveSnapshot(ctx,campaign){
 const id=campaign._id;
 const [recipients,events,batches,soft]=await Promise.all([
  grouped(ctx,'campaign_recipients',id,'status',['queued','sending','sent','delivered','bounced','deferred','paused','suppressed','failed','delivery_unknown']),
  grouped(ctx,'delivery_events',id,'type',['sent','delivered','opened','clicked','replied','bounced','complained','deferred','unsubscribed','test_sent','test_delivered']),
  grouped(ctx,'campaign_batches',id,'status',['queued','running','done']),
  scoped('delivery_events',ctx).countDocuments({campaignId:id,type:'bounced',bounceType:'soft'})
 ]);
 const summary={...events.counts,softBounced:soft};
 const sent=Number(summary.sent||campaign.stats?.sent||0),bounced=Number(summary.bounced||0);
 const confirmedDelivered=Number(summary.delivered||0),delivered=Math.max(0,sent-bounced);
 summary.sent=sent;summary.delivered=delivered;summary.queued=recipients.counts.queued||0;
 const sending=recipients.counts.sending||0;
 const processed=Math.max(0,recipients.total-summary.queued-sending-(recipients.counts.paused||0));
 const expectedTotal=Math.max(recipients.total,Number(campaign.intake?.total||0));
 const pct=(a,b)=>b?Math.round(a/b*1000)/10:0;
 const intake=campaign.intake?{...campaign.intake,done:recipients.total,total:Math.max(Number(campaign.intake.total||0),recipients.total)}:null;
 const daily={sent:campaign.sentTodayResetAt===new Date().toISOString().slice(0,10)?Number(campaign.sentToday||0):0,cap:Number(pacingFor(campaign).dailyCap)||50};
 return {campaign,summary,recipients:recipients.total,confirmedDelivered,
  deliveryEstimated:true,deliveryStatus:'estimated',deliveryUnconfirmed:Math.max(0,sent-confirmedDelivered-bounced),
  engagementBasis:delivered?'estimated delivered':'sent',
  percentages:{progress:pct(processed,expectedTotal),delivery:pct(delivered,sent),bounce:pct(bounced,sent),open:pct(summary.opened||0,delivered||sent),click:pct(summary.clicked||0,delivered||sent),complaint:pct(summary.complained||0,sent),unsubscribe:pct(summary.unsubscribed||0,sent)},
  progress:{ok:true,campaignId:id,status:campaign.status,intake,daily,total:recipients.total,queued:summary.queued,sending,sent,paused:recipients.counts.paused||0,batches:batches.total,doneBatches:batches.counts.done||0,percent:pct(processed,expectedTotal)},
  updatedAt:new Date().toISOString()};
}

const liveCache=new Map();
export async function campaignLiveSnapshot(ctx,campaign){
 const key=JSON.stringify([ctx.organizationId,campaign._id,campaign.updatedAt,campaign.status,campaign.stats]);
 const existing=liveCache.get(key);if(existing&&existing.until>Date.now())return existing.promise;
 const entry={until:Date.now()+3000,promise:buildCampaignLiveSnapshot(ctx,campaign)};liveCache.set(key,entry);
 if(liveCache.size>500)liveCache.delete(liveCache.keys().next().value);
 try{return await entry.promise;}catch(e){if(liveCache.get(key)===entry)liveCache.delete(key);throw e;}
}
