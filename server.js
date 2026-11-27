// Canonizer relay server — zero dependencies. Run: node server.js  (PORT env optional)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUB = path.join(__dirname, 'public');
fs.mkdirSync(path.join(DATA, 'audio'), { recursive: true });

const DB_FILE = path.join(DATA, 'db.json');
let db = { users: {}, clips: [] };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch {}
db.subs = db.subs || {}; // user -> [push subscription]
const save = () => fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 1));

// ---------- Web Push (VAPID, no payload: the service worker fetches the clip details itself) ----------
const https = require('https');
const VAPID_FILE = path.join(DATA, 'vapid.json');
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:canonizer@example.com';
const b64u = b => Buffer.from(b).toString('base64url');
let vapid;
if (process.env.VAPID_SECRET) {
  // Derive a stable key pair from a secret, so push keeps working when the host wipes the disk.
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(crypto.createHash('sha256').update(process.env.VAPID_SECRET).digest());
  const pub = ecdh.getPublicKey();
  const jwk = { kty: 'EC', crv: 'P-256', d: b64u(ecdh.getPrivateKey()), x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) };
  vapid = { publicKey: b64u(pub), privateKeyPem: crypto.createPrivateKey({ key: jwk, format: 'jwk' }).export({ format: 'pem', type: 'pkcs8' }) };
} else try { vapid = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8')); } catch {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  vapid = { publicKey: b64u(publicKey.export({ format: 'der', type: 'spki' }).subarray(-65)), privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }) };
  fs.writeFileSync(VAPID_FILE, JSON.stringify(vapid));
}
function vapidAuth(endpoint) {
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUBJECT }));
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + body), { key: vapid.privateKeyPem, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${vapid.publicKey}`;
}
function sendPush(user) {
  for (const sub of db.subs[user] || []) {
    const u = new URL(sub.endpoint);
    const req = (u.protocol === 'http:' ? http : https).request(u, { method: 'POST', headers: { Authorization: vapidAuth(sub.endpoint), TTL: '86400', Urgency: 'high', 'Content-Length': 0 } }, r => {
      r.resume();
      if (r.statusCode === 404 || r.statusCode === 410) { db.subs[user] = db.subs[user].filter(x => x.endpoint !== sub.endpoint); save(); }
      else if (r.statusCode >= 400) console.warn('push failed', r.statusCode, u.host);
    });
    req.on('error', e => console.warn('push error', e.message));
    req.end();
  }
}

const streams = new Map(); // user -> Set(res)
function push(user, event, data) {
  for (const res of streams.get(user) || []) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
function broadcastPresence() {
  const online = [...streams.keys()].filter(u => streams.get(u).size);
  for (const u of streams.keys()) push(u, 'presence', { online });
}

const cleanName = n => String(n || '').trim().slice(0, 24).replace(/[^\p{L}\p{N} _.-]/gu, '');
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png' };

function readBody(req, limit = 40e6) {
  return new Promise((ok, fail) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > limit) { fail(new Error('too big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => ok(Buffer.concat(chunks)));
    req.on('error', fail);
  });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/api/login' && req.method === 'POST') {
      const name = cleanName(JSON.parse(await readBody(req, 1e4)).name);
      if (!name) return json(res, 400, { error: 'name required' });
      db.users[name] = db.users[name] || { name, joined: Date.now() };
      save();
      return json(res, 200, db.users[name]);
    }
    if (p === '/api/push/key') return json(res, 200, { publicKey: vapid.publicKey });
    if (p === '/api/push/subscribe' && req.method === 'POST') {
      const { user, subscription } = JSON.parse(await readBody(req, 1e4));
      const name = cleanName(user);
      if (!db.users[name] || !subscription || !/^https?:\/\//.test(subscription.endpoint)) return json(res, 400, { error: 'bad subscription' });
      for (const u in db.subs) db.subs[u] = db.subs[u].filter(x => x.endpoint !== subscription.endpoint);
      (db.subs[name] = db.subs[name] || []).push({ endpoint: subscription.endpoint });
      save(); return json(res, 200, { ok: true });
    }
    // Called by the service worker when a push arrives: which clip should it announce?
    if (p === '/api/push/latest') {
      const endpoint = url.searchParams.get('endpoint');
      const user = Object.keys(db.subs).find(u => db.subs[u].some(x => x.endpoint === endpoint));
      const clip = user && db.clips.filter(c => c.to === user).pop();
      return json(res, 200, clip || null);
    }
    if (p === '/api/users') {
      const online = new Set([...streams.keys()].filter(u => streams.get(u).size));
      return json(res, 200, Object.values(db.users).map(u => ({ name: u.name, online: online.has(u.name) })));
    }
    if (p === '/api/events') {
      const user = cleanName(url.searchParams.get('user'));
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      if (!user) { res.end(); return; }
      // An open app re-registers itself, so contacts come back on their own after the server restarts.
      if (!db.users[user]) { db.users[user] = { name: user, joined: Date.now() }; save(); }
      if (!streams.has(user)) streams.set(user, new Set());
      streams.get(user).add(res);
      broadcastPresence();
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => { clearInterval(ping); streams.get(user).delete(res); broadcastPresence(); });
      return;
    }
    if (p === '/api/clips' && req.method === 'GET') {
      const user = cleanName(url.searchParams.get('user'));
      return json(res, 200, db.clips.filter(c => c.to === user || c.from === user).slice(-100).reverse());
    }
    if (p === '/api/clips' && req.method === 'POST') {
      const from = cleanName(url.searchParams.get('from'));
      const to = cleanName(url.searchParams.get('to'));
      const parent = url.searchParams.get('parent') || null;
      const asLink = url.searchParams.get('link') === '1'; // no recipient: shared as a link instead
      if (!from) return json(res, 400, { error: 'name required' });
      db.users[from] = db.users[from] || { name: from, joined: Date.now() };
      // Replies always reach the original singer, even if the server forgot them after a restart.
      if (!asLink && !db.users[to] && parent && to) db.users[to] = { name: to, joined: Date.now() };
      if (!asLink && !db.users[to]) return json(res, 400, { error: `${to} needs to open Canonizer again first (the server restarted and forgot them). Or use Send as link.` });
      const audio = await readBody(req);
      const id = crypto.randomBytes(6).toString('hex');
      fs.writeFileSync(path.join(DATA, 'audio', id + '.wav'), audio);
      const par = parent && db.clips.find(c => c.id === parent);
      const clip = {
        id, from, to: asLink ? null : to, parent: par ? par.id : parent,
        voices: par ? [...par.voices, from] : parent ? [...(url.searchParams.get('voices') || '').split(',').map(cleanName).filter(Boolean), from] : [from],
        title: (url.searchParams.get('title') || '').slice(0, 60),
        duration: Number(url.searchParams.get('duration')) || 0,
        createdAt: Date.now(),
      };
      db.clips.push(clip); save();
      if (!asLink) { push(to, 'clip', clip); sendPush(to); }
      return json(res, 200, clip);
    }
    let m;
    if ((m = p.match(/^\/api\/clips\/([0-9a-f]+)$/))) {
      const clip = db.clips.find(c => c.id === m[1]);
      return clip ? json(res, 200, clip) : json(res, 404, { error: 'This clip has expired' });
    }
    if ((m = p.match(/^\/api\/clips\/([0-9a-f]+)\/audio$/))) {
      const f = path.join(DATA, 'audio', m[1] + '.wav');
      if (!fs.existsSync(f)) return json(res, 404, { error: 'not found' });
      res.writeHead(200, { 'content-type': 'audio/wav' });
      return fs.createReadStream(f).pipe(res);
    }
    // static
    const file = path.join(PUB, p === '/' ? 'index.html' : path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(PUB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    json(res, 500, { error: e.message });
  }
}).listen(PORT, () => console.log(`Canonizer on http://localhost:${PORT}`));
