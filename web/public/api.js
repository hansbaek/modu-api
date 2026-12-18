export const MODELS_META = {
  adot: {
    id: 'adot',
    name: '에이닷올',
    shortName: '에이닷올',
    maxImages: 4,
    hint: '범용 대화 · 이미지 최대 4장',
    colorToken: 'var(--model-adot)',
  },
  kakao: {
    id: 'kakao',
    name: '톡톡박사',
    shortName: '톡톡박사',
    maxImages: 1,
    hint: '실시간 검색 강점 · 이미지 1장',
    colorToken: 'var(--model-kakao)',
  },
  goover: {
    id: 'goover',
    name: '이음큐브 공공',
    shortName: '이음큐브 공공',
    maxImages: 0,
    hint: '공공 특화 · 일반 질문 시 일반 대화로 자동 전환',
    colorToken: 'var(--model-goover)',
  },
  'goover-general': {
    id: 'goover-general',
    name: '이음큐브 일반',
    shortName: '이음큐브 일반',
    maxImages: 0,
    hint: '일반 대화(ai.daum.net) · 이미지 미지원',
    colorToken: 'var(--model-goover-general)',
  },
};

export const MODEL_ORDER = ['adot', 'kakao', 'goover', 'goover-general'];
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 10 * 1024 * 1024;

function detectMimeFromBytes(bytes) {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('이미지 파일을 읽지 못했습니다.'));
    reader.readAsDataURL(file);
  });
}

/**
 * 로컬 이미지 파일의 매직 바이트와 크기를 검사하고 base64 data URL로 변환합니다.
 */
export async function prepareLocalImage(file) {
  if (!file) {
    throw new Error('유효한 이미지 파일이 아닙니다.');
  }
  if (file.size > MAX_IMAGE_BYTES) {
    throw new Error(`'${file.name}' 크기가 5 MiB를 초과합니다.`);
  }
  const headerBuffer = await file.slice(0, 12).arrayBuffer();
  const mime = detectMimeFromBytes(new Uint8Array(headerBuffer));
  if (!mime) {
    throw new Error(`'${file.name}'은(는) 지원하지 않는 형식입니다. PNG, JPEG, WebP만 첨부하세요.`);
  }
  const rawDataUrl = await readAsDataUrl(file);
  const commaIndex = rawDataUrl.indexOf(',');
  const base64Part = commaIndex >= 0 ? rawDataUrl.slice(commaIndex + 1) : '';
  return {
    id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random()),
    name: file.name || `image.${mime.split('/')[1]}`,
    mime,
    size: file.size,
    dataUrl: `data:${mime};base64,${base64Part}`,
  };
}

export async function fetchHealth() {
  const response = await fetch('/api/health', { cache: 'no-store' });
  return response.json();
}

export async function fetchModels() {
  const response = await fetch('/api/models', { cache: 'no-store' });
  if (!response.ok) {
    throw new Error('모델 목록을 불러오지 못했습니다.');
  }
  return response.json();
}

export async function sendChat({ model, messages, requestId }) {
  const body = { model, messages };
  if (requestId) {
    body.request_id = requestId;
  }
  const response = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({
    error: { code: 'invalid_json', message: `HTTP ${response.status} 응답을 해석하지 못했습니다.` },
  }));
  if (!response.ok) {
    const err = new Error(data?.error?.message || `요청 실패 (HTTP ${response.status})`);
    err.status = response.status;
    err.code = data?.error?.code || 'api_error';
    throw err;
  }
  return data;
}
