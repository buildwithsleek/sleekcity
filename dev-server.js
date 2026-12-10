#!/usr/bin/env node
// Sleek City Online - local test server. ZERO dependencies, no Cloudflare account needed.
//   node dev-server.js            -> http://localhost:8787
// It serves ./public and runs the exact same Room + Directory code as the Cloudflare Worker,
// so you can test with two browser tabs (or two devices on your Wi-Fi) before deploying.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Room } from './src/room.js';
import { Directory } from './src/directory.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUB = path.join(here, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.css': 'text/css', '.md': 'text/plain' };
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/, PUB_RE = /^pub-\d{1,4}$/;

// ------------------------------------------------------------ minimal RFC 6455 server socket
class WSConn {
  constructor(sock, onMessage, onClose) {
    this.sock = sock; this.buf = Buffer.alloc(0); this.closed = false; this.onMessage = onMessage; this.onClose = onClose; this.frag = null;
    sock.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this.parse(); });
    sock.on('close', () => this.end()); sock.on('error', () => this.end());
  }
  end() { if (this.closed) return; this.closed = true; try { this.sock.destroy(); } catch (e) { /* */ } this.onClose(); }
  frame(op, payload) {
    const len = payload.length; let head;
    if (len < 126) head = Buffer.from([0x80 | op, len]);
    else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(len, 2); }
    else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
    return Buffer.concat([head, payload]);
  }
  send(str) { if (this.closed || this.closing) return; try { this.sock.write(this.frame(1, Buffer.from(str))); } catch (e) { this.end(); } }
  close(code = 1000, reason = '') {
    if (this.closed || this.closing) return; this.closing = true;
    const r = Buffer.from(String(reason).slice(0, 100)), p = Buffer.alloc(2 + r.length); p.writeUInt16BE(code, 0); r.copy(p, 2);
    try { this.sock.write(this.frame(8, p)); } catch (e) { /* */ }
    setTimeout(() => this.end(), 50);
  }
  parse() {
    for (;;) {
      const b = this.buf; if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0; let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
      if (len > 65536) return this.close(1009, 'too big');
      const need = off + (masked ? 4 : 0) + len; if (b.length < need) return;
      let payload = b.subarray(off + (masked ? 4 : 0), need);
      if (masked) { const m = b.subarray(off, off + 4); payload = Buffer.from(payload.map((x, i) => x ^ m[i % 4])); }
      this.buf = b.subarray(need);
      if (op === 8) return this.close(1000, '');
      if (op === 9) { try { this.sock.write(this.frame(10, payload)); } catch (e) { /* */ } continue; }
      if (op === 10) continue;
      if (op === 1 || op === 0) {
        this.frag = (op === 1 ? '' : (this.frag || '')) + payload.toString('utf8');
        if (fin) { const m = this.frag; this.frag = null; this.onMessage(m); }
      }
    }
  }
}

export function startServer(port = 8787, opts = {}) {
  const dir = new Directory();
  const rooms = new Map();
  const getRoom = (name) => {
    let r = rooms.get(name);
    if (!r) {
      r = new Room(name, {
        report: (id, n) => dir.report(id, n),
        submitScore: async (key, e) => dir.submit(key, e),
        ...(opts.roomEnv || {}),
      });
      rooms.set(name, r);
    }
    return r;
  };
  const json = (res, o, code = 200) => { res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api/lobbies') return json(res, { lobbies: dir.list() });
    if (u.pathname === '/api/create') { const b = crypto.randomBytes(6); return json(res, { code: [...b].map(x => ALPHA[x % ALPHA.length]).join('') }); }
    if (u.pathname === '/api/board') return json(res, { top: dir.board(u.searchParams.get('key') || '') });
    let f = path.normalize(path.join(PUB, decodeURIComponent(u.pathname === '/' ? '/index.html' : u.pathname)));
    if (!f.startsWith(PUB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(f).pipe(res);
  });

  server.on('upgrade', (req, sock) => {
    const u = new URL(req.url, 'http://x'), p = u.pathname, q = u.searchParams;
    let roomName, kind, create = false;
    if (p === '/ws/public') {
      kind = 'public';
      const wanted = q.get('room');
      if (wanted && PUB_RE.test(wanted)) roomName = wanted;
      else roomName = dir.assign((q.get('exclude') || '').split(',').filter(x => PUB_RE.test(x))).room;
    } else if (p.startsWith('/ws/private/')) {
      const code = p.slice(12).toUpperCase();
      if (!CODE_RE.test(code)) { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
      kind = 'private'; roomName = 'priv-' + code; create = q.get('create') === '1';
    } else { sock.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
    const key = req.headers['sec-websocket-key'];
    if (!key) { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
    const acc = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acc + '\r\n\r\n');
    const room = getRoom(roomName);
    const conn = new WSConn(sock, (m) => room.message(conn, m), () => room.close(conn));
    room.join(conn, { kind, code: roomName, create, token: q.get('token'), name: q.get('name'), car: q.get('car'), col: q.get('col'), jk: q.get('jk'), pn: q.get('pn'), sk: q.get('sk') });
  });

  return new Promise((resolve) => server.listen(port, () => resolve({ server, dir, rooms, port: server.address().port, close() { for (const r of rooms.values()) r.dispose(); server.closeAllConnections?.(); server.close(); } })));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 8787;
  startServer(port).then(() => {
    console.log('\n  Sleek City Online (local test server)\n  --------------------------------------');
    console.log('  Open  http://localhost:' + port + '   in two browser tabs to test multiplayer.');
    console.log('  Other devices on your Wi-Fi: http://<this-computer-ip>:' + port + '\n');
  });
}
