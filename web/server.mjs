import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const CHAT_TIMEOUT_MS = 245_000;
const HEALTH_TIMEOUT_MS = 3_000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, data) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function sendError(res, status, code, message) {
  sendJson(res, status, { error: { code, message } });
}

function isLocalHostname(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  try {
    const parsed = new URL(`http://${hostHeader}`);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  } catch {
    return false;
  }
}

function isAllowedOrigin(originHeader, hostHeader) {
  if (!originHeader) return true;
  try {
    const origin = new URL(originHeader);
    if (origin.protocol !== 'http:') return false;
    if (origin.hostname !== '127.0.0.1' && origin.hostname !== 'localhost') return false;
    if (!hostHeader) return true;
    const reqHost = new URL(`http://${hostHeader}`);
    return origin.port === reqHost.port;
  } catch {
    return false;
  }
}

async function readJsonBody(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) {
      throw Object.assign(new Error('요청 크기는 최대 16 MiB입니다.'), { status: 413, code: 'size' });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('JSON 객체가 필요합니다.');
    }
    return value;
  } catch {
    throw Object.assign(new Error('올바른 JSON 요청 본문이 아닙니다.'), { status: 400, code: 'json' });
  }
}

async function readLocalApiKey(apiKeyFile) {
  try {
    const key = (await readFile(apiKeyFile, 'utf8')).trim();
    if (!key) {
      throw new Error('empty key');
    }
    return key;
  } catch {
    throw Object.assign(
      new Error('로컬 .api-key 파일을 읽을 수 없습니다. 먼저 node .\\modu.mjs serve를 실행하세요.'),
      { status: 503, code: 'api_key_missing' }
    );
  }
}

async function serveStaticFile(res, publicDir, pathname) {
  if (pathname.includes('\0')) {
    sendError(res, 400, 'invalid_path', '잘못된 경로입니다.');
    return;
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    sendError(res, 400, 'invalid_path', '잘못된 경로 인코딩입니다.');
    return;
  }

  const relativePath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  const resolvedRoot = resolve(publicDir);
  const targetPath = resolve(resolvedRoot, relativePath);
  const rel = relative(resolvedRoot, targetPath);

  if (rel.startsWith('..') || isAbsolute(rel)) {
    sendError(res, 403, 'forbidden', '허용되지 않은 경로입니다.');
    return;
  }

  try {
    const info = await stat(targetPath);
    if (!info.isFile()) {
      sendError(res, 404, 'not_found', '파일을 찾을 수 없습니다.');
      return;
    }
    const body = await readFile(targetPath);
    const contentType = MIME_TYPES[extname(targetPath).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  } catch (err) {
    if (err.code === 'ENOENT') {
      sendError(res, 404, 'not_found', '파일을 찾을 수 없습니다.');
      return;
    }
    sendError(res, 500, 'static_error', '정적 파일을 읽지 못했습니다.');
  }
}

async function handleApiHealth(res, apiBase, apiKeyFile) {
  try {
    const key = await readLocalApiKey(apiKeyFile);
    const upstream = await fetch(`${apiBase}/health`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    const data = await upstream.json();
    if (!upstream.ok) {
      sendJson(res, 200, {
        serverOnline: false,
        connected: false,
        sessions: false,
        parallel: false,
        busy: [],
        error: data?.error?.message || `HTTP ${upstream.status}`,
      });
      return;
    }
    sendJson(res, 200, { serverOnline: true, ...data });
  } catch (err) {
    sendJson(res, 200, {
      serverOnline: false,
      connected: false,
      sessions: false,
      parallel: false,
      busy: [],
      error: err.status ? err.message : '로컬 modu-api 서버(18765)에 연결할 수 없습니다.',
    });
  }
}

async function handleApiModels(res, apiBase, apiKeyFile) {
  const key = await readLocalApiKey(apiKeyFile);
  const upstream = await fetch(`${apiBase}/v1/models`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
  });
  const data = await upstream.json();
  sendJson(res, upstream.status, data);
}

function isGooverPublicRedirect(text) {
  return /공공\s*서비스보다\s*이음큐브\s*일반\s*대화|이음큐브\s*일반\s*대화에서\s*더\s*잘\s*답해드릴\s*수\s*있어요/.test(
    String(text || '')
  );
}

async function postCompletion(apiBase, key, payload) {
  let upstream;
  try {
    upstream = await fetch(`${apiBase}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
    });
  } catch (err) {
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return {
      ok: false,
      status: isTimeout ? 504 : 503,
      data: {
        error: {
          code: isTimeout ? 'timeout' : 'upstream_unreachable',
          message: isTimeout
            ? '응답 시간이 초과되었습니다. 사이트의 대화 기록을 확인하세요.'
            : '로컬 modu-api 서버(18765)에 연결할 수 없습니다.',
        },
      },
    };
  }

  let data;
  try {
    data = await upstream.json();
  } catch {
    return {
      ok: false,
      status: 502,
      data: {
        error: { code: 'bad_gateway', message: 'modu-api 응답을 JSON으로 파싱하지 못했습니다.' },
      },
    };
  }

  return { ok: upstream.ok, status: upstream.status, data };
}

async function handleApiChat(req, res, apiBase, apiKeyFile) {
  const key = await readLocalApiKey(apiKeyFile);
  const body = await readJsonBody(req);

  const payload = {
    model: body.model,
    messages: body.messages,
    stream: false,
    n: 1,
  };
  if (body.request_id !== undefined && body.request_id !== null && body.request_id !== '') {
    payload.request_id = body.request_id;
  }

  const startedAt = Date.now();
  const primary = await postCompletion(apiBase, key, payload);
  if (!primary.ok) {
    sendJson(res, primary.status, primary.data);
    return;
  }

  const primaryText = primary.data?.choices?.[0]?.message?.content;
  if (payload.model === 'goover' && body.auto_fallback !== false && isGooverPublicRedirect(primaryText)) {
    const fallback = await postCompletion(apiBase, key, { ...payload, model: 'goover-general' });
    if (fallback.ok) {
      sendJson(res, 200, {
        ...fallback.data,
        fallback_from: 'goover',
        fallback_to: 'goover-general',
        fallback_notice: primaryText,
        elapsed_ms: Date.now() - startedAt,
      });
      return;
    }
    sendJson(res, 200, {
      ...primary.data,
      fallback_error: fallback.data?.error?.message || '이음큐브 일반 대화 자동 전환에 실패했습니다.',
      elapsed_ms: Date.now() - startedAt,
    });
    return;
  }

  sendJson(res, 200, {
    ...primary.data,
    elapsed_ms: Date.now() - startedAt,
  });
}

/**
 * 로컬 modu-api 웹 UI 프록시 및 정적 파일 서버를 생성합니다.
 */
export function createWebServer(options = {}) {
  const rootDir = fileURLToPath(new URL('..', import.meta.url));
  const apiBase = (options.apiBase || process.env.MODU_API_BASE || 'http://127.0.0.1:18765').replace(/\/+$/, '');
  const apiKeyFile = options.apiKeyFile || process.env.MODU_API_KEY_FILE || resolve(rootDir, '.api-key');
  const publicDir = options.publicDir || process.env.MODU_WEB_DIR || fileURLToPath(new URL('./public', import.meta.url));

  const server = http.createServer(async (req, res) => {
    try {
      const hostHeader = req.headers.host;
      if (!isLocalHostname(hostHeader)) {
        sendError(res, 403, 'forbidden_host', '로컬 호스트 요청만 허용됩니다.');
        return;
      }

      const rawUrl = req.url || '/';
      const rawPathname = rawUrl.split('?')[0];
      const url = new URL(rawUrl, `http://${hostHeader}`);
      const { pathname } = url;

      if (pathname.startsWith('/api/')) {
        if (!isAllowedOrigin(req.headers.origin, hostHeader)) {
          sendError(res, 403, 'forbidden_origin', '허용되지 않은 Origin입니다.');
          return;
        }
        if (req.method === 'GET' && pathname === '/api/health') {
          await handleApiHealth(res, apiBase, apiKeyFile);
          return;
        }
        if (req.method === 'GET' && pathname === '/api/models') {
          await handleApiModels(res, apiBase, apiKeyFile);
          return;
        }
        if (req.method === 'POST' && pathname === '/api/chat') {
          await handleApiChat(req, res, apiBase, apiKeyFile);
          return;
        }
        sendError(res, 404, 'not_found', '지원하지 않는 API 경로입니다.');
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendError(res, 405, 'method_not_allowed', 'GET 요청만 허용됩니다.');
        return;
      }
      await serveStaticFile(res, publicDir, rawPathname);
    } catch (err) {
      if (err.status) {
        sendError(res, err.status, err.code || 'error', err.message);
      } else {
        sendError(res, 500, 'internal', '웹 서버 내부 오류가 발생했습니다.');
      }
    }
  });

  server.requestTimeout = CHAT_TIMEOUT_MS + 10_000;
  return server;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const host = process.env.MODU_WEB_HOST || '127.0.0.1';
  const port = Number(process.env.MODU_WEB_PORT || 18766);
  const server = createWebServer();
  server.on('error', (err) => {
    console.error(`웹 UI 서버 시작 실패 (${err.code}): ${err.message}`);
    process.exitCode = 1;
  });
  server.listen(port, host, () => {
    console.log(`모두의 AI 웹 UI: http://${host}:${port}  |  Ctrl+C 로 종료`);
  });
}
