// Sleek City Online - Cloudflare Worker entry + Durable Objects.
// Free-plan friendly: only SQLite-backed Durable Objects, no KV/D1/R2, no paid bindings.
//
//   GET  /api/lobbies           -> public lobbies and how many players are inside
//   GET  /api/create            -> a fresh private room code
//   GET  /api/board?key=c1      -> global top 10 for a route (c1..c3, r1:3 ...)
//   WS   /ws/public[?exclude=pub-1,pub-2][&room=pub-3]   join a public lobby (auto-assigned)
//   WS   /ws/private/CODE[?create=1]                       create / join a private lobby
//
// Everything else is served as static files by the assets binding (free and unlimited).
import { Room } from './room.js';
import { Directory } from './directory.js';

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,OPTIONS', 'access-control-allow-headers': '*' };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS } });
const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/, PUB_RE = /^pub-\d{1,4}$/;
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I

function newCode() {
  const b = new Uint8Array(6); crypto.getRandomValues(b);
  return [...b].map(x => ALPHA[x % ALPHA.length]).join('');
}
const dirStub = (env) => env.DIRECTORY.get(env.DIRECTORY.idFromName('main'));

export default {
  async fetch(request, env) {
    const url = new URL(request.url), path = url.pathname;
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    if (path === '/api/lobbies') return dirStub(env).fetch('https://dir/list').then(r => r.json()).then(j => json(j)).catch(() => json({ lobbies: [] }));
    if (path === '/api/create') return json({ code: newCode() });
    if (path === '/api/board') return dirStub(env).fetch('https://dir/board?key=' + encodeURIComponent(url.searchParams.get('key') || '')).then(r => r.json()).then(j => json(j)).catch(() => json({ top: [] }));

    if (path === '/ws/public' || path.startsWith('/ws/private/')) {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket connection', { status: 426 });
      const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
      const origin = request.headers.get('Origin');
      if (allowed.length && origin && !allowed.includes(origin)) return new Response('Origin not allowed', { status: 403 });

      let roomName, kind, create = '';
      if (path === '/ws/public') {
        kind = 'public';
        const wanted = url.searchParams.get('room');
        if (wanted && PUB_RE.test(wanted)) roomName = wanted;
        else {
          const ex = (url.searchParams.get('exclude') || '').split(',').filter(x => PUB_RE.test(x)).slice(0, 12);
          const r = await dirStub(env).fetch('https://dir/assign?exclude=' + ex.join(',')).then(x => x.json());
          roomName = r.room;
        }
      } else {
        kind = 'private';
        const code = path.slice('/ws/private/'.length).toUpperCase();
        if (!CODE_RE.test(code)) return new Response('Bad room code', { status: 400 });
        roomName = 'priv-' + code;
        if (url.searchParams.get('create') === '1') create = '1';
      }
      const u = new URL(request.url);
      u.pathname = '/join'; u.searchParams.set('kind', kind); u.searchParams.set('room', roomName); u.searchParams.set('create', create);
      const stub = env.ROOM.get(env.ROOM.idFromName(roomName));
      return stub.fetch(new Request(u.toString(), request));
    }
    // anything else is a static file (normally never reaches the worker, see run_worker_first)
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('Not found', { status: 404 });
  },
};

// ---------------------------------------------------------------- Durable Object: one game lobby
export class RoomDO {
  constructor(state, env) {
    this.state = state; this.env = env; this.logic = null;
  }
  ensure(name) {
    if (!this.logic) {
      const env = this.env;
      this.logic = new Room(name, {
        report: (id, count) => { dirStub(env).fetch('https://dir/report?room=' + id + '&n=' + count, { method: 'POST' }).catch(() => {}); },
        submitScore: (key, e) => dirStub(env).fetch('https://dir/submit?key=' + encodeURIComponent(key), { method: 'POST', body: JSON.stringify(e) }).then(r => r.json()).then(j => j.top),
      });
    }
    return this.logic;
  }
  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected websocket', { status: 426 });
    const u = new URL(request.url), q = u.searchParams;
    const room = this.ensure(q.get('room'));
    const pair = new WebSocketPair(), client = pair[0], server = pair[1];
    server.accept();
    const h = { send: (s) => { try { server.send(s); } catch (e) { /* closed */ } }, close: (c, r) => { try { server.close(c, r); } catch (e) { /* closed */ } } };
    server.addEventListener('message', (ev) => room.message(h, typeof ev.data === 'string' ? ev.data : ''));
    server.addEventListener('close', () => room.close(h));
    server.addEventListener('error', () => room.close(h));
    room.join(h, { kind: q.get('kind'), code: q.get('room'), create: q.get('create') === '1', token: q.get('token'), name: q.get('name'), car: q.get('car'), col: q.get('col'), jk: q.get('jk'), pn: q.get('pn'), sk: q.get('sk') });
    return new Response(null, { status: 101, webSocket: client });
  }
}

// ---------------------------------------------------------------- Durable Object: lobby directory + global boards
export class DirectoryDO {
  constructor(state, env) {
    this.state = state; this.env = env; this.dir = new Directory();
    this.ready = state.blockConcurrencyWhile(async () => {
      const boards = await state.storage.get('boards');
      if (boards) this.dir.boards = boards;
    });
  }
  async fetch(request) {
    await this.ready;
    const u = new URL(request.url), p = u.pathname, q = u.searchParams, d = this.dir;
    const out = (o) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
    if (p === '/assign') return out(d.assign((q.get('exclude') || '').split(',').filter(Boolean)));
    if (p === '/report') { d.report(q.get('room'), Number(q.get('n'))); return out({ ok: 1 }); }
    if (p === '/list') return out({ lobbies: d.list() });
    if (p === '/board') return out({ top: d.board(q.get('key') || '') });
    if (p === '/submit') {
      let e = {}; try { e = await request.json(); } catch (err) { /* */ }
      const top = d.submit(q.get('key') || '', e);
      if (d.dirty) { d.dirty = false; await this.state.storage.put('boards', d.boards); }
      return out({ top });
    }
    return new Response('?', { status: 404 });
  }
}
