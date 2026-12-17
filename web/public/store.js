const STORAGE_KEY = 'modu_web_state_v1';

function createId(prefix = 'chat') {
  const rand = crypto.randomUUID ? crypto.randomUUID().slice(0, 8) : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

export function createConversation(overrides = {}) {
  const id = createId('conv');
  return {
    id,
    title: '새 대화',
    mode: overrides.mode || 'single',
    model: overrides.model || 'adot',
    compareModels: Array.isArray(overrides.compareModels) ? overrides.compareModels : ['adot', 'kakao', 'goover'],
    requestId: `web-${id}`,
    updatedAt: Date.now(),
    turns: [],
  };
}

function sanitizeTurnForStorage(turn) {
  return {
    ...turn,
    images: Array.isArray(turn.images)
      ? turn.images.map(({ id, name, mime, size }) => ({ id, name, mime, size }))
      : [],
  };
}

export function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.conversations) && parsed.conversations.length > 0) {
        return {
          version: 1,
          theme: parsed.theme === 'dark' ? 'dark' : 'light',
          activeId: parsed.activeId || parsed.conversations[0].id,
          conversations: parsed.conversations,
        };
      }
    }
  } catch {
    // 저장된 상태가 손상되었으면 기본 상태로 초기화
  }

  const first = createConversation();
  return {
    version: 1,
    theme: 'light',
    activeId: first.id,
    conversations: [first],
  };
}

export function saveState(state) {
  const serializable = {
    version: 1,
    theme: state.theme === 'dark' ? 'dark' : 'light',
    activeId: state.activeId,
    conversations: state.conversations.map((conv) => ({
      ...conv,
      turns: Array.isArray(conv.turns) ? conv.turns.map(sanitizeTurnForStorage) : [],
    })),
  };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(serializable));
  } catch {
    // localStorage 용량 초과 시 무시
  }
}

export function getActiveConversation(state) {
  return state.conversations.find((c) => c.id === state.activeId) || state.conversations[0];
}

/**
 * 특정 모델에 보낼 OpenAI Chat Completions messages 배열을 구성합니다.
 * 과거 턴은 텍스트만 포함하고, 첨부 이미지는 마지막 user 메시지에만 넣습니다.
 */
export function buildChatMessages(conversation, model, prompt, images = [], excludeTurnId = null) {
  const messages = [];
  for (const turn of conversation.turns) {
    if (excludeTurnId && turn.id === excludeTurnId) continue;
    const response = turn.responses?.[model];
    if (!response || response.status !== 'done' || !response.content) continue;
    const userText = turn.prompt?.trim() || '[이미지 첨부 질문]';
    messages.push({ role: 'user', content: userText });
    messages.push({ role: 'assistant', content: response.content });
  }

  const trimmedPrompt = (prompt || '').trim();
  if (images.length > 0) {
    const content = [];
    if (trimmedPrompt) {
      content.push({ type: 'text', text: prompt });
    }
    for (const image of images) {
      content.push({
        type: 'image_url',
        image_url: { url: image.dataUrl },
      });
    }
    messages.push({ role: 'user', content });
  } else {
    messages.push({ role: 'user', content: prompt });
  }

  return messages;
}
