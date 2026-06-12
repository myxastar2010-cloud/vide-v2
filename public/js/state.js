'use strict';

/* Глобальное состояние приложения */

const App = { socket: null };

const LS = {
  get(key, def) {
    try {
      const v = localStorage.getItem('seans:' + key);
      return v === null ? def : JSON.parse(v);
    } catch { return def; }
  },
  set(key, val) {
    try { localStorage.setItem('seans:' + key, JSON.stringify(val)); } catch {}
  },
};

/* Градиентные аватарки */
const GRADIENTS = [
  ['#7b8cff', '#b56bff'],
  ['#ff8e6e', '#ff639b'],
  ['#35d49a', '#38b6ff'],
  ['#ffd166', '#ff8e6e'],
  ['#5da0ff', '#7c6bff'],
  ['#f472b6', '#a78bfa'],
  ['#34d399', '#a3e635'],
  ['#fb7185', '#fbbf24'],
  ['#60a5fa', '#34d399'],
  ['#c084fc', '#f472b6'],
];

function makeUid() {
  try { return crypto.randomUUID(); }
  catch { return 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }
}

const state = {
  uid: LS.get('uid', null) || (() => { const u = makeUid(); LS.set('uid', u); return u; })(),
  name: LS.get('name', ''),
  avatar: LS.get('avatar', 'g:' + Math.floor(Math.random() * GRADIENTS.length)),
  theme: LS.get('theme', 'graphite'),
  devices: LS.get('devices', { micId: null, camId: null }),

  joined: false,
  code: null,
  selfId: null,
  hostId: null,
  modIds: new Set(),
  members: new Map(),   // socketId -> member
  msgs: new Map(),      // msgId -> msg
  msgOrder: [],

  micOn: false,
  camOn: false,
  deafened: false,
  screenSharerId: null,
  sharing: false,

  editingId: null,
  volumes: new Map(),   // uid -> 0..2 (личная громкость каждого участника)
};

function memberByUid(uid) {
  for (const m of state.members.values()) if (m.uid === uid) return m;
  return null;
}

function isSelfHost() { return state.hostId === state.selfId; }
function isSelfStaff() { return isSelfHost() || state.modIds.has(state.selfId); }
