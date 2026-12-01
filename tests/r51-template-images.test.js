import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
process.env.NODE_ENV='test';process.env.DEMO_MODE='true';delete process.env.MONGODB_URI;
process.env.APP_URL='https://app.emavanta.test';
const Fastify=(await import('fastify')).default;
const {collection,scoped}=await import('../packages/database/store.js');
const {contextPlugin}=await import('../apps/api/src/plugins/context.js');
const {errorPlugin}=await import('../apps/api/src/plugins/errors.js');
const {installJsonParser}=await import('../apps/api/src/plugins/json-body.js');
const {normalizeTemplateImage,imagePublicOrigin,MAX_IMAGE_BYTES,MAX_WORKSPACE_IMAGES,withImageUploadSlot}=await import('../apps/api/src/services/templateImages.js');
const app=Fastify({bodyLimit:6*1024*1024});installJsonParser(app);await app.register(errorPlugin);await app.register(contextPlugin);
// Test-only role/tenant selection after the real context plugin has run.
app.addHook('preHandler',async req=>{if(req.ctx&&req.headers['x-test-org'])req.ctx.organizationId=req.headers['x-test-org'];if(req.ctx&&req.headers['x-test-role'])req.ctx.user.role=req.headers['x-test-role'];});
await app.register((await import('../apps/api/src/routes/templates.js')).default,{prefix:'/api/v1'});
after(()=>app.close());
const ctx={organizationId:'demo-org'};
const png=await sharp({create:{width:2200,height:1000,channels:4,background:{r:20,g:80,b:140,alpha:0.5}}}).png().toBuffer();
const payload={filename:'my-picture.png',mimeType:'image/png',base64:png.toString('base64')};
const upload=(body=payload,headers={})=>app.inject({method:'POST',url:'/api/v1/templates/images',payload:body,headers});
let asset;

test('R51 upload persists optimized raster image and template contains durable URL, not base64',async()=>{
 const r=await upload();assert.equal(r.statusCode,201,r.body);asset=r.json();
 assert.match(asset.url,/^https:\/\/app.emavanta.test\/api\/v1\/public\/template-images\/[a-f0-9]{48}$/);
 assert.equal(asset.width,1600);assert.ok(asset.height<=1600);assert.equal(asset.mimeType,'image/png');assert.equal(asset.base64,undefined);
 const stored=await scoped('template_images',ctx).findOne({_id:asset.id});assert.ok(stored.base64);assert.equal(stored.organizationId,'demo-org');
 const metadata=await sharp(Buffer.from(stored.base64,'base64')).metadata();assert.equal(metadata.format,'png');assert.equal(metadata.exif,undefined);assert.equal(metadata.hasAlpha,true);
 const create=await app.inject({method:'POST',url:'/api/v1/templates',payload:{name:'Image template',subject:'Hello',mode:'blocks',blocks:[{id:'stable-image',type:'image',href:asset.url,alt:'Team photo',width:80},{type:'unsubscribe',content:'Unsubscribe'}]}});
 assert.equal(create.statusCode,200,create.body);const template=create.json();assert.match(template.html,new RegExp(asset.id));assert.match(template.html,/alt="Team photo"/);assert.equal(template.blocks[0].id,'stable-image');assert.doesNotMatch(template.html,/data:image|base64/);
 const {renderMessage}=await import('../packages/email-engine/render.js');
 const message=renderMessage({template,recipient:{email:'reader@example.test'},account:{_id:'sender',fromEmail:'sender@example.test'},campaign:{_id:'campaign'},organizationId:'demo-org'});
 assert.ok(message.html.includes(asset.url),'final send rendering preserves the hosted image');
 // Removal affects template content only. Published emails retain their asset.
 await app.inject({method:'PATCH',url:'/api/v1/templates/'+template._id,payload:{blocks:[{id:'stable-image',type:'image',href:''}]}});
 assert.ok(await scoped('template_images',ctx).findOne({_id:asset.id}));
});

test('R51 email recipients can GET/HEAD images without dashboard auth, with cache and nosniff; POST still requires auth',async()=>{
 process.env.DEMO_MODE='false';
 try{
  const path=new URL(asset.url).pathname;
  const r=await app.inject(path);assert.equal(r.statusCode,200,r.body);assert.equal(r.headers['content-type'],'image/png');assert.equal(r.headers['x-content-type-options'],'nosniff');assert.match(r.headers['cache-control'],/immutable/);assert.ok(r.rawPayload.length>0);
  const notModified=await app.inject({url:path,headers:{'if-none-match':r.headers.etag}});assert.equal(notModified.statusCode,304);
  const head=await app.inject({method:'HEAD',url:path});assert.equal(head.statusCode,200);assert.equal(head.rawPayload.length,0);
  assert.equal((await upload()).statusCode,401);
  assert.equal((await app.inject('/api/v1/public/template-images')).statusCode,401);
  assert.equal((await app.inject('/api/v1/public/template-images/'+'a'.repeat(48))).statusCode,404);
 }finally{process.env.DEMO_MODE='true';}
});

test('R51 upload enforces permissions, input bytes/types, decoded content and dimensions',async()=>{
 assert.equal((await upload(payload,{'x-test-role':'viewer'})).statusCode,403);
 for(const body of [
  {...payload,mimeType:'image/svg+xml'}, {...payload,mimeType:'image/gif'},
  {...payload,base64:Buffer.from('<svg onload="alert(1)"/>').toString('base64')},
  {...payload,base64:'not valid base64'}, {...payload,base64:'YQ=='},
  {...payload,mimeType:'image/jpeg'}, {...payload,base64:Buffer.alloc(MAX_IMAGE_BYTES+1).toString('base64')}
 ]){const r=await upload(body);assert.ok([400,413].includes(r.statusCode),r.body);}
 const large=await sharp({create:{width:6000,height:5000,channels:3,background:'#445566'}}).png().toBuffer();
 await assert.rejects(normalizeTemplateImage({...payload,base64:large.toString('base64')}),/could not be read/);
});

test('R51 JPG and WebP are re-encoded into email-friendly raster formats',async()=>{
 for(const [format,mimeType]of [['jpeg','image/jpeg'],['webp','image/webp']]){
  const raw=await sharp({create:{width:80,height:60,channels:3,background:'#112233'}})[format]().toBuffer();
  const image=await normalizeTemplateImage({filename:'example',mimeType,base64:raw.toString('base64')});
  assert.equal(image.mimeType,'image/jpeg');assert.equal((await sharp(Buffer.from(image.base64,'base64')).metadata()).format,'jpeg');
 }
});

test('R51 publishing origin must be configured, and production requires HTTPS',()=>{
 const old=process.env.APP_URL,override=process.env.TEMPLATE_IMAGE_BASE_URL,env=process.env.NODE_ENV;
 try{
  delete process.env.TEMPLATE_IMAGE_BASE_URL;delete process.env.APP_URL;assert.throws(imagePublicOrigin,/not configured/);
  process.env.APP_URL='https://app.test/path';assert.throws(imagePublicOrigin,/without a path/);
  process.env.APP_URL='http://localhost:3000';process.env.NODE_ENV='production';assert.throws(imagePublicOrigin,/HTTPS/);
  process.env.TEMPLATE_IMAGE_BASE_URL='https://cdn.app.test';assert.equal(imagePublicOrigin(),'https://cdn.app.test');
 }finally{process.env.APP_URL=old;process.env.NODE_ENV=env;if(override===undefined)delete process.env.TEMPLATE_IMAGE_BASE_URL;else process.env.TEMPLATE_IMAGE_BASE_URL=override;}
});

test('R51 workspace limits and decoder concurrency protect other API work',async()=>{
 for(let i=0;i<20;i++)await scoped('template_images',{organizationId:'rate-test'}).create({_id:'rate-'+i});
 assert.equal((await upload(payload,{'x-test-org':'rate-test'})).statusCode,429);
 for(let i=0;i<MAX_WORKSPACE_IMAGES;i++)await scoped('template_images',{organizationId:'limit-test'}).create({_id:'limit-'+i,createdAt:'2000-01-01T00:00:00Z'});
 assert.equal((await upload(payload,{'x-test-org':'limit-test'})).statusCode,400);
 let a,b;const one=withImageUploadSlot('busy',()=>new Promise(r=>a=r)),two=withImageUploadSlot('busy',()=>new Promise(r=>b=r));
 await assert.rejects(withImageUploadSlot('busy',async()=>{}),e=>e.statusCode===429);a();b();await Promise.all([one,two]);
 await withImageUploadSlot('busy',async()=>{});
});

test('R52 local upload uses browser loopback origin and the returned public image is readable',async()=>{
 const r=await upload(payload,{origin:'http://localhost:3000'});assert.equal(r.statusCode,201,r.body);
 const local=r.json();assert.ok(local.url.startsWith('http://localhost:3000/api/v1/public/template-images/'));
 const image=await app.inject(new URL(local.url).pathname);assert.equal(image.statusCode,200);assert.ok(image.rawPayload.length>0);
 assert.equal((await sharp(image.rawPayload).metadata()).format,'png');
});

test('R52 local image origin auto-detection is dev-only and explicit public asset origin wins',()=>{
 const env=process.env.NODE_ENV,override=process.env.TEMPLATE_IMAGE_BASE_URL;
 try{
  delete process.env.TEMPLATE_IMAGE_BASE_URL;process.env.NODE_ENV='development';
  for(const origin of ['http://localhost:3000','http://127.0.0.1:3001','http://[::1]:3000'])assert.equal(imagePublicOrigin({headers:{origin}}),origin);
  assert.equal(imagePublicOrigin({headers:{referer:'http://localhost:3000/dashboard/templates'}}),'http://localhost:3000');
  assert.equal(imagePublicOrigin({headers:{origin:'https://evil.test','x-forwarded-host':'evil.test'}}),'https://app.emavanta.test');
  assert.equal(imagePublicOrigin({headers:{origin:'http://localhost.attacker.test'}}),'https://app.emavanta.test');
  process.env.NODE_ENV='production';assert.equal(imagePublicOrigin({headers:{origin:'http://localhost:3000'}}),'https://app.emavanta.test');
  process.env.NODE_ENV='development';process.env.TEMPLATE_IMAGE_BASE_URL='https://images.emavanta.test';
  assert.equal(imagePublicOrigin({headers:{origin:'http://localhost:3000'}}),'https://images.emavanta.test');
 }finally{process.env.NODE_ENV=env;if(override===undefined)delete process.env.TEMPLATE_IMAGE_BASE_URL;else process.env.TEMPLATE_IMAGE_BASE_URL=override;}
});
