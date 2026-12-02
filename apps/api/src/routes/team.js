import { scoped, collection } from '../../../../packages/database/store.js';
import { assertPermission, hasPermission, PERMISSIONS } from '../../../../packages/security/rbac.js';
import {createTeamInvite,inspectTeamInvite,acceptTeamInvite,pendingTeamInvites} from '../services/teamInvites.js';
import {sendTeamInviteMail,smtpConfigured} from '../mail-auth.js';
import {getBucket} from '../../../../packages/security/rate-limit.js';
import { newId } from '../../../../packages/shared/utils.js';
import { forbidden, badRequest, notFound, AppError } from '../../../../packages/shared/errors.js';
import { audit } from '../plugins/audit.js';

export default async function teamRoutes(app,options={}) {
  const sendMail=options.invitationMail||sendTeamInviteMail;
  const publicInviteLimit=req=>{const result=getBucket('team-invite-public:'+req.ip,{capacity:30,refillPerSec:0.5}).take();if(!result.ok)throw new AppError(429,'RATE_LIMITED','Too many invitation requests. Please wait a minute and try again.');};
  // Members are people, not uuids: resolve the user record so the table can show a
  // real name + email (and mark which row is you).
  app.get('/team/members', async req => {
    const rows = await scoped('memberships', req.ctx).find({});
    const ids = rows.map(r => r.userId).filter(Boolean);
    const users = ids.length ? await collection('users').find({ _id: { $in: ids } }) : [];
    const byId = new Map(users.map(u => [String(u._id), u]));
    return rows.map(m => {
      const u = byId.get(String(m.userId));
      const isYou = String(m.userId) === String(req.ctx.user.id);
      const email = m.email || u?.email || (isYou ? req.ctx.user.email : null) || `member-${String(m.userId).slice(0, 6)}@workspace`;
      const name = m.name || u?.name || email.split('@')[0].replace(/[._-]+/g, ' ');
      return { ...m, email, name, isYou, initials: (name || email).trim().slice(0, 2).toUpperCase() };
    });
  });

  app.post('/team/invite', async req => {
    assertPermission(req.ctx, PERMISSIONS.MEMBERS);
    const budget=getBucket('team-invite-send:'+req.ctx.organizationId+':'+req.ctx.user.id,{capacity:10,refillPerSec:1/60}).take();
    if(!budget.ok)throw new AppError(429,'RATE_LIMITED','Please wait a minute before sending more team invitations.');
    if(!options.invitationMail&&!smtpConfigured())throw new AppError(424,'EMAIL_UNAVAILABLE','Invitation email is not configured. Contact support before trying again.');
    const result=await createTeamInvite(req.ctx,req.body,{sendMail});
    await audit(req.ctx,'team.invite','invitation',{email:result.email,role:result.role});
    return result;
  });

  // Anonymous capability endpoints. No tenant or user identity is accepted
  // from the request: the hashed, unexpired, stored invitation is authoritative.
  app.post('/team/invite/check',async(req,reply)=>{
    reply.header('Cache-Control','no-store');publicInviteLimit(req);
    return inspectTeamInvite(req.body?.token);
  });
  app.post('/team/invite/accept',async(req,reply)=>{
    reply.header('Cache-Control','no-store');publicInviteLimit(req);
    const result=await acceptTeamInvite(req.body);
    await audit({organizationId:result.organizationId},'team.invite.accepted','invitation',{});
    return result;
  });
  app.get('/team/invites',async req=>{assertPermission(req.ctx,PERMISSIONS.MEMBERS);return pendingTeamInvites(req.ctx);});

  app.delete('/team/invites/:id', async req => {
    assertPermission(req.ctx, PERMISSIONS.MEMBERS);
    const {revokeTeamInvite}=await import('../services/teamInvites.js');
    await revokeTeamInvite(req.ctx,req.params.id);
    return { ok: true };
  });

  app.patch('/team/members/:id', async req => {
    assertPermission(req.ctx, PERMISSIONS.MEMBERS);
    const m = await scoped('memberships', req.ctx).findOne({ _id: req.params.id });
    if (!m) throw badRequest('Membership not found');
    if (m.role === 'owner') throw forbidden('Owner role cannot be changed');
    await scoped('memberships', req.ctx).updateOne({ _id: m._id }, { $set: { role: req.body.role } });
    await audit(req.ctx, 'team.role_change', 'membership', { role: req.body.role });
    return { ok: true };
  });

  app.delete('/team/members/:id', async req => {
    assertPermission(req.ctx, PERMISSIONS.MEMBERS);
    await scoped('memberships', req.ctx).deleteOne({ _id: req.params.id });
    await audit(req.ctx, 'team.remove', 'membership', {});
    return { ok: true };
  });

  /** Owner/admin view of a member's devices — and a one-click force logout. */
  app.get('/team/members/:id/sessions', async req => {
    assertPermission(req.ctx, PERMISSIONS.MEMBERS);
    const rows = await collection('sessions').find({ userId: req.params.id, organizationId: req.ctx.organizationId,
      status: 'active' }, { sort: { createdAt: -1 }, limit: 100 });
    return rows.map(({ tokenHash, ...rest }) => ({
      ...rest, sid: rest._id, current: rest._id === req.ctx.sessionId,
      label: rest.userAgent || rest.device || 'Browser'
    }));
  });

  app.delete('/team/members/:id/sessions/:sid', async req => {
    assertPermission(req.ctx, PERMISSIONS.MEMBERS);
    const row = await collection('sessions').findOne({ _id: req.params.sid, userId: req.params.id,
      organizationId: req.ctx.organizationId });
    if (!row) throw notFound('Session not found');
    await collection('sessions').updateOne({ _id: row._id },
      { $set: { status: 'revoked', revokedAt: new Date().toISOString(), revokedReason: 'admin_force_logout' } });
    await audit(req.ctx, 'team.member.session_revoked', 'user', { userId: req.params.id, sessionId: row._id });
    return { ok: true };
  });

  app.post('/team/members/:id/logout', async req => {
    assertPermission(req.ctx, PERMISSIONS.MEMBERS);
    if (req.params.id === req.ctx.user.id) throw badRequest('Use the Security page to sign out of your own devices');
    const rows = await collection('sessions').find({ userId: req.params.id, organizationId: req.ctx.organizationId, status: 'active' });
    for (const row of rows) {
      await collection('sessions').updateOne({ _id: row._id },
        { $set: { status: 'revoked', revokedAt: new Date().toISOString(), revokedReason: 'admin_force_logout' } });
    }
    await audit(req.ctx, 'team.member.force_logout', 'user', { userId: req.params.id, sessions: rows.length });
    return { ok: true, revoked: rows.length };
  });

  app.get('/team/permissions', async req => ({ role: req.ctx.user.role, permissions: Object.values(PERMISSIONS)
    .filter(p => hasPermission(req.ctx.user.role, p)) }));

  app.post('/team/teams', async req => {
    assertPermission(req.ctx, PERMISSIONS.MEMBERS);
    const team = await scoped('teams', req.ctx).create({ _id: newId(), name: req.body.name, managerId: req.ctx.user.id,
      memberIds: req.body.memberIds || [] });
    return team;
  });
  app.get('/team/teams', async req => scoped('teams', req.ctx).find({}));
}
