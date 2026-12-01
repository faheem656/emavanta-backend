import { scoped } from '../../../../packages/database/store.js';

export function subscriptionInterval(org = {}) {
  const raw = String(org.planInterval || '').toLowerCase();
  if (['year','yearly','annual','annually'].includes(raw)) return 'annual';
  if (['month','monthly'].includes(raw)) return 'monthly';
  if (org.plan === 'free') return null;
  const duration = Date.parse(org.planExpiresAt || '') - Date.parse(org.planStartedAt || '');
  if (Number.isFinite(duration) && duration >= 300 * 86400000) return 'annual';
  // Legacy paid plans used monthly billing before an explicit term was stored.
  return 'monthly';
}

export function sendingCycleWindow(org = {}, now = new Date()) {
  const match = String(org.cycle || '').match(/(?:^|[^\d])(\d{4})-(\d{2})(?:$|[^\d])/);
  let year = now.getUTCFullYear(), month = now.getUTCMonth();
  if (match && Number(match[2]) >= 1 && Number(match[2]) <= 12) { year=Number(match[1]); month=Number(match[2])-1; }
  return { start: new Date(Date.UTC(year,month,1)).toISOString(), end: new Date(Date.UTC(year,month+1,1)).toISOString() };
}

// The quota ledger includes reservations, not deliveries. A display count must
// use accepted content messages only, never reserved leads or verification calls.
export async function acceptedSendsThisCycle(ctx, org, now) {
  const {start,end} = sendingCycleWindow(org,now);
  return scoped('messages',ctx).countDocuments({
    status: { $in: ['sent','delivered','bounced','complained'] },
    $or: [ {sentAt:{$gte:start,$lt:end}},
      {$and:[{$or:[{sentAt:{$exists:false}},{sentAt:null}]},{createdAt:{$gte:start,$lt:end}}]} ]
  });
}
