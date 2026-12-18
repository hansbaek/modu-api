// Chrome serializes this function and runs it in an isolated world in the new tab.
export async function interact({model,phase,url,prompt,deadline,previous=0,resume=false,images=[]}) {
  const visible = e => e && e.getBoundingClientRect().width>0 && e.getBoundingClientRect().height>0 &&
    getComputedStyle(e).visibility!=='hidden' && !e.closest('[inert],[aria-hidden="true"]');
  const find = (root,selector) => Array.from(root?.querySelectorAll(selector)||[]).filter(visible);
  const text = el => (el?.innerText||'').trim();
  const label = el => el.getAttribute('aria-label')||el.title||text(el);
  const paused = ms => new Promise(resolve=>setTimeout(resolve,ms));
  const stop = root => find(root,'button').some(b=>/^(?:답변 |응답 |생성 |답변 생성 |응답 생성 )?(?:중지|정지|중단|멈추기|멈춤|중지하기|중단하기|Stop)(?: 버튼)?$/i.test(label(b)));
  const blockedDialogs = () => find(document,'[role="dialog"],[role="alertdialog"],dialog[open]');
  const blocked = () => blockedDialogs().length>0;
  const describeBlocked = () => {
    const first=blockedDialogs()[0];
    if (!first) return '';
    const detail=first.getAttribute('aria-label')||first.className||text(first).replace(/\s+/g,' ').slice(0,40);
    return detail ? ` (${String(detail).slice(0,50)})` : '';
  };
  const dismissPromotion=async()=>{
    if (model!=='kakao') return;
    const dialog=find(document,'.promotion-banner-dialog,[role="dialog"][aria-label*="프로모션"]')[0];
    if (!dialog) return;
    if (!dialog.hasAttribute('data-closing')) {
      const dismiss=find(dialog,'.promotion-banner-dialog-dismiss');
      const close=dismiss.length ? dismiss : find(dialog,'button[aria-label="닫기"],.promotion-banner-dialog-close');
      if (close.length>=1) close[0].click();
    }
    for(let i=0;i<10 && blocked();i++) {
      await paused(150);
      const closing=document.querySelectorAll('.promotion-banner-dialog[data-closing],.promotion-banner-dialog-backdrop-closing');
      if (closing.length) {
        for (const el of closing) el.dispatchEvent(new Event('animationend',{bubbles:true}));
      }
    }
  };
  const home = new URL(url);
  if (location.origin!==home.origin) return {error:'다른 사이트로 이동했습니다.'};
  if (Date.now()>=deadline-2000) return {error:'요청 시간이 만료됐습니다.'};
  const turns=()=>model==='adot' ? find(document,'main.modu-chat__body .modu-user-bubble') :
    model==='kakao' ? find(document.querySelector('ai-chatkit')?.shadowRoot,'.chat_block.user_bubble') :
    model==='goover-general' ? find(document,'.aio-chat-msg.aio-chat-msg--user') :
    find(document,'main [data-slot="turn"] [data-slot="user-bubble"]');
  if (phase==='prepare') {
    if (location.pathname!==home.pathname) return {wait:'요청한 대화 화면이 아닙니다. 로그인을 확인하세요.'};
    if (model==='kakao' && !resume && !blocked()) await paused(1100);
    await dismissPromotion();
    if (blocked()) return {wait:`사이트에서 안내창 또는 로그인 화면을 확인하세요.${describeBlocked()}`};
    const before=turns().length;
    if (resume && !before) return {wait:'기존 대화 내용을 불러오지 못했습니다. 로그인과 대화 기록을 확인하세요.'};
    if (!resume && before) return {error:'새 대화가 열리지 않아 중단했습니다.'};
    const fields={
      adot:['textarea.modu-chat-input__field','.modu-chat-input__pill','button.modu-chat-input__send[aria-label="전송 버튼"]'],
      kakao:['textarea.chat-composer-input','.chat-composer-box','button[aria-label="전송"]'],
      goover:['form textarea[aria-label="질문 입력"]','form','button[type="submit"][aria-label="전송"]'],
      'goover-general':['textarea.moai-composer__input','form.moai-composer','button.moai-composer__send[aria-label="전송"]']
    };
    const [input,container,send]=fields[model];
    const boxes=find(document,input);
    const daumBusy=model==='goover-general' && find(document,'button.moai-composer__send--stop,button.moai-composer__send--busy').length>0;
    if (boxes.length!==1 || boxes[0].disabled || boxes[0].readOnly || stop(document) || daumBusy) return {wait:'입력란이 준비되지 않았습니다. 서비스의 로그인 상태를 확인하세요.'};
    const box=boxes[0];
    const wrap=box.closest(container);
    if (!wrap) return {wait:'입력란 옆에서 전송 영역을 찾지 못했습니다.'};
    if (box.value || wrap.querySelector('input[type="file"]')?.files?.length) return {error:'작성 중인 내용이 있어 중단했습니다.'};
    if (box.maxLength>=0 && prompt.length>box.maxLength) return {error:'질문이 사이트의 입력 제한을 넘습니다.'};
    if (model!=='goover-general' && find(document,'button,a').some(el=>/^(로그인|로그인하기|카카오 로그인|카카오계정으로 로그인)$/.test(label(el)))) return {error:'먼저 사이트에 로그인하세요.'};
    const composer=box.closest('.modu-chat-input,.chat-composer')||wrap;
    const previews=()=>find(composer,model==='adot'?'img.modu-chat-input__thumb-img':'img').filter(e=>e.naturalWidth>0).length;
    const removals=()=>find(composer,'button').filter(b=>/삭제|제거|첨부 취소|이미지 닫기|이미지 선택 해제/.test(label(b))).length;
    const attached=()=>Math.max(previews(),removals());
    if (attached()) return {error:'기존 첨부파일이 있어 중단했습니다.'};
    if (images.length) {
      const inputs=composer.querySelectorAll('input[type="file"]');
      const fileInput=inputs[0];
      if (inputs.length!==1 || fileInput.disabled || fileInput.files.length || (!fileInput.multiple && images.length>1))
        return {error:'이 화면에서는 요청한 이미지 첨부를 처리할 수 없습니다.'};
      const transfer=new DataTransfer();
      for (const image of images) {
        const bytes=Uint8Array.from(atob(image.data),c=>c.charCodeAt(0));
        const file=new File([bytes],'image-'+(transfer.files.length+1)+'.'+image.mime.split('/')[1],{type:image.mime});
        try {
          const bitmap=await createImageBitmap(file);
          bitmap.close();
        } catch { return {error:'브라우저에서 이미지를 열지 못했습니다.'}; }
        transfer.items.add(file);
      }
      await dismissPromotion();
      if (location.pathname!==home.pathname || !visible(box) || blocked() || box.value || Date.now()>=deadline-2000)
        return {error:'이미지를 첨부하기 전에 화면이 바뀌었습니다.'};
      if(model==='adot') fileInput.accept='image/*';
      fileInput.files=transfer.files;
      fileInput.dispatchEvent(new Event('input',{bubbles:true,composed:true}));
      fileInput.dispatchEvent(new Event('change',{bubbles:true,composed:true}));
      const until=Math.min(Date.now()+45000,deadline-3000);
      let readySince=0;
      while(Date.now()<until) {
        await paused(350);
        await dismissPromotion();
        if (!visible(box) || blocked() || box.value || location.pathname!==home.pathname)
          return {error:'이미지 첨부 중 화면이 바뀌었습니다.'};
        if (attached()===images.length && !find(composer,'[role="progressbar"],[aria-busy="true"],progress').length) {
          if (!readySince) readySince=Date.now();
          if (Date.now()-readySince>=1200) break;
        } else readySince=0;
      }
      if (!readySince || Date.now()-readySince<1200 || attached()!==images.length)
        return {error:'첨부 미리보기를 확인하지 못해 질문을 보내지 않았습니다.'};
    }
    box.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(box,prompt);
    box.dispatchEvent(new InputEvent('input',{bubbles:true,composed:true,inputType:'insertText',data:prompt}));
    const sendUntil=Math.min(deadline-2000,Date.now()+(images.length?30000:5500));
    while(Date.now()<sendUntil) {
      await paused(150);
      await dismissPromotion();
      if (turns().length!==before || !visible(box) || box.value!==prompt || blocked() || location.pathname!==home.pathname)
        return {error:'입력 내용이나 화면이 바뀌어 전송하지 않았습니다.'};
      const buttons=find(wrap,send).filter(e=>!e.disabled && e.getAttribute('aria-disabled')!=='true');
      if (images.length && (attached()!==images.length || find(composer,'[role="progressbar"],[aria-busy="true"],progress').length))
        continue;
      if (buttons.length===1 && Date.now()<deadline-2000) {
        buttons[0].click();
        return {sent:true,previous:before};
      }
    }
    return {error:'질문 전송 버튼을 찾지 못했습니다.'};
  }

  await dismissPromotion();
  if (blocked()) return {error:`대화 화면에서 안내창을 확인하세요.${describeBlocked()}`};
  if (turns().length<=previous) return {busy:true};
  const busy=stop(document);
  const normalize=s=>s.replace(/\s+/g,' ').trim();
  const matches=e=>normalize(text(e))===normalize(prompt);
  const changed={error:'화면의 질문이 요청과 다릅니다. 대화 기록을 확인하세요.'};
  if (model==='adot') {
    const root=document.querySelector('main.modu-chat__body');
    const question=find(root,'.modu-user-bubble').at(-1);
    if (!question) return {busy:true};
    if (!matches(question.querySelector('.modu-user-bubble__text'))) return changed;
    const after=selector=>find(root,selector).filter(e=>question.compareDocumentPosition(e)&Node.DOCUMENT_POSITION_FOLLOWING);
    const blocks=after('.modu-message-list__flow .modu-md');
    const stamp=after('.modu-message-list__time').at(-1);
    return {text:blocks.map(text).filter(Boolean).join('\n\n'),busy,
      done:!!(blocks.length && stamp && (blocks.at(-1).compareDocumentPosition(stamp)&Node.DOCUMENT_POSITION_FOLLOWING))};
  }
  if (model==='kakao') {
    const root=document.querySelector('ai-chatkit')?.shadowRoot;
    const question=find(root,'.chat_block.user_bubble').at(-1);
    if (!question) return {busy:true};
    if (!matches(question.querySelector('.bubble_message'))) return changed;
    const answers=find(root,'.chat_block:not(.user_bubble)').filter(e=>question.compareDocumentPosition(e)&Node.DOCUMENT_POSITION_FOLLOWING);
    const blocks=answers.flatMap(e=>find(e,'.response_block'));
    return {text:blocks.map(text).filter(Boolean).join('\n\n'),busy:busy||stop(root),
      done:answers.some(e=>find(e,'button[aria-label="답변 복사"],button.btn_response_copy').length>0)};
  }

  if (model==='goover-general') {
    const question=find(document,'.aio-chat-msg.aio-chat-msg--user').at(-1);
    if (!question) return {busy:true};
    if (!matches(question.querySelector('.moai-chat-bubble') || question)) return changed;
    const aiMsg=find(document,'.aio-chat-msg.aio-chat-msg--ai')
      .filter(e=>question.compareDocumentPosition(e)&Node.DOCUMENT_POSITION_FOLLOWING)
      .at(-1);
    if (!aiMsg) return {busy:true};
    const generating=busy || aiMsg.getAttribute('aria-busy')==='true' ||
      find(document,'button.moai-composer__send--stop,button.moai-composer__send--busy').length>0;
    const aurRoot=aiMsg.querySelector('.moai-chat-answer-body aurora-ui')?.shadowRoot;
    const blocks=aurRoot
      ? Array.from(aurRoot.querySelectorAll('aurora-block:not(.aurora-block--column)')).filter(b=>
          b.querySelector('aurora-text,aurora-text-list,aurora-code,aurora-table,aurora-markdown,p,pre,table,ul,ol'))
      : [];
    const cleanText=blocks
      .map(b=>text(b).replace(/\n?출처\s+\d+건/g,'').trim())
      .filter(Boolean)
      .join('\n\n');
    const done=!generating && aiMsg.getAttribute('aria-busy')==='false' &&
      find(aiMsg,'button.moai-answer-actions__btn[aria-label="복사하기"]').length>0;
    return {text:cleanText,busy:generating,done};
  }

  const turn=find(document,'main [data-slot="turn"][data-latest="true"]').at(-1);
  const question=turn?.querySelector('[data-slot="user-bubble"]');
  if (!question) return {busy:true};
  if (!matches(question)) return changed;
  const blocks=find(turn,'[data-slot="answer"] [data-slot="answer-markdown"]');
  return {text:blocks.map(text).filter(Boolean).join('\n\n'),busy,
    done:find(turn,'button[aria-label="복사"]').length>0};
}
