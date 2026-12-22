import { interact } from './page.js';

const home = {
  adot:'https://all.adot.ai/modu/home',
  kakao:'https://ai4all.kakao.com/',
  goover:'https://modu.goover.ai/',
  'goover-general':'https://ai.daum.net/moai?w=ai'
};
const routes={adot:'/modu/chat/',kakao:'/chat/',goover:'/c/'};
function readThread(info,model) {
  const address=new URL(info.url);
  if (address.origin!==new URL(home[model]).origin) return;
  if (model==='goover-general') {
    if (address.pathname!=='/moai') return;
    const tid=address.searchParams.get('tid')||'';
    if (/^[a-zA-Z0-9_-]{8,128}$/.test(tid)) return tid;
    return;
  }
  if (!address.pathname.startsWith(routes[model])) return;
  const id=address.pathname.slice(routes[model].length).replace(/\/$/,'');
  if (/^[a-zA-Z0-9_-]{8,128}$/.test(id)) return id;
}
const delay = ms => new Promise(resolve=>setTimeout(resolve,ms));
const encoder = new TextEncoder();
let signingKey;
async function sign(message) {
  if (!signingKey) {
    const config = await (await fetch(chrome.runtime.getURL('connection.json'))).json();
    signingKey = await crypto.subtle.importKey('raw',encoder.encode(config.key),
      {name:'HMAC',hash:'SHA-256'},false,['sign']);
  }
  const bytes = await crypto.subtle.sign('HMAC',signingKey,encoder.encode(message));
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
}
async function rpc(path,data={}) {
  const nonce=crypto.randomUUID();
  const body=JSON.stringify({...data,ts:Date.now(),nonce});
  const res=await fetch('http://127.0.0.1:18765'+path,{
    method:'POST',redirect:'error',credentials:'omit',cache:'no-store',
    headers:{'Content-Type':'application/json','X-Signature':await sign(path+'\n'+body)},
    body,signal:AbortSignal.timeout(20000)
  });
  if (!res.ok) throw Error('connection');
  const {payload,signature}=await res.json();
  if (signature!==await sign(nonce+'\n'+payload)) throw Error('signature');
  return JSON.parse(payload);
}

async function run({id,model,prompt,deadline,thread,session,images=[]}) {
  if (!Object.hasOwn(home,model) || typeof prompt!=='string' || Date.now()>=deadline) return {error:'요청이 만료됐습니다.'};
  const origin=new URL(home[model]).origin;
  if (thread && !/^[a-zA-Z0-9_-]{8,128}$/.test(thread)) return {error:'올바른 대화 주소가 아닙니다.'};
  const url=thread ? (model==='goover-general' ? `${home[model]}&tid=${thread}` : origin+routes[model]+thread) : home[model];
  let saved=thread, previous=0, submittedAt, completedAt;
  const tab=await chrome.tabs.create({url,active:false});
  const started=Date.now();
  let phase='prepare', last='', stableSince=0, loginWaitSince=0, originWaitSince=0, reason='채팅 화면을 열지 못했습니다.';
  try {
    while (Date.now()<deadline-1500) {
      const info=await chrome.tabs.get(tab.id);
      if (info.active || info.pinned) return {error:'작업 탭을 직접 열어 자동 처리를 멈췄습니다. 대화 기록을 확인하세요.'};
      if (info.status!=='complete' || !info.url || info.url==='about:blank') {
        if (phase==='prepare' && Date.now()-started>30000) break;
        await delay(450);
        continue;
      }
      if (new URL(info.url).origin!==origin) {
        if (phase!=='prepare') return {error:'로그인 상태를 확인하세요.'};
        reason='로그인 상태를 확인하세요.';
        originWaitSince ||= Date.now();
        if (Date.now()-originWaitSince>=8000) break;
        await delay(550);
        continue;
      }
      originWaitSince=0;
      const current=readThread(info,model);
      if (saved && current!==saved) return {error:'기존 대화가 열리지 않았습니다. 로그인 상태와 대화 기록을 확인하세요.'};
      if (phase==='answer' && session && !saved && current) {
        const ack=await rpc('/bridge/result',{id,thread:current,progress:true});
        if (!ack.ok) return {error:'세션을 저장하지 못했습니다.'};
        saved=current;
      }
      const payload={model,phase,url,deadline,prompt,previous,resume:!!thread};
      if (phase==='prepare') payload.images=images;
      const [{result}] = await chrome.scripting.executeScript({
        target:{tabId:tab.id},func:interact,args:[payload]
      });
      if (!result || result.error) return {error:result?.error||'화면을 읽지 못했습니다.'};
      if (result.sent) { phase='answer'; previous=result.previous; submittedAt=Date.now(); }
      if (phase==='prepare') {
        reason=result.wait||'질문 입력창을 찾지 못했습니다. 로그인 상태와 팝업을 확인하세요.';
        if (result.wait==='먼저 사이트에 로그인하세요.') {
          loginWaitSince ||= Date.now();
          if (Date.now()-loginWaitSince>=8000) break;
        } else {
          loginWaitSince=0;
        }
        if (Date.now()-started>25000) break;
      } else {
        reason='답변 완료 표시를 찾지 못했습니다. 서비스의 대화 기록을 확인하세요.';
        if (!result.text || result.busy || result.text!==last) {
          stableSince=Date.now();
          completedAt=undefined;
        }
        if (result.done && !result.busy && result.text) completedAt??=Date.now();
        else completedAt=undefined;
        last=result.text||'';
        if (last && !result.busy && result.done && Date.now()-stableSince>=1300 && (!session || saved)) {
          const latest=await chrome.tabs.get(tab.id);
          if (session && readThread(latest,model)!==saved) return {error:'대화 주소가 바뀌었습니다.'};
          return {answer:last,thread:saved,submittedAt,completedAt};
        }
      }
      await delay(550);
    }
    return {error:reason};
  } catch {
    return {error:'작업 탭을 읽지 못했습니다. 로그인과 사이트 접근 권한, 대화 기록을 확인하세요.'};
  } finally {
    try {
      const info=await chrome.tabs.get(tab.id);
      if (!info.active && !info.pinned && info.url && new URL(info.url).origin===origin)
        await chrome.tabs.remove(tab.id);
    } catch { /* already closed */ }
  }
}

const active=new Set();
async function handle(job) {
  const scope=job.scope ?? job.model;
  if (active.has(scope)) {
    await rpc('/bridge/result',{id:job.id,error:'같은 대화에서 앞선 요청을 처리 중입니다.'});
    return;
  }
  active.add(scope);
  let result;
  try { result=await run(job); }
  catch { result={error:'Chrome 작업 탭을 열 수 없습니다.'}; }
  finally { active.delete(scope); }
  await rpc('/bridge/result',{id:job.id,...result});
}

let polling=false;
async function connect() {
  if (polling) return;
  polling=true;
  try {
    while (true) {
      const job=await rpc('/bridge/poll',{protocol:4});
      await chrome.action.setBadgeText({text:'ON'});
      if (job) handle(job).catch(()=>{});
    }
  } catch {
    await chrome.action.setBadgeText({text:'OFF'});
  } finally { polling=false; }
}
async function start() {
  await chrome.alarms.create('reconnect',{periodInMinutes:0.5});
  connect();
}
chrome.runtime.onInstalled.addListener(start);
chrome.runtime.onStartup.addListener(start);
chrome.alarms.onAlarm.addListener(alarm=>{if(alarm.name==='reconnect') connect();});
chrome.action.onClicked.addListener(start);
