'use strict';

/* Главный модуль: подключение, участники, медиа, сцена */

(() => {
  const socket = io({ transports: ['websocket', 'polling'] });
  App.socket = socket;

  /* потоки */
  let micStream = null;
  let camStream = null;
  let screenStream = null;          // локальная трансляция
  let remoteScreens = new Map();    // peerId -> stream (приходят от других)
  let camStreams = new Map();       // peerId -> stream
  const speaking = new Set();       // кто сейчас говорит (id или 'self')

  let uiHideTimer = null;
  let micFlashTimer = null;
  let pseudoFs = false;

  /* ============================================================
     ВХОД И ВЫХОД
     ============================================================ */

  function profilePayload() {
    return { name: state.name || 'Гость', avatar: state.avatar, uid: state.uid };
  }

  function enterRoom(snapshot) {
    state.joined = true;
    state.code = snapshot.code;
    state.selfId = snapshot.selfId;
    state.hostId = snapshot.hostId;
    state.modIds = new Set(snapshot.modIds);
    state.members = new Map(snapshot.members.map((m) => [m.id, m]));
    state.screenSharerId = snapshot.screenSharerId;

    $('#codeText').textContent = state.code;
    history.replaceState(null, '', '?room=' + state.code);

    $('#home').classList.add('hidden');
    $('#room').classList.remove('hidden');

    Chat.reset(snapshot.messages);
    renderMembers();
    renderStage();
    updateControls();

    // соединяемся со всеми, кто уже в комнате
    for (const m of state.members.values()) {
      if (m.id !== state.selfId) RTC.ensurePeer(m.id);
    }
  }

  function resetToHome(message) {
    state.joined = false;
    RTC.closeAll();
    stopMicTracks();
    stopCamTracks();
    stopShareLocal(false);
    remoteScreens.clear();
    camStreams.clear();
    speaking.clear();
    state.members.clear();
    state.msgs.clear();
    state.msgOrder = [];
    state.micOn = false;
    state.camOn = false;
    state.deafened = false;
    RTC.setDeafened(false);
    state.screenSharerId = null;
    state.code = null;
    Chat.cancelEdit();
    exitFs();
    $('#chatList').textContent = '';
    $('#membersList').textContent = '';
    $('#camStrip').textContent = '';
    $('#camStrip').classList.add('hidden');
    $('#fsToasts').textContent = '';
    $('#room').classList.add('hidden');
    $('#home').classList.remove('hidden');
    history.replaceState(null, '', location.pathname);
    updateControls();
    renderStage();
    if (message) toast(message);
  }

  function join(kind, code) {
    if (!state.name) {
      const v = $('#homeName').value.trim().slice(0, 24);
      if (v) { state.name = v; LS.set('name', v); }
    }
    if (!state.name) {
      toast('Введите ваше имя', true);
      $('#homeName').focus();
      return;
    }
    RTC.warmup();
    const payload = profilePayload();
    if (kind === 'create') {
      socket.emit('room:create', payload, onJoinAck);
    } else {
      socket.emit('room:join', { ...payload, code }, onJoinAck);
    }
  }

  function onJoinAck(res) {
    if (!res) return toast('Нет ответа от сервера', true);
    if (res.error) return toast(res.error, true);
    enterRoom(res);
  }

  /* ============================================================
     УЧАСТНИКИ
     ============================================================ */

  function roleBadge(id) {
    if (id === state.hostId) {
      const b = el('span', 'badge');
      b.appendChild(icon('crown', true));
      b.appendChild(el('span', '', 'Админ'));
      return b;
    }
    if (state.modIds.has(id)) {
      const b = el('span', 'badge');
      b.appendChild(icon('shield', true));
      b.appendChild(el('span', '', 'Админ'));
      return b;
    }
    return null;
  }

  function statusIcons(m) {
    const box = el('span', 'm-icons');
    if (m.deafened) {
      const d = icon('deafen-off', true);
      d.classList.add('deaf-ic');
      d.setAttribute('title', 'Не слышит участников');
      box.appendChild(d);
    }
    const mic = icon(m.micOn ? 'mic' : 'mic-off', true);
    if (!m.micOn) mic.classList.add('mic-off');
    box.appendChild(mic);
    return box;
  }

  function nameLine(m) {
    const line = el('span', 'm-name');
    line.appendChild(el('span', '', m.name));
    if (m.id === state.selfId) line.appendChild(el('span', 'm-you', '(вы)'));
    const badge = roleBadge(m.id);
    if (badge) line.appendChild(badge);
    return line;
  }

  function memberRow(m) {
    const row = el('div', 'member-row');
    row.dataset.id = m.id;
    const wrap = el('div', 'avatar-wrap');
    if (speaking.has(m.id === state.selfId ? 'self' : m.id)) wrap.classList.add('speaking');
    wrap.appendChild(avatarNode(m.avatar, m.name));
    row.appendChild(wrap);
    row.appendChild(nameLine(m));
    row.appendChild(statusIcons(m));
    bindMemberMenu(row, m);
    return row;
  }

  function memberTile(m, stream, mini) {
    const tile = el('div', 'member-tile');
    tile.dataset.id = m.id;
    if (speaking.has(m.id === state.selfId ? 'self' : m.id)) tile.classList.add('speaking');
    const video = document.createElement('video');
    video.autoplay = true;
    video.playsInline = true;
    video.muted = true; // звук идёт через голосовой граф, не через плитку
    video.srcObject = stream;
    tile.appendChild(video);
    const chip = el('div', 'tile-name');
    const av = avatarNode(m.avatar, m.name);
    av.style.width = '18px';
    av.style.height = '18px';
    av.style.fontSize = '8px';
    chip.appendChild(av);
    const nm = el('span', '', m.name + (m.id === state.selfId ? ' (вы)' : ''));
    chip.appendChild(nm);
    if (m.deafened) {
      const d = icon('deafen-off', true);
      d.classList.add('deaf-ic');
      chip.appendChild(d);
    }
    const mic = icon(m.micOn ? 'mic' : 'mic-off', true);
    if (!m.micOn) mic.classList.add('mic-off');
    chip.appendChild(mic);
    tile.appendChild(chip);
    if (!mini) bindMemberMenu(tile, m);
    return tile;
  }

  function streamFor(m) {
    if (m.id === state.selfId) return state.camOn ? camStream : null;
    return camStreams.get(m.id) || null;
  }

  function renderMembers() {
    const listNode = $('#membersList');
    const strip = $('#camStrip');
    listNode.textContent = '';
    strip.textContent = '';

    const members = Array.from(state.members.values());
    // админ всегда сверху
    members.sort((a, b) => (a.id === state.hostId ? -1 : 0) - (b.id === state.hostId ? -1 : 0));

    const withCam = members.filter((m) => m.camOn && streamFor(m));
    const inline = new Set(withCam.slice(0, 2).map((m) => m.id));
    const extra = withCam.slice(2);

    for (const m of members) {
      if (inline.has(m.id)) listNode.appendChild(memberTile(m, streamFor(m)));
      else listNode.appendChild(memberRow(m));
    }
    // блок участников растёт, когда включены камеры
    $('#membersCard').classList.toggle('grown', inline.size > 0);

    // дополнительные камеры — под чатом, с прокруткой
    strip.classList.toggle('hidden', extra.length === 0);
    for (const m of extra) strip.appendChild(memberTile(m, streamFor(m)));

    renderFsStrip();
  }

  /* ---------- Контекстное меню участника ---------- */

  function bindMemberMenu(node, m) {
    const open = (x, y) => openMemberMenu(m.id, x, y);
    node.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open(e.clientX, e.clientY);
    });
    node.addEventListener('click', (e) => {
      if (e.target.closest('video')) return;
      open(e.clientX || 60, e.clientY || 60);
    });
    attachLongPress(node, open);
  }

  function openMemberMenu(id, x, y) {
    const m = state.members.get(id);
    if (!m) return;
    const items = [];
    const self = id === state.selfId;

    /* громкость участника — индивидуально для меня */
    if (!self) {
      const vol = el('div', 'menu-vol');
      const label = el('div', 'menu-vol-label');
      const cur = Math.round((state.volumes.get(m.uid) ?? 1) * 100);
      label.appendChild(el('span', '', 'Громкость'));
      const valSpan = el('span', '', cur + '%');
      label.appendChild(valSpan);
      vol.appendChild(label);
      const range = document.createElement('input');
      range.type = 'range';
      range.min = '0'; range.max = '200'; range.value = String(cur);
      range.addEventListener('input', () => {
        const v = parseInt(range.value, 10) / 100;
        valSpan.textContent = range.value + '%';
        state.volumes.set(m.uid, v);
        RTC.setVolume(id, v);
      });
      vol.appendChild(range);
      items.push({ custom: vol });
    }

    if (!self && isSelfHost()) {
      items.push({ sep: true });
      if (state.modIds.has(id)) {
        items.push({
          label: 'Снять с должности админа', icon: 'shield',
          onClick: () => socket.emit('admin:demote', { id }),
        });
      } else if (id !== state.hostId) {
        items.push({
          label: 'Назначить админом', icon: 'star',
          onClick: () => socket.emit('admin:promote', { id }),
        });
      }
    }
    if (!self && isSelfStaff() && id !== state.hostId && !(state.modIds.has(id) && !isSelfHost())) {
      items.push({
        label: 'Исключить из комнаты', icon: 'kick', danger: true,
        onClick: async () => {
          if (await confirmDlg(`Исключить ${m.name} из комнаты?`, 'Исключить')) {
            socket.emit('admin:kick', { id });
          }
        },
      });
    }
    if (!items.length) return;
    showMenu(items, x, y);
  }

  /* ============================================================
     МИКРОФОН / КАМЕРА / ЗВУК
     ============================================================ */

  function stopMicTracks() {
    if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; }
    RTC.setMic(null);
  }

  function stopCamTracks() {
    if (camStream) { camStream.getTracks().forEach((t) => t.stop()); camStream = null; }
    RTC.setCam(null);
  }

  async function getMic() {
    const c = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    if (state.devices.micId) c.deviceId = { ideal: state.devices.micId };
    return navigator.mediaDevices.getUserMedia({ audio: c });
  }

  async function getCam() {
    const c = { width: { ideal: 1280 }, height: { ideal: 720 } };
    if (state.devices.camId) c.deviceId = { ideal: state.devices.camId };
    return navigator.mediaDevices.getUserMedia({ video: c });
  }

  async function toggleMic() {
    RTC.warmup();
    if (state.micOn) {
      state.micOn = false;
      stopMicTracks();
    } else {
      try {
        micStream = await getMic();
        RTC.setMic(micStream.getAudioTracks()[0]);
        state.micOn = true;
      } catch {
        toast('Нет доступа к микрофону', true);
        return;
      }
    }
    socket.emit('media:state', { micOn: state.micOn });
    patchSelf({ micOn: state.micOn });
    updateControls();
    renderMembers();
    flashMic();
  }

  async function toggleCam() {
    RTC.warmup();
    if (state.camOn) {
      state.camOn = false;
      stopCamTracks();
    } else {
      try {
        camStream = await getCam();
        RTC.setCam(camStream.getVideoTracks()[0]);
        state.camOn = true;
      } catch {
        toast('Нет доступа к камере', true);
        return;
      }
    }
    socket.emit('media:state', { camOn: state.camOn });
    patchSelf({ camOn: state.camOn });
    updateControls();
    renderMembers();
  }

  function toggleDeafen() {
    state.deafened = !state.deafened;
    RTC.setDeafened(state.deafened);
    socket.emit('media:state', { deafened: state.deafened });
    patchSelf({ deafened: state.deafened });
    updateControls();
    renderMembers();
    toast(state.deafened ? 'Звук участников выключен' : 'Звук участников включён');
  }

  async function restartMic() {
    if (!state.micOn) return;
    if (micStream) micStream.getTracks().forEach((t) => t.stop());
    try {
      micStream = await getMic();
      RTC.setMic(micStream.getAudioTracks()[0]);
    } catch { toast('Не удалось переключить микрофон', true); }
  }

  async function restartCam() {
    if (!state.camOn) return;
    if (camStream) camStream.getTracks().forEach((t) => t.stop());
    try {
      camStream = await getCam();
      RTC.setCam(camStream.getVideoTracks()[0]);
      renderMembers();
    } catch { toast('Не удалось переключить камеру', true); }
  }

  App.restartMic = restartMic;
  App.restartCam = restartCam;
  App.renderMembers = renderMembers;

  function patchSelf(patch) {
    const me = state.members.get(state.selfId);
    if (me) Object.assign(me, patch);
  }

  function setBtnIcon(btn, name) {
    const use = btn.querySelector('use');
    if (use) use.setAttribute('href', '#i-' + name);
  }

  function updateControls() {
    const mic = $('#btnMic');
    mic.classList.toggle('on', state.micOn);
    setBtnIcon(mic, state.micOn ? 'mic' : 'mic-off');

    const cam = $('#btnCam');
    cam.classList.toggle('on', state.camOn);
    setBtnIcon(cam, state.camOn ? 'cam' : 'cam-off');

    const deaf = $('#btnDeafen');
    deaf.classList.toggle('danger-on', state.deafened);
    setBtnIcon(deaf, state.deafened ? 'deafen-off' : 'deafen');
  }

  function flashMic() {
    const flash = $('#micFlash');
    setBtnIcon(flash, state.micOn ? 'mic' : 'mic-off');
    flash.querySelector('span').textContent = state.micOn ? 'Микрофон включён' : 'Микрофон выключен';
    flash.classList.toggle('off', !state.micOn);
    flash.classList.remove('hidden', 'fade');
    clearTimeout(micFlashTimer);
    micFlashTimer = setTimeout(() => {
      flash.classList.add('fade');
      setTimeout(() => flash.classList.add('hidden'), 400);
    }, 1500);
  }

  /* ============================================================
     СЦЕНА И ТРАНСЛЯЦИЯ
     ============================================================ */

  function activeScreenStream() {
    if (state.sharing && screenStream) return screenStream;
    if (state.screenSharerId && state.screenSharerId !== state.selfId) {
      return remoteScreens.get(state.screenSharerId) || null;
    }
    return null;
  }

  function renderStage() {
    const video = $('#stageVideo');
    const ph = $('#stagePlaceholder');
    const staff = state.joined && isSelfStaff();
    const stream = state.joined ? activeScreenStream() : null;

    $('#shareControls').classList.toggle('hidden', !staff);
    $('#btnNewCode').classList.toggle('hidden', !state.joined || !isSelfHost());
    $('#btnStopShare').classList.toggle('hidden', !state.sharing);
    $('#btnFullscreen').classList.toggle('hidden', !stream);

    if (stream) {
      ph.classList.add('hidden');
      video.classList.remove('hidden');
      if (video.srcObject !== stream) video.srcObject = stream;
      video.muted = state.sharing; // свою трансляцию не слушаем — звук уже рядом
      video.play().then(() => {
        $('#stageUnmute').classList.add('hidden');
      }).catch(() => {
        if (!state.sharing) $('#stageUnmute').classList.remove('hidden');
      });
    } else {
      video.srcObject = null;
      video.classList.add('hidden');
      ph.classList.remove('hidden');
      $('#stageUnmute').classList.add('hidden');
      if (isFs()) exitFs();
      const sharerGone = !state.screenSharerId;
      $('#phTitle').textContent = staff ? 'Мини-браузер' : 'Ожидание трансляции';
      $('#phHint').textContent = staff
        ? 'Покажите всем фильм или видео с любого сайта.'
        : (sharerGone ? 'Админ ещё не начал показ. Здесь появится фильм — с картинкой и звуком.' : 'Трансляция начинается…');
    }
    scheduleUiHide();
  }

  async function startShare() {
    socket.emit('screen:start', {}, async (res) => {
      if (res && res.error) return toast(res.error, true);
      try {
        screenStream = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: 30, max: 60 }, width: { max: 1920 }, height: { max: 1080 } },
          audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        });
      } catch {
        socket.emit('screen:stop');
        return;
      }
      if (!screenStream.getAudioTracks().length) {
        toast('Звук вкладки не выбран — зрители не услышат видео', true);
      }
      state.sharing = true;
      RTC.setScreen(screenStream);
      renderStage();
    });
  }

  function stopShareLocal(notify) {
    if (screenStream) {
      screenStream.getTracks().forEach((t) => t.stop());
      screenStream = null;
    }
    if (state.sharing) {
      state.sharing = false;
      RTC.setScreen(null);
      if (notify) socket.emit('screen:stop');
    }
  }

  RTC.onScreenEnded = () => {
    stopShareLocal(true);
    renderStage();
  };

  RTC.onScreen = (peerId, stream) => {
    remoteScreens.set(peerId, stream);
    if (state.screenSharerId === peerId) renderStage();
  };

  RTC.onCam = (peerId, stream) => {
    if (stream) camStreams.set(peerId, stream);
    else camStreams.delete(peerId);
    renderMembers();
  };

  RTC.onSpeaking = (id, on) => {
    if (on) speaking.add(id);
    else speaking.delete(id);
    const realId = id === 'self' ? state.selfId : id;
    // точечно обновляем кольца, без полного перерендера
    $$(`.member-row[data-id="${realId}"] .avatar-wrap`).forEach((w) => w.classList.toggle('speaking', on));
    $$(`.member-tile[data-id="${realId}"]`).forEach((t) => t.classList.toggle('speaking', on));
    $$(`.fs-tile[data-id="${realId}"]`).forEach((t) => t.classList.toggle('speaking', on));
  };

  /* ============================================================
     ПОЛНЫЙ ЭКРАН
     ============================================================ */

  function isFs() {
    return document.fullscreenElement === $('#stage') || pseudoFs;
  }
  App.isStageFullscreen = isFs;

  function enterFs() {
    const stage = $('#stage');
    if (stage.requestFullscreen) {
      stage.requestFullscreen().catch(() => enablePseudoFs());
    } else {
      enablePseudoFs();
    }
    onFsChange();
  }

  function enablePseudoFs() {
    pseudoFs = true;
    $('#stage').classList.add('fs-fallback');
    onFsChange();
  }

  function exitFs() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    if (pseudoFs) {
      pseudoFs = false;
      $('#stage').classList.remove('fs-fallback');
    }
    onFsChange();
  }

  function onFsChange() {
    const fs = isFs();
    setBtnIcon($('#btnFullscreen'), fs ? 'close' : 'full');
    if (fs) renderFsStrip();
    else {
      $('#fsStrip').classList.add('hidden');
      $('#fsStrip').textContent = '';
    }
    showUi();
  }

  function renderFsStrip() {
    if (!isFs()) return;
    const strip = $('#fsStrip');
    strip.textContent = '';
    for (const m of state.members.values()) {
      const tile = el('div', 'fs-tile');
      tile.dataset.id = m.id;
      if (speaking.has(m.id === state.selfId ? 'self' : m.id)) tile.classList.add('speaking');
      const stream = streamFor(m);
      if (m.camOn && stream) {
        const v = document.createElement('video');
        v.autoplay = true;
        v.playsInline = true;
        v.muted = true;
        v.srcObject = stream;
        tile.appendChild(v);
      } else {
        const wrap = el('div', 'avatar-wrap');
        if (speaking.has(m.id === state.selfId ? 'self' : m.id)) wrap.classList.add('speaking');
        const av = avatarNode(m.avatar, m.name);
        av.style.width = '44px';
        av.style.height = '44px';
        av.style.fontSize = '17px';
        wrap.appendChild(av);
        tile.appendChild(wrap);
      }
      tile.appendChild(el('div', 'fs-name', m.name));
      strip.appendChild(tile);
    }
    /* мини-кнопки управления */
    const ctrl = el('div', 'fs-ctrl');
    const micBtn = el('button', 'round-btn' + (state.micOn ? ' on' : ''));
    micBtn.type = 'button';
    micBtn.appendChild(icon(state.micOn ? 'mic' : 'mic-off'));
    micBtn.addEventListener('click', toggleMic);
    ctrl.appendChild(micBtn);
    const deafBtn = el('button', 'round-btn' + (state.deafened ? ' danger-on' : ''));
    deafBtn.type = 'button';
    deafBtn.appendChild(icon(state.deafened ? 'deafen-off' : 'deafen'));
    deafBtn.addEventListener('click', toggleDeafen);
    ctrl.appendChild(deafBtn);
    strip.appendChild(ctrl);
    showUi();
  }

  /* авто-скрытие интерфейса на сцене */
  function showUi() {
    $('#stage').classList.remove('hide-ui');
    if (isFs()) $('#fsStrip').classList.remove('hidden');
    scheduleUiHide();
  }

  function scheduleUiHide() {
    clearTimeout(uiHideTimer);
    const hasVideo = !!activeScreenStream();
    if (!hasVideo && !isFs()) return; // без видео панель видна всегда
    uiHideTimer = setTimeout(() => {
      $('#stage').classList.add('hide-ui');
      $('#fsStrip').classList.add('hidden');
    }, 2800);
  }

  /* ============================================================
     СОБЫТИЯ СЕРВЕРА
     ============================================================ */

  socket.on('member:joined', ({ member }) => {
    state.members.set(member.id, member);
    RTC.ensurePeer(member.id);
    const savedVol = state.volumes.get(member.uid);
    if (savedVol !== undefined) RTC.setVolume(member.id, savedVol);
    renderMembers();
  });

  socket.on('member:left', ({ id }) => {
    state.members.delete(id);
    RTC.closePeer(id);
    camStreams.delete(id);
    remoteScreens.delete(id);
    renderMembers();
  });

  socket.on('member:update', ({ id, patch }) => {
    const m = state.members.get(id);
    if (!m) return;
    Object.assign(m, patch);
    renderMembers();
  });

  socket.on('roles:update', ({ hostId, modIds }) => {
    const wasStaff = isSelfStaff();
    state.hostId = hostId;
    state.modIds = new Set(modIds);
    renderMembers();
    renderStage();
    if (!wasStaff && isSelfStaff()) toast('Теперь вы админ');
    else if (wasStaff && !isSelfStaff()) toast('Вы больше не админ');
  });

  socket.on('room:code', ({ code }) => {
    state.code = code;
    $('#codeText').textContent = code;
    history.replaceState(null, '', '?room=' + code);
    toast('Код комнаты изменён: ' + code);
  });

  socket.on('chat:new', ({ msg }) => Chat.add(msg));
  socket.on('chat:edit', (d) => Chat.applyEdit(d));
  socket.on('chat:delete', (d) => Chat.applyDelete(d));
  socket.on('chat:react', (d) => Chat.applyReacts(d));

  socket.on('screen:state', ({ sharerId }) => {
    state.screenSharerId = sharerId;
    if (!sharerId) {
      if (state.sharing) stopShareLocal(false);
      remoteScreens.clear();
    }
    renderStage();
  });

  socket.on('kicked', () => resetToHome('Вас исключили из комнаты'));

  socket.on('rtc:signal', ({ from, data }) => RTC.handleSignal(from, data));

  socket.on('disconnect', () => {
    if (state.joined) toast('Связь потеряна, переподключение…', true);
  });

  socket.io.on('reconnect', () => {
    if (!state.joined || !state.code) return;
    RTC.closeAll();
    camStreams.clear();
    remoteScreens.clear();
    socket.emit('room:join', { ...profilePayload(), code: state.code }, (res) => {
      if (!res || res.error) {
        resetToHome(res && res.error ? res.error : 'Комната закрыта');
        return;
      }
      const wasSharing = state.sharing;
      enterRoom(res);
      socket.emit('media:state', { micOn: state.micOn, camOn: state.camOn, deafened: state.deafened });
      patchSelf({ micOn: state.micOn, camOn: state.camOn, deafened: state.deafened });
      if (wasSharing && screenStream) {
        socket.emit('screen:start', {}, (r) => {
          if (r && r.ok) {
            state.sharing = true;
            renderStage();
          } else {
            stopShareLocal(false);
          }
        });
      }
      renderMembers();
      toast('Соединение восстановлено');
    });
  });

  /* ============================================================
     ИНТЕРФЕЙС
     ============================================================ */

  function initHome() {
    $('#homeName').value = state.name;
    Settings.refreshPreviews();

    /* клик по аватарке — перебор градиентов */
    $('#homeAvatar').addEventListener('click', () => {
      let idx = 0;
      if (state.avatar.startsWith('g:')) idx = (parseInt(state.avatar.slice(2), 10) + 1) % GRADIENTS.length;
      state.avatar = 'g:' + idx;
      Settings.commitProfile();
    });

    $('#homeName').addEventListener('input', () => {
      state.name = $('#homeName').value.trim().slice(0, 24);
      LS.set('name', state.name);
      Settings.refreshPreviews();
    });

    $('#btnCreate').addEventListener('click', () => join('create'));
    $('#joinForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const code = $('#joinCode').value.trim().toUpperCase();
      if (code.length < 4) return toast('Введите код комнаты', true);
      join('join', code);
    });

    /* код из ссылки */
    const fromUrl = new URLSearchParams(location.search).get('room');
    if (fromUrl) {
      $('#joinCode').value = fromUrl.toUpperCase().slice(0, 6);
      $('#joinCode').focus();
    } else {
      $('#homeName').focus();
    }
  }

  function initRoomUi() {
    $('#btnLeave').addEventListener('click', async () => {
      if (await confirmDlg('Выйти из комнаты?', 'Выйти')) {
        socket.emit('room:leave');
        resetToHome();
      }
    });

    $('#codeChip').addEventListener('click', async () => {
      await copyText(state.code);
      toast('Код скопирован');
    });
    $('#btnCopyLink').addEventListener('click', async () => {
      await copyText(location.origin + location.pathname + '?room=' + state.code);
      toast('Ссылка-приглашение скопирована');
    });
    $('#btnNewCode').addEventListener('click', async () => {
      if (await confirmDlg('Сменить код комнаты? Старые ссылки перестанут работать.', 'Сменить')) {
        socket.emit('room:setcode', {}, () => {});
      }
    });

    $('#btnMic').addEventListener('click', toggleMic);
    $('#btnCam').addEventListener('click', toggleCam);
    $('#btnDeafen').addEventListener('click', toggleDeafen);

    /* трансляция */
    $('#btnShare').addEventListener('click', startShare);
    $('#btnStopShare').addEventListener('click', () => {
      stopShareLocal(true);
      renderStage();
    });
    $('#btnOpenUrl').addEventListener('click', openUrl);
    $('#urlInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); openUrl(); }
    });

    /* полный экран */
    $('#btnFullscreen').addEventListener('click', () => (isFs() ? exitFs() : enterFs()));
    document.addEventListener('fullscreenchange', onFsChange);
    $('#stageVideo').addEventListener('dblclick', () => (isFs() ? exitFs() : enterFs()));

    /* движение мыши/касание — показать интерфейс */
    const stage = $('#stage');
    stage.addEventListener('mousemove', showUi);
    stage.addEventListener('touchstart', showUi, { passive: true });
    stage.addEventListener('click', showUi);

    /* горячая клавиша V — микрофон */
    document.addEventListener('keydown', (e) => {
      if (e.code !== 'KeyV' || !state.joined) return;
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      e.preventDefault();
      toggleMic();
    });

    $('#stageUnmute').addEventListener('click', () => {
      RTC.warmup();
      const video = $('#stageVideo');
      video.muted = false;
      video.play().then(() => $('#stageUnmute').classList.add('hidden')).catch(() => {});
    });
  }

  function openUrl() {
    let url = $('#urlInput').value.trim();
    if (!url) return;
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    try {
      const u = new URL(url);
      window.open(u.href, '_blank', 'noopener');
    } catch {
      toast('Некорректная ссылка', true);
    }
  }

  /* ============================================================
     СТАРТ
     ============================================================ */

  Settings.init();
  Chat.init();
  initHome();
  initRoomUi();
  updateControls();

  window.addEventListener('beforeunload', () => {
    if (state.joined) socket.emit('room:leave');
  });
})();
