'use strict';

/* Чат: сообщения, реакции, редактирование, фото, лайтбокс */

const Chat = (() => {
  const QUICK_EMOJIS = ['❤️', '👍', '🔥', '😂', '😮', '😢'];

  const list = () => $('#chatList');
  const scrollBox = () => $('#chatScroll');

  function nearBottom() {
    const sc = scrollBox();
    return sc.scrollHeight - sc.scrollTop - sc.clientHeight < 90;
  }

  function scrollDown() {
    const sc = scrollBox();
    sc.scrollTop = sc.scrollHeight;
  }

  function authorAvatar(msg) {
    const m = memberByUid(msg.authorUid);
    return m ? m.avatar : 'g:' + hashStr(msg.authorName || '?') % GRADIENTS.length;
  }

  /* ---------- Построение сообщения ---------- */

  function prevMsgOf(msgId) {
    const i = state.msgOrder.indexOf(msgId);
    return i > 0 ? state.msgs.get(state.msgOrder[i - 1]) : null;
  }

  function buildMsg(msg) {
    const own = msg.authorUid === state.uid;
    const prev = prevMsgOf(msg.id);
    const cont = !!prev && prev.authorUid === msg.authorUid && msg.time - prev.time < 5 * 60 * 1000;

    const root = el('div', 'msg' + (own ? ' own' : '') + (cont ? ' cont' : ''));
    root.dataset.id = msg.id;

    if (!own) {
      const slot = el('div', 'av-slot');
      const av = avatarNode(authorAvatar(msg), msg.authorName);
      av.title = msg.authorName;
      slot.appendChild(av);
      root.appendChild(slot);
    }

    const bubble = el('div', 'bubble');
    if (!own && !cont) bubble.appendChild(el('div', 'msg-author', msg.authorName));

    if (msg.image) {
      const img = new Image();
      img.className = 'msg-img';
      img.src = msg.image;
      img.alt = 'Фото';
      img.addEventListener('click', () => openLightbox(msg.id));
      bubble.appendChild(img);
    }
    if (msg.text) bubble.appendChild(el('div', 'msg-text', msg.text));

    bubble.appendChild(el('div', 'reacts'));
    const meta = el('div', 'msg-meta');
    bubble.appendChild(meta);
    root.appendChild(bubble);

    /* быстрые реакции при наведении */
    const quick = el('div', 'quick-reacts');
    for (const e of QUICK_EMOJIS) {
      const b = el('button', 'qr', e);
      b.type = 'button';
      b.addEventListener('click', () => react(msg.id, e));
      quick.appendChild(b);
    }
    root.appendChild(quick);

    root.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openMsgMenu(msg.id, e.clientX, e.clientY);
    });
    attachLongPress(root, (x, y) => openMsgMenu(msg.id, x, y));

    refreshMeta(root, msg);
    refreshReacts(root, msg);
    return root;
  }

  function refreshMeta(node, msg) {
    $('.msg-meta', node).textContent = fmtTime(msg.time) + (msg.edited ? ' · изменено' : '');
  }

  function refreshReacts(node, msg) {
    const box = $('.reacts', node);
    box.textContent = '';
    const entries = Object.entries(msg.reactions || {});
    for (const [emoji, users] of entries) {
      if (!users.length) continue;
      const chip = el('button', 'react-chip');
      chip.type = 'button';
      if (users.some((u) => u.uid === state.uid)) chip.classList.add('mine');
      chip.appendChild(el('span', '', emoji));
      const avs = el('span', 'rc-avs');
      for (const u of users.slice(0, 3)) {
        const m = memberByUid(u.uid);
        avs.appendChild(avatarNode(m ? m.avatar : 'g:' + hashStr(u.name) % GRADIENTS.length, u.name));
      }
      chip.appendChild(avs);
      if (users.length > 3) chip.appendChild(el('span', '', String(users.length)));
      chip.title = users.map((u) => u.name).join(', ');
      chip.addEventListener('click', (e) => { e.stopPropagation(); react(msg.id, emoji); });
      box.appendChild(chip);
    }
  }

  function react(id, emoji) {
    App.socket.emit('chat:react', { id, emoji });
  }

  /* ---------- Меню сообщения ---------- */

  function openMsgMenu(id, x, y) {
    const msg = state.msgs.get(id);
    if (!msg) return;
    const own = msg.authorUid === state.uid;
    const items = [];

    const reactRow = el('div', 'menu-reacts');
    for (const e of QUICK_EMOJIS) {
      const b = el('button', 'qr', e);
      b.type = 'button';
      b.addEventListener('click', () => { hideMenu(); react(id, e); });
      reactRow.appendChild(b);
    }
    items.push({ custom: reactRow });
    items.push({ sep: true });

    if (msg.text) {
      items.push({
        label: 'Копировать текст', icon: 'copy',
        onClick: async () => { await copyText(msg.text); toast('Текст скопирован'); },
      });
    }
    if (own && msg.text) {
      items.push({ label: 'Изменить', icon: 'edit', onClick: () => startEdit(msg) });
    }
    if (own || isSelfStaff()) {
      items.push({
        label: 'Удалить', icon: 'trash', danger: true,
        onClick: async () => {
          if (await confirmDlg('Удалить сообщение?', 'Удалить')) {
            App.socket.emit('chat:delete', { id });
          }
        },
      });
    }
    showMenu(items, x, y);
  }

  /* ---------- Редактирование ---------- */

  function startEdit(msg) {
    state.editingId = msg.id;
    $('#editBar').classList.remove('hidden');
    const input = $('#chatInput');
    input.value = msg.text;
    input.focus();
  }

  function cancelEdit() {
    state.editingId = null;
    $('#editBar').classList.add('hidden');
    $('#chatInput').value = '';
  }

  /* ---------- Отправка ---------- */

  function submit() {
    const input = $('#chatInput');
    const text = input.value.trim();
    if (state.editingId) {
      const id = state.editingId;
      if (text) App.socket.emit('chat:edit', { id, text });
      cancelEdit();
      return;
    }
    if (!text) return;
    input.value = '';
    App.socket.emit('chat:send', { text }, (res) => {
      if (res && res.error) toast(res.error, true);
    });
  }

  async function sendImageFile(file) {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      toast('Можно отправлять только изображения', true);
      return;
    }
    try {
      const data = await compressImage(file, 1600, 0.85);
      App.socket.emit('chat:send', { image: data }, (res) => {
        if (res && res.error) toast(res.error, true);
      });
    } catch {
      toast('Не удалось обработать изображение', true);
    }
  }

  /* ---------- Применение событий ---------- */

  function add(msg, opts) {
    state.msgs.set(msg.id, msg);
    state.msgOrder.push(msg.id);
    const keep = nearBottom() || msg.authorUid === state.uid;
    list().appendChild(buildMsg(msg));
    if (keep || (opts && opts.force)) scrollDown();
    // уведомление в полноэкранном режиме
    if (msg.authorUid !== state.uid && App.isStageFullscreen && App.isStageFullscreen()) {
      fsToast(msg);
    }
  }

  function applyEdit(data) {
    const msg = state.msgs.get(data.id);
    if (!msg) return;
    msg.text = data.text;
    msg.edited = true;
    const node = $(`.msg[data-id="${data.id}"]`);
    if (node) {
      const textNode = $('.msg-text', node);
      if (textNode) textNode.textContent = msg.text;
      refreshMeta(node, msg);
    }
  }

  function applyDelete(data) {
    state.msgs.delete(data.id);
    const i = state.msgOrder.indexOf(data.id);
    if (i !== -1) state.msgOrder.splice(i, 1);
    const node = $(`.msg[data-id="${data.id}"]`);
    if (node) node.remove();
    if (state.editingId === data.id) cancelEdit();
  }

  function applyReacts(data) {
    const msg = state.msgs.get(data.id);
    if (!msg) return;
    msg.reactions = data.reactions;
    const node = $(`.msg[data-id="${data.id}"]`);
    if (node) refreshReacts(node, msg);
  }

  function reset(messages) {
    state.msgs.clear();
    state.msgOrder = [];
    list().textContent = '';
    for (const m of messages) {
      state.msgs.set(m.id, m);
      state.msgOrder.push(m.id);
      list().appendChild(buildMsg(m));
    }
    scrollDown();
  }

  /* ---------- Уведомления на полном экране ---------- */

  function fsToast(msg) {
    const wrap = $('#fsToasts');
    const t = el('div', 'fs-toast');
    t.appendChild(avatarNode(authorAvatar(msg), msg.authorName));
    const col = el('div');
    col.appendChild(el('div', 'ft-name', msg.authorName));
    col.appendChild(el('div', 'ft-text', msg.text || '📷 Фото'));
    t.appendChild(col);
    wrap.appendChild(t);
    setTimeout(() => {
      t.classList.add('out');
      setTimeout(() => t.remove(), 320);
    }, 4000);
    while (wrap.children.length > 4) wrap.firstChild.remove();
  }

  /* ---------- Лайтбокс ---------- */

  let lbIds = [];
  let lbIdx = 0;

  function imageIds() {
    return state.msgOrder.filter((id) => {
      const m = state.msgs.get(id);
      return m && m.image;
    });
  }

  function openLightbox(msgId) {
    lbIds = imageIds();
    lbIdx = Math.max(0, lbIds.indexOf(msgId));
    if (!lbIds.length) return;
    renderLb();
    $('#lightbox').classList.remove('hidden');
  }

  function renderLb() {
    const msg = state.msgs.get(lbIds[lbIdx]);
    if (!msg) return closeLightbox();
    $('#lbImg').src = msg.image;
    $('#lbCounter').textContent = (lbIdx + 1) + ' / ' + lbIds.length;
    $('#lbDownload').href = msg.image;
    $('#lbDownload').setAttribute('download', 'photo_' + fmtTime(msg.time).replace(':', '-') + '.jpg');
    $('#lbPrev').classList.toggle('hidden', lbIds.length < 2);
    $('#lbNext').classList.toggle('hidden', lbIds.length < 2);
  }

  function lbStep(d) {
    lbIdx = (lbIdx + d + lbIds.length) % lbIds.length;
    renderLb();
  }

  function closeLightbox() {
    $('#lightbox').classList.add('hidden');
    $('#lbImg').src = '';
  }

  function lightboxOpen() {
    return !$('#lightbox').classList.contains('hidden');
  }

  /* ---------- Инициализация ---------- */

  function init() {
    $('#chatForm').addEventListener('submit', (e) => {
      e.preventDefault();
      submit();
    });
    $('#btnCancelEdit').addEventListener('click', cancelEdit);
    $('#chatInput').addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.editingId) cancelEdit();
    });

    /* лайтбокс */
    $('#lbClose').addEventListener('click', closeLightbox);
    $('#lbPrev').addEventListener('click', () => lbStep(-1));
    $('#lbNext').addEventListener('click', () => lbStep(1));
    $('#lightbox').addEventListener('click', (e) => {
      if (e.target === $('#lightbox')) closeLightbox();
    });
    document.addEventListener('keydown', (e) => {
      if (!lightboxOpen()) return;
      if (e.key === 'Escape') closeLightbox();
      else if (e.key === 'ArrowLeft') lbStep(-1);
      else if (e.key === 'ArrowRight') lbStep(1);
    });

    /* перетаскивание фото */
    let dragDepth = 0;
    window.addEventListener('dragenter', (e) => {
      if (!state.joined) return;
      if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) {
        dragDepth++;
        $('#dropOverlay').classList.remove('hidden');
      }
    });
    window.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) $('#dropOverlay').classList.add('hidden');
    });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      dragDepth = 0;
      $('#dropOverlay').classList.add('hidden');
      if (!state.joined) return;
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) sendImageFile(file);
    });

    /* вставка из буфера обмена */
    $('#chatInput').addEventListener('paste', (e) => {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      for (const it of items) {
        if (it.type.startsWith('image/')) {
          e.preventDefault();
          sendImageFile(it.getAsFile());
          return;
        }
      }
    });
  }

  return { init, add, applyEdit, applyDelete, applyReacts, reset, cancelEdit };
})();
