'use strict';

/*
 * WebRTC mesh: голос, камеры и трансляция экрана.
 * Каждая пара участников связана одним RTCPeerConnection
 * («perfect negotiation»). Дорожки помечаются метками
 * mic / cam / screen / screenAudio через карту mid -> label.
 */

const RTC = (() => {
  let iceServers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  fetch('/ice').then((r) => r.json()).then((j) => {
    if (j && Array.isArray(j.iceServers) && j.iceServers.length) iceServers = j.iceServers;
  }).catch(() => {});

  const peers = new Map(); // socketId -> peer
  const local = { mic: null, cam: null, screen: null, screenAudio: null };
  let screenOutStream = null;

  let audioCtx = null;
  let voicesBus = null;      // общий узел громкости голосов (для «выключить всех»)
  let deafened = false;
  let selfAnalyser = null;
  let selfSrcNode = null;

  /* колбэки наружу */
  const api = {
    onCam: () => {},          // (peerId, stream|null)
    onScreen: () => {},       // (peerId, stream)
    onSpeaking: () => {},     // (peerId | 'self', bool)
    onScreenEnded: () => {},  // локальная трансляция прервана пользователем
  };

  function send(to, data) {
    if (App.socket) App.socket.emit('rtc:signal', { to, data });
  }

  /* ---------- Аудио-граф ---------- */

  function ensureCtx() {
    if (audioCtx) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    audioCtx = new AC();
    voicesBus = audioCtx.createGain();
    voicesBus.gain.value = deafened ? 0 : 1;
    voicesBus.connect(audioCtx.destination);
  }

  function resumeCtx() {
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  }
  document.addEventListener('pointerdown', resumeCtx, { capture: true });
  document.addEventListener('keydown', resumeCtx, { capture: true });

  function attachMicAudio(peer, stream) {
    detachMicAudio(peer);
    ensureCtx();
    if (!audioCtx) return;
    // скрытый элемент нужен Chrome, чтобы поток «тёк» в WebAudio
    peer.audioEl = new Audio();
    peer.audioEl.srcObject = stream;
    peer.audioEl.muted = true;
    peer.audioEl.play().catch(() => {});
    try {
      peer.srcNode = audioCtx.createMediaStreamSource(stream);
      peer.gain = audioCtx.createGain();
      peer.gain.gain.value = peer.volume;
      peer.srcNode.connect(peer.gain);
      peer.gain.connect(voicesBus);
      peer.analyser = audioCtx.createAnalyser();
      peer.analyser.fftSize = 512;
      peer.srcNode.connect(peer.analyser);
    } catch (e) { console.warn('audio graph', e); }
    resumeCtx();
  }

  function detachMicAudio(peer) {
    if (peer.srcNode) { try { peer.srcNode.disconnect(); } catch {} peer.srcNode = null; }
    if (peer.gain) { try { peer.gain.disconnect(); } catch {} peer.gain = null; }
    peer.analyser = null;
    if (peer.audioEl) { peer.audioEl.srcObject = null; peer.audioEl = null; }
  }

  /* ---------- Индикация речи ---------- */

  const speakState = new Map(); // id -> {on, lastLoud}
  const buf = new Uint8Array(512);

  function rms(analyser) {
    analyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = (buf[i] - 128) / 128;
      sum += v * v;
    }
    return Math.sqrt(sum / buf.length);
  }

  setInterval(() => {
    const now = Date.now();
    const check = (id, analyser) => {
      if (!analyser) return;
      const loud = rms(analyser) > 0.045;
      let st = speakState.get(id);
      if (!st) { st = { on: false, lastLoud: 0 }; speakState.set(id, st); }
      if (loud) st.lastLoud = now;
      const next = loud || (st.on && now - st.lastLoud < 350);
      if (next !== st.on) { st.on = next; api.onSpeaking(id, next); }
    };
    check('self', selfAnalyser);
    for (const p of peers.values()) check(p.id, p.analyser);
  }, 120);

  /* ---------- Peer ---------- */

  function currentMidLabels(p) {
    const map = {};
    for (const t of p.pc.getTransceivers()) {
      if (t.mid === null) continue;
      for (const [label, sender] of Object.entries(p.senders)) {
        if (sender && t.sender === sender) map[t.mid] = label;
      }
    }
    return map;
  }

  /* стерео и высокий битрейт для звука трансляции */
  function tuneSdp(desc) {
    return {
      type: desc.type,
      sdp: desc.sdp.replace(/useinbandfec=1/g, 'useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=256000'),
    };
  }

  function ensurePeer(id) {
    if (id === state.selfId) return null;
    let p = peers.get(id);
    if (p) return p;
    const pc = new RTCPeerConnection({ iceServers });
    p = {
      id, pc,
      polite: String(state.selfId) > String(id),
      makingOffer: false,
      ignoreOffer: false,
      settingRemoteAnswer: false,
      midLabels: new Map(),
      senders: { mic: null, cam: null, screen: null, screenAudio: null },
      volume: 1,
      audioEl: null, srcNode: null, gain: null, analyser: null,
    };
    peers.set(id, p);

    pc.onnegotiationneeded = async () => {
      try {
        p.makingOffer = true;
        await pc.setLocalDescription();
        send(id, { description: tuneSdp(pc.localDescription), midLabels: currentMidLabels(p) });
      } catch (e) { console.warn('negotiation', e); }
      finally { p.makingOffer = false; }
    };
    pc.onicecandidate = ({ candidate }) => send(id, { candidate });
    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed') pc.restartIce();
    };
    pc.ontrack = (ev) => handleTrack(p, ev);

    // отдаём новому участнику всё, что уже включено у нас
    if (local.mic) addOrReplace(p, 'mic', local.mic, null);
    if (local.cam) addOrReplace(p, 'cam', local.cam, null);
    if (local.screen) {
      addOrReplace(p, 'screen', local.screen, screenOutStream);
      if (local.screenAudio) addOrReplace(p, 'screenAudio', local.screenAudio, screenOutStream);
      tuneScreenSender(p);
    }
    return p;
  }

  function addOrReplace(p, label, track, stream) {
    const sender = p.senders[label];
    if (sender) {
      sender.replaceTrack(track).catch((e) => console.warn('replaceTrack', e));
    } else if (track) {
      p.senders[label] = p.pc.addTrack(track, stream || new MediaStream([track]));
    }
  }

  async function tuneScreenSender(p) {
    const sender = p.senders.screen;
    if (!sender) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      // делим бюджет исходящего канала между зрителями
      const n = Math.max(1, peers.size);
      params.encodings[0].maxBitrate = Math.min(6000000, Math.max(2500000, Math.floor(14000000 / n)));
      params.degradationPreference = 'maintain-framerate';
      await sender.setParameters(params);
    } catch {}
  }

  function retuneAll() {
    if (!local.screen) return;
    for (const p of peers.values()) tuneScreenSender(p);
  }

  function handleTrack(p, ev) {
    const label = p.midLabels.get(ev.transceiver.mid) || (ev.track.kind === 'audio' ? 'mic' : 'cam');
    const stream = (ev.streams && ev.streams[0]) || new MediaStream([ev.track]);

    if (label === 'mic') {
      attachMicAudio(p, stream);
      stream.onremovetrack = () => detachMicAudio(p);
    } else if (label === 'cam') {
      api.onCam(p.id, stream);
      stream.onremovetrack = () => api.onCam(p.id, null);
    } else if (label === 'screen') {
      api.onScreen(p.id, stream);
    }
    // screenAudio приходит в том же stream, что и screen — играет в элементе сцены
  }

  async function handleSignal(from, data) {
    const p = ensurePeer(from);
    if (!p) return;
    const pc = p.pc;
    try {
      if (data.midLabels) {
        for (const [mid, label] of Object.entries(data.midLabels)) p.midLabels.set(mid, label);
      }
      if (data.description) {
        const desc = data.description;
        const readyForOffer = !p.makingOffer && (pc.signalingState === 'stable' || p.settingRemoteAnswer);
        const collision = desc.type === 'offer' && !readyForOffer;
        p.ignoreOffer = !p.polite && collision;
        if (p.ignoreOffer) return;
        p.settingRemoteAnswer = desc.type === 'answer';
        await pc.setRemoteDescription(desc);
        p.settingRemoteAnswer = false;
        if (desc.type === 'offer') {
          await pc.setLocalDescription();
          send(from, { description: tuneSdp(pc.localDescription), midLabels: currentMidLabels(p) });
        }
      } else if (data.candidate) {
        try { await pc.addIceCandidate(data.candidate); }
        catch (e) { if (!p.ignoreOffer) console.warn('ice', e); }
      }
    } catch (e) { console.warn('signal', e); }
  }

  function closePeer(id) {
    const p = peers.get(id);
    if (!p) return;
    detachMicAudio(p);
    try { p.pc.close(); } catch {}
    peers.delete(id);
    speakState.delete(id);
    retuneAll();
  }

  function closeAll() {
    for (const id of Array.from(peers.keys())) closePeer(id);
  }

  /* ---------- Локальные медиа ---------- */

  function setMic(track) {
    local.mic = track;
    for (const p of peers.values()) addOrReplace(p, 'mic', track, null);
    // собственный индикатор речи
    if (selfSrcNode) { try { selfSrcNode.disconnect(); } catch {} selfSrcNode = null; selfAnalyser = null; }
    if (track) {
      ensureCtx();
      if (audioCtx) {
        try {
          selfSrcNode = audioCtx.createMediaStreamSource(new MediaStream([track]));
          selfAnalyser = audioCtx.createAnalyser();
          selfAnalyser.fftSize = 512;
          selfSrcNode.connect(selfAnalyser);
        } catch {}
      }
      resumeCtx();
    } else {
      api.onSpeaking('self', false);
      const st = speakState.get('self');
      if (st) st.on = false;
    }
  }

  function setCam(track) {
    local.cam = track;
    for (const p of peers.values()) addOrReplace(p, 'cam', track, null);
  }

  function setScreen(stream) {
    if (stream) {
      const v = stream.getVideoTracks()[0] || null;
      const a = stream.getAudioTracks()[0] || null;
      if (v) { try { v.contentHint = 'motion'; } catch {} }
      if (a) { try { a.contentHint = 'music'; } catch {} }
      local.screen = v;
      local.screenAudio = a;
      screenOutStream = stream;
      for (const p of peers.values()) {
        if (v) addOrReplace(p, 'screen', v, stream);
        if (a) addOrReplace(p, 'screenAudio', a, stream);
        tuneScreenSender(p);
      }
      if (v) v.addEventListener('ended', () => api.onScreenEnded());
    } else {
      if (local.screen) { try { local.screen.stop(); } catch {} }
      if (local.screenAudio) { try { local.screenAudio.stop(); } catch {} }
      local.screen = null;
      local.screenAudio = null;
      screenOutStream = null;
      for (const p of peers.values()) {
        addOrReplace(p, 'screen', null, null);
        addOrReplace(p, 'screenAudio', null, null);
      }
    }
  }

  function setVolume(id, v) {
    const p = peers.get(id);
    if (!p) return;
    p.volume = v;
    if (p.gain) p.gain.gain.value = v;
  }

  function setDeafened(b) {
    deafened = b;
    if (voicesBus) voicesBus.gain.value = b ? 0 : 1;
  }

  /* прогрев аудио по жесту пользователя */
  function warmup() {
    ensureCtx();
    resumeCtx();
  }

  return {
    ensurePeer, handleSignal, closePeer, closeAll,
    setMic, setCam, setScreen, setVolume, setDeafened, warmup,
    retuneAll,
    get peerCount() { return peers.size; },
    set onCam(fn) { api.onCam = fn; },
    set onScreen(fn) { api.onScreen = fn; },
    set onSpeaking(fn) { api.onSpeaking = fn; },
    set onScreenEnded(fn) { api.onScreenEnded = fn; },
  };
})();
