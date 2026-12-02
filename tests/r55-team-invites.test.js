import test,{after} from 'node:test';
import assert from 'node:assert/strict';
process.env.NODE_ENV='test';process.env.DEMO_MODE='false';process.env.APP_URL='https://app.emavanta.test';delete process.env.MONGODB_URI;
const {default:Fastify}=await import('fastify');
const {collection}=await import('../packages/database/store.js');
const {newId}=await import('../packages/shared/utils.js');
const {hashToken}=await import('../packages/security/encryption.js');
const {hashPassword,verifyPassword}=await import('../packages/security/password.js');
const {signSession,verifySession,signInvite}=await import('../packages/security/token.js');
const {generateSecret,totpCode}=await import('../packages/security/totp.js');
const {createTeamInvite,inspectTeamInvite,acceptTeamInvite,revokeTeamInvite,pendingTeamInvites,inviteOrigin,INVITE_TTL_MS}=await import('../apps/api/src/services/teamInvites.js');
const {contextPlugin}=await import('../apps/api/src/plugins/context.js');
const {errorPlugin}=await import('../apps/api/src/plugins/errors.js');
const teamRoutes=(await import('../apps/api/src/routes/team.js')).default;
const authRoutes=(await import('../apps/api/src/routes/auth.js')).default;
const mailbox=[];
const sendMail=async mail=>{mailbox.push(mail);return {sent:true};};
const app=Fastify();await app.register(errorPlugin);await app.register(contextPlugin);await app.register(teamRoutes,{prefix:'/api/v1',invitationMail:sendMail});await app.register(authRoutes,{prefix:'/api/v1'});
after(async()=>{await app.close();const {closeQueues}=await import('../packages/queue/index.js');await closeQueues();});
const password='A strong test password 123!';
let address=0;
const freshEmail=()=>`invite-${++address}-${newId()}@example.test`;
const tokenFor=mail=>new URLSearchParams(new URL(mail.link).hash.slice(1)).get('token');
async function org(plan='business'){
 const id=newId(),userId=newId(),mid=newId(),sid=newId();
 await collection('organizations').create({_id:id,name:'Inviting team',plan});
 const email=freshEmail();await collection('users').create({_id:userId,email,name:'Team owner',emailVerified:true,passwordHash:await hashPassword(password)});
 await collection('memberships').create({_id:mid,userId,organizationId:id,email,role:'owner',status:'active'});
 await collection('sessions').create({_id:sid,userId,organizationId:id,status:'active',expiresAt:new Date(Date.now()+3600e3).toISOString()});
 return {organizationId:id,user:{id:userId,role:'owner'},headers:{authorization:'Bearer '+signSession({sub:userId,email,org:id,role:'owner',membershipId:mid,sid,exp:Math.floor(Date.now()/1000)+3600})}};
}
async function invitation(ctx,email=freshEmail(),extra={}){const result=await createTeamInvite(ctx,{email,role:'member',...extra},{sendMail});return {...result,token:tokenFor(mailbox.at(-1))};}
const gone=fn=>assert.rejects(fn,e=>e.code==='INVITE_UNAVAILABLE'&&e.statusCode===410);
const post=(url,payload,headers={})=>app.inject({method:'POST',url:'/api/v1'+url,payload,headers,remoteAddress:'127.0.0.77'});

test('R55 owner invitation emails a 30-minute HTTPS fragment capability, never returning the raw token',async()=>{
 const ctx=await org(),email=freshEmail(),before=Date.now();
 const r=await post('/team/invite',{email:' '+email.toUpperCase()+' ',role:'viewer'},ctx.headers);assert.equal(r.statusCode,200,r.body);
 const data=r.json(),mail=mailbox.at(-1),raw=tokenFor(mail);
 assert.equal(mail.email,email);assert.match(mail.link,/^https:\/\/app\.emavanta\.test\/invite#token=[a-f0-9]{64}$/);assert.equal(data.emailSent,true);assert.equal(data.email,email);
 assert.equal(data.inviteUrl,undefined);assert.ok(!r.body.includes(raw));
 const row=await collection('invitations').findOne({_id:data.inviteId});assert.equal(row.tokenHash,hashToken(raw));assert.ok(!JSON.stringify(row).includes(raw));assert.equal(Date.parse(row.expiresAt)-Date.parse(row.createdAt),1800000);assert.ok(Date.parse(row.expiresAt)>=before+INVITE_TTL_MS);
 const listed=await app.inject({url:'/api/v1/team/invites',headers:ctx.headers});assert.equal(listed.statusCode,200);assert.doesNotMatch(listed.body,/tokenHash/);
});

test('R55 anonymous invitee can inspect, set a password, join the correct tenant and sign in normally',async()=>{
 const ctx=await org(),i=await invitation(ctx,undefined,{role:'viewer'});
 let r=await post('/team/invite/check',{token:i.token});assert.equal(r.statusCode,200,r.body);assert.equal(r.json().existingAccount,false);assert.match(r.headers['cache-control'],/no-store/);
 assert.equal((await app.inject('/api/v1/team/members')).statusCode,401);
 r=await post('/team/invite/accept',{token:i.token,name:'New Teammate',password,email:'attacker@example.test',role:'owner',organizationId:'foreign'});assert.equal(r.statusCode,200,r.body);assert.equal(r.json().token,undefined);
 const user=await collection('users').findOne({email:i.email});assert.ok(await verifyPassword(user.passwordHash,password));assert.equal(user.emailVerified,true);
 const membership=await collection('memberships').findOne({userId:user._id,organizationId:ctx.organizationId});assert.equal(membership.role,'viewer');assert.equal(membership.status,'active');
 r=await post('/auth/login',{email:i.email,password,organizationId:ctx.organizationId});assert.equal(r.statusCode,200,r.body);assert.equal(verifySession(r.json().token).org,ctx.organizationId);
 const me=await app.inject({url:'/api/v1/auth/me',headers:{authorization:'Bearer '+r.json().token}});assert.equal(me.statusCode,200);assert.equal(me.json().role,'viewer');
 await gone(()=>acceptTeamInvite({token:i.token,name:'Replay',password}));
});

test('R55 expired, missing-row, malformed, revoked and old seven-day links fail closed',async()=>{
 const ctx=await org(),i=await invitation(ctx);
 await collection('invitations').updateOne({_id:i.inviteId},{$set:{expiresAt:new Date().toISOString()}});
 await gone(()=>inspectTeamInvite(i.token));await gone(()=>acceptTeamInvite({token:i.token,name:'Expired',password}));
 for(const token of ['',null,{},'f'.repeat(64),signInvite({org:ctx.organizationId,email:i.email,role:'owner'})])await gone(()=>inspectTeamInvite(token));
 const j=await invitation(ctx);await revokeTeamInvite(ctx,j.inviteId);await gone(()=>inspectTeamInvite(j.token));
 const legacy='e'.repeat(64);await collection('invitations').create({_id:newId(),organizationId:ctx.organizationId,email:freshEmail(),tokenHash:hashToken(legacy),status:'pending',expiresAt:new Date(Date.now()+7*864e5).toISOString()});await gone(()=>inspectTeamInvite(legacy));
});

test('R55 concurrent accept is single-use and creates exactly one user/membership',async()=>{
 const ctx=await org(),i=await invitation(ctx);
 const results=await Promise.allSettled([acceptTeamInvite({token:i.token,name:'Racing One',password}),acceptTeamInvite({token:i.token,name:'Racing Two',password})]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.filter(r=>r.status==='rejected').length,1);
 assert.equal(await collection('users').countDocuments({email:i.email}),1);assert.equal(await collection('memberships').countDocuments({organizationId:ctx.organizationId,email:i.email}),1);
});

test('R55 resend replaces the previous link and cancellation is tenant-scoped',async()=>{
 const ctx=await org(),other=await org(),i=await invitation(ctx);
 await assert.rejects(()=>invitation(ctx,i.email),e=>e.code==='RATE_LIMITED');
 await collection('invitations').updateOne({_id:i.inviteId},{$set:{createdAt:new Date(Date.now()-61000).toISOString()}});
 const replacement=await invitation(ctx,i.email);assert.notEqual(replacement.token,i.token);await gone(()=>inspectTeamInvite(i.token));assert.equal((await inspectTeamInvite(replacement.token)).email,i.email);
 await assert.rejects(()=>revokeTeamInvite(other,replacement.inviteId));assert.equal((await inspectTeamInvite(replacement.token)).valid,true);
 await revokeTeamInvite(ctx,replacement.inviteId);await gone(()=>inspectTeamInvite(replacement.token));
});

test('R55 email failure invalidates the invitation and does not claim success or reserve a seat',async()=>{
 const ctx=await org('launch'),email=freshEmail();
 await assert.rejects(()=>createTeamInvite(ctx,{email,role:'member'},{sendMail:async()=>({deliveryError:'Email could not be sent.'})}),e=>e.code==='INVITE_EMAIL_FAILED'&&e.statusCode===424);
 const row=await collection('invitations').findOne({organizationId:ctx.organizationId,email});assert.equal(row.status,'delivery_failed');assert.equal((await pendingTeamInvites(ctx)).length,0);
 const retry=await invitation(ctx,email);assert.equal(retry.emailSent,true);
});

test('R55 existing accounts keep password/MFA and the invited workspace survives MFA sign-in',async()=>{
 const original=await org(),inviting=await org(),user=await collection('users').findOne({_id:original.user.id}),secret=generateSecret();
 await collection('users').updateOne({_id:user._id},{$set:{mfaEnabled:true,mfaSecret:secret}});
 const i=await invitation(inviting,user.email,{role:'billing'});assert.equal((await inspectTeamInvite(i.token)).existingAccount,true);
 const accepted=await acceptTeamInvite({token:i.token,password:'attacker replacement password',email:'someone@else.test'});assert.equal(accepted.organizationId,inviting.organizationId);
 const after=await collection('users').findOne({_id:user._id});assert.equal(after.passwordHash,user.passwordHash);assert.equal(after.mfaEnabled,true);assert.equal(after.mfaSecret,secret);
 let r=await post('/auth/login',{email:user.email,password,organizationId:inviting.organizationId});assert.equal(r.statusCode,200,r.body);assert.equal(r.json().mfaRequired,true);assert.equal(r.json().token,undefined);
 r=await post('/auth/login/mfa',{challengeToken:r.json().challengeToken,code:totpCode(secret)});assert.equal(r.statusCode,200,r.body);const token=verifySession(r.json().token);assert.equal(token.org,inviting.organizationId);assert.equal(token.role,'billing');
 const blocked=await post('/auth/login',{email:user.email,password,organizationId:'not-a-membership'});assert.equal(blocked.statusCode,401);
});

test('R55 an existing unverified account retains the invited membership through its email OTP step',async()=>{
 const original=await org(),inviting=await org(),user=await collection('users').findOne({_id:original.user.id});
 await collection('users').updateOne({_id:user._id},{$set:{emailVerified:false}});
 const i=await invitation(inviting,user.email,{role:'viewer'});await acceptTeamInvite({token:i.token});
 const membership=await collection('memberships').findOne({organizationId:inviting.organizationId,userId:user._id});
 const token='c'.repeat(48),code='123456';
 await collection('signup_otps').create({_id:newId(),userId:user._id,membershipId:membership._id,challengeHash:hashToken(token),codeHash:hashToken(`${token}:${code}`),status:'pending',attempts:0,expiresAt:new Date(Date.now()+600000).toISOString()});
 const old={};for(const key of ['SMTP_HOST','SMTP_FROM','SMTP_PROVIDER']){old[key]=process.env[key];process.env[key]='';}
 try{const r=await post('/auth/verify-otp',{challengeToken:token,code});assert.equal(r.statusCode,200,r.body);assert.equal(verifySession(r.json().token).org,inviting.organizationId);assert.equal(r.json().role,'viewer');}
 finally{for(const [key,value]of Object.entries(old)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
});

test('R55 pending invitations reserve seats; expiration releases them; downgraded acceptance cannot exceed seats',async()=>{
 const ctx=await org('launch');const one=await invitation(ctx),two=await invitation(ctx);
 await assert.rejects(()=>invitation(ctx),e=>e.code==='SEAT_LIMIT');
 await collection('invitations').updateOne({_id:one.inviteId},{$set:{expiresAt:new Date(Date.now()-1).toISOString()}});
 assert.equal((await pendingTeamInvites(ctx)).length,1);const next=await invitation(ctx);assert.ok(next.inviteId);
 await collection('organizations').updateOne({_id:ctx.organizationId},{$set:{plan:'free'}});
 await assert.rejects(()=>acceptTeamInvite({token:two.token,name:'No seats',password}),e=>e.code==='SEAT_LIMIT');assert.equal(await collection('users').findOne({email:two.email}),null);
});

test('R55 invalid password/name and untrusted role cannot consume an invitation',async()=>{
 const ctx=await org(),i=await invitation(ctx);
 await assert.rejects(()=>acceptTeamInvite({token:i.token,name:'Okay',password:'short'}));await assert.rejects(()=>acceptTeamInvite({token:i.token,name:'X',password}));assert.equal((await inspectTeamInvite(i.token)).valid,true);
 await assert.rejects(()=>createTeamInvite(ctx,{email:freshEmail(),role:'owner'},{sendMail}));
 const j=await invitation(ctx);await collection('users').create({_id:newId(),email:j.email,platformStatus:'suspended'});await assert.rejects(()=>acceptTeamInvite({token:j.token}),e=>e.code==='ACCOUNT_UNAVAILABLE');assert.equal((await inspectTeamInvite(j.token)).valid,true);
});

test('R55 invite endpoints do not meter content sends or verification and reject unauthenticated creation',async()=>{
 const before=await collection('delivery_events').countDocuments({}),usage=await collection('usage_counters').countDocuments({});
 const ctx=await org(),i=await invitation(ctx);await inspectTeamInvite(i.token);await acceptTeamInvite({token:i.token,name:'No billing',password});
 assert.equal(await collection('delivery_events').countDocuments({}),before);assert.equal(await collection('usage_counters').countDocuments({}),usage);
 assert.equal((await post('/team/invite',{email:freshEmail(),role:'member'})).statusCode,401);
 const viewer=(await post('/auth/login',{email:i.email,password})).json();assert.equal((await post('/team/invite',{email:freshEmail(),role:'member'},{authorization:'Bearer '+viewer.token})).statusCode,403);
});

test('R55 public capability checks are rate-limited without granting general anonymous team access',async()=>{
 for(let i=0;i<30;i++){const r=await app.inject({method:'POST',url:'/api/v1/team/invite/check',payload:{token:'bad'},remoteAddress:'192.0.2.55'});assert.equal(r.statusCode,410);}
 const limited=await app.inject({method:'POST',url:'/api/v1/team/invite/check',payload:{token:'bad'},remoteAddress:'192.0.2.55'});assert.equal(limited.statusCode,429);
 assert.equal((await app.inject('/api/v1/team/invites')).statusCode,401);
});

test('R55 public app URL is configured, not derived from an untrusted request host',()=>{
 const before=process.env.APP_URL,env=process.env.NODE_ENV;
 try{for(const value of ['', 'javascript:alert(1)','https://user:secret@app.test','https://app.test/path']){process.env.APP_URL=value;assert.throws(inviteOrigin);}
 process.env.NODE_ENV='production';process.env.APP_URL='http://localhost:3000';assert.throws(inviteOrigin);process.env.APP_URL='https://app.example.test';assert.equal(inviteOrigin(),'https://app.example.test');}
 finally{process.env.APP_URL=before;process.env.NODE_ENV=env;}
});

test('R56 password-only acceptance derives a display name from the trusted invite, not a posted identity',async()=>{
 const ctx=await org(),i=await invitation(ctx,'first.last+'+newId()+'@example.test');
 const result=await acceptTeamInvite({token:i.token,password,email:'someone-else@example.test',role:'owner'});assert.equal(result.email,i.email);
 const user=await collection('users').findOne({email:i.email});assert.ok(user.name.startsWith('first last '));assert.ok(await verifyPassword(user.passwordHash,password));
 const member=await collection('memberships').findOne({userId:user._id,organizationId:ctx.organizationId});assert.equal(member.role,'member');
});
test('R56 one-character email local part receives a safe default display name',async()=>{
 const ctx=await org(),i=await invitation(ctx,'x@'+newId()+'.test');await acceptTeamInvite({token:i.token,password});assert.equal((await collection('users').findOne({email:i.email})).name,'Team member');
});
