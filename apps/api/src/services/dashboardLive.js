import {scoped,isMemoryMode} from '../../../../packages/database/store.js';
export const ACTIVE_CAMPAIGN_STATUSES=['queued','running','launching'];
const streams=['marketing','outreach','transactional'];
const amount=n=>Math.max(0,Number(n)||0);

export function campaignDashboardSummary(campaigns,sentCounts){
 const countsByCampaign=new Map(sentCounts.map(r=>[r._id??null,amount(r.n)]));
 const distribution={marketing:0,outreach:0,transactional:0,unattributed:0};
 const statusCounts={};let sent=0;
 for(const campaign of campaigns){
  statusCounts[campaign.status||'draft']=(statusCounts[campaign.status||'draft']||0)+1;
  // Same preference as analytics overview: sent events, then legacy accepted-send
  // counters. Never infer a stream from a percentage or from queued recipients.
  const n=countsByCampaign.get(campaign._id)||amount(campaign.stats?.sent);
  distribution[streams.includes(campaign.stream)?campaign.stream:'unattributed']+=n;
  sent+=n;countsByCampaign.delete(campaign._id);
 }
 for(const n of countsByCampaign.values()){distribution.unattributed+=n;sent+=n;}
 return {campaigns:campaigns.length,activeCampaigns:ACTIVE_CAMPAIGN_STATUSES.reduce((n,s)=>n+(statusCounts[s]||0),0),statusCounts,
  distribution,distributionBasis:'accepted content sends',sent,updatedAt:new Date().toISOString()};
}

const cache=new Map();
export async function dashboardLive(ctx){
 const key=ctx.organizationId,old=cache.get(key);
 if(old&&old.until>Date.now())return old.promise;
 const promise=(async()=>{
  const [campaigns,sentCounts]=await Promise.all([
   scoped('campaigns',ctx).find({},{projection:{_id:1,status:1,stream:1,'stats.sent':1}}),
   isMemoryMode()?scoped('delivery_events',ctx).find({type:'sent'}).then(rows=>{
    const grouped=new Map();for(const r of rows)grouped.set(r.campaignId||null,(grouped.get(r.campaignId||null)||0)+1);
    return [...grouped].map(([_id,n])=>({_id,n}));
   }):scoped('delivery_events',ctx).aggregate([{$match:{type:'sent'}},{$group:{_id:'$campaignId',n:{$sum:1}}}])
  ]);
  return campaignDashboardSummary(campaigns,sentCounts);
 })();
 const entry={promise,until:Date.now()+10000};cache.set(key,entry);
 if(cache.size>500)cache.delete(cache.keys().next().value);
 try{return await promise;}catch(e){if(cache.get(key)===entry)cache.delete(key);throw e;}
}
