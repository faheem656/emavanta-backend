import {randomBytes} from 'node:crypto';
import {collection,isMemoryMode,withMongoTransaction,nativeDatabase} from '../../../../packages/database/store.js';
import {hashToken} from '../../../../packages/security/encryption.js';
import {hashPassword} from '../../../../packages/security/password.js';
import {inviteSchema,password as passwordSchema} from '../../../../packages/validation/index.js';
import {effectiveAddons,limitFor} from '../../../../packages/entitlements/definitions.js';
import {newId} from '../../../../packages/shared/utils.js';
import {AppError,badRequest,tooMany} from '../../../../packages/shared/errors.js';

export const INVITE_TTL_MS=30*60*1000;
const invalid=()=>new AppError(410,'INVITE_UNAVAILABLE','This invitation is invalid, expired or already used. Ask your workspace admin to send a new invitation.');
const tokenValue=raw=>typeof raw==='string'&&/^[a-f0-9]{64}$/.test(raw)?raw:null;
const activeInvite=(row,now=Date.now())=>row?.flowVersion===2&&row.status==='pending'&&Number.isFinite(Date.parse(row.expiresAt))&&Date.parse(row.expiresAt)>now;
const publicInvite=row=>({inviteId:row._id,email:row.email,role:row.role,workspaceId:row.workspaceId||null,expiresAt:row.expiresAt,createdAt:row.createdAt,status:row.status});

let indexedDatabase=null,indexesReady=null;
async function ensureInviteIndexes(){
 if(isMemoryMode())return;
 const db=nativeDatabase();
 if(indexedDatabase!==db){indexedDatabase=db;indexesReady=null;}
 if(!indexesReady)indexesReady=Promise.all([
  db.collection('invitations').createIndex({tokenHash:1,flowVersion:1}),
  db.collection('invitations').createIndex({organizationId:1,status:1,flowVersion:1,expiresAt:1,email:1}),
  db.collection('memberships').createIndex({organizationId:1,userId:1,status:1}),
  db.collection('users').createIndex({email:1},{name:'team_invite_unique_email',unique:true,partialFilterExpression:{email:{$type:'string'}}})
 ]).catch(error=>{indexesReady=null;if(error.code===11000)throw new AppError(424,'INVITE_SETUP_REQUIRED','Team invitations need an account-data review. Ask support to check duplicate email records; no accounts were merged or changed.');throw error;});
 await indexesReady;
}

// One short database transaction for invite reservation/consumption. SMTP and
// password hashing stay outside it. The email lock also serializes cross-org
// accepts for the same new account, without changing the shared sending store.
let memoryTail=Promise.resolve();
async function writeFor(orgId,email,operation){
 if(isMemoryMode()){
  const previous=memoryTail;let release;memoryTail=new Promise(r=>release=r);await previous;
  try{return await operation(collection);}finally{release();}
 }
 return withMongoTransaction(async(db,session)=>{
  const now=new Date().toISOString();
  await db.collection('team_invite_identity_locks').updateOne({_id:hashToken(email)},{$inc:{revision:1}},{upsert:true,session});
  const locked=await db.collection('organizations').updateOne({_id:orgId},{$inc:{teamInviteRevision:1}},{session});
  if(!locked.matchedCount)throw invalid();
  const store=name=>({
   findOne:(filter,options={})=>db.collection(name).findOne(filter,{...options,session}),
   countDocuments:filter=>db.collection(name).countDocuments(filter,{session}),
   create:async doc=>{const row={createdAt:now,updatedAt:now,...doc};await db.collection(name).insertOne(row,{session});return row;},
   updateOne:(filter,update)=>db.collection(name).updateOne(filter,update,{session}),
   updateMany:(filter,update)=>db.collection(name).updateMany(filter,update,{session})
  });
  return operation(store);
 });
}
function checkOrg(org){if(!org||['suspended','deleted'].includes(org.platformStatus))throw invalid();}
async function getInvite(raw,store=collection){
 const token=tokenValue(raw);if(!token)throw invalid();
 await ensureInviteIndexes();
 const row=await store('invitations').findOne({tokenHash:hashToken(token),flowVersion:2});
 if(!activeInvite(row))throw invalid();
 checkOrg(await store('organizations').findOne({_id:row.organizationId}));
 return row;
}
export function inviteOrigin(){
 try{const url=new URL(String(process.env.APP_URL||'').trim());
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash||url.pathname!=='/'||(process.env.NODE_ENV==='production'&&(url.protocol!=='https:'||['localhost','127.0.0.1','::1','[::1]'].includes(url.hostname))))throw Error();
  return url.origin;
 }catch{throw new AppError(424,'EMAIL_UNAVAILABLE','Team invitations are unavailable. Ask support to check the public app URL.');}
}
export async function createTeamInvite(ctx,body,{sendMail}){
 const email=typeof body?.email==='string'?body.email.trim().toLowerCase():body?.email;
 const input=inviteSchema.parse({...body,email}),base=inviteOrigin();
 await ensureInviteIndexes();
 const raw=randomBytes(32).toString('hex'),id=newId();
 const row=await writeFor(ctx.organizationId,email,async store=>{
  const now=Date.now(),nowIso=new Date(now).toISOString();
  const org=await store('organizations').findOne({_id:ctx.organizationId});checkOrg(org);
  if(input.workspaceId&&!await store('workspaces').findOne({_id:input.workspaceId,organizationId:ctx.organizationId}))throw badRequest('The selected workspace was not found.');
  const user=await store('users').findOne({email});
  const memberships=store('memberships');
  const member=user?await memberships.findOne({organizationId:ctx.organizationId,userId:user._id,status:'active'}):await memberships.findOne({organizationId:ctx.organizationId,email,status:'active'});
  if(member)throw new AppError(409,'ALREADY_MEMBER','This person is already a member of this workspace.');
  const pending=await store('invitations').findOne({organizationId:ctx.organizationId,email,status:'pending',flowVersion:2,expiresAt:{$gt:nowIso}});
  if(pending&&now-Date.parse(pending.createdAt)<60000)throw tooMany('Please wait one minute before sending another invitation to this address.');
  const limit=limitFor(org.plan||'free','seats',effectiveAddons(org));
  const used=await memberships.countDocuments({organizationId:ctx.organizationId,status:'active'});
  const reservations=await store('invitations').countDocuments({organizationId:ctx.organizationId,flowVersion:2,status:'pending',expiresAt:{$gt:nowIso},email:{$ne:email}});
  if(limit>=0&&used+reservations>=limit)throw new AppError(402,'SEAT_LIMIT','All team seats are in use or reserved by pending invitations. Cancel an invitation or add seats before trying again.');
  await store('invitations').updateMany({organizationId:ctx.organizationId,email,status:'pending'},{$set:{status:'superseded',supersededAt:nowIso}});
  return store('invitations').create({_id:id,organizationId:ctx.organizationId,email,role:input.role,workspaceId:input.workspaceId||null,createdBy:ctx.user.id,flowVersion:2,tokenHash:hashToken(raw),status:'pending',createdAt:nowIso,expiresAt:new Date(now+INVITE_TTL_MS).toISOString()});
 });
 let delivery;
 try{delivery=await sendMail({email:row.email,link:`${base}/invite#token=${raw}`,expiresAt:row.expiresAt});}catch{delivery={deliveryError:'The invitation email could not be sent. Please try again.'};}
 if(!delivery?.sent){
  await collection('invitations').updateOne({_id:row._id,status:'pending'},{$set:{status:'delivery_failed'}});
  throw new AppError(424,'INVITE_EMAIL_FAILED',delivery?.deliveryError||'The invitation email could not be sent. Please try again.');
 }
 await collection('invitations').updateOne({_id:row._id,status:'pending'},{$set:{emailSentAt:new Date().toISOString()}});
 return {...publicInvite(row),emailSent:true};
}
export async function inspectTeamInvite(raw){
 const row=await getInvite(raw),user=await collection('users').findOne({email:row.email});
 const org=await collection('organizations').findOne({_id:row.organizationId});
 return {valid:true,email:row.email,role:row.role,organizationName:org.name||'your team',expiresAt:row.expiresAt,existingAccount:!!user};
}
export async function acceptTeamInvite(body){
 const row=await getInvite(body?.token);
 const existing=await collection('users').findOne({email:row.email});
 let passwordHash=null,name='';
 if(!existing){
  const parsed=passwordSchema.safeParse(body?.password);
  if(!parsed.success)throw badRequest('Choose a password between 12 and 128 characters.');
  // New invitation UI needs only the invited email and a password.
  // Older clients may still provide a name; never derive identity from a
  // client-supplied email. The stored invitation remains authoritative.
  if(body?.name!==undefined){name=String(body.name).trim();if(name.length<2||name.length>80)throw badRequest('Enter your name (2–80 characters).');}
  else{name=row.email.split('@')[0].replace(/[._+\-]+/g,' ').trim().slice(0,80);if(name.length<2)name='Team member';}
  passwordHash=await hashPassword(parsed.data);
 }
 return writeFor(row.organizationId,row.email,async store=>{
  const current=await getInvite(body.token,store),now=new Date().toISOString();
  let user=await store('users').findOne({email:current.email});
  if(user&&['suspended','deleted'].includes(user.platformStatus))throw new AppError(403,'ACCOUNT_UNAVAILABLE','This account cannot join a workspace. Contact support.');
  const org=await store('organizations').findOne({_id:current.organizationId});checkOrg(org);
  const membership= user?await store('memberships').findOne({organizationId:current.organizationId,userId:user._id,status:'active'}):null;
  const limit=limitFor(org.plan||'free','seats',effectiveAddons(org));
  if(!membership&&limit>=0&&await store('memberships').countDocuments({organizationId:current.organizationId,status:'active'})>=limit)throw new AppError(402,'SEAT_LIMIT','This workspace has no available seats. Ask the admin to add a seat or send a new invitation.');
  const claimed=await store('invitations').updateOne({_id:current._id,status:'pending',flowVersion:2,expiresAt:{$gt:now}},{$set:{status:'accepted',acceptedAt:now}});
  if(!claimed.matchedCount)throw invalid();
  if(!user){
   if(!passwordHash)throw badRequest('Open the invitation again and set your password.');
   user=await store('users').create({_id:newId(),email:current.email,name,passwordHash,emailVerified:true,emailVerifiedAt:now,mfaEnabled:false,createdAt:now});
  }
  // Existing passwords, MFA configuration, roles in other orgs and sessions
  // are never reset by an invitation. Sign-in still follows the normal MFA path.
  if(!membership)await store('memberships').create({_id:newId(),organizationId:current.organizationId,userId:user._id,email:current.email,name:user.name,role:current.role,status:'active',workspaceScopes:current.workspaceId?[current.workspaceId]:[],createdAt:now});
  await store('invitations').updateOne({_id:current._id},{$set:{acceptedBy:user._id}});
  return {ok:true,email:current.email,organizationId:current.organizationId,signInUrl:`/signin?workspace=${encodeURIComponent(current.organizationId)}`};
 });
}
export async function pendingTeamInvites(ctx){
 await ensureInviteIndexes();
 const rows=await collection('invitations').find({organizationId:ctx.organizationId,status:'pending',flowVersion:2,expiresAt:{$gt:new Date().toISOString()}},{sort:{createdAt:-1}});
 return rows.map(publicInvite);
}

export async function revokeTeamInvite(ctx,id){
 const row=await collection('invitations').findOne({_id:id,organizationId:ctx.organizationId});
 if(!row)throw badRequest('Invitation not found.');
 return writeFor(ctx.organizationId,row.email,store=>store('invitations').updateOne({_id:id,organizationId:ctx.organizationId,status:'pending'},{$set:{status:'revoked',revokedAt:new Date().toISOString()}}));
}
