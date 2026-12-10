// Sleek City Online - lobby directory + global leaderboards (platform independent).
// One instance exists globally (a single Durable Object in production). It only handles a handful of
// tiny requests per player session (join/leave reports, one "assign" per join), never the game traffic.
import { LIMITS } from './data.js';

const RESERVE_MS = 15000;     // a lobby that was just handed to a joining player counts as having that player
const EMPTY_TTL = 90000;      // forget lobbies that stay empty
const STALE_TTL = 300000;     // forget lobbies that stopped sending heartbeats (room object restarted)

export class Directory {
  constructor(opts = {}) {
    this.now = opts.now || (() => Date.now());
    this.lobbies = new Map();          // id -> { n, count, ts, pending:[expiry...] }
    this.boards = opts.boards || {};   // key -> [{n,t,d}] (top 10, one entry per display name)
  }

  static num(id) { const m = /^pub-(\d{1,4})$/.exec(id); return m ? Number(m[1]) : 0; }

  prune() {
    const t = this.now();
    for (const [id, l] of this.lobbies) {
      l.pending = l.pending.filter(e => e > t);
      if ((l.count === 0 && !l.pending.length && t - l.ts > EMPTY_TTL) || t - l.ts > STALE_TTL) this.lobbies.delete(id);
    }
  }

  eff(l) { return l.count + l.pending.length; }

  /** pick the public lobby a new player should join. `exclude` = ids the client already found full. */
  assign(exclude = []) {
    this.prune();
    const t = this.now(), ex = new Set(exclude);
    const open = [...this.lobbies.entries()].filter(([id, l]) => !ex.has(id) && this.eff(l) < LIMITS.PUBLIC_MAX);
    // fill the fullest open lobby first so players meet each other; ties -> lowest number
    open.sort((a, b) => (this.eff(b[1]) - this.eff(a[1])) || (Directory.num(a[0]) - Directory.num(b[0])));
    let id;
    if (open.length) id = open[0][0];
    else {
      let n = 1; while (this.lobbies.has('pub-' + n) || ex.has('pub-' + n)) n++;
      id = 'pub-' + n; this.lobbies.set(id, { n, count: 0, ts: t, pending: [] });
    }
    const l = this.lobbies.get(id); l.pending.push(t + RESERVE_MS); l.ts = t;
    return { room: id };
  }

  /** a room tells us how many players it holds right now */
  report(id, count) {
    if (!/^pub-\d{1,4}$/.test(id)) return;
    const t = this.now();
    let l = this.lobbies.get(id);
    if (!l) { l = { n: Directory.num(id), count: 0, ts: t, pending: [] }; this.lobbies.set(id, l); }
    l.count = Math.max(0, Math.min(LIMITS.PUBLIC_MAX, count | 0)); l.ts = t;
    // a real player arrived: consume one reservation
    if (l.pending.length) l.pending.shift();
  }

  list() {
    this.prune();
    return [...this.lobbies.entries()]
      .filter(([, l]) => l.count > 0 || l.pending.length)
      .sort((a, b) => Directory.num(a[0]) - Directory.num(b[0]))
      .map(([id, l]) => ({ id, n: Directory.num(id), count: l.count, max: LIMITS.PUBLIC_MAX }));
  }

  // ---- global leaderboards (kept in Durable Object storage by the wrapper) ----
  submit(key, e) {
    if (!/^[a-z0-9:]{1,16}$/.test(key) || !Number.isFinite(e.t) || e.t < 1000 || e.t > 3600000) return this.board(key);
    const b = this.boards[key] || (this.boards[key] = []);
    const name = String(e.n || 'Player').slice(0, 16);
    const i = b.findIndex(x => x.n === name);
    let changed = false;
    if (i >= 0) { if (e.t < b[i].t) { b.splice(i, 1); changed = true; } else return b; }
    else changed = true;
    if (changed) { b.push({ n: name, t: Math.round(e.t), d: Math.floor(this.now() / 86400000) }); b.sort((x, y) => x.t - y.t); if (b.length > 10) b.length = 10; this.dirty = true; }
    return b;
  }
  board(key) { return this.boards[key] || []; }
}
