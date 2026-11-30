import { scoped, isMemoryMode } from '../../../../packages/database/store.js';

export const TRACKED = ['queued','sent','delivered','opened','clicked','replied','bounced','complained','deferred','unsubscribed','test_sent','test_delivered'];
export const estimateDelivered = (sent, bounced) => Math.max(0, Number(sent || 0) - Number(bounced || 0));

// Mongo groups inside the database; full event documents never leave Mongo just
// to compute counts. Memory mode is deliberately limited to local tests/demo.
export async function eventCounts(ctx, campaignId) {
  const filter = campaignId ? { campaignId } : {};
  if (!isMemoryMode()) return scoped('delivery_events', ctx).aggregate([
    { $match: filter }, { $group: { _id: { campaignId: '$campaignId', type: '$type' }, n: { $sum: 1 } } }
  ]);
  const rows = await scoped('delivery_events', ctx).find(filter), counts = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.campaignId || null, row.type]);
    if (!counts.has(key)) counts.set(key, { _id: { campaignId: row.campaignId || null, type: row.type }, n: 0 });
    counts.get(key).n++;
  }
  return [...counts.values()];
}

export function summarizeEvents(rows, campaigns = []) {
  const summary = Object.fromEntries(TRACKED.map(type => [type, 0])), byCampaign = new Map();
  let total = 0;
  for (const row of rows) {
    const { campaignId, type } = row._id;
    total += row.n;
    summary[type] = (summary[type] || 0) + row.n;
    if (!byCampaign.has(campaignId)) byCampaign.set(campaignId, {});
    byCampaign.get(campaignId)[type] = row.n;
  }
  // Same preference as campaign tracking: observed events win; legacy counters
  // are used where there is no event count. Test receipts never prove delivery.
  for (const campaign of campaigns) {
    const observed = byCampaign.get(campaign._id) || {};
    for (const type of ['sent','bounced','queued','opened','clicked','replied']) {
      if (!observed[type]) summary[type] = (summary[type] || 0) + Math.max(0, Number(campaign.stats?.[type]) || 0);
    }
  }
  summary.confirmedDelivered = summary.delivered;
  summary.delivered = estimateDelivered(summary.sent, summary.bounced);
  return { summary, total };
}

export async function eventTimeline(ctx, { campaignId, days = 90, now = new Date() } = {}) {
  const since = new Date(now.getTime() - days * 86400000).toISOString().slice(0,10);
  const filter = { createdAt: { $gte: since }, ...(campaignId ? { campaignId } : {}) };
  let groups;
  if (!isMemoryMode()) {
    groups = await scoped('delivery_events', ctx).aggregate([
      { $match: filter },
      { $group: { _id: { day: { $substrCP: ['$createdAt', 0, 10] }, type: '$type' }, n: { $sum: 1 } } }
    ]);
  } else {
    const rows = await scoped('delivery_events', ctx).find(filter), map = new Map();
    for (const row of rows) {
      const day = String(row.createdAt || '').slice(0,10), key = `${day}:${row.type}`;
      if (!map.has(key)) map.set(key, { _id: { day, type: row.type }, n: 0 });
      map.get(key).n++;
    }
    groups = [...map.values()];
  }
  const timeline = {};
  for (const row of groups) {
    if (!TRACKED.includes(row._id.type)) continue;
    timeline[row._id.day] ||= Object.fromEntries(TRACKED.map(type => [type, 0]));
    timeline[row._id.day][row._id.type] += row.n;
  }
  for (const row of Object.values(timeline)) {
    row.confirmedDelivered = row.delivered;
    row.delivered = estimateDelivered(row.sent, row.bounced);
  }
  return timeline;
}
