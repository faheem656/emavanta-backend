import { scoped, isMemoryMode } from '../../../../packages/database/store.js';
import {dashboardLive} from '../services/dashboardLive.js';
import { eventCounts, eventTimeline, summarizeEvents } from '../services/analyticsSummary.js';

export default async function analyticsRoutes(app) {
  app.get('/analytics/live', async req => dashboardLive(req.ctx));
  app.get('/analytics/overview', async req => {
    const [campaigns, counts, contacts, lists, automations, automationsActive] = await Promise.all([
      scoped('campaigns', req.ctx).find({}, { projection: { _id: 1, stats: 1 } }),
      eventCounts(req.ctx),
      scoped('contacts', req.ctx).countDocuments({ deleted: { $ne: true } }),
      scoped('contact_lists', req.ctx).countDocuments({}),
      scoped('sequences', req.ctx).countDocuments({}),
      scoped('sequences', req.ctx).countDocuments({ status: 'active' })
    ]);
    const { summary } = summarizeEvents(counts, campaigns);
    const events = {};
    for (const row of counts) events[row._id.type] = (events[row._id.type] || 0) + row.n;
    return { campaigns: campaigns.length, contacts, lists, automations, automationsActive,
      stats: summary, events, confirmedDelivered: summary.confirmedDelivered,
      deliveryEstimated: true, deliveryStatus: 'estimated',
      note: 'Delivered = max(0, Sent − Bounced), estimated; opens are directional only (Apple Mail Privacy Protection)' };
  });

  app.get('/analytics/by-account', async req => {
    const out = {};
    if (!isMemoryMode()) {
      const rows = await scoped('messages', req.ctx).aggregate([
        { $group: { _id: { account: '$sendingAccountId', status: '$status' }, n: { $sum: 1 } } }
      ]);
      for (const row of rows) {
        const id = row._id.account;
        out[id] ||= { sent: 0, test: 0 };
        out[id][row._id.status === 'test_sent' ? 'test' : 'sent'] += row.n;
      }
    } else {
      const messages = await scoped('messages', req.ctx).find({});
      for (const m of messages) {
        out[m.sendingAccountId] ||= { sent: 0, test: 0 };
        out[m.sendingAccountId][m.status === 'test_sent' ? 'test' : 'sent']++;
      }
    }
    return out;
  });

  // All-time totals, bounded chart history and an optional paged event list.
  app.get('/analytics/tracking', async req => {
    const campaignId = req.query.campaignId ? String(req.query.campaignId) : undefined;
    const filter = { ...(campaignId ? { campaignId } : {}), ...(req.query.type ? { type: String(req.query.type) } : {}) };
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 250));
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 90));
    const includeEvents = req.query.includeEvents !== '0', includeCampaigns = req.query.includeCampaigns !== '0';
    const [events, counts, timeline, campaignRows] = await Promise.all([
      includeEvents ? scoped('delivery_events', req.ctx).find(filter, { sort: { createdAt: -1 }, limit }) : Promise.resolve([]),
      eventCounts(req.ctx, campaignId), eventTimeline(req.ctx, { campaignId, days }),
      scoped('campaigns', req.ctx).find(campaignId ? { _id: campaignId } : {},
        { projection: { _id: 1, name: 1, status: 1, stream: 1, stats: 1 } })
    ]);
    const { summary, total } = summarizeEvents(counts, campaignRows);
    const campaigns = includeCampaigns ? campaignRows.map(c => ({ id: c._id, name: c.name, status: c.status, stream: c.stream, stats: c.stats || {} })) : [];
    return { summary, timeline, events, campaigns, total, timelineDays: days,
      confirmedDelivered: summary.confirmedDelivered, deliveryEstimated: true, deliveryStatus: 'estimated' };
  });
}
