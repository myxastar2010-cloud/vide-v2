/* Функциональный тест протокола сервера: комнаты, чат, роли, выгон, смена кода */
const { io } = require('socket.io-client');

const URL = 'http://localhost:3000';
let pass = 0, fail = 0;
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; console.log('  FAIL', label); }
}

function connect(name, uid) {
  return new Promise((resolve) => {
    const s = io(URL, { transports: ['websocket'] });
    s.on('connect', () => resolve(s));
    s.data = { name, uid };
  });
}

function emitAck(socket, event, payload) {
  return new Promise((resolve) => {
    socket.emit(event, payload, resolve);
    setTimeout(() => resolve({ error: 'ACK TIMEOUT' }), 3000);
  });
}

function waitEvent(socket, event, timeout = 3000) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), timeout);
    socket.once(event, (d) => { clearTimeout(t); resolve(d === undefined ? '__fired__' : d); });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  console.log('--- Создание и вход ---');
  const a = await connect('Анна', 'uid-anna');
  const created = await emitAck(a, 'room:create', { name: 'Анна', avatar: 'g:1', uid: 'uid-anna' });
  ok(created.ok && created.code && created.hostId === a.id, 'комната создана, Анна — хост');
  const code = created.code;

  const bad = await emitAck(a, 'room:join', { code: 'ZZZZZZ', name: 'X', uid: 'x' });
  ok(!!bad.error, 'вход с неверным кодом отклонён');

  const b = await connect('Борис', 'uid-boris');
  const joinedEvt = waitEvent(a, 'member:joined');
  const joinedB = await emitAck(b, 'room:join', { code, name: 'Борис', avatar: 'g:2', uid: 'uid-boris' });
  ok(joinedB.ok && joinedB.members.length === 2, 'Борис вошёл, видит двоих');
  const evt = await joinedEvt;
  ok(evt && evt.member.name === 'Борис', 'Анна получила событие о входе Бориса');

  console.log('--- Чат ---');
  const msgEvtB = waitEvent(b, 'chat:new');
  const sent = await emitAck(a, 'chat:send', { text: 'Привет, Борис!' });
  ok(sent.ok, 'сообщение отправлено');
  const got = await msgEvtB;
  ok(got && got.msg.text === 'Привет, Борис!' && got.msg.authorName === 'Анна', 'Борис получил сообщение');
  const msgId = got.msg.id;

  // реакции: одна на человека, замена и снятие
  let reactEvt = waitEvent(a, 'chat:react');
  b.emit('chat:react', { id: msgId, emoji: '❤️' });
  let r = await reactEvt;
  ok(r && r.reactions['❤️'] && r.reactions['❤️'][0].uid === 'uid-boris', 'реакция Бориса видна');
  reactEvt = waitEvent(a, 'chat:react');
  b.emit('chat:react', { id: msgId, emoji: '🔥' });
  r = await reactEvt;
  ok(r && !r.reactions['❤️'] && r.reactions['🔥'], 'реакция заменилась (одна на человека)');
  reactEvt = waitEvent(a, 'chat:react');
  b.emit('chat:react', { id: msgId, emoji: '🔥' });
  r = await reactEvt;
  ok(r && Object.keys(r.reactions).length === 0, 'повторная реакция снимает её');

  // редактирование: чужое нельзя, своё можно
  b.emit('chat:edit', { id: msgId, text: 'взлом' });
  await sleep(300);
  let editEvt = waitEvent(b, 'chat:edit');
  a.emit('chat:edit', { id: msgId, text: 'Привет, Борис! (изм)' });
  const e = await editEvt;
  ok(e && e.text === 'Привет, Борис! (изм)' && e.edited, 'автор отредактировал сообщение');

  // удаление чужого участником — нельзя; своё — можно
  b.emit('chat:delete', { id: msgId });
  await sleep(300);
  const delEvt = waitEvent(b, 'chat:delete');
  a.emit('chat:delete', { id: msgId });
  ok(!!(await delEvt), 'автор удалил сообщение');

  console.log('--- Роли ---');
  // Борис не может назначать и менять код
  b.emit('admin:promote', { id: a.id });
  const codeRes = await emitAck(b, 'room:setcode', {});
  ok(codeRes.error === 'ACK TIMEOUT', 'не-хост не может сменить код');

  let roles = waitEvent(b, 'roles:update');
  a.emit('admin:promote', { id: b.id });
  let rr = await roles;
  ok(rr && rr.modIds.includes(b.id), 'хост назначил Бориса админом');

  // Борис-модератор может начать трансляцию
  const scr = await emitAck(b, 'screen:start', {});
  ok(scr.ok, 'модератор может начать трансляцию');
  b.emit('screen:stop');

  roles = waitEvent(b, 'roles:update');
  a.emit('admin:demote', { id: b.id });
  rr = await roles;
  ok(rr && !rr.modIds.includes(b.id), 'хост снял Бориса с должности');

  // не-админ не может транслировать
  const scr2 = await emitAck(b, 'screen:start', {});
  ok(!!scr2.error, 'обычный участник не может транслировать');

  console.log('--- Смена кода ---');
  const codeEvt = waitEvent(b, 'room:code');
  const newCodeRes = await emitAck(a, 'room:setcode', {});
  ok(newCodeRes.ok && newCodeRes.code !== code, 'код изменён');
  const ce = await codeEvt;
  ok(ce && ce.code === newCodeRes.code, 'участники узнали новый код');
  const code2 = newCodeRes.code;

  console.log('--- Исключение ---');
  const c = await connect('Вера', 'uid-vera');
  const joinedC = await emitAck(c, 'room:join', { code: code2, name: 'Вера', avatar: 'g:3', uid: 'uid-vera' });
  ok(joinedC.ok, 'Вера вошла по новому коду');
  // Борис (не админ) не может выгнать
  b.emit('admin:kick', { id: c.id });
  await sleep(300);
  const kickedEvt = waitEvent(c, 'kicked');
  a.emit('admin:kick', { id: c.id });
  ok(!!(await kickedEvt), 'хост исключил Веру');

  console.log('--- Передача прав при выходе хоста ---');
  const rolesB = waitEvent(b, 'roles:update', 12000);
  a.disconnect();
  // ждём грейс-период (8 c)
  let newRoles = await rolesB;
  // первое roles:update приходит сразу после выхода (хост ещё числится), ждём пока хостом станет Борис
  const deadline = Date.now() + 12000;
  while ((!newRoles || newRoles.hostId !== b.id) && Date.now() < deadline) {
    newRoles = await waitEvent(b, 'roles:update', 11000);
  }
  ok(newRoles && newRoles.hostId === b.id, 'после выхода хоста Борис стал хостом');

  b.disconnect(); c.disconnect();
  console.log(`\nИтог: ${pass} прошло, ${fail} провалено`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
