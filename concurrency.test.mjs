import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID, randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtempSync, readFileSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer } from './modu.mjs';

// Use a fresh in-memory server, a random port, and disposable keys for each case.
async function fixture(t, timeout=8000, {secret=randomUUID(),file,clusterToken}={}) {
  const api=randomUUID();
  const server=createServer(api,secret,timeout,file,clusterToken);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  t.after(()=>{server.close();server.closeAllConnections();});
  const mac=s=>createHmac('sha256',secret).update(s).digest('hex');
  async function send(path,body,headers,signal=AbortSignal.timeout(10000)) {
    const result=await fetch(base+path,{
      method:body?'POST':'GET',body,signal,redirect:'error',
      headers:{'Content-Type':'application/json',...headers}
    });
    return {status:result.status,body:await result.json()};
  }
  function request(path,data,signal) {
    return send(path,JSON.stringify(data),{Authorization:'Bearer '+api},signal);
  }
  async function rpc(path,data={},signal) {
    const value={protocol:4,nonce:randomUUID(),ts:Date.now(),...data};
    const raw=JSON.stringify(value);
    const {status,body}=await send(path,raw,{'X-Signature':mac(path+'\n'+raw)},signal);
    if(status!==200)return {status,error:body.error};
    assert.equal(body.signature,mac(value.nonce+'\n'+body.payload));
    return JSON.parse(body.payload);
  }
  const health=async()=>(await request('/health')).body;
  async function until(check) {
    const until=Date.now()+2500;
    do {
      if (check(await health())) return;
      await sleep(10);
    } while(Date.now()<until);
    assert.fail('Timed out waiting for health state');
  }
  const ask=(model,request_id,prompt=request_id,signal)=>request('/v1/chat/completions',
    {model,request_id,messages:[{role:'user',content:prompt}]},signal);
  const poll=signal=>rpc('/bridge/poll',{},signal);
  const result=(job,data)=>rpc('/bridge/result',{id:job.id,...data});
  const complete=(job,thread,answer=job.prompt)=>result(job,{thread,answer});
  // Let the server see the protocol without leaving a pending poll.
  const idle=poll();
  await until(h=>h.parallel);
  const probe=ask('adot',undefined,'ready');
  await complete(await idle,undefined);
  assert.equal((await probe).status,200);
  return {health,until,ask,poll,result,complete,rpc,send,base,api};
}

const clusterPath='/cluster/v1/chat/completions';
const clusterBody=(model,id)=>JSON.stringify({model,request_id:id,messages:[{role:'user',content:'cluster'}]});

test('cluster health discloses only connection state and fails closed while offline',async t=>{
  const token=randomBytes(32).toString('hex');
  assert.throws(()=>createServer(token,randomUUID(),500,undefined,token));
  const server=createServer(randomUUID(),randomUUID(),500,undefined,token);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.close();server.closeAllConnections();});
  const base='http://127.0.0.1:'+server.address().port;
  const r=await fetch(base+'/cluster/health');
  assert.equal(r.status,503);
  assert.deepEqual(await r.json(),{connected:false});
  const offline=await fetch(base+clusterPath,{method:'POST',headers:{'Content-Type':'application/json','X-Modu-Token':token},body:clusterBody('adot','a')});
  assert.equal(offline.status,503);
  assert.equal((await offline.json()).error.code,'disconnected');
});

test('cluster requires one dedicated header and cannot authorize local routes',async t=>{
  const token=randomBytes(32).toString('hex');
  const f=await fixture(t,8000,{clusterToken:token});
  const body=clusterBody('adot','a');
  assert.deepEqual(await f.send('/cluster/health'),{status:200,body:{connected:true}});
  for(const headers of [{},{Authorization:'Bearer '+f.api},{Authorization:'Bearer '+token},
    {'X-Modu-Token':f.api},{'X-Modu-Token':randomBytes(32).toString('hex')},{'X-Modu-Token':token+','+token}]) {
    const response=await f.send(clusterPath,body,headers);
    assert.equal(response.status,401);
    assert.equal(response.body.error.type,'authentication_error');
  }
  const duplicate=await new Promise((resolve,reject)=>{
    httpRequest(f.base+clusterPath,{method:'POST',headers:{'Content-Type':'application/json','X-Modu-Token':[token,token]}},
      r=>{r.resume();resolve(r.statusCode);}).on('error',reject).end(body);
  });
  assert.equal(duplicate,401);
  for(const url of ['/health','/v1/models','/v1/chat/completions','/ask']) {
    assert.equal((await f.send(url,url.endsWith('health')||url.endsWith('models')?undefined:body,
      {'X-Modu-Token':token,Authorization:'Bearer '+token})).status,401);
  }
  assert.equal((await f.send(clusterPath,body,{'X-Modu-Token':token,Origin:'https://example.org'})).status,403);
  assert.equal((await f.send(clusterPath,undefined,{'X-Modu-Token':token})).status,405);
  assert.deepEqual((await f.health()).busy,[]);
});

test('cluster and local request IDs stay independent across restart and token rotation',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'modu-cluster-'));
  const file=pathToFileURL(join(dir,'sessions.json'));
  const secret=randomUUID(), localThread=randomUUID(), clusterThread=randomUUID();
  t.after(()=>{unlinkSync(file);rmdirSync(dir);});
  for(const resumed of [false,true]) {
    const token=randomBytes(32).toString('hex');
    const f=await fixture(t,8000,{secret,file,clusterToken:token});
    const submit=()=>f.send(clusterPath,clusterBody('adot','id'),{'X-Modu-Token':token});
    const local=f.ask('adot','id','local');
    const a=await f.poll();
    const other=submit();
    const b=await f.poll();
    assert.equal(a.thread,resumed?localThread:undefined);
    assert.equal(b.thread,resumed?clusterThread:undefined);
    assert.notEqual(a.scope,b.scope);
    assert.equal(JSON.stringify(b).includes(token),false);
    assert.equal((await submit()).status,409);
    assert.deepEqual(await f.send('/cluster/health'),{status:200,body:{connected:true}});
    await f.complete(b,clusterThread);
    await f.complete(a,localThread);
    for(const [response,answer] of [[await local,'local'],[await other,'cluster']]) {
      assert.equal(response.status,200);
      assert.equal(response.body.session_reused,resumed);
      assert.equal(response.body.choices[0].message.content,answer);
    }
    assert.equal(readFileSync(file,'utf8').includes(token),false);
  }
});

test('late progress and unknown job IDs cannot acknowledge a session binding',async t=>{
  const f=await fixture(t,600);
  const first=f.ask('kakao','late');
  const job=await f.poll();
  assert.equal((await first).status,504);
  const late=await f.result(job,{thread:randomUUID(),progress:true});
  assert.equal(late.ok,false);
  const unknown=await f.complete({id:randomUUID()},randomUUID(),'unknown');
  assert.equal(unknown.ok,false);
  const second=f.ask('kakao','late');
  const fresh=await f.poll();
  assert.equal(fresh.thread,undefined);
  await f.complete(fresh,randomUUID());
  assert.equal((await second).status,200);
});

test('two services can use identical thread IDs, while same-service collision is blocked',async t=>{
  const f=await fixture(t);
  const thread=randomUUID();
  for(const model of ['adot','goover']){
    const request=f.ask(model,'A');
    const job=await f.poll();
    await f.complete(job,thread);
    assert.equal((await request).status,200);
  }
  const bad=f.ask('adot','B');
  const collision=await f.poll();
  await f.complete(collision,thread);
  assert.equal((await bad).status,502);
});

test('a legacy two-column binding remains usable after adding a new session',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'modu-concurrency-'));
  const file=pathToFileURL(join(dir,'sessions.json'));
  const secret=randomUUID(), thread=randomUUID();
  const key=createHmac('sha256',secret).update(JSON.stringify(['adot','old'])).digest('hex');
  writeFileSync(file,JSON.stringify([[key,thread]]),{flag:'wx'});
  t.after(()=>{unlinkSync(file);rmdirSync(dir);});
  const f=await fixture(t,8000,{secret,file});
  const resumed=f.ask('adot','old');
  const oldJob=await f.poll();
  assert.equal(oldJob.thread,thread);
  await f.complete(oldJob,thread);
  assert.equal((await resumed).body.session_reused,true);
  const other=f.ask('goover','new');
  const newJob=await f.poll();
  const otherThread=randomUUID();
  await f.complete(newJob,otherThread);
  assert.equal((await other).status,200);
  const records=JSON.parse(readFileSync(file,'utf8'));
  assert.equal(records.length,2);
  assert.equal(records.find(row=>row[0]===key)?.[1],thread);
  assert.equal(records.find(row=>row[0]!==key)?.[2],'goover');
  const restarted=await fixture(t,8000,{secret,file});
  for (const [model,id,expected] of [['adot','old',thread],['goover','new',otherThread]]) {
    const request=restarted.ask(model,id);
    const job=await restarted.poll();
    assert.equal(job.thread,expected);
    await restarted.complete(job,expected);
    assert.equal((await request).body.session_reused,true);
  }
});

test('a mismatched thread fails without overwriting the active session',async t=>{
  const f=await fixture(t);
  const thread=randomUUID();
  const initial=f.ask('adot','A');
  await f.complete(await f.poll(),thread);
  assert.equal((await initial).status,200);
  const pending=f.ask('adot','A');
  const invalid=await f.complete(await f.poll(),randomUUID(),'unrelated');
  assert.equal(invalid.ok,false);
  assert.equal((await pending).status,502);
  const next=f.ask('adot','A');
  const job=await f.poll();
  assert.equal(job.thread,thread);
  await f.complete(job,thread);
  assert.equal((await next).status,200);
});

test('anonymous calls share one slot per model and run alongside named sessions',async t=>{
  const f=await fixture(t);
  const requests=[f.ask('adot',undefined,'anonymous A'),f.ask('adot','adot','named A'),
    f.ask('goover',undefined,'anonymous B')];
  const jobs=await Promise.all([f.poll(),f.poll(),f.poll()]);
  assert.equal(new Set(jobs.map(job=>job.scope)).size,3);
  assert.equal((await f.ask('adot',undefined,'overlap')).status,409);
  await Promise.all(jobs.map(job=>f.complete(job,job.session?randomUUID():undefined)));
  const replies=await Promise.all(requests);
  assert.deepEqual(replies.map(r=>r.body.choices[0].message.content),['anonymous A','named A','anonymous B']);
  assert.deepEqual(replies.map(r=>r.body.request_id),[undefined,'adot',undefined]);
});

test('36 simultaneous sessions, mixed services and reverse completions, then reuse',async t=>{
  const f=await fixture(t);
  const models=['adot','kakao','goover'];
  const plan=Array.from({length:36},(_,i)=>({model:models[i%3],key:'id-'+Math.floor(i/3)}));
  const records=new Map();
  for(const round of [1,2]){
    const requests=plan.map(({model,key})=>f.ask(model,key,model+'-'+key+'-'+round));
    const jobs=[];
    for(let i=0;i<plan.length;i++){
      const job=await f.poll();
      assert.ok(job, 'all requests must be assigned');
      const thread=records.get(job.scope)??randomUUID();
      if(round===1){
        assert.equal(job.thread,undefined);
        assert.ok(!records.has(job.scope));
        records.set(job.scope,thread);
        if(job.model==='kakao') await f.result(job,{thread,progress:true});
      }else assert.equal(job.thread,thread);
      jobs.push(job);
    }
    assert.equal((await f.health()).busy.length,plan.length);
    assert.equal(new Set(jobs.map(j=>j.scope)).size,plan.length);
    const duplicate=await f.ask('adot','id-2');
    assert.equal(duplicate.status,409);
    await Promise.all(jobs.reverse().map(job=>f.complete(job,records.get(job.scope))));
    const responses=await Promise.all(requests);
    assert.equal(new Set(responses.map(r=>r.body.id)).size,plan.length);
    for(const [index,{status,body}] of responses.entries()){
      const {model,key}=plan[index];
      assert.equal(status,200);
      assert.equal(body.model,model);
      assert.equal(body.request_id,key);
      assert.equal(body.session_reused,round===2);
      assert.equal(body.choices[0].message.content,model+'-'+key+'-'+round);
    }
    assert.deepEqual((await f.health()).busy,[]);
  }
});

test('same scope burst admits only one of 20 clients',async t=>{
  const f=await fixture(t);
  const calls=Array.from({length:20},(_,i)=>f.ask('adot','burst','request-'+i));
  const job=await f.poll();
  const collected=[];
  for(const call of calls) call.then(r=>collected.push(r.status));
  await f.until(()=>collected.length===19);
  assert.ok(collected.every(status=>status===409));
  await f.complete(job,randomUUID());
  const all=await Promise.all(calls);
  assert.equal(all.filter(r=>r.status===200).length,1);
  assert.equal(all.find(r=>r.status===200).body.choices[0].message.content,job.prompt);
});

test('client disconnect before assignment cancels the job; disconnect after assignment keeps the lock',async t=>{
  const f=await fixture(t);
  const before=new AbortController();
  const cancelled=f.ask('goover','X','never sent',before.signal).catch(e=>e);
  await f.until(h=>h.busy.length===1);
  before.abort();
  assert.equal((await cancelled).name,'AbortError');
  await f.until(h=>!h.busy.length);
  const after=new AbortController();
  const dropped=f.ask('goover','X','assigned',after.signal).catch(e=>e);
  const active=await f.poll();
  assert.equal(active.prompt,'assigned');
  after.abort();
  assert.equal((await dropped).name,'AbortError');
  assert.equal((await f.ask('goover','X')).status,409);
  const id=randomUUID();
  await f.complete(active,id);
  const again=f.ask('goover','X');
  const resumed=await f.poll();
  assert.equal(resumed.thread,id);
  await f.complete(resumed,id);
  assert.equal((await again).status,200);
});

test('timeout after progress preserves the address and ignores late completions',async t=>{
  const f=await fixture(t,600);
  const first=f.ask('kakao','A');
  const job=await f.poll();
  const thread=randomUUID();
  await f.result(job,{thread,progress:true});
  assert.equal((await first).status,504);
  const second=f.ask('kakao','A','new');
  const next=await f.poll();
  assert.equal(next.thread,thread);
  await f.complete(job,randomUUID(),'late');
  assert.equal((await f.ask('kakao','A')).status,409);
  await f.complete(next,thread);
  assert.equal((await second).body.choices[0].message.content,'new');
});

test('failed Kakao opener unlocks waiting requests; duplicate thread never leaks its answer',async t=>{
  const f=await fixture(t);
  const first=f.ask('kakao','A');
  const failed=await f.poll();
  const second=f.ask('kakao','B');
  const waiting=f.poll();
  await f.until(h=>h.busy.length===2);
  await f.result(failed,{error:'mock failure'});
  assert.equal((await first).status,502);
  const job=await waiting;
  assert.equal(job.prompt,'B');
  const thread=randomUUID();
  await f.complete(job,thread);
  assert.equal((await second).status,200);
  const third=f.ask('kakao','A');
  const collision=await f.poll();
  await f.complete(collision,thread,'wrong answer');
  const rejected=await third;
  assert.equal(rejected.status,502);
  assert.equal(rejected.body.choices,undefined);
  const recovered=f.ask('kakao','A');
  const fresh=await f.poll();
  assert.equal(fresh.thread,undefined);
  await f.complete(fresh,randomUUID());
  assert.equal((await recovered).status,200);
});

test('signed result replay cannot satisfy a second request',async t=>{
  const f=await fixture(t);
  const pending=f.ask('adot','X');
  const job=await f.poll();
  const reply={id:job.id,nonce:randomUUID(),thread:randomUUID(),answer:'first'};
  await f.rpc('/bridge/result',reply);
  assert.equal((await pending).status,200);
  const other=f.ask('adot','Y');
  const next=await f.poll();
  const replay=await f.rpc('/bridge/result',{...reply,id:next.id});
  assert.equal(replay.status,403);
  await f.complete(next,randomUUID(),'second');
  assert.equal((await other).body.choices[0].message.content,'second');
});
