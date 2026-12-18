import {
  MAX_TOTAL_IMAGE_BYTES,
  MODELS_META,
  MODEL_ORDER,
  fetchHealth,
  prepareLocalImage,
  sendChat,
} from './api.js';
import { renderMarkdown } from './markdown.js';
import {
  buildChatMessages,
  createConversation,
  getActiveConversation,
  loadState,
  saveState,
} from './store.js';

const SAMPLE_PROMPTS = [
  '정부24에서 주민등록등본을 발급받는 방법을 정리해 줘.',
  '오늘 발표된 주요 AI 뉴스 3가지를 요약해 줘.',
  'TypeScript와 JavaScript의 차이를 표로 비교해 줘.',
];

const state = loadState();
let pendingImages = [];
let activeRequests = 0;
let dragDepth = 0;

const els = {
  sidebar: document.getElementById('sidebar'),
  sidebarBackdrop: document.getElementById('sidebar-backdrop'),
  btnOpenSidebar: document.getElementById('btn-open-sidebar'),
  btnNewChat: document.getElementById('btn-new-chat'),
  btnToggleTheme: document.getElementById('btn-toggle-theme'),
  convList: document.getElementById('conversation-list'),
  currentRequestId: document.getElementById('current-request-id'),
  btnModeSingle: document.getElementById('btn-mode-single'),
  btnModeCompare: document.getElementById('btn-mode-compare'),
  modelControls: document.getElementById('model-controls'),
  healthBadge: document.getElementById('health-badge'),
  healthText: document.getElementById('health-text'),
  chatFeed: document.getElementById('chat-feed'),
  composerAlert: document.getElementById('composer-alert'),
  attachmentStrip: document.getElementById('attachment-strip'),
  chatForm: document.getElementById('chat-form'),
  imageInput: document.getElementById('image-input'),
  btnAttach: document.getElementById('btn-attach'),
  promptInput: document.getElementById('prompt-input'),
  btnSend: document.getElementById('btn-send'),
  modelHint: document.getElementById('model-hint'),
  dropZone: document.getElementById('drop-zone'),
  dropOverlay: document.getElementById('drop-overlay'),
};

function showAlert(message) {
  if (!message) {
    els.composerAlert.hidden = true;
    els.composerAlert.textContent = '';
    return;
  }
  els.composerAlert.textContent = message;
  els.composerAlert.hidden = false;
}

function applyTheme() {
  document.documentElement.setAttribute('data-theme', state.theme);
  els.btnToggleTheme.textContent = state.theme === 'dark' ? '라이트 모드' : '다크 모드';
}

function closeSidebar() {
  els.sidebar.classList.remove('is-open');
  els.sidebarBackdrop.hidden = true;
}

function openSidebar() {
  els.sidebar.classList.add('is-open');
  els.sidebarBackdrop.hidden = false;
}

function renderSidebar() {
  const active = getActiveConversation(state);
  els.currentRequestId.textContent = active.requestId;

  els.convList.innerHTML = '';
  const sorted = [...state.conversations].sort((a, b) => b.updatedAt - a.updatedAt);
  for (const conv of sorted) {
    const item = document.createElement('div');
    item.className = `conv-item${conv.id === active.id ? ' is-active' : ''}`;
    item.setAttribute('role', 'listitem');

    const main = document.createElement('div');
    main.className = 'conv-item-main';
    const title = document.createElement('div');
    title.className = 'conv-title';
    title.textContent = conv.title;
    const meta = document.createElement('div');
    meta.className = 'conv-meta';
    const modeLabel = conv.mode === 'compare' ? '비교' : MODELS_META[conv.model]?.shortName || conv.model;
    meta.textContent = `${modeLabel} · ${conv.turns.length}턴`;
    main.append(title, meta);

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'conv-delete';
    del.title = '대화 삭제';
    del.textContent = '✕';
    del.addEventListener('click', (event) => {
      event.stopPropagation();
      deleteConversation(conv.id);
    });

    item.addEventListener('click', () => {
      state.activeId = conv.id;
      saveState(state);
      closeSidebar();
      renderAll();
    });

    item.append(main, del);
    els.convList.append(item);
  }
}

function renderTopbarControls() {
  const conv = getActiveConversation(state);
  els.btnModeSingle.classList.toggle('is-active', conv.mode === 'single');
  els.btnModeCompare.classList.toggle('is-active', conv.mode === 'compare');

  els.modelControls.innerHTML = '';
  for (const modelId of MODEL_ORDER) {
    const meta = MODELS_META[modelId];
    const isSelected =
      conv.mode === 'single' ? conv.model === modelId : conv.compareModels.includes(modelId);
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = `model-pill${isSelected ? ' is-selected' : ''}`;

    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.background = meta.colorToken;

    const label = document.createElement('span');
    label.textContent = meta.shortName;

    pill.append(dot, label);
    pill.addEventListener('click', () => {
      if (conv.mode === 'single') {
        conv.model = modelId;
      } else {
        const exists = conv.compareModels.includes(modelId);
        if (exists && conv.compareModels.length === 1) {
          showAlert('비교 모드에서는 최소 1개 이상의 모델을 선택해야 합니다.');
          return;
        }
        conv.compareModels = exists
          ? conv.compareModels.filter((m) => m !== modelId)
          : MODEL_ORDER.filter((m) => conv.compareModels.includes(m) || m === modelId);
      }
      showAlert('');
      saveState(state);
      renderTopbarControls();
      renderComposerState();
    });
    els.modelControls.append(pill);
  }
}

function renderComposerState() {
  const conv = getActiveConversation(state);
  if (conv.mode === 'single') {
    const meta = MODELS_META[conv.model];
    els.modelHint.textContent = `${meta.name} · ${meta.hint}`;
    els.btnAttach.disabled = meta.maxImages === 0;
  } else {
    const names = conv.compareModels.map((m) => MODELS_META[m].shortName).join(' · ');
    els.modelHint.textContent = `동시 비교(${names}) · 이미지는 에이닷올(4)·톡톡박사(1)만 지원`;
    const supportsAny = conv.compareModels.some((m) => MODELS_META[m].maxImages > 0);
    els.btnAttach.disabled = !supportsAny;
  }

  els.attachmentStrip.innerHTML = '';
  els.attachmentStrip.hidden = pendingImages.length === 0;
  for (const image of pendingImages) {
    const chip = document.createElement('div');
    chip.className = 'attachment-chip';

    const img = document.createElement('img');
    img.src = image.dataUrl;
    img.alt = image.name;

    const info = document.createElement('span');
    info.textContent = `${image.name} (${Math.max(1, Math.round(image.size / 1024))} KB)`;

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'attachment-remove';
    removeBtn.textContent = '✕';
    removeBtn.title = '첨부 제거';
    removeBtn.addEventListener('click', () => {
      pendingImages = pendingImages.filter((item) => item.id !== image.id);
      renderComposerState();
    });

    chip.append(img, info, removeBtn);
    els.attachmentStrip.append(chip);
  }

  els.btnSend.disabled = activeRequests > 0;
  els.btnSend.textContent = activeRequests > 0 ? '응답 대기...' : '전송';
}

function createResponseCard(conv, turn, modelId, response) {
  const meta = MODELS_META[modelId];
  const card = document.createElement('article');
  card.className = `response-card${response.status === 'error' ? ' is-error' : ''}`;

  const header = document.createElement('div');
  header.className = 'response-header';

  const modelEl = document.createElement('div');
  modelEl.className = 'response-model';
  const dot = document.createElement('span');
  dot.className = 'dot';
  dot.style.width = '8px';
  dot.style.height = '8px';
  dot.style.borderRadius = '50%';
  dot.style.background = meta.colorToken;
  const title = document.createElement('span');
  title.textContent = meta.name;
  modelEl.append(dot, title);

  const metaEl = document.createElement('div');
  metaEl.className = 'response-meta';
  if (response.fallbackTo === 'goover-general') {
    const fbTag = document.createElement('span');
    fbTag.className = 'tag-reused';
    fbTag.textContent = '일반 대화로 자동 전환';
    metaEl.append(fbTag);
  }
  if (response.sessionReused) {
    const tag = document.createElement('span');
    tag.className = 'tag-reused';
    tag.textContent = '대화 이어짐';
    metaEl.append(tag);
  }
  if (typeof response.elapsedMs === 'number') {
    const sec = document.createElement('span');
    sec.textContent = `${(response.elapsedMs / 1000).toFixed(1)}초`;
    metaEl.append(sec);
  }
  header.append(modelEl, metaEl);
  card.append(header);

  const body = document.createElement('div');
  body.className = 'response-body';
  if (response.status === 'loading') {
    body.innerHTML = `<div class="loading-row"><span class="spinner"></span><span>${meta.name} 응답을 기다리는 중...</span></div>`;
  } else if (response.status === 'error') {
    const errBox = document.createElement('div');
    errBox.className = 'error-box';
    errBox.textContent = response.error || '요청 처리 중 오류가 발생했습니다.';
    body.append(errBox);
  } else if (response.status === 'skipped') {
    const errBox = document.createElement('div');
    errBox.className = 'error-box';
    errBox.textContent = response.error || '이 요청 조건을 지원하지 않아 건너뛰었습니다.';
    body.append(errBox);
  } else {
    body.innerHTML = renderMarkdown(response.content || '');
    if (response.fallbackError) {
      const fbWarn = document.createElement('div');
      fbWarn.className = 'error-box';
      fbWarn.style.marginTop = '8px';
      fbWarn.textContent = `일반 대화 자동 전환 실패: ${response.fallbackError}`;
      body.append(fbWarn);
    }
  }
  card.append(body);

  if (response.status === 'done' || response.status === 'error') {
    const actions = document.createElement('div');
    actions.className = 'response-actions';
    if (response.status === 'done') {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn-ghost btn-sm';
      copyBtn.textContent = '답변 복사';
      copyBtn.addEventListener('click', async () => {
        await navigator.clipboard.writeText(response.content || '');
        copyBtn.textContent = '복사됨';
        setTimeout(() => {
          copyBtn.textContent = '답변 복사';
        }, 1200);
      });
      actions.append(copyBtn);
    }
    if (response.status === 'error') {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn-ghost btn-sm';
      retryBtn.textContent = '다시 시도';
      retryBtn.addEventListener('click', () => retryModelInTurn(conv.id, turn.id, modelId));
      actions.append(retryBtn);
    }
    card.append(actions);
  }

  return card;
}

function renderFeed() {
  const conv = getActiveConversation(state);
  els.chatFeed.innerHTML = '';

  if (conv.turns.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const heading = document.createElement('h1');
    heading.textContent = '모두의 AI 로컬 웹 채팅';
    const desc = document.createElement('p');
    desc.textContent =
      '로그인한 Chrome 세션으로 에이닷올·톡톡박사·이음큐브 공공을 한 화면에서 사용하거나 세 모델의 답변을 동시에 비교할 수 있습니다.';
    const samples = document.createElement('div');
    samples.className = 'sample-prompts';
    for (const sample of SAMPLE_PROMPTS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sample-btn';
      btn.textContent = sample;
      btn.addEventListener('click', () => {
        els.promptInput.value = sample;
        autoResizeTextarea();
        els.promptInput.focus();
      });
      samples.append(btn);
    }
    empty.append(heading, desc, samples);
    els.chatFeed.append(empty);
    return;
  }

  for (const turn of conv.turns) {
    const group = document.createElement('section');
    group.className = 'turn-group';

    const userBubble = document.createElement('div');
    userBubble.className = 'user-bubble';
    if (Array.isArray(turn.images) && turn.images.length > 0) {
      const imgWrap = document.createElement('div');
      imgWrap.className = 'user-images';
      for (const imgInfo of turn.images) {
        if (imgInfo.dataUrl) {
          const thumb = document.createElement('img');
          thumb.className = 'user-thumb';
          thumb.src = imgInfo.dataUrl;
          thumb.alt = imgInfo.name;
          imgWrap.append(thumb);
        } else {
          const pill = document.createElement('span');
          pill.className = 'user-image-pill';
          pill.textContent = `📎 ${imgInfo.name}`;
          imgWrap.append(pill);
        }
      }
      userBubble.append(imgWrap);
    }
    if (turn.prompt) {
      const textDiv = document.createElement('div');
      textDiv.textContent = turn.prompt;
      userBubble.append(textDiv);
    }
    group.append(userBubble);

    const models = turn.models || Object.keys(turn.responses || {});
    const grid = document.createElement('div');
    const colsClass = models.length >= 3 ? ' cols-3' : models.length === 2 ? ' cols-2' : '';
    grid.className = `responses-grid${colsClass}`;

    for (const modelId of models) {
      const resp = turn.responses[modelId] || { status: 'loading' };
      grid.append(createResponseCard(conv, turn, modelId, resp));
    }
    group.append(grid);
    els.chatFeed.append(group);
  }

  els.chatFeed.scrollTop = els.chatFeed.scrollHeight;
}

function renderAll() {
  applyTheme();
  renderSidebar();
  renderTopbarControls();
  renderComposerState();
  renderFeed();
}

function deleteConversation(convId) {
  state.conversations = state.conversations.filter((c) => c.id !== convId);
  if (state.conversations.length === 0) {
    const fresh = createConversation();
    state.conversations = [fresh];
    state.activeId = fresh.id;
  } else if (state.activeId === convId) {
    state.activeId = state.conversations[0].id;
  }
  saveState(state);
  renderAll();
}

function autoResizeTextarea() {
  els.promptInput.style.height = 'auto';
  els.promptInput.style.height = `${Math.min(els.promptInput.scrollHeight, 180)}px`;
}

async function addFiles(fileList) {
  const files = Array.from(fileList || []).filter((f) => f && f.size > 0);
  if (files.length === 0) return;

  const conv = getActiveConversation(state);
  const maxAllowed =
    conv.mode === 'single'
      ? MODELS_META[conv.model].maxImages
      : Math.max(...conv.compareModels.map((m) => MODELS_META[m].maxImages));

  if (maxAllowed === 0) {
    showAlert('현재 선택한 모델은 이미지 첨부를 지원하지 않습니다.');
    return;
  }

  showAlert('');
  let totalBytes = pendingImages.reduce((sum, img) => sum + img.size, 0);
  for (const file of files) {
    if (pendingImages.length >= maxAllowed) {
      showAlert(`최대 ${maxAllowed}장까지만 첨부할 수 있습니다.`);
      break;
    }
    try {
      const prepared = await prepareLocalImage(file);
      if (totalBytes + prepared.size > MAX_TOTAL_IMAGE_BYTES) {
        showAlert('이미지 합계 크기는 최대 10 MiB까지 지원합니다.');
        break;
      }
      totalBytes += prepared.size;
      pendingImages.push(prepared);
    } catch (err) {
      showAlert(err.message);
    }
  }
  renderComposerState();
}

async function dispatchModelCall(conv, turn, modelId, imagesForCall) {
  activeRequests += 1;
  renderComposerState();

  try {
    const messages = buildChatMessages(conv, modelId, turn.prompt, imagesForCall, turn.id);
    const result = await sendChat({
      model: modelId,
      messages,
      requestId: conv.requestId,
    });
    turn.responses[modelId] = {
      status: 'done',
      content: result?.choices?.[0]?.message?.content || '',
      elapsedMs: result?.elapsed_ms,
      sessionReused: Boolean(result?.session_reused),
      fallbackTo: result?.fallback_to || null,
      fallbackError: result?.fallback_error || null,
    };
  } catch (err) {
    turn.responses[modelId] = {
      status: 'error',
      error: err.message || '요청에 실패했습니다.',
    };
  } finally {
    activeRequests = Math.max(0, activeRequests - 1);
    conv.updatedAt = Date.now();
    saveState(state);
    renderSidebar();
    renderComposerState();
    renderFeed();
  }
}

async function retryModelInTurn(convId, turnId, modelId) {
  const conv = state.conversations.find((c) => c.id === convId);
  const turn = conv?.turns.find((t) => t.id === turnId);
  if (!conv || !turn) return;

  const imagesForCall = (turn.images || []).filter((img) => Boolean(img.dataUrl));
  if ((turn.images || []).length > 0 && imagesForCall.length === 0) {
    showAlert('새로고침 이후 과거 턴의 이미지는 다시 첨부해야 재시도할 수 있습니다.');
    return;
  }

  turn.responses[modelId] = { status: 'loading' };
  renderFeed();
  await dispatchModelCall(conv, turn, modelId, imagesForCall);
}

async function handleSubmit() {
  if (activeRequests > 0) return;

  const conv = getActiveConversation(state);
  const prompt = els.promptInput.value;
  const trimmed = prompt.trim();
  const images = [...pendingImages];

  if (!trimmed && images.length === 0) {
    showAlert('질문을 입력하거나 이미지를 첨부하세요.');
    return;
  }

  const targetModels = conv.mode === 'single' ? [conv.model] : [...conv.compareModels];
  if (conv.mode === 'single' && images.length > MODELS_META[conv.model].maxImages) {
    const meta = MODELS_META[conv.model];
    showAlert(
      meta.maxImages === 0
        ? `${meta.name} 모델은 이미지를 지원하지 않습니다.`
        : `${meta.name} 모델은 이미지를 최대 ${meta.maxImages}장까지 보낼 수 있습니다.`
    );
    return;
  }

  showAlert('');
  if (conv.turns.length === 0) {
    const titleSource = trimmed || '이미지 질문';
    conv.title = titleSource.length > 26 ? `${titleSource.slice(0, 26)}...` : titleSource;
  }

  const turn = {
    id: `turn-${Date.now().toString(36)}`,
    prompt,
    images,
    models: targetModels,
    responses: {},
  };

  const runnableModels = [];
  for (const modelId of targetModels) {
    const limit = MODELS_META[modelId].maxImages;
    if (images.length > limit) {
      turn.responses[modelId] = {
        status: 'skipped',
        error:
          limit === 0
            ? `${MODELS_META[modelId].name}은(는) 이미지 첨부를 지원하지 않아 제외되었습니다.`
            : `${MODELS_META[modelId].name}은(는) 최대 ${limit}장까지만 지원하여 제외되었습니다.`,
      };
    } else {
      turn.responses[modelId] = { status: 'loading' };
      runnableModels.push(modelId);
    }
  }

  if (runnableModels.length === 0) {
    showAlert('선택한 모델 중 현재 이미지 조건을 처리할 수 있는 모델이 없습니다.');
    return;
  }

  conv.turns.push(turn);
  conv.updatedAt = Date.now();
  els.promptInput.value = '';
  autoResizeTextarea();
  pendingImages = [];
  saveState(state);
  renderAll();

  await Promise.allSettled(runnableModels.map((modelId) => dispatchModelCall(conv, turn, modelId, images)));
}

async function pollHealth() {
  try {
    const health = await fetchHealth();
    els.healthBadge.classList.remove('is-ready', 'is-busy', 'is-warn', 'is-offline');

    if (!health.serverOnline) {
      els.healthBadge.classList.add('is-offline');
      els.healthText.textContent = 'modu-api 꺼짐 (18765)';
      return;
    }
    if (!health.connected) {
      els.healthBadge.classList.add('is-warn');
      els.healthText.textContent = 'Chrome 확장 미연결';
      return;
    }
    if (Array.isArray(health.busy) && health.busy.length > 0) {
      els.healthBadge.classList.add('is-busy');
      els.healthText.textContent = `처리 중 (${health.busy.join(', ')})`;
      return;
    }
    els.healthBadge.classList.add('is-ready');
    els.healthText.textContent = '연결됨 · 대기 중';
  } catch {
    els.healthBadge.classList.remove('is-ready', 'is-busy', 'is-warn');
    els.healthBadge.classList.add('is-offline');
    els.healthText.textContent = '웹 서버 연결 끊김';
  }
}

els.btnOpenSidebar.addEventListener('click', openSidebar);
els.sidebarBackdrop.addEventListener('click', closeSidebar);

els.btnNewChat.addEventListener('click', () => {
  const current = getActiveConversation(state);
  const fresh = createConversation({ mode: current.mode, model: current.model, compareModels: current.compareModels });
  state.conversations.unshift(fresh);
  state.activeId = fresh.id;
  pendingImages = [];
  showAlert('');
  saveState(state);
  closeSidebar();
  renderAll();
});

els.btnToggleTheme.addEventListener('click', () => {
  state.theme = state.theme === 'dark' ? 'light' : 'dark';
  saveState(state);
  applyTheme();
});

els.btnModeSingle.addEventListener('click', () => {
  const conv = getActiveConversation(state);
  conv.mode = 'single';
  showAlert('');
  saveState(state);
  renderTopbarControls();
  renderComposerState();
});

els.btnModeCompare.addEventListener('click', () => {
  const conv = getActiveConversation(state);
  conv.mode = 'compare';
  showAlert('');
  saveState(state);
  renderTopbarControls();
  renderComposerState();
});

els.btnAttach.addEventListener('click', () => els.imageInput.click());
els.imageInput.addEventListener('change', async () => {
  await addFiles(els.imageInput.files);
  els.imageInput.value = '';
});

els.promptInput.addEventListener('input', autoResizeTextarea);
els.promptInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    handleSubmit();
  }
});

els.promptInput.addEventListener('paste', async (event) => {
  const files = [];
  for (const item of event.clipboardData?.items || []) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  if (files.length > 0) {
    event.preventDefault();
    await addFiles(files);
  }
});

els.chatForm.addEventListener('submit', (event) => {
  event.preventDefault();
  handleSubmit();
});

els.chatFeed.addEventListener('click', async (event) => {
  const btn = event.target.closest('[data-copy-code]');
  if (!btn) return;
  const code = btn.closest('.md-code-block')?.querySelector('pre code')?.textContent || '';
  await navigator.clipboard.writeText(code);
  btn.textContent = '복사됨';
  setTimeout(() => {
    btn.textContent = '복사';
  }, 1200);
});

els.dropZone.addEventListener('dragenter', (event) => {
  if (event.dataTransfer?.types?.includes('Files')) {
    dragDepth += 1;
    els.dropOverlay.hidden = false;
  }
});

els.dropZone.addEventListener('dragover', (event) => {
  if (event.dataTransfer?.types?.includes('Files')) {
    event.preventDefault();
  }
});

els.dropZone.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) {
    els.dropOverlay.hidden = true;
  }
});

els.dropZone.addEventListener('drop', async (event) => {
  event.preventDefault();
  dragDepth = 0;
  els.dropOverlay.hidden = true;
  if (event.dataTransfer?.files?.length) {
    await addFiles(event.dataTransfer.files);
  }
});

renderAll();
pollHealth();
setInterval(pollHealth, 5000);
