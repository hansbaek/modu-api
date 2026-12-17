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
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'adot' }, { id: 'kakao' }, { id: 'goover' }] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      received.push(body);
      if (body.messages?.at(-1)?.content === 'trigger-502') {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'upstream', message: '브라우저 처리 오류' } }));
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
    ['adot', 'kakao', 'goover']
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
