import http from 'node:http';
import { prepareImages } from './images.mjs';
import { randomBytes, randomUUID, createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const models = ['adot', 'kakao', 'goover', 'goover-general'];
const base = 'http://127.0.0.1:18765';
const apiFile = new URL('./.api-key', import.meta.url);
const clusterFile = new URL('./.cluster-token', import.meta.url);
const bridgeFile = new URL('./extension/connection.json', import.meta.url);
const random = () => randomBytes(32).toString('hex');
const mac = (key, data) => createHmac('sha256', key).update(data).digest('hex');
function same(a, b) {
  const x = Buffer.from(a ?? ''), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
function secret(file, create) {
  try {
    if (create) writeFileSync(file, file === bridgeFile ? JSON.stringify({key:random()}) : random(), {flag:'wx',mode:0o600});
  } catch (err) { if (err.code !== 'EEXIST') throw err; }
  const raw = readFileSync(file, 'utf8').trim();
  const key = file === bridgeFile ? JSON.parse(raw).key : raw;
  if (!/^[a-f0-9]{64}$/.test(key)) throw Error('로컬 키 파일을 확인하세요.');
  return key;
}

function fail(status, code, message) { throw Object.assign(Error(message), {status, code}); }
function send(res, status, data) {
  if (!res.destroyed && !res.writableEnded) {
    res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
    res.end(JSON.stringify(data));
  }
}
function error(res, status, code, message) {
  if (res.destroyed || res.writableEnded) return;
  // Retrying an uncertain browser submission could append the same question twice.
  res.setHeader('x-should-retry','false');
  const type=status>=500?'api_error':status===401?'authentication_error':status===403?'permission_error':'invalid_request_error';
  const param=['request_id','model','prompt','messages'].includes(code)?code:null;
  send(res,status,{error:{code,message,type,param}});
}
async function read(req) {
  if (req.method !== 'POST') fail(405,'method','POST 요청만 받습니다.');
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) fail(415,'json','Content-Type을 application/json으로 지정하세요.');
  const parts = [];
  let bytes = 0;
  for await (const part of req) {
    if ((bytes += part.length) > 16*1024*1024) fail(413,'size','요청은 최대 16 MiB입니다.');
    parts.push(part);
  }
  let raw,value;
  try {
    raw = new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts));
    value = JSON.parse(raw);
  } catch { fail(400,'json','UTF-8 JSON 형식을 확인하세요.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400,'json','JSON 객체가 필요합니다.');
  return {raw, value};
}
function requestID(body, header) {
  const id=body.request_id===undefined?header:body.request_id;
  if (id===undefined) return;
  if (typeof id!=='string' || !id || id.length>128 || id.trim()!==id || /[\x00-\x1f\x7f]/.test(id) ||
      (header!==undefined && id!==header))
    fail(400,'request_id','request_id에는 앞뒤 공백 없는 1~128자 문자열을 지정하고 헤더와 일치시키세요.');
  return id;
}
function fields(obj,allowed) {
  return !!obj && typeof obj==='object' && !Array.isArray(obj) && Object.keys(obj).every(k=>allowed.includes(k));
}
function parseContent(content,role) {
  if (typeof content==='string' && content.trim()) return {text:content,images:[]};
  if (!Array.isArray(content) || !content.length) fail(400,'messages','텍스트 또는 콘텐츠 배열이 필요합니다.');
  const parts=[],images=[];
  for(const part of content) {
    if (part?.type==='text' && fields(part,['type','text']) && typeof part.text==='string') parts.push(part.text);
    else if (part?.type==='image_url' && role==='user' && fields(part,['type','image_url']) &&
        fields(part.image_url,['url','detail']) && [undefined,'auto','low','high'].includes(part.image_url.detail) &&
        typeof part.image_url.url==='string' && part.image_url.url.trim())
      images.push(part.image_url.url);
    else fail(400,'content','text와 사용자 메시지의 image_url.url만 지원합니다.');
  }
  const text=parts.join('\n');
  if (!text.trim() && !images.length) fail(400,'messages','비어 있는 메시지입니다.');
  return {text:text.trim()?text:'첨부한 이미지를 설명해 주세요.',images};
}
function parse(body, chat, header) {
  const request_id=requestID(body,header);
  const model = body.model;
  if (!models.includes(model)) fail(400,'model','model은 adot, kakao, goover, goover-general 중 하나입니다.');
  const allowed = chat ? ['model','messages','stream','n'] : ['model','prompt'];
  allowed.push('request_id');
  if (Object.keys(body).some(k=>!allowed.includes(k)) || (body.stream ?? false)!==false || (body.n ?? 1)!==1)
    fail(400,'options','텍스트 답변 한 건만 지원합니다. 추가 옵션과 스트리밍을 끄세요.');
  let prompt = body.prompt, followup, sources=[], earlierImages=false;
  if (chat) {
    const items=body.messages;
    if(!Array.isArray(items) || items.at(-1)?.role!=='user') fail(400,'messages','messages 배열의 마지막 role은 user여야 합니다.');
    const m=items.map(x=>{
      if (!['user','assistant','developer','system'].includes(x?.role)) fail(400,'messages','지원하지 않는 role입니다.');
      const allowed=x.role==='assistant'?['role','content','tool_calls','function_call','audio','refusal','annotations']:['role','content'];
      if (!fields(x,allowed) || [x.tool_calls,x.annotations].some(v=>v!=null && !(Array.isArray(v)&&v.length===0)) ||
          x.function_call!=null || x.audio!=null || x.refusal!=null)
        fail(400,'messages','지원하지 않는 메시지 속성입니다. role과 content만 사용하세요.');
      const {text,images}=parseContent(x.content,x.role);
      return {role:x.role,content:text,images};
    });
    sources=m.at(-1)?.images || [];
    earlierImages=m.slice(0,-1).some(x=>x.images.length);
    followup=m.at(-1).content.replace(/\r\n?/g,'\n');
    prompt = m.length===1 ? m[0].content : '다음 대화 내용을 참고해서 마지막 user 질문에 답해 주세요.\n\n' +
      m.map(x=>'['+x.role+']\n'+x.content).join('\n\n');
  }
  if (typeof prompt !== 'string' || !prompt.trim()) fail(400,'prompt','비어 있지 않은 질문이 필요합니다.');
  return {model, request_id, followup, sources, earlierImages, prompt:prompt.replace(/\r\n?/g,'\n')};
}

function sessionStore(file) {
  let records=new Map();
  if (file) {
    try {
      const rows=JSON.parse(readFileSync(file,'utf8'));
      if (!Array.isArray(rows) || rows.some(r=>!Array.isArray(r) || ![2,3].includes(r.length) ||
        (r.length===3 && !models.includes(r[2])) || !/^[a-f0-9]{64}$/.test(r[0]) || !validThread(r[1])))
        throw Error('세션 파일 형식을 확인하세요.');
      records=new Map(rows.map(([key,thread,model])=>[key,{thread,model}]));
      if (records.size!==rows.length) throw Error('저장한 대화 ID가 중복됩니다.');
    } catch(e) {if (e.code!=='ENOENT') throw e;}
  }
  return {
    get:key=>records.get(key)?.thread,
    save(key,thread,model) {
      const prior=records.get(key);
      if (!validThread(thread) || (prior && (prior.thread!==thread || (prior.model && prior.model!==model))))
        throw Error('대화 주소가 다릅니다.');
      if (prior?.model===model) return;
      for (const [otherKey,other] of records)
        if (otherKey!==key && other.thread===thread && (!other.model || other.model===model))
          fail(502,'thread_conflict','다른 세션이 사용 중인 대화입니다. 대화 기록을 확인하세요.');
      const next=new Map(records).set(key,{thread,model});
      if (file) {
        const tmp=new URL('./.sessions-'+randomUUID()+'.tmp',file);
        const rows=Array.from(next,([k,v])=>v.model?[k,v.thread,v.model]:[k,v.thread]);
        writeFileSync(tmp,JSON.stringify(rows),{mode:0o600,flag:'wx'});
        renameSync(tmp,file);
      }
      records=next;
    }
  };
}
function validThread(id) {
  return typeof id==='string' && /^[a-zA-Z0-9_-]{8,128}$/.test(id);
}
export function createServer(apiKey, bridgeKey, timeout=180000, file, clusterToken) {
  if (clusterToken!==undefined && (!/^[a-f0-9]{64}$/.test(clusterToken) || clusterToken===apiKey || clusterToken===bridgeKey))
    throw Error('클러스터 전용 토큰 파일을 확인하세요.');
  const sessions=sessionStore(file);
  let sessionReady=0, parallelReady=0;
  const parallel=()=>Date.now()-parallelReady<22000;
  const jobs = new Map(), polls = new Set(), seen = new Map();
  let lastSeen = 0;
  const connected = () => polls.size>0 || Date.now()-lastSeen<22000;
  function finish(job, status, code, message) {
    clearTimeout(job.timer);
    jobs.delete(job.id);
    if (job.opening) dispatch();
    if (status!==200) return error(job.res,status,code,message);
    const {model,id,chat,res,request_id} = job;
    const info=request_id ? {request_id,session_reused:!!job.thread} : {};
    send(res,200, chat ? {...info,id:'chatcmpl-'+id, object:'chat.completion',created:Math.floor(Date.now()/1000), model,
      choices:[{index:0, message:{role:'assistant',content:message},finish_reason:'stop'}]} : {...info,id,model,answer:message});
  }
  function dispatch() {
    // Only the creation of a new Kakao thread needs ordering. Existing threads
    // and response generation continue while the next tab starts.
    let openingKakao=[...jobs.values()].some(j=>j.opening);
    for (const job of jobs.values()) {
      if (job.sent || job.preparing) continue;
      const opening=job.model==='kakao' && !!job.key && !job.thread;
      if (opening && openingKakao) continue;
      const poll = [...polls].find(p=>job.key ? p.parallel : !job.images.length || p.sessions);
      if (!poll) continue;
      if (opening) openingKakao=job.opening=true;
      job.sent = true;
      const {id,model,prompt,deadline} = job;
      poll({id,model,prompt,deadline,scope:job.scope,images:job.images,session:!!job.key,thread:job.thread});
    }
  }
  async function route(req,res) {
    if (req.headers.host !== '127.0.0.1:'+req.socket.localPort) fail(403,'host','127.0.0.1 주소를 사용하세요.');
    const path = req.url;
    if (path==='/bridge/poll' || path==='/bridge/result') {
      if (req.headers.origin && !/^chrome-extension:\/\/[a-p]{32}$/.test(req.headers.origin)) fail(403,'origin','확장 프로그램 전용입니다.');
      const {raw,value} = await read(req);
      const now = Date.now();
      for (const [id,until] of seen) if (until<now) seen.delete(id);
      if (!same(req.headers['x-signature'],mac(bridgeKey,path+'\n'+raw)) ||
          !Number.isSafeInteger(value.ts) || Math.abs(now-value.ts)>30000 ||
          typeof value.nonce!=='string' || seen.has(value.nonce)) fail(403,'auth','확장 연결 키를 확인하세요.');
      seen.set(value.nonce,now+65000);
      lastSeen = now;
      const reply = data => {
        const payload = JSON.stringify(data);
        send(res,200,{payload,signature:mac(bridgeKey,value.nonce+'\n'+payload)});
      };
      if (path==='/bridge/poll') {
        const release = () => { clearTimeout(timer); polls.delete(deliver); };
        const deliver = data => { release(); reply(data); };
        const timer = setTimeout(()=>deliver(null),12000);
        res.on('close', release);
        deliver.parallel=value.protocol===4;
        deliver.sessions=deliver.parallel || value.protocol===3;
        if (deliver.parallel) parallelReady=now;
        if (deliver.sessions) sessionReady=now;
        polls.add(deliver);
        dispatch();
        return;
      }
      const job = jobs.get(value.id);
      if (job?.sent) {
        if (job.key && (value.thread || value.answer)) {
          try { sessions.save(job.key,value.thread,job.model); }
          catch (e) {
            if(e.code==='thread_conflict') finish(job,502,e.code,e.message);
            else finish(job,502,'session','대화 주소를 확인하거나 저장하지 못했습니다. 다시 보내기 전에 기록을 확인하세요.');
            return reply({ok:false});
          }
          if(job.opening) { job.opening=false; dispatch(); }
        }
        if (value.progress) return reply({ok:true});
        if (typeof value.answer==='string' && value.answer.trim()) {
          if (Number.isSafeInteger(value.submittedAt) && Number.isSafeInteger(value.completedAt) &&
              value.completedAt>=value.submittedAt && !job.res.destroyed) {
            job.res.setHeader('X-Modu-Submitted-At-Ms',String(value.submittedAt));
            job.res.setHeader('X-Modu-Completed-At-Ms',String(value.completedAt));
          }
          finish(job,200,null,value.answer);
        }
        else finish(job,502,'browser',typeof value.error==='string'?value.error:'답변을 읽지 못했습니다.');
      } else return reply({ok:false});
      return reply({ok:true});
    }
    if (req.headers.origin) fail(403,'origin','웹페이지에서 직접 호출할 수 없습니다.');
    if (path==='/cluster/health' && req.method==='GET') {
      const ready=connected();
      return send(res,ready?200:503,{connected:ready});
    }
    const cluster=path==='/cluster/v1/chat/completions';
    if (cluster) {
      const tokens=req.headersDistinct['x-modu-token'];
      if (!clusterToken || tokens?.length!==1 || !same(tokens[0],clusterToken))
        fail(401,'auth','X-Modu-Token 헤더를 확인하세요.');
    } else if (!same(req.headers.authorization,'Bearer '+apiKey)) fail(401,'auth','로컬 API 키를 확인하세요.');
    if (path==='/health' && req.method==='GET') return send(res,200,{connected:connected(),sessions:Date.now()-sessionReady<22000,parallel:parallel(),busy:[...jobs.values()].map(j=>j.model)});
    if (path==='/v1/models' && req.method==='GET') return send(res,200,{object:'list',data:models.map(id=>({id,object:'model',owned_by:'modu-local',created:0}))});
    const chat = cluster || path==='/v1/chat/completions';
    if (!chat && path!=='/ask') fail(404,'path','지원하지 않는 경로입니다.');
    const {model,prompt,request_id,followup,sources,earlierImages} = parse((await read(req)).value,chat,req.headers['x-request-id']);
    // Keep existing local bindings stable, including those created before cluster support.
    const key=request_id && mac(bridgeKey,JSON.stringify(cluster?['cluster',model,request_id]:[model,request_id]));
    const thread=key && sessions.get(key);
    const question=thread && chat ? followup : prompt;
    if (question.length>32000) fail(413,'prompt','질문은 최대 32,000자입니다.');
    if (earlierImages && !thread) fail(400,'image','새 대화의 이미지는 마지막 user 메시지에 넣으세요.');
    if (connected() && ((key && !parallel()) || (sources.length && Date.now()-sessionReady>=22000)))
      fail(503,'upgrade','Chrome 확장 관리 화면에서 모두의 AI 로컬 연결을 새로고침하세요.');
    if (!connected()) fail(503,'disconnected','Chrome에서 모두의 AI 로컬 연결 아이콘을 누르고 status를 확인하세요.');
    // The HMAC already covers both model and request_id. Unnamed calls share one slot per model.
    const scope=key ?? model;
    if ([...jobs.values()].some(j=>j.scope===scope)) fail(409,'busy','같은 대화에서 앞선 요청을 처리 중입니다.');
    const id=randomUUID();
    const job={id,model,request_id,key,thread,scope,preparing:true,prompt:question,chat,res};
    jobs.set(id,job);
    res.on('close',()=>{if (!job.sent) {clearTimeout(job.timer); jobs.delete(id);}});
    try { job.images=await prepareImages(model,sources); }
    catch(e) { jobs.delete(id); throw e; }
    if (res.destroyed || !jobs.has(id)) { jobs.delete(id); return; }
    job.preparing=false;
    job.deadline=Date.now()+timeout;
    job.timer=setTimeout(()=>finish(job,504,'timeout','응답 시간이 지났습니다. 다시 보내기 전에 사이트의 대화 기록을 확인하세요.'),timeout);
    dispatch();
  }
  return http.createServer((req,res)=>route(req,res).catch(e=>{
    if (e.status) error(res,e.status,e.code,e.message);
    else error(res,500,'internal','서버가 요청을 처리하지 못했습니다.');
  }));
}

async function main() {
  const [cmd='serve',model,...words]=process.argv.slice(2);
  if (!['serve','init','status','ask','key'].includes(cmd)) throw Error('node modu.mjs serve | status | key | ask <adot|kakao|goover|goover-general> [--request-id ID] "질문"');
  const init=cmd==='serve'||cmd==='init';
  const key=secret(apiFile,init);
  if (init) {
    const bridge=secret(bridgeFile,true);
    const clusterToken=secret(clusterFile,true);
    console.log('Chrome 확장 폴더  '+fileURLToPath(new URL('./extension',import.meta.url)));
    if (cmd==='init') return;
    const server=createServer(key,bridge,180000,new URL('./.sessions.json',import.meta.url),clusterToken);
    server.on('error',e=>{console.error('서버 시작 실패 ('+e.code+'). 기존 서버가 있는지 status로 확인하세요.'); process.exitCode=1;});
    server.listen(18765,'127.0.0.1',()=>console.log(base+'/v1  |  Ctrl+C 로 종료'));
    return;
  }
  if (cmd==='key') return console.log(key);
  const headers={Authorization:'Bearer '+key,'Content-Type':'application/json'};
  let options={headers,redirect:'error',signal:AbortSignal.timeout(190000)};
  if (cmd==='ask') {
    let request_id;
    if (words[0]==='--request-id') {
      words.shift();
      request_id=words.shift()??'';
    }
    let prompt=words.join(' ');
    if (!words.length && !process.stdin.isTTY) prompt=readFileSync(0,'utf8');
    parse({model,prompt,request_id},false);
    options={...options,method:'POST',body:JSON.stringify({model,prompt,request_id})};
  }
  const r=await fetch(base+(cmd==='ask'?'/ask':'/health'),options);
  const data=await r.json();
  if (!r.ok) throw Error(data.error.message);
  console.log(cmd==='ask'?data.answer:JSON.stringify(data));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  main().catch(e=>{
    console.error(e.code==='ENOENT' || e.cause?.code==='ECONNREFUSED' ? '먼저 node modu.mjs serve 를 실행하세요.' : e.message);
    process.exitCode=1;
  });
}
