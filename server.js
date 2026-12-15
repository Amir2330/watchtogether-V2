const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);   // shows up in Render > Logs
const short = s => (s || '').slice(0, 6);
const INDEX = path.join(__dirname, 'public', 'index.html');
const INDEX2 = path.join(__dirname, 'index.html');   // fallback if index.html was uploaded next to server.js
const LOBBY = path.join(__dirname, 'public', 'lobby.html');
const LOBBY2 = path.join(__dirname, 'lobby.html');
const START = path.join(__dirname, 'public', 'start.html');
const START2 = path.join(__dirname, 'start.html');
const MAX_PER_ROOM = 2;                               // "two-person lobby"
const ROOM_RE = /^[A-Za-z0-9_-]{4,50}$/;              // a room name must look like this (the lobby makes random 12-letter ones)

function sendPage(res, files) {
  const tryNext = i => {
    if (i >= files.length) { res.writeHead(500); return res.end('page not found'); }
    fs.readFile(files[i], (err, data) => {
      if (err) return tryNext(i + 1);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(data);
    });
  };
  tryNext(0);
}

const server = http.createServer((req, res) => {
  // Render health check: answer instantly without touching the disk
  if (req.url === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
  // Fallback for bad networks: when the websocket is down, buttons still work through a plain HTTP request.
  if (req.method === 'POST' && req.url === '/cmd') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 4000) req.destroy(); });
    req.on('end', () => {
      let m; try { m = JSON.parse(body); } catch { res.writeHead(400); return res.end('bad'); }
      const room = m && typeof m.room === 'string' ? rooms.get(m.room.slice(0, 50)) : null;
      if (!room || typeof m.cmd !== 'string') { res.writeHead(404); return res.end('no room'); }
      const actor = { name: String(m.name || '').trim().slice(0, 20) || 'مهمان', cid: String(m.cid || '').slice(0, 60), readyState: 3 };
      if (m.cmd === 'close') { closeRoom(room, actor.name); res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
      applyCmd(room, actor, { type: 'cmd', cmd: m.cmd, seq: m.seq, src: m.src, time: m.time, rate: m.rate });
      res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok');
    });
    return;
  }
  if (req.url.startsWith('/state?')) {     // HTTP twin of the websocket state (used when the websocket is blocked)
    const room = rooms.get((new URL(req.url, 'http://x').searchParams.get('room') || '').slice(0, 50));
    if (!room) { res.writeHead(404); return res.end('no room'); }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(stateMsg(room)));
  }
  if (req.url.startsWith('/favicon')) { res.writeHead(204); return res.end(); }
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/lobby' || u.pathname === '/lobby.html') return sendPage(res, [LOBBY, LOBBY2]);
  if (u.pathname !== '/' && u.pathname !== '/index.html') { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('not found'); }
  const hasRoom = ROOM_RE.test(u.searchParams.get('room') || '');
  sendPage(res, hasRoom ? [INDEX, INDEX2] : [START, START2]);     // no room in the address -> the start page
});

const wss = new WebSocketServer({ server });
const rooms = new Map();
let nextId = 1;

/*
  DESIGN
  ------
  The server owns the ONE shared state of a room:
      src, want (play/pause), pos (video second at `anchor`), anchor (server ms), rate
  Clients never "guess" anything from video events. They only send explicit commands:
      load / play / pause / seek / rate
  and the server answers every command by broadcasting the full new state to everybody.
  Everyone computes the wanted position from the same formula and the same (server) clock:
      running ? pos + (serverNow - anchor) * rate : pos
  If someone's video is buffering, the room clock is frozen for everybody until they are ready.
*/
function getRoom(id) {
  if (!rooms.has(id)) {
    rooms.set(id, { id, clients: new Set(), src: '', want: false, pos: 0, anchor: Date.now(), rate: 1, duration: 0, rev: 0, stopAt: 0, seq: new Map() });
  }
  return rooms.get(id);
}

function blockers(room) {
  return [...room.clients].filter(c => c.buffering && !c.forced);
}
function isRunning(room) { return room.want && blockers(room).length === 0; }

// Every start (play, seek while playing, resume after buffering, sync) is scheduled a short moment ahead
// (room.anchor in the future), so ALL devices begin at exactly the same instant.
function leadMs(room) {
  let max = 0;
  for (const c of room.clients) if (c.rtt > max) max = c.rtt;
  return Math.min(2000, Math.max(400, Math.round(max * 0.75 + 250)));
}
// A pause is also scheduled a short moment ahead, so everybody stops at the same instant on the same frame
// (nobody runs ahead and jumps back). Based on the slowest device's latency.
function pauseLead(room) {
  let max = 0;
  for (const c of room.clients) if (c.rtt > max) max = c.rtt;
  return Math.min(900, Math.max(200, Math.round(max * 0.5 + 120)));
}
function scheduleStart(room) { room.anchor = Date.now() + leadMs(room); }

function posNow(room) {
  let p = isRunning(room) ? room.pos + (Math.max(0, Date.now() - room.anchor) / 1000) * room.rate : room.pos;
  if (room.duration > 0 && p > room.duration) p = room.duration;
  return Math.max(0, p);
}
// Call BEFORE anything that can change "running" or "rate".
function commit(room) {
  const now = Date.now();
  if (room.anchor > now) return;          // a scheduled start is still ahead: position stays fixed until then
  room.pos = posNow(room);
  room.anchor = now;
}

function sendTo(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function toAll(room, obj) {
  const out = JSON.stringify(obj);
  for (const c of room.clients) if (c.readyState === 1) c.send(out);
}

function stateMsg(room, extra) {
  return {
    type: 'state',
    rev: room.rev,
    src: room.src,
    want: room.want,
    running: isRunning(room),
    pos: room.pos,
    anchor: room.anchor,
    rate: room.rate,
    serverNow: Date.now(),
    stopAt: room.stopAt > Date.now() ? room.stopAt : 0,   // shared moment at which everybody pauses
    waiting: blockers(room).map(c => c.name),
    ...extra,
  };
}
function broadcast(room, extra) {
  commit(room);
  room.rev++;
  toAll(room, stateMsg(room, extra));
}

function usersMsg(room) {
  return {
    type: 'users',
    users: [...room.clients].map(c => ({
      id: c.id, name: c.name, playing: !!c.playing, rs: c.rs, ns: c.ns, loaded: c.loaded, err: c.err, buffering: c.buffering && !c.forced, drift: c.drift === null ? null : Math.round(c.drift * 10) / 10,
    })),
  };
}

// "Exit and close the room": everybody inside is told the room is closed and sent back to the lobby.
function closeRoom(room, by) {
  log('ROOM closed by', by, room.id, '| open rooms=' + (rooms.size - 1));
  rooms.delete(room.id);
  for (const c of [...room.clients]) {
    c.dupe = true;                                  // skip the normal "left the room" handling
    sendTo(c, { type: 'closed', by });
    try { c.close(1000, 'room closed'); } catch {}
  }
  room.clients.clear();
}

// The ONLY way to change the shared state. `ws` is the actor (a websocket, or a name-only object for the HTTP fallback).
function applyCmd(room, ws, m) {
    const via = ws.readyState === 3 ? 'http' : 'ws';
    if (ws.cid && Number.isFinite(m.seq)) {
      if (m.seq <= (room.seq.get(ws.cid) || 0)) { log('CMD ignored (older than one already applied)', ws.name, m.cmd, 'via', via); return; }
      room.seq.set(ws.cid, m.seq);
    }
    const wasRunning = isRunning(room);
    commit(room);
    room.stopAt = 0;
    const clampPos = t => {
      t = Math.max(0, Number(t) || 0);
      return room.duration > 0 ? Math.min(t, room.duration) : t;
    };
    switch (m.cmd) {
      case 'load':
        if (typeof m.src !== 'string' || !m.src.trim()) return;
        if (!/^(https?:\/\/|file:)/i.test(m.src.trim())) {
          return sendTo(ws, { type: 'event', text: 'لینک باید با http:// یا https:// شروع بشه' });
        }
        room.src = m.src.trim().slice(0, 2000);
        room.pos = 0; room.want = false; room.duration = 0;
        for (const c of room.clients) { c.buffering = false; c.forced = false; c.loaded = false; c.drift = null; }
        break;
      case 'play':
        if (room.duration > 0 && room.pos >= room.duration - 0.3) room.pos = 0;
        room.want = true;
        break;
      case 'pause':
        if (wasRunning && room.anchor <= Date.now()) {          // really playing right now: stop together, a moment from now
          const lead = pauseLead(room);
          room.pos = clampPos(room.pos + lead / 1000 * room.rate);
          room.stopAt = Date.now() + lead;
        }
        room.want = false;
        break;
      case 'seek':
        room.pos = clampPos(m.time);
        break;
      case 'sync':
        break;                                // re-align everybody to the room clock, at the same instant
      case 'rate':
        if (typeof m.rate !== 'number' || !(m.rate >= 0.25 && m.rate <= 4)) return;
        room.rate = m.rate;
        break;
      default:
        return;
    }
    const nowRunning = isRunning(room);
    if (nowRunning && (!wasRunning || m.cmd === 'seek' || m.cmd === 'sync')) scheduleStart(room);
    broadcast(room, { by: ws.name, action: m.cmd });
    log('CMD', ws.name, m.cmd, 'via', via, '| want=' + room.want, 'running=' + isRunning(room), 'pos=' + room.pos.toFixed(1), room.stopAt > Date.now() ? 'stop in ' + (room.stopAt - Date.now()) + 'ms' : '', 'waiting=' + blockers(room).map(c => c.name).join(',') + ' | clients=' + room.clients.size);
    toAll(room, usersMsg(room));
}

wss.on('connection', (ws, req) => {
  ws.on('error', e => log('WS error', e && e.message));
  const url = new URL(req.url, 'http://localhost');
  const roomId = url.searchParams.get('room') || '';
  if (!ROOM_RE.test(roomId)) { try { ws.close(1008, 'bad room'); } catch {} return; }
  const cidIn = (url.searchParams.get('cid') || '').slice(0, 60);
  const existing = rooms.get(roomId);
  if (existing) {
    // the same browser tab reconnecting does not count as a new person
    const others = [...existing.clients].filter(c => !(cidIn && c.cid === cidIn));
    if (others.length >= MAX_PER_ROOM) {
      log('FULL ', roomId, '(a 3rd person tried to enter)');
      sendTo(ws, { type: 'full' });
      try { ws.close(1013, 'room full'); } catch {}
      return;
    }
  }
  const room = getRoom(roomId);
  ws.id = nextId++;
  ws.name = (url.searchParams.get('name') || 'مهمان').trim().slice(0, 20) || 'مهمان';
  ws.loaded = false;
  ws.buffering = false;
  ws.forced = false;
  ws.bufSince = 0;
  ws.drift = null;
  ws.rtt = 0;
  ws.err = 0;
  ws.isAlive = true;
  ws.joinedAt = Date.now();
  ws.cid = (url.searchParams.get('cid') || '').slice(0, 60);

  // The same browser tab reconnecting (bad mobile network) must REPLACE its old connection, never pile up next to it.
  const beforeJoin = isRunning(room);
  commit(room);
  let replaced = false;
  if (ws.cid) {
    for (const c of [...room.clients]) {
      if (c.cid === ws.cid) { c.dupe = true; room.clients.delete(c); replaced = true; try { c.terminate(); } catch {} }
    }
  }
  room.clients.add(ws);
  if (isRunning(room) !== beforeJoin) { if (!beforeJoin) scheduleStart(room); broadcast(room); }

  sendTo(ws, { type: 'hello', id: ws.id });
  room.rev++;
  sendTo(ws, stateMsg(room));
  toAll(room, usersMsg(room));
  if (!replaced) toAll(room, { type: 'event', text: ws.name + ' وارد اتاق شد' });
  log('JOIN ', room.id, ws.name, 'cid=' + short(ws.cid), replaced ? '(replaced its own older connection)' : '', '| clients=' + room.clients.size);

  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.type !== 'string') return;

    // clock sync: client measures round trip and learns the server clock
    if (m.type === 'ping') {
      return sendTo(ws, { type: 'pong', t0: m.t0, ts: Date.now() });
    }

    // periodic status of this client's own video
    if (m.type === 'report') {
      const same = typeof m.src !== 'string' || m.src === room.src;   // ignore reports about a previous video
      ws.loaded = same && !!m.loaded;
      ws.err = Number.isInteger(m.err) ? m.err : 0;
      if (typeof m.rtt === 'number' && isFinite(m.rtt)) ws.rtt = Math.max(0, Math.min(5000, m.rtt));
      ws.drift = (typeof m.drift === 'number' && isFinite(m.drift)) ? m.drift : null;
      if (same && typeof m.duration === 'number' && isFinite(m.duration) && m.duration > 0 && room.duration === 0) {
        room.duration = m.duration;
      }
      const buffering = same && !!m.buffering;
      if (buffering !== ws.buffering) {
        const before = isRunning(room);
        commit(room);                       // freeze/advance clock with the OLD state first
        ws.buffering = buffering; log('BUFFER', ws.name, buffering ? 'started buffering' : 'ready');
        ws.forced = false;
        ws.bufSince = buffering ? Date.now() : 0;
        if (isRunning(room) !== before) {
          if (!before) scheduleStart(room);   // resuming: everybody restarts together
          broadcast(room);
        }
      }
      // SELF-HEALING: if this device is behind (missed a state) or is playing while the room is paused,
      // send it the full state again. Two bad reports in a row (~1-2 s) are needed, so tiny delays never trigger it.
      ws.playing = !!m.playing;
      ws.rs = Number.isInteger(m.rs) ? m.rs : null; ws.ns = Number.isInteger(m.ns) ? m.ns : null;
      const stale = Number.isInteger(m.rev) && m.rev < room.rev;
      const wrongPlay = ws.playing && !isRunning(room) && Date.now() > room.stopAt + 600 && !(room.want && ws.buffering && !ws.forced);
      ws.badCount = (stale || wrongPlay) ? (ws.badCount || 0) + 1 : 0;
      if (ws.badCount >= 2) { ws.badCount = 0; log('RESYNC sent to', ws.name, stale ? '(was behind: missed a state)' : '(was playing while room is paused)'); sendTo(ws, stateMsg(room, { resync: true })); }
      return;
    }

    // Free Render servers sleep and lose the room. The first client that reconnects puts it back.
    if (m.type === 'restore') {
      if (room.src === '' && typeof m.src === 'string' && m.src.trim()) {
        commit(room);
        room.src = m.src.trim().slice(0, 2000);
        room.pos = Math.max(0, Number(m.pos) || 0);
        room.rate = (typeof m.rate === 'number' && m.rate >= 0.25 && m.rate <= 4) ? m.rate : 1;
        room.want = !!m.want; room.duration = 0;          // a room that was playing keeps playing
        broadcast(room, { action: 'restore' });
      }
      return;
    }

    if (m.type === 'close') return closeRoom(room, ws.name);

    if (m.type === 'chat' && typeof m.text === 'string') {
      const text = m.text.slice(0, 500);
      for (const c of room.clients) if (c !== ws) sendTo(c, { type: 'chat', name: ws.name, text });
      return;
    }
    if (m.type === 'notice' && typeof m.text === 'string') {
      for (const c of room.clients) if (c !== ws) sendTo(c, { type: 'event', text: ws.name + ': ' + m.text.slice(0, 200) });
      return;
    }

    // ---- explicit commands: the ONLY way to change the shared state ----
    if (m.type === 'cmd') return applyCmd(room, ws, m);
  });

  ws.on('close', (code) => {
    if (ws.dupe) return;
    log('LEAVE', room.id, ws.name, 'cid=' + short(ws.cid), 'code=' + code, 'was connected ' + Math.round((Date.now() - ws.joinedAt) / 1000) + 's');                    // replaced by its own newer connection: nothing changed for the room
    const before = isRunning(room);
    commit(room);
    room.clients.delete(ws);
    if (room.clients.size === 0) { rooms.delete(room.id); log('ROOM closed (everybody left)', room.id, '| open rooms=' + rooms.size); return; }
    if (isRunning(room) !== before) {
      if (!before) scheduleStart(room);
      broadcast(room);
    }
    toAll(room, usersMsg(room));
    toAll(room, { type: 'event', text: ws.name + ' از اتاق رفت' });
  });
});

// housekeeping: stop at the end of the video, release a stuck buffering client, refresh the user list
setInterval(() => {
  for (const room of rooms.values()) {
    if (isRunning(room) && room.duration > 0 && posNow(room) >= room.duration) {
      commit(room);
      room.want = false;
      broadcast(room, { action: 'end' });
    }
    for (const c of room.clients) {
      if (c.buffering && !c.forced && Date.now() - c.bufSince > 12000) {
        const before = isRunning(room);
        commit(room);
        c.forced = true;                    // never let one stuck person freeze everybody forever
        log('FORCED release: room stopped waiting for', c.name, '(buffering for 12s)');
        if (!before && isRunning(room)) scheduleStart(room);
        broadcast(room);
      }
    }
  }
}, 250);

setInterval(() => {
  for (const room of rooms.values()) {
    const msg = usersMsg(room), sig = JSON.stringify(msg.users);
    if (sig !== room.usersSig || Date.now() - (room.usersAt || 0) > 4000) { room.usersSig = sig; room.usersAt = Date.now(); toAll(room, msg); }
  }
}, 1000);

// drop dead connections (mobile networks / tunnels)
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { log('DEAD connection dropped (no answer to ping)', ws.name, 'cid=' + short(ws.cid)); ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 10000);

server.listen(PORT, '0.0.0.0', () => console.log(`Running on port ${PORT}`));
