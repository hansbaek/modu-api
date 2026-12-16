import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHmac, randomUUID, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { createServer } from './modu.mjs';
import { interact } from './extension/page.js';

const sites={
  adot:['https://all.adot.ai/modu/home',
    '<div class="modu-chat-input__pill"><textarea class="modu-chat-input__field"></textarea><button class="modu-chat-input__send" aria-label="전송 버튼"></button></div>'],
  kakao:['https://ai4all.kakao.com/',
    '<div role="dialog" aria-label="프로모션 안내" class="promotion-banner-dialog"><button aria-label="닫기"></button></div><div hidden><textarea class="chat-composer-input"></textarea></div><div class="chat-composer-box"><textarea class="chat-composer-input"></textarea><button aria-label="전송"></button></div>'],
  goover:['https://modu.goover.ai/',
    '<form><textarea aria-label="질문 입력"></textarea><button type="submit" aria-label="전송"></button></form>']
};
const sent=[];
function makePage(model) {
  const [url,html]=sites[model];
  const dom=new JSDOM(html,{url,runScripts:'outside-only'});
  const w=dom.window, d=w.document;
  w.HTMLElement.prototype.getBoundingClientRect=function(){return {width:this.closest('[hidden]')?0:10,height:10};};
  Object.defineProperty(w.HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
  const close=d.querySelector('button[aria-label="닫기"]');
  if (close) close.onclick=()=>close.parentElement.remove();
  const btn=d.querySelector('button[aria-label^="전송"]');
  btn.disabled=true;
  const box=d.querySelectorAll('textarea')[d.querySelectorAll('textarea').length-1];
  box.oninput=()=>{btn.disabled=false;};
  btn.onclick=e=>{
    e.preventDefault();
    sent.push({model,prompt:box.value});
    const q=box.value;
    const expected='완료 '+model+(q.startsWith('분리-')?' '+q:'');
    const render=(done)=>{
      const reply=done?expected:'부분 답변';
      if(model==='adot') {
        d.body.innerHTML='<main class="modu-chat__body"><div class="modu-user-bubble"><p class="modu-user-bubble__text"></p></div><div class="modu-message-list__flow"><div class="modu-md">'+reply+'</div></div>'+(done?'<div class="modu-message-list__time">오후</div>':'')+'</main>';
        d.querySelector('.modu-user-bubble__text').textContent=q;
      } else if(model==='kakao') {
        d.body.innerHTML='<ai-chatkit></ai-chatkit>';
        const root=d.querySelector('ai-chatkit').attachShadow({mode:'open'});
        root.innerHTML='<div class="chat_block user_bubble"><p class="bubble_message"></p></div><div class="chat_block align_stretch"><div class="chat_item"><div class="response_block">'+reply+'</div></div>'+(done?'<button aria-label="답변 복사"></button>':'')+'</div>';
        root.querySelector('.bubble_message').textContent=q;
      } else {
        d.body.innerHTML='<main><section data-slot="turn" data-latest="true"><div data-slot="user-bubble" data-reading="true"></div><div data-slot="answer"><div data-slot="answer-markdown" data-reading="true"><p>'+reply+'</p></div></div><button>추천 질문</button>'+(done?'<button aria-label="복사"></button>':'')+'<p>출처 목록</p></section></main>';
        d.querySelector('[data-slot="user-bubble"]').textContent=q;
      }
    };
    render(false);
    w.setTimeout(()=>render(true),1900);
  };
  return {dom,box,execute:w.eval('('+interact.toString()+')')};
}

test('draft and expired request cannot be submitted',async()=>{
  const {dom,box,execute}=makePage('adot');
  try {
    const req={model:'adot',phase:'prepare',url:sites.adot[0],prompt:'새 질문',deadline:Date.now()+30000};
    box.value='초안';
    assert.match((await execute(req)).error,/작성/);
    assert.equal(box.value,'초안');
    box.value='';
    assert.ok((await execute({...req,deadline:0})).error);
    assert.equal(sent.length,0);
  } finally {dom.window.close();}
});

test('does not return another turn or an unfinished response',async()=>{
  for(const model of Object.keys(sites)) {
    const {dom,execute}=makePage(model);
    try {
      const payload={model,phase:'answer',url:sites[model][0],prompt:'새 요청',deadline:Date.now()+30000};
      const d=dom.window.document;
      if(model==='adot') {
        d.body.innerHTML='<main class="modu-chat__body"><div class="modu-user-bubble"><p class="modu-user-bubble__text">다른 요청</p></div><div class="modu-message-list__flow"><div class="modu-md">이전 내용</div></div><div class="modu-message-list__time">시간</div></main>';
      } else if(model==='kakao') {
        d.body.innerHTML='<ai-chatkit></ai-chatkit>';
        d.querySelector('ai-chatkit').attachShadow({mode:'open'}).innerHTML='<div class="chat_block user_bubble"><p class="bubble_message">다른 요청</p></div>';
      } else {
        d.body.innerHTML='<main><section data-slot="turn" data-latest="true"><div data-slot="user-bubble">다른 요청</div></section></main>';
      }
      const result=await execute(payload);
      assert.ok(result.error);
      assert.equal(result.text,undefined);
      d.body.insertAdjacentHTML('beforeend','<button aria-label="답변 생성 중단"></button>');
      assert.equal((await execute({...payload,prompt:'다른 요청'})).busy,true);
    } finally {dom.window.close();}
  }
});

test('real HTTP, signed worker, simulated Chrome tabs and DOM',async t=>{
  const api=randomBytes(32).toString('hex'), bridge=randomBytes(32).toString('hex');
  const server=createServer(api,bridge,12000);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const nativeFetch=globalThis.fetch, tabs=new Map();
  let start, next=1;
  t.after(()=>{
    globalThis.fetch=nativeFetch;
    server.close();
    server.closeAllConnections();
    for(const tab of tabs.values()) tab.dom.window.close();
  });
  const request=(path,data,headers={})=>nativeFetch(base+path,{
    headers:{Authorization:'Bearer '+api,'Content-Type':'application/json',...headers},
    method:data?'POST':'GET',body:data?JSON.stringify(data):undefined
  });
  assert.equal((await request('/health',null,{Authorization:'bad'})).status,401);
  assert.equal((await request('/health',null,{Origin:'https://example.org'})).status,403);
  assert.equal((await request('/v1/models')).status,200);
  assert.equal((await request('/bridge/poll',{ts:Date.now(),nonce:'fake'})).status,403);
  assert.equal((await request('/ask',{model:'bad',prompt:'x'})).status,400);
  assert.equal((await request('/ask',{model:'adot',prompt:'x'})).status,503);
  assert.equal((await request('/v1/chat/completions',{model:'adot',messages:[],stream:true})).status,400);
  const event={addListener(){}};
  globalThis.chrome={
    runtime:{getURL:()=> 'local-config',onStartup:event,onInstalled:{addListener(f){start=f;}}},
    alarms:{create(){},onAlarm:event},action:{setBadgeText(){},onClicked:event},
    tabs:{
      async create({url,active}){
        assert.equal(active,false);
        const model=Object.keys(sites).find(k=>sites[k][0]===url);
        const id=next++;
        tabs.set(id,{...makePage(model),id,url,status:'complete',active});
        return {id};
      },
      async get(id){return tabs.get(id);},
      async remove(id){tabs.get(id).dom.window.close(); tabs.delete(id);}
    },
    scripting:{async executeScript({target,args}){
      const page=tabs.get(target.tabId);
      const result=await page.execute(args[0]);
      if (result.sent && args[0].model==='adot') page.url='https://all.adot.ai/modu/chat/test-session-'+page.id;
      return [{result}];
    }}
  };
  globalThis.fetch=(url,opts)=>{
    if(url==='local-config') return Promise.resolve(Response.json({key:bridge}));
    assert.ok(url.startsWith('http://127.0.0.1:18765/bridge/'));
    return nativeFetch(base+new URL(url).pathname,opts);
  };
  await import('./extension/worker.js');
  await start();
  for(let i=0;i<40;i++){
    if((await (await request('/health')).json()).connected) break;
    await sleep(50);
  }
  assert.ok((await (await request('/health')).json()).connected);
  const prompt='한글\n두 번째 줄';
  const jobs=[
    request('/ask',{model:'adot',prompt}),
    request('/v1/chat/completions',{model:'kakao',messages:[{role:'system',content:'간단히'},{role:'user',content:prompt}]}),
    request('/ask',{model:'goover',prompt})
  ];
  await sleep(400);
  assert.equal((await request('/ask',{model:'adot',prompt})).status,409);
  const [a,k,g]=await Promise.all(jobs.map(async r=>(await r).json()));
  assert.equal(a.answer,'완료 adot',JSON.stringify(a));
  assert.equal(k.choices?.[0]?.message.content,'완료 kakao',JSON.stringify(k));
  assert.equal(g.answer,'완료 goover',JSON.stringify(g));
  assert.equal(tabs.size,0);
  assert.equal(sent.length,3);
  assert.equal(sent.find(s=>s.model==='goover').prompt,prompt);
  assert.ok(sent.find(s=>s.model==='kakao').prompt.includes('[user]\n'+prompt));
  await t.test('two IDs on one service use separate tabs, duplicate ID is rejected',async()=>{
    const pair=[
      request('/ask',{model:'adot',request_id:'A',prompt:'분리-A'}),
      request('/v1/chat/completions',{model:'adot',messages:[{role:'user',content:'분리-B'}]},{'X-Request-ID':'B'})
    ];
    for(let n=0;n<40 && tabs.size<2;n++) await sleep(50);
    assert.equal(tabs.size,2);
    const duplicate=await request('/ask',{model:'adot',prompt:'중복'},{'X-Request-ID':'A'});
    assert.equal(duplicate.status,409);
    assert.equal((await duplicate.json()).error.code,'busy');
    const responses=await Promise.all(pair);
    assert.deepEqual(responses.map(r=>r.status),[200,200]);
    const times=header=>responses.map(r=>Number(r.headers.get(header)));
    assert.ok(Math.min(...times('x-modu-completed-at-ms'))>Math.max(...times('x-modu-submitted-at-ms')));
    const [first,second]=await Promise.all(responses.map(r=>r.json()));
    assert.equal(first.answer,'완료 adot 분리-A');
    assert.equal(second.choices[0].message.content,'완료 adot 분리-B');
    assert.deepEqual([first.request_id,second.request_id],['A','B']);
    assert.equal(sent.length,5);
    assert.equal(tabs.size,0);
  });
});

const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1mQAAAAASUVORK5CYII=';
test('session A/B/A survives restart, isolates models, forwards only the last turn and validates images',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'modu-test-'));
  const file=pathToFileURL(join(dir,'sessions.json'));
  const api=randomUUID(), secret=randomUUID();
  let server,base;
  const start=async()=>{
    server=createServer(api,secret,4000,file);
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    base='http://127.0.0.1:'+server.address().port;
  };
  const stop=()=>{server.close();server.closeAllConnections();};
  t.after(()=>{stop();try {unlinkSync(file);} catch{} rmdirSync(dir);});
  await start();
  const request=(path,data,extra={})=>fetch(base+path,{method:'POST',headers:{Authorization:'Bearer '+api,'Content-Type':'application/json',...extra},body:JSON.stringify(data)});
  const bridge=async(path,data)=>{
    const value={protocol:4,ts:Date.now(),nonce:randomUUID(),...data};
    const signature=createHmac('sha256',secret).update(path+'\n'+JSON.stringify(value)).digest('hex');
    const res=await request(path,value,{'X-Signature':signature});
    assert.equal(res.status,200);
    return JSON.parse((await res.json()).payload);
  };
  const send=async (request_id,model,thread,expected,withImage=false)=>{
    const waiting=bridge('/bridge/poll');
    for(let i=0;i<50;i++){
      const health=await (await fetch(base+'/health',{headers:{Authorization:'Bearer '+api}})).json();
      if(health.sessions) break;
      await sleep(10);
    }
    const content=[{type:'text',text:'지금 질문'}];
    if(withImage) content.push({type:'image_url',image_url:{url:png}});
    const data={model,messages:[{role:'user',content:'이전 질문'},{role:'assistant',content:'이전 답변'},{role:'user',content}]};
    if(!expected && request_id) data.request_id=request_id;
    const response=request('/v1/chat/completions',data,expected?{'X-Request-ID':request_id}:{});
    const job=await waiting;
    assert.equal(job.thread,expected?thread:undefined);
    assert.equal(job.session,!!request_id);
    assert.equal(job.images.length,withImage?1:0);
    assert.equal(job.prompt.includes('이전 질문'),!expected);
    if(expected) assert.equal(job.prompt,'지금 질문');
    if(request_id) await bridge('/bridge/result',{id:job.id,progress:true,thread});
    await bridge('/bridge/result',{id:job.id,thread,answer:'OK'});
    const result=await (await response).json();
    assert.equal(result.request_id,request_id);
    assert.equal(result.session_reused,request_id?expected:undefined);
    assert.equal(result.choices[0].message.content,'OK');
  };
  await send('sessionA','kakao','thread-1111',false,true);
  await send('sessionB','kakao','thread-2222',false);
  await send('sessionA','adot','thread-3333',false);
  stop();
  await start();
  await send('sessionA','kakao','thread-1111',true,true);
  await send('sessionA','adot','thread-3333',true);
  await send(undefined,'adot',undefined,false);
  await t.test('parallel Kakao creation waits for the first address, not the first answer',async()=>{
    const ask=id=>request('/ask',{model:'kakao',request_id:id,prompt:id});
    const a=ask('fresh1');
    const first=await bridge('/bridge/poll');
    const b=ask('fresh2');
    const pending=bridge('/bridge/poll');
    assert.equal(await Promise.race([pending,sleep(120).then(()=>false)]),false);
    await bridge('/bridge/result',{id:first.id,thread:'fresh-thread-1',progress:true});
    const second=await pending;
    assert.equal(second.prompt,'fresh2');
    await bridge('/bridge/result',{id:second.id,thread:'fresh-thread-2',answer:'second'});
    assert.equal((await (await b).json()).answer,'second');
    await bridge('/bridge/result',{id:first.id,thread:'fresh-thread-1',answer:'first'});
    assert.equal((await (await a).json()).answer,'first');
  });
  await t.test('resumed chats finish in reverse order and release only their own slot',async()=>{
    const ask=id=>request('/ask',{model:'kakao',request_id:id,prompt:'질문-'+id});
    const a=ask('sessionA');
    const first=await bridge('/bridge/poll');
    const b=ask('sessionB');
    const second=await bridge('/bridge/poll');
    assert.notEqual(first.scope,second.scope);
    assert.equal(first.thread,'thread-1111');
    assert.equal(second.thread,'thread-2222');
    await bridge('/bridge/result',{id:second.id,thread:second.thread,answer:'B'});
    assert.equal((await (await b).json()).answer,'B');
    assert.equal((await ask('sessionA')).status,409);
    const again=ask('sessionB');
    const third=await bridge('/bridge/poll');
    assert.equal(third.scope,second.scope);
    await bridge('/bridge/result',{id:first.id,thread:first.thread,answer:'A'});
    await bridge('/bridge/result',{id:third.id,thread:third.thread,answer:'B2'});
    assert.equal((await (await a).json()).answer,'A');
    assert.equal((await (await again).json()).answer,'B2');
  });
  assert.doesNotMatch(readFileSync(file,'utf8'),/sessionA|질문|답변|base64/);
  const image=(model,url)=>request('/v1/chat/completions',{model,messages:[{role:'user',content:[{type:'image_url',image_url:{url}}]}]});
  assert.equal((await image('goover',png)).status,422);
  for(const url of ['https://127.0.0.1/','https://[::1]/','file:///foo','http://example.org/','data:image/png;base64,AAAA','data:image/jpeg;base64,%%%']) {
    assert.equal((await image('adot',url)).status,400,url);
  }
  assert.equal((await request('/ask',{model:'adot',request_id:'',prompt:'a'})).status,400);
  assert.equal((await request('/ask',{model:'adot',request_id:'A',prompt:'a'},{'X-Request-ID':'B'})).status,400);
});

test('image preview is required before sending and the old answer is ignored',async()=>{
  for(const model of ['adot','kakao']){
    const {dom,box,execute}=makePage(model);
    try {
      const w=dom.window,d=w.document;
      const form=box.parentElement;
      const input=d.createElement('input');
      input.type='file';
      form.append(input);
      d.querySelector('[role="dialog"]')?.remove();
      Object.defineProperty(input,'files',{value:[],writable:true});
      w.DataTransfer=class {files=[];items={add:f=>this.files.push(f)};};
      w.createImageBitmap=async file=>{assert.equal(file.type,'image/png');return {close(){}};};
      const params={phase:'prepare',url:sites[model][0],model,prompt:'색상?',deadline:Date.now()+20000,
        images:[{mime:'image/png',data:png.split(',')[1]}]};
      let count=0;
      form.querySelector('button').onclick=()=>{count++;};
      let clock=Date.now();
      w.Date.now=()=>clock;
      w.setTimeout=(fn,ms)=>{clock+=ms;queueMicrotask(fn);};
      const failed=await execute(params);
      assert.match(failed.error,/미리보기/);
      assert.equal(count,0);
      input.files=[];
      input.onchange=()=>{
        const del=d.createElement('button');
        del.setAttribute('aria-label',model==='adot'?'이미지 선택 해제 버튼':'첨부 삭제');
        form.append(del);
        if(model==='adot'){
          for(const cls of ['modu-chat-input__thumb-img','']){
            const img=d.createElement('img');
            img.className=cls;
            Object.defineProperty(img,'naturalWidth',{value:30});
            form.append(img);
          }
        } else {
          const dialog=d.createElement('div');
          dialog.className='promotion-banner-dialog';
          dialog.setAttribute('role','dialog');
          dialog.setAttribute('aria-label','프로모션 안내');
          dialog.innerHTML='<button aria-label="닫기"></button>';
          dialog.firstElementChild.onclick=()=>dialog.remove();
          d.body.append(dialog);
        }
      };
      params.deadline=clock+20000;
      assert.equal((await execute(params)).sent,true);
      assert.equal(count,1);
    } finally {dom.window.close();}
  }
  const {dom,execute}=makePage('adot');
  try {
    const d=dom.window.document;
    d.body.innerHTML='<main class="modu-chat__body"><div class="modu-user-bubble"><p class="modu-user-bubble__text">같은 질문</p></div><div class="modu-message-list__flow"><div class="modu-md">이전 답변</div></div><div class="modu-message-list__time">1</div></main>';
    const p={phase:'answer',url:sites.adot[0],model:'adot',prompt:'같은 질문',previous:1,deadline:Date.now()+20000};
    assert.equal((await execute(p)).busy,true);
    d.querySelector('main').insertAdjacentHTML('beforeend',d.querySelector('main').innerHTML.replace('이전 답변','새 답변'));
    assert.equal((await execute(p)).text,'새 답변');
  } finally {dom.window.close();}
});
