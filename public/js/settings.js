'use strict';

/* Настройки: профиль, аватар, устройства, темы */

const Settings = (() => {
  const THEMES = [
    { id: 'graphite', name: 'Графит', sw: 'linear-gradient(135deg, #23263a, #3d2b55)' },
    { id: 'midnight', name: 'Полночь', sw: 'linear-gradient(135deg, #112a48, #14365e)' },
    { id: 'aurora', name: 'Аврора', sw: 'linear-gradient(135deg, #0d3b2e, #14486b)' },
    { id: 'sunset', name: 'Закат', sw: 'linear-gradient(135deg, #4a2336, #5d3a1f)' },
    { id: 'porcelain', name: 'Фарфор', sw: 'linear-gradient(135deg, #dfe4f5, #efe1fa)' },
  ];
  const THEME_COLORS = {
    graphite: '#101116', midnight: '#070b16', aurora: '#07120f',
    sunset: '#150e12', porcelain: '#eceef6',
  };

  function applyTheme(id) {
    if (!THEMES.some((t) => t.id === id)) id = 'graphite';
    state.theme = id;
    document.documentElement.dataset.theme = id;
    const meta = $('meta[name="theme-color"]');
    if (meta) meta.content = THEME_COLORS[id];
    LS.set('theme', id);
    const sel = $('#themeGrid');
    if (sel) $$('.theme-card', sel).forEach((c) => c.classList.toggle('sel', c.dataset.id === id));
  }

  /* ---------- Применение профиля ---------- */

  function commitProfile() {
    LS.set('name', state.name);
    LS.set('avatar', state.avatar);
    refreshPreviews();
    if (state.joined && App.socket) {
      App.socket.emit('profile:update', { name: state.name, avatar: state.avatar });
      // обновляем себя локально
      const me = state.members.get(state.selfId);
      if (me) { me.name = state.name; me.avatar = state.avatar; }
      if (App.renderMembers) App.renderMembers();
    }
  }

  function refreshPreviews() {
    const home = $('#homeAvatar');
    if (home) fillAvatar(home, state.avatar, state.name || 'Г');
    const prev = $('#setAvatarPreview');
    if (prev) fillAvatar(prev, state.avatar, state.name || 'Г');
    markSelectedAvatar();
  }

  function markSelectedAvatar() {
    $$('.av-option').forEach((o) => {
      o.classList.toggle('sel', o.dataset.av === state.avatar);
    });
  }

  /* ---------- Устройства ---------- */

  async function fillDevices() {
    const micSel = $('#micSelect');
    const camSel = $('#camSelect');
    micSel.textContent = '';
    camSel.textContent = '';
    let devices = [];
    try { devices = await navigator.mediaDevices.enumerateDevices(); } catch {}
    const mics = devices.filter((d) => d.kind === 'audioinput');
    const cams = devices.filter((d) => d.kind === 'videoinput');
    const fill = (sel, items, savedId, defLabel) => {
      if (!items.length) {
        const o = el('option', '', 'Не найдено');
        o.value = '';
        sel.appendChild(o);
        return;
      }
      items.forEach((d, i) => {
        const o = el('option', '', d.label || defLabel + ' ' + (i + 1));
        o.value = d.deviceId;
        sel.appendChild(o);
      });
      if (savedId && items.some((d) => d.deviceId === savedId)) sel.value = savedId;
    };
    fill(micSel, mics, state.devices.micId, 'Микрофон');
    fill(camSel, cams, state.devices.camId, 'Камера');
    const noLabels = devices.length > 0 && devices.every((d) => !d.label);
    $('#btnPermAV').classList.toggle('hidden', !noLabels && devices.length > 0);
  }

  /* ---------- Открытие ---------- */

  function open() {
    $('#setName').value = state.name;
    refreshPreviews();
    fillDevices();
    $('#settingsModal').classList.remove('hidden');
  }

  function close() {
    const name = $('#setName').value.trim().slice(0, 24);
    if (name && name !== state.name) {
      state.name = name;
      commitProfile();
    }
    $('#settingsModal').classList.add('hidden');
  }

  /* ---------- Инициализация ---------- */

  function init() {
    applyTheme(state.theme);

    /* сетка аватарок */
    const grid = $('#avatarGrid');
    GRADIENTS.forEach((g, i) => {
      const o = el('button', 'av-option');
      o.type = 'button';
      o.dataset.av = 'g:' + i;
      o.style.background = `linear-gradient(135deg, ${g[0]}, ${g[1]})`;
      o.addEventListener('click', () => {
        state.avatar = 'g:' + i;
        commitProfile();
      });
      grid.appendChild(o);
    });

    /* загрузка своего фото */
    $('#avatarFile').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        state.avatar = await compressImage(file, 128, 0.82);
        commitProfile();
      } catch {
        toast('Не удалось загрузить фото', true);
      }
    });

    /* темы */
    const tg = $('#themeGrid');
    THEMES.forEach((t) => {
      const card = el('div', 'theme-card');
      card.dataset.id = t.id;
      const sw = el('div', 'theme-swatch');
      sw.style.background = t.sw;
      card.appendChild(sw);
      card.appendChild(el('div', 'theme-name', t.name));
      card.addEventListener('click', () => applyTheme(t.id));
      tg.appendChild(card);
    });
    applyTheme(state.theme);

    /* имя — применяем по Enter и при потере фокуса */
    const nameInput = $('#setName');
    const commitName = () => {
      const v = nameInput.value.trim().slice(0, 24);
      if (v && v !== state.name) {
        state.name = v;
        commitProfile();
      }
    };
    nameInput.addEventListener('change', commitName);
    nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { commitName(); nameInput.blur(); } });

    /* устройства */
    $('#btnPermAV').addEventListener('click', async () => {
      try {
        const s = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
        s.getTracks().forEach((t) => t.stop());
      } catch {
        try {
          const s = await navigator.mediaDevices.getUserMedia({ audio: true });
          s.getTracks().forEach((t) => t.stop());
        } catch {}
      }
      fillDevices();
    });
    $('#micSelect').addEventListener('change', (e) => {
      state.devices.micId = e.target.value || null;
      LS.set('devices', state.devices);
      if (state.micOn && App.restartMic) App.restartMic();
    });
    $('#camSelect').addEventListener('change', (e) => {
      state.devices.camId = e.target.value || null;
      LS.set('devices', state.devices);
      if (state.camOn && App.restartCam) App.restartCam();
    });

    /* открыть/закрыть */
    $('#btnSettings').addEventListener('click', open);
    $('#btnSettingsClose').addEventListener('click', close);
    $('#settingsModal').addEventListener('click', (e) => {
      if (e.target === $('#settingsModal')) close();
    });

    refreshPreviews();
  }

  return { init, open, applyTheme, refreshPreviews, commitProfile };
})();
