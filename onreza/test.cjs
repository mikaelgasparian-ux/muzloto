'use strict';
const assert=require('node:assert/strict');
const {randomBytes,createHash}=require('node:crypto');
const {createApp,initial,change}=require('./server.cjs');
const token=randomBytes(32).toString('hex'),hash=createHash('sha256').update(token).digest('hex');
let doc=initial(),q=Promise.resolve();
const store={
 read:async()=>structuredClone(doc),
 mutate:(p,h)=>{
  const task=q.then(()=>{
   const r=change(structuredClone(doc),p,h);
   if(r.modified)doc=r.d;
   return structuredClone(r);
  });
  q=task.catch(()=>{});return task
 }
};
const server=createApp(store,hash);
server.listen(0,'127.0.0.1',async()=>{
 const base='http://127.0.0.1:'+server.address().port;
 const call=async(p)=>{
  const r=await fetch(base+'/api',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(p)});
  return {status:r.status,...await r.json()}
 };
 const uid=i=>i.toString(16).padStart(32,'0');
 const host=(action,body={})=>call({action,id:token,version:doc.version,op:randomBytes(16).toString('hex'),...body});
 const guest=(id,action,body={})=>call({id:uid(id),action,generation:doc.generation,...body});
 try{
  assert.equal((await fetch(base+'/')).status,200);
  assert.equal((await fetch(base+'/api',{method:'OPTIONS',headers:{Origin:'null'}})).headers.get('Access-Control-Allow-Origin'),'*');
  assert.equal((await call({id:uid(1),action:'new'})).status,403);
  const claims=await Promise.all(Array.from({length:120},(_,i)=>guest(i+1,'claim',{ticket:1})));
  assert.equal(claims.filter(v=>v.mine===1).length,1);
  const winner=claims.findIndex(v=>v.mine===1)+1;
  assert.equal((await guest(winner,'claim',{ticket:2})).mine,1);
  const others=Array.from({length:120},(_,i)=>i+1).filter(i=>i!==winner);
  const responses=await Promise.all(others.map((id,i)=>guest(id,'claim',{ticket:i+2})));
  assert.equal(responses.filter(v=>v.mine).length,119);
  assert.equal((await host('host')).taken.length,120);
  const watches=Array.from({length:120},(_,i)=>guest(i+1,'watch',{rev:doc.rev}));
  await new Promise(r=>setTimeout(r,150));
  const first=await host('sync',{now:17,paused:false,songs:[]});assert.equal(first.now,17);
  assert((await Promise.all(watches)).every(v=>v.now===17));
  await host('sync',{now:17,paused:true,songs:[]});
  assert.equal((await guest(winner,'watch')).paused,true);
  const op=randomBytes(16).toString('hex'),version=doc.version;
  await host('sync',{op,now:null,paused:false,songs:[17]});
  assert.deepEqual((await guest(winner,'watch')).songs,[17]);
  assert.equal((await host('sync',{op,version,now:null,songs:[17]})).conflict,false);
  assert.equal(doc.version,version+1);
  assert.equal((await host('sync',{version,now:null,songs:[3]})).conflict,true);
  assert.equal((await host('reset')).taken.length,120);
  assert.equal((await host('new')).taken.length,0);
  assert.equal((await guest(winner,'watch')).mine,null);
  assert.equal((await guest(winner,'claim',{generation:1,ticket:1})).mine,null);
  console.log('PASS: 120 concurrent claims, 120 watches, unique tickets, host auth, version conflicts, duplicate retries, pause/stop, reset and new round.');
 }catch(e){console.error(e);process.exitCode=1}
 finally{server.closeAllConnections();server.close()}
});
