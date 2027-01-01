'use strict';
const http=require('node:http');
const {createHash,timingSafeEqual}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const ticket=fs.readFileSync(path.join(__dirname,'ticket.html'));
const valid=(n,max=Number.MAX_SAFE_INTEGER)=>Number.isInteger(n)&&n>=1&&n<=max;
const hex=(s,n)=>typeof s==='string'&&s.length===n&&/^[a-f0-9]+$/.test(s);
const initial=()=>({version:1,rev:1,epoch:1,generation:1,now:null,paused:false,songs:[],owners:{},op:null,catalog:{},theme:'newyear'});
function change(d,p,host){
 const a=p.action;
 let modified=false,conflict=false;
 if(a==='claim'){
  if(!valid(p.ticket,120))return {error:400};
  if(p.generation===d.generation&&!Object.hasOwn(d.owners,p.id)&&!Object.values(d.owners).includes(p.ticket)){
   d.owners[p.id]=p.ticket;modified=true
  }
 }else if(host&&a!=='host'){
  if(!hex(p.op,32))return {error:400};
  if(p.op!==d.op){
   if(p.version!==d.version)conflict=true;
   else{
    if(a==='new'&&!p.catalog){d.catalog={};d.theme='newyear'}
     if((a==="new"||a==="sync")&&p.catalog&&typeof p.catalog==='object'&&!Array.isArray(p.catalog)){
      const entries=Object.entries(p.catalog).filter(([id,t])=>valid(Number(id))&&t&&typeof t==='object');
      d.catalog=Object.fromEntries(entries.map(([id,t])=>[String(Number(id)),{title:String(t.title||'').slice(0,200),artist:String(t.artist||'').slice(0,200),startAt:Number.isFinite(Number(t.startAt))?Math.max(0,Number(t.startAt)):0,endAt:Number.isFinite(Number(t.endAt))?Math.max(0,Number(t.endAt)):0}]));
     }
     if(typeof p.theme==='string'&&/^[a-z-]{1,32}$/.test(p.theme))d.theme=p.theme;
    if(a==='sync'){
     if(!Array.isArray(p.songs)||!p.songs.every(n=>valid(n))||(p.now!==null&&!valid(p.now)))return {error:400};
     d.songs=[...new Set([...d.songs,...p.songs])].sort((a,b)=>a-b);
     d.now=p.now;d.paused=p.now!==null&&p.paused===true
    }else{
     d.songs=[];d.now=null;d.paused=false;d.epoch++;
     if(a==='new'){d.deck=p.deck===3?3:2;d.owners={};d.generation++}
    }
    d.version++;d.op=p.op;modified=true
   }
  }
 }
 if(modified)d.rev++;
 return {d,modified,conflict}
}
function snapshot(d,p,host=false,conflict=false){
 const v={deck:d.deck||0,rev:d.rev,epoch:d.epoch,generation:d.generation,now:d.now,paused:d.paused,songs:d.songs,taken:Object.values(d.owners),mine:host?null:(d.owners[p.id]||null),catalog:d.catalog||{},theme:d.theme||'newyear'};
 if(host)Object.assign(v,{version:d.version,conflict});
 return v
}
function pgStore(){
 if(!process.env.DATABASE_URL)throw Error('DATABASE_URL missing');
 const {Pool}=require('pg');
 const pool=new Pool({connectionString:process.env.DATABASE_URL,max:5,connectionTimeoutMillis:10000,idleTimeoutMillis:15000});
 pool.on('error',()=>console.error('Database connection interrupted'));
 let init;
 async function ready(){
  if(!init)init=(async()=>{
   await pool.query('CREATE TABLE IF NOT EXISTS muzloto_onreza_v1 (id integer PRIMARY KEY CHECK(id=1), doc jsonb NOT NULL)');
   await pool.query('INSERT INTO muzloto_onreza_v1 (id,doc) VALUES (1,$1) ON CONFLICT (id) DO NOTHING',[JSON.stringify(initial())]);
  })().catch(e=>{init=null;throw e});
  await init
 }
 return {
  async read(){await ready();return (await pool.query('SELECT doc FROM muzloto_onreza_v1 WHERE id=1')).rows[0].doc},
  async mutate(p,host){
   await ready();
   const c=await pool.connect();
   try{
    await c.query('BEGIN');
    const d=(await c.query('SELECT doc FROM muzloto_onreza_v1 WHERE id=1 FOR UPDATE')).rows[0].doc;
    const r=change(d,p,host);
    if(r.modified)await c.query('UPDATE muzloto_onreza_v1 SET doc=$1 WHERE id=1',[JSON.stringify(r.d)]);
    await c.query('COMMIT');
    return r
   }catch(e){try{await c.query('ROLLBACK')}catch{};throw e}finally{c.release()}
  }
 }
}
function createApp(store,hostHash){
 if(!hex(hostHash,64))throw Error('HOST_KEY_SHA256 missing or malformed');
 let cached=null,readAt=0,reading=null,watches=0;
 function setCache(d){if(!cached||d.rev>=cached.rev){cached=d;readAt=Date.now()}return cached}
 async function read(force=false){
  if(!force&&cached&&Date.now()-readAt<850)return cached;
  if(!reading)reading=store.read().then(setCache).finally(()=>{reading=null});
  return reading
 }
 function isHost(id){return hex(id,64)&&timingSafeEqual(createHash('sha256').update(id).digest(),Buffer.from(hostHash,'hex'))}
 const server=http.createServer(async(req,res)=>{
  res.setHeader('Access-Control-Allow-Origin','*');
  res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers','Content-Type');
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','no-referrer');
  function reply(status,body,type='application/json; charset=utf-8'){
   if(res.destroyed||res.writableEnded)return;
   res.writeHead(status,{'Content-Type':type});
   res.end(Buffer.isBuffer(body)?body:JSON.stringify(body))
  }
  const route=req.url?.split('?')[0];
  if(req.method==='OPTIONS'&&route==='/api')return reply(204,Buffer.alloc(0));
  if(req.method==='GET'){
   if(route==='/'||route==='/index.html')return reply(200,ticket,'text/html; charset=utf-8');
   if(route==='/health')return reply(200,{ok:true,version:'onreza-2'});
   return reply(404,{error:'not found'})
  }
  if(req.method!=='POST'||route!=='/api')return reply(404,{error:'not found'});
  let p;
  try{
   if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return reply(415,{error:'json required'});
   const chunks=[];let len=0;
   for await(const chunk of req){len+=chunk.length;if(len>8388608)return reply(413,{error:'too large'});chunks.push(chunk)}
   p=JSON.parse(Buffer.concat(chunks).toString('utf8'));
   if(!p||typeof p!=='object'||Array.isArray(p))return reply(400,{error:'invalid payload'})
  }catch{return reply(400,{error:'invalid json'})}
  const host=['host','sync','reset','new'].includes(p.action);
  if(host?!isHost(p.id):(!['watch','claim'].includes(p.action)||!hex(p.id,32)))return reply(403,{error:'forbidden'});
  try{
   if(p.action==='host')return reply(200,snapshot(await read(true),p,true));
   if(p.action==='watch'){
    let d=await read();
    if(d.rev===p.rev){
     if(watches>=350)return reply(503,{error:'busy'});
     watches++;
     const until=Date.now()+9500;
     try{
      while(!res.destroyed&&Date.now()<until&&d.rev===p.rev){await sleep(650+Math.random()*180);if(!res.destroyed)d=await read()}
     }finally{watches--}
     if(d.rev===p.rev)return reply(200,{same:true})
    }
    return reply(200,snapshot(d,p))
   }
   const r=await store.mutate(p,host);
   if(r.error)return reply(r.error,{error:'invalid action'});
   setCache(r.d);
   return reply(200,snapshot(r.d,p,host,r.conflict))
  }catch(e){console.error('Game database request failed',e.code||e.name);reply(503,{error:'database unavailable'})}
 });
 server.requestTimeout=30000;
 return server
}
module.exports={createApp,initial,change,snapshot};
if(require.main===module){
 const server=createApp(pgStore(),process.env.HOST_KEY_SHA256);
 server.listen(Number(process.env.PORT)||8080,'0.0.0.0',()=>console.log('Muzloto ONREZA ready'))
}
