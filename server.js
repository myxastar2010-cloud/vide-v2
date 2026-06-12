'use strict';

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;

const app = express();
app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '7d',
  setHeaders(res, filePath) {
    // html всегда свежий, чтобы обновления сайта подхватывались сразу
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  },
}));
app.get('/healthz', (req, res) => res.send('ok'));
// ICE-серверы: STUN бесплатно; TURN можно добавить через переменные окружения
app.get('/ice', (req, res) => {
  const ice = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  ];
  if (process.env.TURN_URL && process.env.TURN_USER && process.env.TURN_PASS) {
    ice.push({
      urls: process.env.TURN_URL,
      username: process.env.TURN_USER,
      credential: process.env.TURN_PASS,
    });
  }
  res.json({ iceServers: ice });
});
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 6 * 1024 * 1024,
  pingInterval: 20000,
  pingTimeout: 25000,
});

/* ---------------- Комнаты ---------------- */

const rooms = new Map(); // code -> room
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const MAX_MESSAGES = 150;
const MAX_MEMBERS = 12;
const HOST_GRACE_MS = 8000;     // время на возврат хоста после обрыва связи
const EMPTY_ROOM_TTL = 10 * 60 * 1000; // пустая комната живёт 10 минут

function genCode() {
  let code;
  do {
    code = Array.from({ length: 6 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function makeRoom() {
  const code = genCode();
  const room = {
    code,
    hostUid: null,
    modUids: new Set(),
    members: new Map(), // socketId -> member
    messages: [],
    screenSharerId: null,
    hostGraceTimer: null,
    emptyTimer: null,
    counter: 0,
  };
  rooms.set(code, room);
  return room;
}

function cleanStr(v, max) {
  if (typeof v !== 'string') return '';
  return Array.from(v).filter((ch) => { const d = ch.codePointAt(0); return d === 10 || (d >= 32 && d !== 127); }).join('').slice(0, max).trim();
}

function validAvatar(v) {
  if (typeof v !== 'string') return 'g:0';
  if (/^g:\d{1,2}$/.test(v)) return v;
  if (v.startsWith('data:image/') && v.length <= 90000) return v;
  return 'g:0';
}

function validImage(v) {
  if (typeof v !== 'string' || !v.startsWith('data:image/')) return null;
  if (v.length > 4 * 1024 * 1024) return null;
  return v;
}

function publicMember(m) {
  return {
    id: m.id, uid: m.uid, name: m.name, avatar: m.avatar,
    micOn: m.micOn, camOn: m.camOn, deafened: m.deafened,
  };
}

function rolesPayload(room) {
  let hostId = null;
  const modIds = [];
  for (const m of room.members.values()) {
    if (m.uid === room.hostUid) hostId = m.id;
    else if (room.modUids.has(m.uid)) modIds.push(m.id);
  }
  return { hostId, modIds };
}

function isHost(room, m) { return m && m.uid === room.hostUid; }
function isStaff(room, m) { return m && (m.uid === room.hostUid || room.modUids.has(m.uid)); }

function transferHost(room) {
  // хостом становится участник, который зашёл раньше всех
  let next = null;
  for (const m of room.members.values()) {
    if (!next || m.joinedAt < next.joinedAt) next = m;
  }
  if (next) {
    room.hostUid = next.uid;
    room.modUids.delete(next.uid);
  }
}

function broadcastRoles(room) {
  io.to(room.code).emit('roles:update', rolesPayload(room));
}

function destroyRoom(room) {
  clearTimeout(room.hostGraceTimer);
  clearTimeout(room.emptyTimer);
  rooms.delete(room.code);
}

function scheduleEmptyCheck(room) {
  clearTimeout(room.emptyTimer);
  room.emptyTimer = setTimeout(() => {
    if (room.members.size === 0) destroyRoom(room);
  }, EMPTY_ROOM_TTL);
}

/* простой лимитер: не больше n событий за окно win мс */
function makeLimiter(n, win) {
  let stamps = [];
  return () => {
    const now = Date.now();
    stamps = stamps.filter((t) => now - t < win);
    if (stamps.length >= n) return false;
    stamps.push(now);
    return true;
  };
}

/* ---------------- Соединения ---------------- */

io.on('connection', (socket) => {
  const chatLimit = makeLimiter(8, 10000);
  const reactLimit = makeLimiter(25, 10000);

  const getRoom = () => rooms.get(socket.data.code);
  const getSelf = () => {
    const room = getRoom();
    return room ? room.members.get(socket.id) : null;
  };

  function joinRoom(room, { name, avatar, uid }, ack) {
    if (room.members.size >= MAX_MEMBERS) {
      return ack && ack({ error: 'Комната заполнена (максимум ' + MAX_MEMBERS + ' человек)' });
    }
    const member = {
      id: socket.id,
      uid: cleanStr(uid, 40) || crypto.randomUUID(),
      name: cleanStr(name, 24) || 'Гость',
      avatar: validAvatar(avatar),
      micOn: false, camOn: false, deafened: false,
      joinedAt: ++room.counter,
    };
    if (!room.hostUid) room.hostUid = member.uid;
    if (member.uid === room.hostUid) {
      clearTimeout(room.hostGraceTimer);
      room.hostGraceTimer = null;
    }
    clearTimeout(room.emptyTimer);

    room.members.set(socket.id, member);
    socket.data.code = room.code;
    socket.join(room.code);

    socket.to(room.code).emit('member:joined', { member: publicMember(member) });
    broadcastRoles(room);

    const snapshot = {
      ok: true,
      code: room.code,
      selfId: socket.id,
      members: Array.from(room.members.values(), publicMember),
      messages: room.messages,
      screenSharerId: room.screenSharerId,
      ...rolesPayload(room),
    };
    if (ack) ack(snapshot);
  }

  function leaveRoom() {
    const room = getRoom();
    if (!room) return;
    const member = room.members.get(socket.id);
    room.members.delete(socket.id);
    socket.leave(room.code);
    socket.data.code = null;
    if (!member) return;

    if (room.screenSharerId === socket.id) {
      room.screenSharerId = null;
      io.to(room.code).emit('screen:state', { sharerId: null });
    }
    io.to(room.code).emit('member:left', { id: socket.id });

    if (room.members.size === 0) {
      scheduleEmptyCheck(room);
      return;
    }
    if (member.uid === room.hostUid) {
      const stillHere = Array.from(room.members.values()).some((m) => m.uid === room.hostUid);
      if (!stillHere) {
        // пауза, чтобы хост успел вернуться после перезагрузки страницы
        clearTimeout(room.hostGraceTimer);
        room.hostGraceTimer = setTimeout(() => {
          const back = Array.from(room.members.values()).some((m) => m.uid === room.hostUid);
          if (!back && room.members.size > 0) {
            transferHost(room);
            broadcastRoles(room);
          }
        }, HOST_GRACE_MS);
      }
    }
    broadcastRoles(room);
  }

  socket.on('room:create', (data, ack) => {
    if (typeof ack !== 'function') return;
    if (socket.data.code) leaveRoom();
    const room = makeRoom();
    joinRoom(room, data || {}, ack);
  });

  socket.on('room:join', (data, ack) => {
    if (typeof ack !== 'function') return;
    const code = cleanStr(data && data.code, 12).toUpperCase();
    const room = rooms.get(code);
    if (!room) return ack({ error: 'Комната не найдена. Проверьте код.' });
    if (socket.data.code) leaveRoom();
    joinRoom(room, data || {}, ack);
  });

  socket.on('room:leave', () => leaveRoom());
  socket.on('disconnect', () => leaveRoom());

  socket.on('profile:update', (data) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !data) return;
    const patch = {};
    const name = cleanStr(data.name, 24);
    if (name) { me.name = name; patch.name = name; }
    if (data.avatar !== undefined) { me.avatar = validAvatar(data.avatar); patch.avatar = me.avatar; }
    if (Object.keys(patch).length) io.to(room.code).emit('member:update', { id: socket.id, patch });
  });

  socket.on('media:state', (data) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !data) return;
    const patch = {};
    for (const k of ['micOn', 'camOn', 'deafened']) {
      if (typeof data[k] === 'boolean') { me[k] = data[k]; patch[k] = data[k]; }
    }
    if (Object.keys(patch).length) socket.to(room.code).emit('member:update', { id: socket.id, patch });
  });

  /* ---------------- Чат ---------------- */

  socket.on('chat:send', (data, ack) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !data) return;
    if (!chatLimit()) return ack && ack({ error: 'Слишком часто. Подождите немного.' });
    const text = cleanStr(data.text, 2000);
    const image = validImage(data.image);
    if (!text && !image) return;
    const msg = {
      id: crypto.randomUUID(),
      authorUid: me.uid,
      authorName: me.name,
      text,
      image,
      time: Date.now(),
      edited: false,
      reactions: {}, // emoji -> [{uid, name}]
    };
    room.messages.push(msg);
    if (room.messages.length > MAX_MESSAGES) room.messages.shift();
    io.to(room.code).emit('chat:new', { msg });
    if (ack) ack({ ok: true, id: msg.id });
  });

  socket.on('chat:edit', (data) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !data) return;
    const msg = room.messages.find((m) => m.id === data.id);
    if (!msg || msg.authorUid !== me.uid) return;
    const text = cleanStr(data.text, 2000);
    if (!text && !msg.image) return;
    msg.text = text;
    msg.edited = true;
    io.to(room.code).emit('chat:edit', { id: msg.id, text: msg.text, edited: true });
  });

  socket.on('chat:delete', (data) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !data) return;
    const idx = room.messages.findIndex((m) => m.id === data.id);
    if (idx === -1) return;
    const msg = room.messages[idx];
    if (msg.authorUid !== me.uid && !isStaff(room, me)) return;
    room.messages.splice(idx, 1);
    io.to(room.code).emit('chat:delete', { id: data.id });
  });

  socket.on('chat:react', (data) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !data || !reactLimit()) return;
    const msg = room.messages.find((m) => m.id === data.id);
    if (!msg) return;
    const emoji = typeof data.emoji === 'string' ? data.emoji.slice(0, 8) : null;

    let had = null;
    for (const [e, users] of Object.entries(msg.reactions)) {
      const i = users.findIndex((u) => u.uid === me.uid);
      if (i !== -1) { had = e; users.splice(i, 1); }
      if (users.length === 0) delete msg.reactions[e];
    }
    // повторный клик той же реакцией снимает её; одна реакция на человека
    if (emoji && emoji !== had) {
      if (!msg.reactions[emoji]) msg.reactions[emoji] = [];
      msg.reactions[emoji].push({ uid: me.uid, name: me.name });
    }
    io.to(room.code).emit('chat:react', { id: msg.id, reactions: msg.reactions });
  });

  /* ---------------- Роли и управление ---------------- */

  socket.on('admin:promote', (data) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !data || !isHost(room, me)) return;
    const target = room.members.get(data.id);
    if (!target || target.uid === room.hostUid) return;
    room.modUids.add(target.uid);
    broadcastRoles(room);
  });

  socket.on('admin:demote', (data) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !data || !isHost(room, me)) return;
    const target = room.members.get(data.id);
    if (!target) return;
    room.modUids.delete(target.uid);
    broadcastRoles(room);
  });

  socket.on('admin:kick', (data) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !data || !isStaff(room, me)) return;
    const target = room.members.get(data.id);
    if (!target || target.id === socket.id) return;
    if (target.uid === room.hostUid) return;                     // хоста выгнать нельзя
    if (room.modUids.has(target.uid) && !isHost(room, me)) return; // модератор не может выгнать модератора
    const targetSocket = io.sockets.sockets.get(target.id);
    if (targetSocket) {
      targetSocket.emit('kicked');
      targetSocket.leave(room.code);
      targetSocket.data.code = null;
    }
    room.members.delete(target.id);
    if (room.screenSharerId === target.id) {
      room.screenSharerId = null;
      io.to(room.code).emit('screen:state', { sharerId: null });
    }
    io.to(room.code).emit('member:left', { id: target.id });
    broadcastRoles(room);
  });

  socket.on('room:setcode', (data, ack) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !isHost(room, me)) return;
    const oldCode = room.code;
    const newCode = genCode();
    rooms.delete(oldCode);
    room.code = newCode;
    rooms.set(newCode, room);
    // переносим всех в новую socket.io-комнату
    for (const id of room.members.keys()) {
      const s = io.sockets.sockets.get(id);
      if (s) { s.leave(oldCode); s.join(newCode); s.data.code = newCode; }
    }
    io.to(newCode).emit('room:code', { code: newCode });
    if (typeof ack === 'function') ack({ ok: true, code: newCode });
  });

  /* ---------------- Трансляция экрана ---------------- */

  socket.on('screen:start', (data, ack) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me) return;
    if (!isStaff(room, me)) return ack && ack({ error: 'Транслировать может только админ' });
    if (room.screenSharerId && room.screenSharerId !== socket.id) {
      return ack && ack({ error: 'Трансляция уже идёт. Сначала её нужно остановить.' });
    }
    room.screenSharerId = socket.id;
    io.to(room.code).emit('screen:state', { sharerId: socket.id });
    if (typeof ack === 'function') ack({ ok: true });
  });

  socket.on('screen:stop', () => {
    const room = getRoom();
    if (!room || room.screenSharerId !== socket.id) return;
    room.screenSharerId = null;
    io.to(room.code).emit('screen:state', { sharerId: null });
  });

  /* ---------------- WebRTC сигналинг ---------------- */

  socket.on('rtc:signal', (data) => {
    const room = getRoom();
    if (!room || !data || typeof data.to !== 'string') return;
    if (!room.members.has(data.to)) return;
    io.to(data.to).emit('rtc:signal', { from: socket.id, data: data.data });
  });
});

server.listen(PORT, () => {
  console.log('Сеанс запущен на порту ' + PORT);
});
