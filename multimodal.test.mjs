import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac, randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {createServer} from './modu.mjs';
import {prepareImages} from './images.mjs';

// Only ephemeral loopback listeners and a simulated, signed extension.
const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const payload=png.split(',')[1];
const img=(url=png,detail)=>({type:'image_url',image_url:{url,detail}});
const txt=text=>({type:'text',text});
const message=(content,role='user')=>({role,content});
const body=(content,model='adot')=>({model,messages:[message(content)]});
const path='/v1/chat/completions';

async function fixture(t) {
  const key=randomUUID(),bridgeKey=randomUUID();
  const server=createServer(key,bridgeKey,2000);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.close();server.closeAllConnections();});
  const base='http://127.0.0.1:'+server.address().port;
  const headers={Authorization:'Bearer '+key,'Content-Type':'application/json'};
  const health=async()=> (await fetch(base+'/health',{headers})).json();
  const jobs=[];
  async function bridge(endpoint,data={}) {
    const nonce=randomUUID();
    const raw=JSON.stringify({protocol:4,nonce,ts:Date.now(),...data});
    const mac=text=>createHmac('sha256',bridgeKey).update(text).digest('hex');
    const res=await fetch(base+endpoint,{method:'POST',body:raw,
      headers:{'Content-Type':'application/json','X-Signature':mac(endpoint+'\n'+raw)}});
    assert.equal(res.status,200);
    const answer=await res.json();
    assert.equal(answer.signature,mac(nonce+'\n'+answer.payload));
    return JSON.parse(answer.payload);
  }
  const send=data=>fetch(base+path,{method:'POST',headers,body:JSON.stringify(data)});
  let poll=bridge('/bridge/poll');
  poll.catch(()=>{}); // fixture closes idle long-poll connections during teardown
  for(let i=0;i<60 && !(await health()).parallel;i++) await sleep(10);
  assert.equal((await health()).parallel,true);
  async function accept(data,result={answer:'OK'}) {
    const response=send(data);
    const job=await Promise.race([poll,response.then(r=>{throw Error('early HTTP '+r.status);})]);
    jobs.push(job);
    poll=bridge('/bridge/poll');
    poll.catch(()=>{});
    await bridge('/bridge/result',{id:job.id,...result});
    const res=await response;
    return {job,status:res.status,json:await res.json()};
  }
  async function reject(data,status=400) {
    const res=await send(data);
    const detail=await res.json();
    assert.equal(res.status,status,JSON.stringify(detail));
    assert.ok(detail.error?.message);
    assert.ok(!detail.choices);
    assert.deepEqual((await health()).busy,[]);
  }
  return {accept,reject,jobs};
}

test('multimodal content with multiple text blocks, image-only prompts and detail hints',async t=>{
  const {accept}=await fixture(t);
  for (const detail of [undefined,'auto','low','high']) {
    const r=await accept(body([txt('질문 🌐'),img(png,detail),txt('다음 줄')],'kakao'));
    assert.equal(r.status,200);
    assert.equal(r.job.prompt,'질문 🌐\n다음 줄');
    assert.equal(r.job.images.length,1);
    assert.equal(r.job.images[0].data,payload);
    assert.equal(r.job.images[0].mime,'image/png');
    assert.equal(r.job.images[0].size,Buffer.from(payload,'base64').length);
    assert.equal(r.json.choices[0].message.content,'OK');
  }
  const only=await accept(body([img(),img(),img(),img()]));
  assert.equal(only.job.images.length,4);
  assert.ok(only.job.prompt.trim());
  assert.ok(!only.job.prompt.includes('base64'));
});

test('misplaced images, attachment count limits and incompatible models do not send a partial prompt',async t=>{
  const {reject,accept,jobs}=await fixture(t);
  await reject(body([txt('ignored'),img()],'goover'),422);
  await reject(body([img(),img()],'kakao'));
  await reject(body(Array.from({length:5},()=>img())));
  await reject(body([img(),txt('ignored'),img('data:image/png;base64,AAAA')]));
  for(const role of ['assistant','developer','system','tool']) {
    await reject({model:'adot',messages:[message([img()],role),message('질문')]});
  }
  await reject({model:'adot',messages:[message([img()]),message('follow-up')]});
  assert.equal((await accept(body([txt('정상'),img()]))).job.prompt,'정상');
  assert.equal(jobs.length,1);
});

test('reject incomplete image parts, empty inputs, unsupported modalities and malformed detail values',async t=>{
  const {reject,accept}=await fixture(t);
  for(const part of [
    null,{},[],{type:'text'},{type:'text',text:4},{type:'input_audio',input_audio:{}},
    {type:'image_url'},{type:'image_url',image_url:null},{type:'image_url',image_url:png},
    {type:'image_url',image_url:{}},img(null),img(4),img(false),img([]),img({}),img(''),img('  '),
    {...img(),detail:'low'},{...img(),image_url:{url:png,unknown:true}},{...txt('문장'),image_url:{url:png}}
  ]) await reject(body([txt('이미지 확인'),part]));
  for (const detail of [null,'','medium','HIGH',3,false,['auto'],{}])
    await reject(body([img(png,detail)]));
  for (const content of [null,undefined,{},[],[txt('   ')],false]) await reject(body(content));
  await reject({...body([img()]),n:2});
  await reject({...body([img()]),modalities:['text','audio']});
  assert.equal((await accept(body([txt('다시 호출')]))).job.images.length,0);
});

test('invalid image encoding, MIME and non-HTTPS URLs fail without sending text',async t=>{
  const {reject,accept}=await fixture(t);
  for (const src of [
    'file:///sample.png','http://example.invalid/i.png','https://localhost/p.png',
    'https://name:password@example.invalid/a.jpg','https://[::1]/i.png',
    'data:image/png;base64,','data:image/png;base64,ABC%',png+'=',png+'!',png+'\n',
    png.replace('image/png','image/jpeg'),png.replace('image/png','image/webp'),
    png.replace('image/png','image/svg+xml'),png.replace('base64','binary'),
    png.replace('image/png','application/octet-stream'),'data:image/png;base64,AAAA'
  ]) await reject(body([txt('텍스트만 전송 금지'),img(src)]));
  const unpadded=await accept(body([img(png.replace(/=+$/,''))]));
  assert.equal(unpadded.job.images[0].data,payload);
});

test('image failures release session reservations and continuation sends only the latest attachment',async t=>{
  const {accept}=await fixture(t);
  const first={...body([img(),txt('첫 질문')]),request_id:'사진'};
  const failure=await accept(first,{error:'upload failed'});
  assert.equal(failure.status,502);
  assert.ok(!failure.json.choices);
  const thread='test-photo-thread';
  const created=await accept(first,{answer:'OK',thread});
  assert.equal(created.json.session_reused,false);
  for(const parts of [[txt('추가 질문')],[img(),txt('추가 질문'),img()]]) {
    const data={...first,messages:[...first.messages,message('OK','assistant'),message(parts)]};
    const next=await accept(data,{answer:'OK',thread});
    assert.equal(next.job.thread,thread);
    assert.equal(next.json.session_reused,true);
    assert.equal(next.job.prompt,'추가 질문');
    assert.equal(next.job.images.length,parts.length-1);
  }
});

test('per-file and aggregate image byte caps are enforced before browser dispatch',async()=>{
  const makeImage=n=>{
    const bytes=Buffer.alloc(n);
    Buffer.from(payload,'base64').copy(bytes);
    return 'data:image/png;base64,'+bytes.toString('base64');
  };
  const max=5*1024*1024;
  const atCap=makeImage(max);
  assert.deepEqual((await prepareImages('adot',[atCap,atCap])).map(i=>i.size),[max,max]);
  await assert.rejects(prepareImages('adot',[makeImage(max+1)]),{status:413});
  await assert.rejects(prepareImages('adot',[atCap,atCap,png]),{status:413});
});
