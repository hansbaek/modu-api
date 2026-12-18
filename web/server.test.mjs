import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWebServer } from './server.mjs';

async function startMockApi(t, apiKey = 'test-secret-key-0123456789abcdef') {
  const received = [];
  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${apiKey}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'auth', message: '인증 실패' } }));
      return;
    }
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ connected: true, sessions: true, parallel: true, busy: [] }));
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'adot' }, { id: 'kakao' }, { id: 'goover' }, { id: 'goover-general' }],
        })
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      received.push(body);
      const lastContent = body.messages?.at(-1)?.content;
      if (lastContent === 'trigger-502') {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'upstream', message: '브라우저 처리 오류' } }));
        return;
      }
      if (body.model === 'goover' && lastContent === 'trigger-fallback') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-goover-redirect',
            model: 'goover',
            request_id: body.request_id,
            session_reused: false,
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: '이 질문은 공공 서비스보다 이음큐브 일반 대화에서 더 잘 답해드릴 수 있어요.',
                },
                finish_reason: 'stop',
              },
            ],
          })
        );
        return;
      }
      if (body.model === 'goover' && lastContent === 'trigger-fallback-fail') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-goover-redirect-fail',
            model: 'goover',
            request_id: body.request_id,
            session_reused: false,
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: '이 질문은 공공 서비스보다 이음큐브 일반 대화에서 더 잘 답해드릴 수 있어요.',
                },
                finish_reason: 'stop',
              },
            ],
          })
        );
        return;
      }
      if (body.model === 'goover-general' && lastContent === 'trigger-fallback-fail') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'upgrade', message: '확장 프로그램을 새로고침하세요.' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-test',
          model: body.model,
          request_id: body.request_id,
          session_reused: true,
          choices: [{ index: 0, message: { role: 'assistant', content: `응답: ${body.model}` }, finish_reason: 'stop' }],
        })
      );
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    port: server.address().port,
    base: `http://127.0.0.1:${server.address().port}`,
    received,
    apiKey,
  };
}

async function startWeb(t, options) {
  const server = createWebServer(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  return { port, base: `http://127.0.0.1:${port}` };
}

test('정적 파일 서빙, 경로 이탈 차단, 호스트/Origin 검증', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'modu-web-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyFile = join(dir, '.api-key');
  await writeFile(keyFile, 'super-secret-api-key', 'utf8');

  const api = await startMockApi(t, 'super-secret-api-key');
  const web = await startWeb(t, { apiBase: api.base, apiKeyFile: keyFile });

  const homeRes = await fetch(`${web.base}/`);
  assert.equal(homeRes.status, 200);
  const html = await homeRes.text();
  assert.match(html, /모두의 AI/);
  assert.ok(!html.includes('super-secret-api-key'));

  const traversalStatus = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: web.port, path: '/../.api-key' },
      (res) => resolve(res.statusCode)
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(traversalStatus, 403);

  const encodedTraversalRes = await fetch(`${web.base}/..%2F..%2F.api-key`);
  assert.equal(encodedTraversalRes.status, 403);

  const badOriginRes = await fetch(`${web.base}/api/health`, {
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(badOriginRes.status, 403);

  const badHostRes = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: web.port, path: '/', headers: { Host: 'evil.example' } },
      (res) => resolve(res.statusCode)
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(badHostRes, 403);
});

test('/api/health, /api/models, /api/chat 프록시 및 오프라인 처리', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'modu-web-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyFile = join(dir, '.api-key');
  await writeFile(keyFile, 'proxy-secret-key', 'utf8');

  const api = await startMockApi(t, 'proxy-secret-key');
  const web = await startWeb(t, { apiBase: api.base, apiKeyFile: keyFile });

  const healthRes = await fetch(`${web.base}/api/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.deepEqual(health, {
    serverOnline: true,
    connected: true,
    sessions: true,
    parallel: true,
    busy: [],
  });

  const modelsRes = await fetch(`${web.base}/api/models`);
  assert.equal(modelsRes.status, 200);
  const models = await modelsRes.json();
  assert.deepEqual(
    models.data.map((m) => m.id),
    ['adot', 'kakao', 'goover', 'goover-general']
  );

  const chatRes = await fetch(`${web.base}/api/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: web.base,
    },
    body: JSON.stringify({
      model: 'kakao',
      request_id: 'web-test-1',
      messages: [{ role: 'user', content: '안녕' }],
    }),
  });
  assert.equal(chatRes.status, 200);
  const chat = await chatRes.json();
  assert.equal(chat.choices[0].message.content, '응답: kakao');
  assert.equal(chat.session_reused, true);
  assert.equal(typeof chat.elapsed_ms, 'number');
  assert.equal(api.received[0].stream, false);
  assert.equal(api.received[0].n, 1);

  const errRes = await fetch(`${web.base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'adot',
      messages: [{ role: 'user', content: 'trigger-502' }],
    }),
  });
  assert.equal(errRes.status, 502);
  const errBody = await errRes.json();
  assert.equal(errBody.error.message, '브라우저 처리 오류');

  // 오프라인 상태의 modu-api 주소 테스트
  const offlineWeb = await startWeb(t, { apiBase: 'http://127.0.0.1:1', apiKeyFile: keyFile });
  const offlineHealth = await (await fetch(`${offlineWeb.base}/api/health`)).json();
  assert.equal(offlineHealth.serverOnline, false);
  assert.equal(offlineHealth.connected, false);
});

test('goover 공공 안내 수신 시 goover-general 자동 Fallback 처리', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'modu-web-fb-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyFile = join(dir, '.api-key');
  await writeFile(keyFile, 'fallback-secret-key', 'utf8');

  const api = await startMockApi(t, 'fallback-secret-key');
  const web = await startWeb(t, { apiBase: api.base, apiKeyFile: keyFile });

  // 1. 일반 공공 질문은 Fallback 없이 1회만 호출
  const normalRes = await fetch(`${web.base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'goover',
      request_id: 'fb-normal',
      messages: [{ role: 'user', content: '정부24 발급 안내' }],
    }),
  });
  assert.equal(normalRes.status, 200);
  const normalData = await normalRes.json();
  assert.equal(normalData.choices[0].message.content, '응답: goover');
  assert.equal(normalData.fallback_to, undefined);
  assert.equal(api.received.length, 1);

  // 2. 공공 안내 문구 수신 시 자동으로 goover-general 재호출
  const fbRes = await fetch(`${web.base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'goover',
      request_id: 'fb-auto',
      messages: [{ role: 'user', content: 'trigger-fallback' }],
    }),
  });
  assert.equal(fbRes.status, 200);
  const fbData = await fbRes.json();
  assert.equal(fbData.model, 'goover-general');
  assert.equal(fbData.fallback_from, 'goover');
  assert.equal(fbData.fallback_to, 'goover-general');
  assert.match(fbData.fallback_notice, /이음큐브 일반 대화/);
  assert.equal(fbData.choices[0].message.content, '응답: goover-general');
  assert.equal(api.received.length, 3);
  assert.equal(api.received[1].model, 'goover');
  assert.equal(api.received[2].model, 'goover-general');

  // 3. Fallback 실패 시 원래 goover 응답과 fallback_error를 함께 반환
  const failRes = await fetch(`${web.base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'goover',
      request_id: 'fb-fail',
      messages: [{ role: 'user', content: 'trigger-fallback-fail' }],
    }),
  });
  assert.equal(failRes.status, 200);
  const failData = await failRes.json();
  assert.equal(failData.model, 'goover');
  assert.match(failData.choices[0].message.content, /이음큐브 일반 대화/);
  assert.equal(failData.fallback_error, '확장 프로그램을 새로고침하세요.');
});
