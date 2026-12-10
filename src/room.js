// Sleek City Online - authoritative lobby logic.
// Pure JavaScript, no Cloudflare APIs: it runs inside a Durable Object in production and inside
// the Node dev server / test-suite locally. Sockets are opaque handles with send(str) / close(code, reason).
//
// WIRE PROTOCOL (JSON text frames)
//  client -> server
//   (snapshot rows: [id,x,z,y,v,f,w,ageMs])
//   s   {x,z,y,v,f,w}          my car state (position, yaw, forward speed, flags, steering)   ~2-10 Hz
//   p   {c}                    ping (c = client clock)                                         every 4 s
//   car {ci,col}               I changed car / colour
//   c                          I crashed (client side detection, the server also infers crashes)
//   cp_start {route}           start a timed checkpoint challenge
//   race_create {route,laps} / race_join {race} / race_leave / race_start     race lobby control
//   job_offer {depot} / job_accept {offer}                                      delivery jobs
//   act_leave                  quit my current activity
//   kick {id}                  host only
//  server -> client
//   w   welcome (you, lobby, players, data, spawn, races, boards, act)
//   n   snapshot {s,p:[[id,x,z,y,v,f,w],...]}                                      10 Hz
//   q   pong {c,s}             join/leave/pl/host/races/rb(rollback)/err/kicked/dup
//   cb cp cd cf               challenge begin / checkpoint passed / done / failed
//   rg rgo rs rf rr           race grid / go / standings / finished / results
//   jo ja jp jd jf            job offers / accepted / progress / done / failed
//   gb                        global leaderboard for a route
import {
  LIMITS, CP_RADIUS, MAP_HALF, ROUTE_BY_ID, DEPOTS, ROAD_POINTS, JOB_DIFF, SPAWNS,
  gridSlot, clientData, maxSpeed,
} from './data.js';

const TICK_MS = 100;
const CD_RACE_MS = 6000;     // race: 2 s "get ready" + 3,2,1
const CD_SOLO_MS = 5000;
const RACE_TAIL_MS = 30000;  // after the first finisher, everyone else has 30 s
const RACE_FALSE_START_M = 6, RACE_PENALTY_S = 3;
const JOB_OFFER_TTL = 240000;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const num = (v) => (typeof v === 'number' && Number.isFinite(v)) ? v : null;
const r2 = (v) => Math.round(v * 100) / 100;
const dist = (ax, az, bx, bz) => Math.hypot(ax - bx, az - bz);
const man = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]);

// closest distance between point (cx,cz) and segment A->B
function segDist(ax, az, bx, bz, cx, cz) {
  const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz;
  if (l2 < 1e-9) return dist(ax, az, cx, cz);
  const t = clamp(((cx - ax) * dx + (cz - az) * dz) / l2, 0, 1);
  return dist(ax + t * dx, az + t * dz, cx, cz);
}

export function cleanName(s) {
  s = String(s ?? '').replace(/[\u0000-\u001f\u007f<>&"'`\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16);
  return s || 'Player';
}

export class Room {
  constructor(id, env) {
    this.id = id;
    this.env = Object.assign({
      now: () => Date.now(),
      report: () => {},                 // (roomId, count) -> tell the directory how full we are (public lobbies)
      submitScore: async () => [],      // (key, {n,t}) -> global top list
      random: Math.random,
    }, env || {});
    this.resetState();
  }

  resetState() {
    this.kind = null; this.code = null; this.max = 0; this.hostId = 0;
    this.players = new Map(); this.sockets = new Map();
    this.races = new Map(); this.raceSeq = 0; this.nextId = 1;
    this.board = {}; this.banned = new Set();
    this.tickN = 0; this.lastReported = -1;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get now() { return this.env.now(); }
  get count() { return this.players.size; }
  get connected() { let n = 0; for (const p of this.players.values()) if (p.handle) n++; return n; }

  // ------------------------------------------------------------------ transport helpers
  tx(h, obj) { if (!h) return; try { h.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); } catch (e) { /* socket gone */ } }
  to(p, obj) { if (p && p.handle) this.tx(p.handle, obj); }
  all(obj, exceptId) { const s = JSON.stringify(obj); for (const p of this.players.values()) if (p.handle && p.id !== exceptId) this.tx(p.handle, s); }
  reject(h, code) { this.tx(h, { t: 'err', code, room: this.id }); try { h.close(4000, code); } catch (e) { /* */ } return { ok: false, code }; }

  pub(p) { return { id: p.id, n: p.name, c: p.car, k: p.col, o: p.out, s: p.score, a: p.handle ? 0 : 1 }; }
  outVal(o) { const f = (c, d) => { c = Number(c); return Number.isInteger(c) && c >= 0 && c <= 0xffffff ? c : d; }; o = o || {}; return [f(o.jk, 0x3a86ff), f(o.pn, 0x222233), f(o.sk, 0xc68642)]; }
  info() { return { id: this.id, kind: this.kind, max: this.max, code: this.code, host: this.hostId, n: this.count }; }

  // ------------------------------------------------------------------ join / leave
  /** q = { kind:'public'|'private', code, create, token, name, car, col } */
  join(h, q) {
    q = q || {};
    if (!this.kind) {
      if (q.kind === 'private') {
        if (!q.create) return this.reject(h, 'nolobby');
        this.kind = 'private'; this.max = LIMITS.PRIVATE_MAX; this.code = this.id.replace(/^priv-/, '');
      } else if (q.kind === 'public') {
        this.kind = 'public'; this.max = LIMITS.PUBLIC_MAX;
      } else return this.reject(h, 'bad');
    } else {
      if (q.create) return this.reject(h, 'exists');
      if (q.kind !== this.kind) return this.reject(h, 'bad');
    }
    const token = /^[A-Za-z0-9_-]{8,64}$/.test(q.token || '') ? q.token : null;
    if (token && this.banned.has(token)) return this.reject(h, 'banned');

    let p = token ? [...this.players.values()].find(x => x.token === token) : null, resume = false;
    if (p) {
      // same identity connecting again: the newest connection wins, the old one is closed
      if (p.handle && p.handle !== h) {
        const old = p.handle; this.sockets.delete(old); p.handle = null;
        this.tx(old, { t: 'dup' }); try { old.close(4002, 'replaced'); } catch (e) { /* */ }
      }
      resume = true;
    } else {
      if (this.count >= this.max) return this.reject(h, 'full');
      p = {
        id: this.nextId++, token, name: this.uniqueName(cleanName(q.name)), car: this.carIdx(q.car), col: this.colVal(q.col), out: this.outVal(q),
        chatAt: 0, lastChat: '', handle: null, lastSeen: 0, ghostUntil: 0, score: 0, jobs: 0, joinedAt: this.now,
        x: 0, z: 0, y: 0, v: 0, f: 0, w: 0, lastT: 0, lastStateAt: 0, hadState: false, pendingTp: null, strikes: 0,
        act: null, offers: null, lastCrash: 0, msgTokens: 30, msgAt: this.now,
      };
      const sp = this.pickSpawn();
      Object.assign(p, { x: sp.x, z: sp.z, y: sp.y, spawnIdx: sp.i });
      p.pendingTp = { x: sp.x, z: sp.z, until: this.now + 4000 };
      p.spawn = { x: sp.x, z: sp.z, y: sp.y };
      this.players.set(p.id, p);
    }
    p.handle = h; p.lastSeen = this.now; p.lastT = this.now; this.sockets.set(h, p);
    if (!this.hostId || !this.players.has(this.hostId)) this.hostId = p.id;
    if (!resume) p.joinedAt = this.now;

    this.tx(h, {
      t: 'w', you: p.id, resume, lobby: this.info(), players: [...this.players.values()].map(x => this.pub(x)),
      data: clientData(), spawn: p.spawn || { x: p.x, z: p.z, y: p.y }, s: this.now, races: this.raceList(),
      boards: this.board, act: this.actSummary(p),
    });
    if (!resume) this.all({ t: 'join', p: this.pub(p) }, p.id); else this.all({ t: 'pl', p: this.pub(p) }, p.id);
    this.reportCount();
    this.startTimer();
    return { ok: true, id: p.id, resume };
  }

  carIdx(c) { c = Number(c); return Number.isInteger(c) && c >= 0 && c <= 9 ? c : 0; }
  colVal(c) { c = Number(c); return Number.isInteger(c) && c >= 0 && c <= 0xffffff ? c : 0xe63946; }
  uniqueName(n) {
    const used = new Set([...this.players.values()].map(p => p.name.toLowerCase()));
    if (!used.has(n.toLowerCase())) return n;
    for (let i = 2; i < 100; i++) { const c = (n.slice(0, 13) + ' ' + i); if (!used.has(c.toLowerCase())) return c; }
    return n.slice(0, 10) + Math.floor(this.env.random() * 1000);
  }
  pickSpawn() {
    const taken = new Set([...this.players.values()].map(p => p.spawnIdx));
    let i = 0; while (taken.has(i) && i < SPAWNS.length - 1) i++;
    return { ...SPAWNS[i % SPAWNS.length], i };
  }

  /** socket closed: keep the identity for a grace period so the player can reconnect */
  close(h) {
    const p = this.sockets.get(h); if (!p) return;
    this.sockets.delete(h);
    if (p.handle === h) { p.handle = null; p.ghostUntil = this.now + LIMITS.GHOST_MS; this.all({ t: 'pl', p: this.pub(p) }); }
  }

  drop(h, reason) { const p = this.sockets.get(h); this.close(h); try { h.close(4003, reason || 'timeout'); } catch (e) { /* */ } return p; }

  removePlayer(p, why) {
    this.leaveActivity(p, 'left');
    this.players.delete(p.id);
    if (p.handle) { this.sockets.delete(p.handle); }
    this.all({ t: 'leave', id: p.id, why: why || 'left' });
    if (this.hostId === p.id) this.migrateHost();
    this.reportCount();
    if (this.players.size === 0) this.resetState();
  }

  migrateHost() {
    const next = [...this.players.values()].filter(p => p.handle).sort((a, b) => a.joinedAt - b.joinedAt || a.id - b.id)[0]
      || [...this.players.values()][0];
    this.hostId = next ? next.id : 0;
    if (next) this.all({ t: 'host', id: next.id });
  }

  reportCount() {
    if (this.kind !== 'public') return;
    if (this.lastReported === this.count && this.count !== 0) return;
    this.lastReported = this.count;
    try { this.env.report(this.id, this.count); } catch (e) { /* */ }
  }

  // ------------------------------------------------------------------ incoming messages
  message(h, raw) {
    const p = this.sockets.get(h); if (!p) return;
    if (typeof raw !== 'string' || raw.length > 2048) return;
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    const t = this.now; p.lastSeen = t;
    if (m.t !== 's') { // token bucket for everything except the position stream
      p.msgTokens = Math.min(30, p.msgTokens + (t - p.msgAt) / 1000 * 12); p.msgAt = t;
      if (p.msgTokens < 1) return; p.msgTokens--;
    }
    switch (m.t) {
      case 's': return this.onState(p, m);
      case 'p': return this.to(p, { t: 'q', c: num(m.c), s: t });
      case 'car': p.car = this.carIdx(m.ci); p.col = this.colVal(m.col); p.out = this.outVal(m); return this.all({ t: 'pl', p: this.pub(p) });
      case 'chat': return this.onChat(p, m);
      case 'c': return this.registerCrash(p);
      case 'cp_start': return this.cpStart(p, m);
      case 'act_leave': return this.leaveActivity(p, 'quit');
      case 'race_create': return this.raceCreate(p, m);
      case 'race_join': return this.raceJoin(p, m);
      case 'race_leave': return this.leaveActivity(p, 'quit');
      case 'race_start': return this.raceStart(p);
      case 'job_offer': return this.jobOffer(p, m);
      case 'job_accept': return this.jobAccept(p, m);
      case 'kick': return this.kick(p, m);
    }
  }

  err(p, code, msg) { this.to(p, { t: 'err', code, msg }); }

  // ------------------------------------------------------------------ text chat (relayed to everyone in the lobby, sender included)
  onChat(p, m) {
    if (typeof m.m !== 'string') return;
    // strip control / zero-width / bidi-override characters, collapse spaces, cap length
    const txt = m.m.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!txt) return;
    const t = this.now;
    if (t - p.chatAt < 700) return this.err(p, 'slow', 'Slow down a little');
    if (txt === p.lastChat && t - p.chatAt < 4000) return;
    p.chatAt = t; p.lastChat = txt;
    this.all({ t: 'chat', id: p.id, n: p.name, k: p.col, m: txt });
  }

  // ------------------------------------------------------------------ position validation
  onState(p, m) {
    const t = this.now;
    if (t - p.lastStateAt < 40) return;               // rate limit (client sends at most 10 Hz)
    const x = num(m.x), z = num(m.z), y = num(m.y), v = num(m.v);
    if (x === null || z === null || y === null || v === null) return;
    if (Math.abs(x) > MAP_HALF || Math.abs(z) > MAP_HALF) return this.rollback(p, 'bounds');

    // a server ordered teleport is in flight: ignore stale positions until the client arrives
    let arrived = false;
    if (p.pendingTp) {
      const tp = p.pendingTp;
      if (dist(x, z, tp.x, tp.z) < 25) { p.pendingTp = null; arrived = true; }
      else if (t < tp.until) { p.lastStateAt = t; return; }
      else { p.pendingTp = null; return this.rollback(p, 'teleport'); }
    }
    const dt = Math.min(5, Math.max(0.02, (t - p.lastT) / 1000));
    const d = dist(x, z, p.x, p.z), lim = maxSpeed(p.car) * dt + 8;
    if (!arrived && p.hadState && d > lim) {
      p.strikes++;
      this.failActivity(p, 'invalid movement');
      return this.rollback(p, 'speed');
    }
    const prevX = p.x, prevZ = p.z, prevV = p.v;
    p.hadState = true; p.lastStateAt = t; p.lastT = t;
    p.x = r2(x); p.z = r2(z); p.y = Math.round(clamp(y, -20, 20) * 1000) / 1000;
    p.v = r2(clamp(v, -40, maxSpeed(p.car)));
    p.f = (m.f | 0) & 15; p.w = r2(clamp(num(m.w) ?? 0, -1, 1));
    // crash inferred from a sudden loss of speed (so the "no crash" bonus cannot be claimed by simply not reporting)
    if (prevV - p.v > 15 && prevV > 8) this.registerCrash(p);
    this.progress(p, prevX, prevZ);
  }

  rollback(p, why) {
    this.to(p, { t: 'rb', why, x: p.x, z: p.z, y: p.y });
    p.pendingTp = { x: p.x, z: p.z, until: this.now + 2000 };
  }

  teleport(p, g) {
    p.x = g.x; p.z = g.z; p.y = g.y; p.v = 0; p.hadState = true;
    p.pendingTp = { x: g.x, z: g.z, until: this.now + 3000 };
  }

  registerCrash(p) {
    const t = this.now; if (t - p.lastCrash < 1500) return; p.lastCrash = t;
    if (p.act && p.act.type === 'job') { p.act.crashes = (p.act.crashes || 0) + 1; this.to(p, { t: 'jp', crashes: p.act.crashes }); }
  }

  // ------------------------------------------------------------------ activities (generic)
  actSummary(p) {
    const a = p.act; if (!a) return null;
    if (a.type === 'cp') return { type: 'cp', route: a.route, idx: a.idx, state: a.state, goAt: a.goAt, limit: a.limit };
    if (a.type === 'race') { const r = this.races.get(a.id); return r ? { type: 'race', race: r.id, route: r.route, state: r.state, goAt: r.goAt } : null; }
    if (a.type === 'job') return { type: 'job', job: this.jobView(a) };
    return null;
  }

  leaveActivity(p, why) {
    const a = p.act; if (!a) return;
    if (a.type === 'race') {
      const r = this.races.get(a.id);
      if (r) this.raceMemberLeft(r, p, why);
    } else if (a.type === 'cp') {
      this.to(p, { t: 'cf', route: a.route, why: why === 'quit' ? 'quit' : why });
    } else if (a.type === 'job') {
      this.to(p, { t: 'jf', why: why === 'quit' ? 'cancelled' : why });
    }
    p.act = null; p.offers = null;
  }

  failActivity(p, why) {
    const a = p.act; if (!a) return;
    if (a.type === 'cp') { this.to(p, { t: 'cf', route: a.route, why }); p.act = null; }
    else if (a.type === 'job') { this.to(p, { t: 'jf', why }); p.act = null; }
    else if (a.type === 'race') { const r = this.races.get(a.id); if (r && r.state !== 'open') this.raceMemberLeft(r, p, why); }
  }

  /** per accepted state update: checkpoints, finish lines, pickups, drop-offs */
  progress(p, px, pz) {
    const a = p.act; if (!a) return;
    const t = this.now;
    if (a.type === 'cp') this.cpProgress(p, a, px, pz, t);
    else if (a.type === 'race') this.raceProgress(p, px, pz, t);
    else if (a.type === 'job') this.jobProgress(p, a, t);
  }

  // ------------------------------------------------------------------ boards
  boardAdd(key, name, time) {
    const b = this.board[key] || (this.board[key] = []);
    const i = b.findIndex(e => e.n === name);
    if (i >= 0) { if (b[i].t <= time) return { rank: i + 1, pb: false }; b.splice(i, 1); }
    b.push({ n: name, t: time }); b.sort((a, c) => a.t - c.t); if (b.length > 10) b.length = 10;
    return { rank: b.findIndex(e => e.n === name) + 1, pb: true };
  }
  boardRank(key, name) { const b = this.board[key] || []; return b.findIndex(e => e.n === name) + 1; }
  submitGlobal(p, key, time) {
    Promise.resolve(this.env.submitScore(key, { n: p.name, t: time })).then(top => {
      if (Array.isArray(top)) this.to(p, { t: 'gb', key, top });
    }).catch(() => {});
  }

  // ------------------------------------------------------------------ timed checkpoint challenges
  cpStart(p, m) {
    const r = ROUTE_BY_ID[m.route]; if (!r || r.type !== 'challenge') return this.err(p, 'bad', 'Unknown challenge');
    if (p.act && p.act.type !== 'job') return this.err(p, 'busy', 'Finish or leave your current activity first');
    if (p.act) this.leaveActivity(p, 'cancelled');
    const t = this.now, g = gridSlot(r, 0);
    p.act = { type: 'cp', route: r.id, idx: 0, state: 'cd', goAt: t + CD_SOLO_MS, t0: 0, limit: r.limit * 1000 };
    this.teleport(p, g);
    this.to(p, { t: 'cb', route: r.id, start: g, goAt: p.act.goAt, limit: r.limit, s: t });
  }

  cpProgress(p, a, px, pz, t) {
    const r = ROUTE_BY_ID[a.route];
    if (a.state === 'cd') {
      if (t < a.goAt) return;
      a.state = 'run'; a.t0 = a.goAt;
    }
    if (t - a.t0 > a.limit) return this.failActivity(p, 'time');
    for (let guard = 0; guard < 2 && a.idx < r.cps.length; guard++) {
      const c = r.cps[a.idx];
      if (segDist(px, pz, p.x, p.z, c[0], c[1]) > CP_RADIUS) break;
      a.idx++;
      this.to(p, { t: 'cp', idx: a.idx, el: t - a.t0 });
    }
    if (a.idx >= r.cps.length) {
      const time = t - a.t0, key = r.id;
      const { rank, pb } = this.boardAdd(key, p.name, time);
      this.to(p, { t: 'cd', route: r.id, time, rank, pb, top: this.board[key], limit: a.limit });
      this.submitGlobal(p, key, time);
      p.score += 10 * r.diff; this.all({ t: 'pl', p: this.pub(p) });
      p.act = null;
    }
  }

  // ------------------------------------------------------------------ races
  raceList() {
    return [...this.races.values()].map(r => {
      const h = this.players.get(r.host);
      return { id: r.id, route: r.route, laps: r.laps, state: r.state, host: r.host, hn: h ? h.name : '?', n: r.members.length, max: LIMITS.RACE_MAX };
    });
  }
  pushRaces() { this.all({ t: 'races', list: this.raceList() }); }

  raceCreate(p, m) {
    const rt = ROUTE_BY_ID[m.route]; if (!rt || rt.type !== 'race') return this.err(p, 'bad', 'Unknown race route');
    if (this.kind === 'private' && p.id !== this.hostId) return this.err(p, 'hostonly', 'Only the lobby host can create races here');
    if (p.act) { if (p.act.type === 'job') this.leaveActivity(p, 'cancelled'); else return this.err(p, 'busy', 'Finish or leave your current activity first'); }
    const laps = rt.circuit ? clamp(Math.round(Number(m.laps) || rt.laps), 1, rt.maxLaps) : 1;
    const r = { id: 'r' + (++this.raceSeq), route: rt.id, laps, host: p.id, state: 'open', members: [], goAt: 0, t0: 0, endsAt: 0, finished: 0 };
    this.races.set(r.id, r);
    this.raceAdd(r, p);
    this.pushRaces();
  }

  raceAdd(r, p) {
    r.members.push({ pid: p.id, slot: r.members.length, idx: 0, lap: 1, fin: null, dnf: false, pen: 0, jump: false, grid: null });
    p.act = { type: 'race', id: r.id };
    this.to(p, { t: 'rj', race: r.id, route: r.route, laps: r.laps, host: r.host });
  }

  raceJoin(p, m) {
    const r = this.races.get(m.race); if (!r) return this.err(p, 'gone', 'That race no longer exists');
    if (r.state !== 'open') return this.err(p, 'started', 'That race has already started');
    if (r.members.length >= LIMITS.RACE_MAX) return this.err(p, 'full', 'Race is full (8 drivers)');
    if (p.act) { if (p.act.type === 'job') this.leaveActivity(p, 'cancelled'); else if (p.act.type === 'race' && p.act.id === r.id) return; else return this.err(p, 'busy', 'Finish or leave your current activity first'); }
    this.raceAdd(r, p);
    this.raceNote(r, { t: 'rm', race: r.id, members: this.raceMembers(r) });
    this.pushRaces();
  }

  raceMembers(r) { return r.members.map(m => { const q = this.players.get(m.pid); return { id: m.pid, n: q ? q.name : '?' }; }); }
  raceNote(r, obj) { const s = JSON.stringify(obj); for (const m of r.members) { const q = this.players.get(m.pid); if (q && q.handle) this.tx(q.handle, s); } }

  raceStart(p) {
    const a = p.act; const r = a && a.type === 'race' ? this.races.get(a.id) : null;
    if (!r) return this.err(p, 'bad', 'You are not in a race lobby');
    if (r.host !== p.id && !(this.kind === 'private' && p.id === this.hostId)) return this.err(p, 'hostonly', 'Only the race host can start it');
    if (r.state !== 'open') return;
    const rt = ROUTE_BY_ID[r.route], t = this.now;
    r.state = 'cd'; r.goAt = t + CD_RACE_MS;
    for (const m of r.members) {
      const q = this.players.get(m.pid); if (!q) continue;
      m.grid = gridSlot(rt, m.slot);
      this.teleport(q, m.grid);
      this.to(q, { t: 'rg', race: r.id, route: r.route, laps: r.laps, slot: m.slot, pos: m.grid, goAt: r.goAt, s: t, members: this.raceMembers(r) });
    }
    this.pushRaces();
  }

  raceMemberLeft(r, p, why) {
    const m = r.members.find(x => x.pid === p.id); if (!m) return;
    if (r.state === 'open') {
      r.members.splice(r.members.indexOf(m), 1);
      r.members.forEach((x, i) => { x.slot = i; });
      if (r.members.length === 0) { this.races.delete(r.id); }
      else {
        if (r.host === p.id) r.host = r.members[0].pid;
        this.raceNote(r, { t: 'rm', race: r.id, members: this.raceMembers(r), host: r.host });
      }
      this.to(p, { t: 'rl', race: r.id, why });
      this.pushRaces();
    } else if (!m.fin) {
      m.dnf = true; this.to(p, { t: 'rl', race: r.id, why });
      p.act = null;
      this.raceCheckDone(r);
    }
  }

  raceProgress(p, px, pz, t) {
    const r = this.races.get(p.act.id); if (!r) return;
    const m = r.members.find(x => x.pid === p.id); if (!m) return;
    if (r.state === 'cd') {
      if (m.grid && !m.jump && dist(p.x, p.z, m.grid.x, m.grid.z) > RACE_FALSE_START_M && t < r.goAt) {
        m.jump = true; m.pen += RACE_PENALTY_S; this.to(p, { t: 'fs', pen: RACE_PENALTY_S });
      }
      return;
    }
    if (r.state !== 'run' || m.fin !== null || m.dnf) return;
    const rt = ROUTE_BY_ID[r.route], n = rt.cps.length;
    for (let guard = 0; guard < 2; guard++) {
      const c = rt.cps[m.idx];
      if (segDist(px, pz, p.x, p.z, c[0], c[1]) > CP_RADIUS) break;
      m.idx++;
      if (m.idx >= n) {
        if (m.lap >= r.laps) { return this.raceFinish(r, m, p, t); }
        m.lap++; m.idx = 0;
      }
    }
  }

  raceFinish(r, m, p, t) {
    m.fin = (t - r.t0) + m.pen * 1000;
    r.finished++;
    const place = r.finished;
    if (r.finished === 1) r.endsAt = t + RACE_TAIL_MS;
    const key = r.route + ':' + r.laps;
    const { pb } = this.boardAdd(key, p.name, m.fin);
    this.submitGlobal(p, key, m.fin);
    p.score += [30, 20, 15, 10, 8, 6, 5, 4][place - 1] || 3; this.all({ t: 'pl', p: this.pub(p) });
    this.raceNote(r, { t: 'rf', race: r.id, id: p.id, n: p.name, time: m.fin, place, pb });
    this.raceCheckDone(r);
  }

  raceOrder(r) {
    const rt = ROUTE_BY_ID[r.route];
    const key = (m) => {
      const q = this.players.get(m.pid);
      const c = rt.cps[Math.min(m.idx, rt.cps.length - 1)];
      return { m, q, d: q ? man([q.x, q.z], c) : 1e9 };
    };
    return r.members.map(key).sort((A, B) => {
      const a = A.m, b = B.m;
      if ((a.fin !== null) !== (b.fin !== null)) return a.fin !== null ? -1 : 1;
      if (a.fin !== null) return a.fin - b.fin;
      if (a.dnf !== b.dnf) return a.dnf ? 1 : -1;
      if (a.lap !== b.lap) return b.lap - a.lap;
      if (a.idx !== b.idx) return b.idx - a.idx;
      return A.d - B.d;
    });
  }

  raceCheckDone(r) {
    if (r.state !== 'run' && r.state !== 'cd') return;
    if (r.members.some(m => m.fin === null && !m.dnf)) return;
    this.raceResults(r);
  }

  raceResults(r) {
    const order = this.raceOrder(r);
    const res = order.map((o, i) => ({ id: o.m.pid, n: o.q ? o.q.name : '?', pos: i + 1, time: o.m.fin, dnf: o.m.fin === null, pen: o.m.pen }));
    const key = r.route + ':' + r.laps;
    this.raceNote(r, { t: 'rr', race: r.id, route: r.route, laps: r.laps, res, top: this.board[key] || [] });
    for (const m of r.members) { const q = this.players.get(m.pid); if (q && q.act && q.act.type === 'race' && q.act.id === r.id) q.act = null; }
    this.races.delete(r.id);
    this.pushRaces();
  }

  raceTick(r, t) {
    if (r.state === 'cd' && t >= r.goAt) {
      r.state = 'run'; r.t0 = r.goAt;
      this.raceNote(r, { t: 'rgo', race: r.id, s: t });
      this.pushRaces();
    }
    if (r.state === 'run') {
      if (r.endsAt && t > r.endsAt) { for (const m of r.members) if (m.fin === null) m.dnf = true; this.raceResults(r); return; }
      if (this.tickN % 2 === 0) {
        const o = this.raceOrder(r);
        this.raceNote(r, { t: 'rs', race: r.id, o: o.map(x => [x.m.pid, x.m.lap, x.m.idx, x.m.fin === null ? 0 : Math.round(x.m.fin), x.m.dnf ? 1 : 0]) });
      }
    }
    // a lobby whose members all vanished
    if (r.state === 'open' && r.members.length === 0) { this.races.delete(r.id); this.pushRaces(); }
  }

  // ------------------------------------------------------------------ delivery jobs
  jobOffer(p, m) {
    const d = DEPOTS.find(x => x.id === m.depot); if (!d) return this.err(p, 'bad', 'Unknown depot');
    if (dist(p.x, p.z, d.x, d.z) > 18 || Math.abs(p.v) > 14) return this.err(p, 'far', 'Drive into the depot slowly to see jobs');
    if (p.act && p.act.type !== 'job') return this.err(p, 'busy', 'Finish or leave your current activity first');
    if (p.act) return this.to(p, { t: 'jo', depot: d.id, offers: [], active: this.jobView(p.act) });
    const offers = JOB_DIFF.map(df => this.makeOffer(d, df));
    p.offers = { depot: d.id, at: this.now, list: offers };
    this.to(p, { t: 'jo', depot: d.id, offers: offers.map(o => this.offerView(o)) });
  }

  makeOffer(depot, df) {
    const rnd = this.env.random;
    const pickAt = (pred) => { const c = ROAD_POINTS.filter(pred); return c.length ? c[Math.floor(rnd() * c.length)] : ROAD_POINTS[0]; };
    const pu = pickAt(q => { const d = man([depot.x, depot.z], q); return d >= 40 && d <= 150; });
    const dr = pickAt(q => { const d = man(pu, q); return d >= df.min && d <= df.max && man([depot.x, depot.z], q) > 60; });
    const dd = man(pu, dr);
    const limit = Math.ceil(dd * 1.15 / df.speed + 14);
    const base = Math.round((60 + dd * 0.9) * df.mult);
    return { id: 'o' + Math.floor(rnd() * 1e9).toString(36), diff: df.id, dn: df.name, pu: { x: pu[0], z: pu[1] }, dr: { x: dr[0], z: dr[1] }, dist: dd, limit, base, bonus: df.bonus, mult: df.mult };
  }
  offerView(o) { return { id: o.id, diff: o.diff, dn: o.dn, pu: o.pu, dr: o.dr, dist: o.dist, limit: o.limit, base: o.base, bonus: o.bonus }; }
  jobView(a) { return { id: a.id, diff: a.diff, dn: a.dn, pu: a.pu, dr: a.dr, dist: a.dist, limit: a.limit, base: a.base, bonus: a.bonus, state: a.state, goAt: a.t0, crashes: a.crashes || 0 }; }

  jobAccept(p, m) {
    const of = p.offers; if (!of || this.now - of.at > JOB_OFFER_TTL) return this.err(p, 'gone', 'That offer expired');
    const o = of.list.find(x => x.id === m.offer); if (!o) return this.err(p, 'gone', 'That offer expired');
    if (p.act) return this.err(p, 'busy', 'Finish or leave your current activity first');
    p.act = { type: 'job', ...o, state: 'pickup', t0: 0, crashes: 0, acceptedAt: this.now };
    p.offers = null;
    this.to(p, { t: 'ja', job: this.jobView(p.act), s: this.now });
  }

  jobProgress(p, a, t) {
    if (a.state === 'pickup') {
      if (t - a.acceptedAt > JOB_OFFER_TTL) return this.failActivity(p, 'time');
      if (dist(p.x, p.z, a.pu.x, a.pu.z) < 10 && Math.abs(p.v) < 12) {
        a.state = 'deliver'; a.t0 = t; a.crashes = 0;
        this.to(p, { t: 'jp', state: 'deliver', goAt: t, s: t });
      }
    } else if (a.state === 'deliver') {
      const el = t - a.t0;
      if (el > a.limit * 1000) return this.failActivity(p, 'time');
      if (dist(p.x, p.z, a.dr.x, a.dr.z) < 10 && Math.abs(p.v) < 16) {
        const frac = clamp(1 - el / (a.limit * 1000), 0, 1);
        const timeBonus = Math.round(a.base * 0.5 * frac), noCrash = a.crashes === 0 ? Math.round(a.bonus) : 0;
        const reward = a.base + timeBonus + noCrash;
        p.score += Math.round(reward / 10); p.jobs++;
        this.all({ t: 'pl', p: this.pub(p) });
        this.to(p, { t: 'jd', reward, base: a.base, timeBonus, noCrash, time: el, limit: a.limit * 1000, crashes: a.crashes, diff: a.diff, dn: a.dn });
        p.act = null;
      }
    }
  }

  // ------------------------------------------------------------------ host tools
  kick(p, m) {
    if (p.id !== this.hostId) return this.err(p, 'hostonly', 'Only the host can do that');
    const q = this.players.get(Number(m.id)); if (!q || q.id === p.id) return;
    if (q.token) this.banned.add(q.token);
    const h = q.handle; this.tx(h, { t: 'kicked' });
    this.removePlayer(q, 'kicked');
    if (h) { this.sockets.delete(h); try { h.close(4004, 'kicked'); } catch (e) { /* */ } }
  }

  // ------------------------------------------------------------------ clock
  startTimer() { if (!this.timer && !this.env.noTimer) this.timer = setInterval(() => this.tick(), TICK_MS); }

  tick() {
    const t = this.now; this.tickN++;
    for (const p of [...this.players.values()]) {
      if (p.handle && t - p.lastSeen > LIMITS.ZOMBIE_MS) this.drop(p.handle, 'timeout');
      else if (!p.handle && t > p.ghostUntil) this.removePlayer(p, 'timeout');
    }
    if (this.players.size === 0) return;
    for (const r of [...this.races.values()]) this.raceTick(r, t);
    for (const p of this.players.values()) {
      const a = p.act;
      if (!a) continue;
      if (a.type === 'cp') {
        if (a.state === 'cd' && t >= a.goAt) { a.state = 'run'; a.t0 = a.goAt; }
        if (a.state === 'run' && t - a.t0 > a.limit) this.failActivity(p, 'time');
      } else if (a.type === 'job' && a.state === 'deliver' && t - a.t0 > a.limit * 1000) this.failActivity(p, 'time');
    }
    if (this.connected > 0) {
      const rows = [];
      for (const p of this.players.values()) if (p.handle && p.hadState) rows.push([p.id, p.x, p.z, p.y, p.v, p.f, p.w, Math.min(999, Math.max(0, t - p.lastStateAt))]);
      if (rows.length) this.all({ t: 'n', s: t, p: rows });
    }
    if (this.tickN % 300 === 0 && this.kind === 'public') { this.lastReported = -1; this.reportCount(); }
  }

  /** stop timers (used by the test-suite and when the platform tears the room down) */
  dispose() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
