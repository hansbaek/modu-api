import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHmac } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { createServer } from './modu.mjs';

// An isolated signed echo bridge. No browser, real credentials, or external traffic.
async function setup(t) {
  const api=randomUUID(), secret=randomUUID(), jobs=[];
  const server=createServer(api,secret,5000);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const headers={Authorization:'Bearer '+api,'Content-Type':'application/json; charset=utf-8'};
  const post=(body,extra={})=>fetch(base+'/v1/chat/completions',{
    method:'POST',headers:{...headers,...extra},body,signal:AbortSignal.timeout(8000)
  });
  const chat=(value,extra={})=>post(JSON.stringify(value),extra);
  async function bridge(path,data={}) {
    const body=JSON.stringify({protocol:4,ts:Date.now(),nonce:randomUUID(),...data});
    const signature=createHmac('sha256',secret).update(path+'\n'+body).digest('hex');
    const response=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json','X-Signature':signature},body});
    assert.equal(response.status,200);
    return JSON.parse((await response.json()).payload);
  }
  let stopping=false, failed;
  const worker=(async()=>{
    while(!stopping) {
      const job=await bridge('/bridge/poll');
      if (!job) continue;
      jobs.push(job);
      const result=job.prompt==='mock-failure'
        ? {error:'simulated failure'}
        : {answer:job.prompt,thread:job.thread||randomUUID(),submittedAt:1000,completedAt:2500};
      await bridge('/bridge/result',{id:job.id,...result});
    }
  })().catch(e=>{if(!stopping) failed=e;});
  t.after(async()=>{
    stopping=true;
    server.close();
    server.closeAllConnections();
    await worker;
    if (failed) throw failed;
  });
  for(let i=0;i<100;i++){
    const state=await (await fetch(base+'/health',{headers})).json();
    if(state.parallel) return {api,base,jobs,chat,post};
    await sleep(10);
  }
  assert.fail('mock bridge did not connect');
}
const user=content=>({role:'user',content});
const part=text=>({type:'text',text});
const request=(messages,opts={})=>({model:'adot',messages,...opts});

test('OpenAI chat: 3 models × 4 history roles × 2 content formats',async t=>{
  const {chat,jobs}=await setup(t);
  const ids=new Set();
  for(const model of ['adot','kakao','goover']) {
    for(const role of ['system','developer','user','assistant']) {
      for(const structured of [true,false]) {
        const content=structured?[part('이전')]:'이전';
        const last=structured?[part('질문'),part('한글 🌸')]: '질문\r\n한글 🌸';
        const response=await chat(request([{role,content},user(last)],{model,n:1,stream:false}));
        assert.equal(response.status,200);
        const result=await response.json();
        assert.equal(result.model,model);
        assert.match(result.id,/^chatcmpl-/);
        assert.equal(result.object,'chat.completion');
        assert.ok(Number.isSafeInteger(result.created));
        assert.equal(result.choices.length,1);
        const choice=result.choices[0];
        assert.equal(choice.index,0);
        assert.equal(choice.finish_reason,'stop');
        assert.equal(choice.message.role,'assistant');
        assert.ok(choice.message.content.includes('['+role+']\n이전'));
        assert.ok(choice.message.content.endsWith('[user]\n질문\n한글 🌸'));
        ids.add(result.id);
      }
    }
  }
  assert.equal(ids.size,24);
  assert.equal(jobs.length,24);
});

test('OpenAI chat: null optional fields and empty assistant tool lists',async t=>{
  const {chat,jobs}=await setup(t);
  for (const tool_calls of [null,[]]) {
    const assistant={role:'assistant',content:'첫 답변',tool_calls,function_call:null,audio:null,refusal:null};
    const res=await chat(request([user('질문'),assistant,user('계속')],{n:null,stream:null}));
    assert.equal(res.status,200);
    assert.ok((await res.json()).choices[0].message.content.endsWith('[assistant]\n첫 답변\n\n[user]\n계속'));
  }
  assert.equal(jobs.length,2);
});

test('OpenAI chat: invalid inputs never dispatch to the browser',async t=>{
  const {chat,jobs}=await setup(t);
  const q=user('질문');
  const cases=[
    null,[],{},request(null),request([]),request([null]),request(['text']),request({role:'user',content:'bad'}),
    ...['','   ',null,true,42,{},[],[null],[part(0)],[part(' ' )],[{type:'text'}],[{type:'input_text',text:'x'}]].map(c=>request([user(c)])),
    ...['tool','function','unknown',null].map(role=>request([{role,content:'x'},q])),
    ...['system','assistant','developer'].map(role=>request([q,{role,content:'x'}])),
    ...[{model:'wrong'},{stream:true},{stream:'false'},{n:0},{n:2},{n:'1'},{temperature:0.5},{max_tokens:5},{tools:[]},{response_format:{type:'json_object'}},{request_id:123},{request_id:'a\nb'},{request_id:' '},{request_id:'x'.repeat(129)}].map(opts=>request([q],opts)),
    request([{...q,name:'alice'}]),request([{...q,tool_calls:[]}]),request([user([{...part('x'),other:1}])]),
    ...[{function_call:{name:'f',arguments:'{}'}},{audio:{id:'x'}},{refusal:'x'},
        {tool_calls:[{id:'call-x',type:'function',function:{name:'f',arguments:'{}'}}]}]
      .map(extra=>request([{role:'assistant',content:'x',...extra},q]))
  ];
  for(const [index,value] of cases.entries()){
    const res=await chat(value);
    assert.equal(res.status,400,'case '+index+' '+JSON.stringify(value));
    const {error}=await res.json();
    assert.ok(error.code && error.message,'missing error shape for case '+index);
    assert.equal(error.type,'invalid_request_error');
    assert.ok(error.param===null || typeof error.param==='string');
  }
  assert.equal(jobs.length,0);
});

test('OpenAI chat: bad wire inputs and 16 MiB boundary do not block the next call',async t=>{
  const {post,chat,jobs}=await setup(t);
  const raw=JSON.stringify(request([user('x')]));
  const full=raw.padEnd(16*1024*1024);
  for (const [input,headers,status] of [
    ['{',{},400],
    [Buffer.from([123,34,255,34,58,48,125]),{},400],
    [raw,{'Content-Type':'text/plain'},415],
    [raw,{Authorization:'Bearer wrong'},401],
    [full+' ',{},413],
  ]) {
    const response=await post(input,headers);
    assert.equal(response.status,status);
    assert.equal(response.headers.get('x-should-retry'),'false');
    assert.ok((await response.json()).error.code);
  }
  assert.equal(jobs.length,0);
  assert.equal((await post(full)).status,200);
  assert.equal((await chat(request([user('after')]))).status,200);
  assert.deepEqual(jobs.map(j=>j.prompt),['x','after']);
});

test('OpenAI chat: 32K applies to the normalized prompt sent on this turn',async t=>{
  const {chat,jobs}=await setup(t);
  const initial=await chat(request([user('a\r\n'.repeat(16000))],{request_id:'session'}));
  assert.equal(initial.status,200);
  assert.equal(jobs.at(-1).prompt.length,32000);
  const messages=[user('x'.repeat(33000)),{role:'assistant',content:'답변'},user([part('짧은 후속')])];
  const resumed=await chat(request(messages),{'X-Request-ID':'session'});
  assert.equal(resumed.status,200);
  assert.equal((await resumed.json()).session_reused,true);
  assert.equal(jobs.at(-1).prompt,'짧은 후속');
  assert.equal((await chat(request(messages))).status,413);
  assert.equal((await chat(request([user('x'.repeat(32001))],{request_id:'session'}))).status,413);
  assert.equal(jobs.length,2);
});

test('OpenAI chat: ambiguous browser failures do not encourage automatic retries',async t=>{
  const {chat,jobs}=await setup(t);
  const failed=await chat(request([user('mock-failure')]));
  assert.equal(failed.status,502);
  assert.equal(failed.headers.get('x-should-retry'),'false');
  assert.equal((await failed.json()).error.type,'api_error');
  assert.equal(jobs.length,1);
});

// Optional: set MODU_TEST_PYTHON to a Python executable with the OpenAI SDK installed.
test('Python OpenAI SDK: typed completions, implicit retries, 10 async chats',
  {skip:!process.env.MODU_TEST_PYTHON},async t=>{
    const {base,api,jobs}=await setup(t);
    const code=String.raw`
import asyncio, os, benchmark
import openai
opts=dict(api_key=os.environ["MODU_MOCK_KEY"],base_url=os.environ["MODU_MOCK_URL"]+"/v1",timeout=8)
def user(s): return {"role":"user","content":s}
with openai.OpenAI(**opts,http_client=openai.DefaultHttpxClient(trust_env=False)) as c:
    assert sorted(m.id for m in c.models.list())==["adot","goover","goover-general","kakao"]
    parts=[{"type":"text","text":"한글 🌸"}]
    r=c.chat.completions.create(model="adot",messages=[user(parts)],extra_body={"request_id":"한글"})
    assert r.choices[0].message.content=="한글 🌸" and r.session_reused is False
    history=[user(parts),r.choices[0].message.model_dump(),user("다음 질문")]
    resumed=c.chat.completions.create(model="adot",messages=history,extra_body={"request_id":"한글"})
    assert resumed.session_reused and resumed.choices[0].message.content=="다음 질문"
    try:
        c.chat.completions.create(model="adot",messages=[user("mock-failure")])
    except openai.APIStatusError as e:
        assert e.status_code==502
    else: raise AssertionError("expected 502")
async def run():
    async with openai.AsyncOpenAI(**opts,http_client=openai.DefaultAsyncHttpxClient(trust_env=False)) as c:
        results=await asyncio.gather(*(c.chat.completions.create(model="kakao",messages=[user(str(i))],
            extra_body={"request_id":"async-"+str(i)}) for i in range(10)))
        assert [r.choices[0].message.content for r in results]==list(map(str,range(10)))
        batch=list(benchmark.cases("demo",benchmark.PROMPT))
        report=await benchmark.measure(c,batch,len)
        assert report["overlap_ms"]["all"]==1500 and len(report["rows"])==6
        assert all(r["http"]==200 and not r["session_reused"] and r["output_tokens"]==len(benchmark.PROMPT) for r in report["rows"])
asyncio.run(run())
print(openai.__version__)
`;
    const {stdout}=await promisify(execFile)(process.env.MODU_TEST_PYTHON,['-c',code],{
      cwd:new URL('./',import.meta.url),
      env:{...process.env,MODU_MOCK_URL:base,MODU_MOCK_KEY:api,PYTHONUTF8:'1',PYTHONDONTWRITEBYTECODE:'1'},timeout:30000
    });
    t.diagnostic('openai '+stdout.trim());
    assert.equal(jobs.filter(j=>j.prompt==='mock-failure').length,1);
    assert.equal(jobs.length,19);
  });
