#!/usr/bin/env node
/* Print Hub server — zero dependencies (Node.js 18+).
 *
 *   node server.js                 → http://localhost:8080
 *   PORT=3000 ADMIN_PASSWORD=secret node server.js
 *
 * Serves ./public and a JSON API. Data lives in ./data/db.json, uploads in ./data/uploads/.
 */
'use strict';
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const Core = require('./core.js');
const Specs = require('./specs.js');
const SEED = require('./seed.js');

const PORT = parseInt(process.env.PORT, 10) || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = __dirname;   // flat layout: the site's files sit next to server.js
const NEVER_SERVE = new Set(['server.js', 'specs.js', 'package.json', 'package-lock.json', 'render.yaml', 'readme.md', 'deploy.md']);
const MAX_UPLOAD = (parseInt(process.env.MAX_UPLOAD_MB, 10) || 100) * 1024 * 1024;
const SESSION_MS = 12 * 3600 * 1000;
const TRUST_PROXY = process.env.TRUST_PROXY === '1';

/* ------------------------------------------------------------------ storage */
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
let db;
if (fs.existsSync(DB_FILE)) {
  db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
} else {
  db = JSON.parse(JSON.stringify(SEED));
  db.files = {};
  db.auth = {};
}
db.files = db.files || {};
db.auth = db.auth || {};
Core.migrate(db, SEED);
db.requests = db.requests || [];
// Official manufacturer products (and their color lists) ship in manufacturer-colors.json next to server.js.
function mergeMaker() {
  try {
    const maker = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'manufacturer-colors.json'), 'utf8'));
    return Core.mergeMakerProducts(db, maker);
  } catch (e) { console.warn('manufacturer-colors.json not loaded:', e.message); return false; }
}
mergeMaker();
// Slicer profile list. Re-upload it from the Filament page whenever your slicer profiles change.
function loadDefaultProfiles() {
  if (db.profiles && db.profiles.rows && db.profiles.rows.length) return;
  try {
    const parsed = Core.profilesFromCsv(fs.readFileSync(path.join(PUBLIC_DIR, 'filament-profiles.csv'), 'utf8'));
    if (parsed.rows) db.profiles = { at: new Date().toISOString(), file: 'filament-profiles.csv', rows: parsed.rows };
  } catch (e) { /* no default list shipped: fine */ }
}
loadDefaultProfiles();
Core.autoLinkProfiles(db);

function hashPassword(pw, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  return { salt, hash: crypto.scryptSync(String(pw), salt, 64).toString('hex') };
}
function checkPassword(pw) {
  if (!db.auth.hash) return false;
  const a = Buffer.from(hashPassword(pw, db.auth.salt).hash, 'hex'), b = Buffer.from(db.auth.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
let generatedPassword = null;
if (process.env.ADMIN_PASSWORD) {
  Object.assign(db.auth, hashPassword(process.env.ADMIN_PASSWORD), { generated: false });
} else if (!db.auth.hash) {
  generatedPassword = crypto.randomBytes(9).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
  Object.assign(db.auth, hashPassword(generatedPassword), { generated: true });
  fs.writeFileSync(path.join(DATA_DIR, 'INITIAL_ADMIN_PASSWORD.txt'), generatedPassword + '\n', { mode: 0o600 });
}

let specsBusy = 0;
let saveChain = Promise.resolve();
function save() {
  const snapshot = JSON.stringify(db, null, 1);
  saveChain = saveChain.then(async () => {
    const tmp = DB_FILE + '.tmp';
    await fsp.writeFile(tmp, snapshot);
    await fsp.rename(tmp, DB_FILE);
  }).catch((e) => console.error('Save failed:', e));
  return saveChain;
}
save();

/* ------------------------------------------------------------------ helpers */
const sessions = new Map();
function newId(prefix) { return prefix + '-' + Date.now().toString(36) + crypto.randomBytes(5).toString('hex'); }
function clientIp(req) {
  if (TRUST_PROXY && req.headers['x-forwarded-for']) return String(req.headers['x-forwarded-for']).split(',')[0].trim();
  return req.socket.remoteAddress || '?';
}
const buckets = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now(), b = buckets.get(key) || { n: 0, reset: now + windowMs };
  if (now > b.reset) { b.n = 0; b.reset = now + windowMs; }
  b.n++; buckets.set(key, b);
  return b.n <= max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (now > b.reset) buckets.delete(k);
  for (const [t, exp] of sessions) if (now > exp) sessions.delete(t);
}, 10 * 60 * 1000).unref();

function isAdmin(req) {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
  if (!m) return false;
  const exp = sessions.get(m[1]);
  if (!exp || exp < Date.now()) { sessions.delete(m[1]); return false; }
  return true;
}
function send(res, status, body, headers) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers || {}));
  res.end(data);
}
const fail = (res, status, msg) => send(res, status, { error: msg });
function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error('Request too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        if (/application\/x-www-form-urlencoded/i.test(req.headers['content-type'] || '')) { resolve(Object.fromEntries(new URLSearchParams(raw))); return; }
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
function clone(o) { return JSON.parse(JSON.stringify(o)); }
function publicCatalog() {
  return { settings: db.settings, library: db.library, printers: db.printers.map(Core.publicPrinter), materials: db.materials.map(Core.publicMaterial), reserved: Core.computeReserved(db), onOrder: Core.onOrderMap(db) };
}
function fileMeta(ref) { return ref && db.files[ref.id] ? db.files[ref.id] : null; }
function requesterFile(ref) {
  const meta = fileMeta(ref);
  if (!meta || meta.public) return null;
  return { id: meta.id, name: meta.name, size: meta.size };
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8'
};
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  // Camera feeds come from other hosts (go2rtc, Scrypted, OctoPrint, HLS servers), so media, images and frames may load from http(s).
  'Content-Security-Policy': "default-src 'self'; script-src 'self' https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: http: https:; media-src 'self' blob: http: https:; frame-src http: https:; connect-src 'self' http: https:; worker-src 'self' blob:; object-src 'none'; frame-ancestors 'self'; base-uri 'self'"
};

/* ------------------------------------------------------------------ static files */
async function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return fail(res, 403, 'Forbidden');
  const base = path.basename(file);
  if (path.dirname(file) !== PUBLIC_DIR || base.startsWith('.') || NEVER_SERVE.has(base.toLowerCase()) || !MIME[path.extname(file).toLowerCase()]) return fail(res, 404, 'Not found');
  try {
    const st = await fsp.stat(file);
    if (!st.isFile()) throw new Error('not a file');
    const ext = path.extname(file).toLowerCase();
    // Code and pages are always revalidated (cheap 304 when unchanged) so a deploy reaches everyone at once.
    const etag = 'W/"' + st.size + '-' + Math.floor(st.mtimeMs) + '"';
    const cc = (['.html', '.webmanifest', '.js', '.css', '.json'].indexOf(ext) !== -1) ? 'no-cache' : 'public, max-age=300';
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, Object.assign({ ETag: etag, 'Cache-Control': cc }, SECURITY_HEADERS)); return res.end(); }
    res.writeHead(200, Object.assign({
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      ETag: etag,
      'Cache-Control': cc
    }, SECURITY_HEADERS));
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    fail(res, 404, 'Not found');
  }
}

async function serveUpload(req, res, id) {
  const meta = db.files[id];
  if (!meta || !/^f-[a-z0-9]+$/.test(id)) return fail(res, 404, 'Not found');
  if (!meta.public && !isAdmin(req)) return fail(res, 403, 'Admin only');
  const ext = Core.ext(meta.name);
  const isImg = Core.IMAGE_EXT.indexOf(ext) !== -1;
  const type = isImg ? (MIME['.' + ext] || 'application/octet-stream') : 'application/octet-stream';
  try {
    const st = await fsp.stat(path.join(UPLOAD_DIR, id));
    res.writeHead(200, Object.assign({
      'Content-Type': type, 'Content-Length': st.size,
      'Content-Disposition': (isImg ? 'inline' : 'attachment') + '; filename="' + meta.name.replace(/[^\w.\- ]/g, '_') + '"',
      'Cache-Control': meta.public ? 'public, max-age=86400' : 'private, no-store'
    }, SECURITY_HEADERS));
    fs.createReadStream(path.join(UPLOAD_DIR, id)).pipe(res);
  } catch (e) { fail(res, 404, 'File missing'); }
}

function receiveUpload(req, res, url) {
  const admin = isAdmin(req);
  const name = String(url.searchParams.get('name') || '').slice(0, 200).replace(/[\\/]/g, '_');
  const ext = Core.ext(name);
  const allowed = Core.MODEL_EXT.concat(admin ? Core.IMAGE_EXT : []);
  if (!name || allowed.indexOf(ext) === -1) return fail(res, 400, 'File type .' + (ext || '?') + ' is not allowed.');
  if (!admin && !rateLimit('up:' + clientIp(req), 40, 3600 * 1000)) return fail(res, 429, 'Too many uploads. Try again later.');
  const declared = parseInt(req.headers['content-length'], 10);
  if (declared > MAX_UPLOAD) return fail(res, 413, 'File is larger than ' + (MAX_UPLOAD / 1048576) + ' MB.');
  const id = newId('f');
  const dest = path.join(UPLOAD_DIR, id);
  const out = fs.createWriteStream(dest, { flags: 'wx' });
  let size = 0, aborted = false;
  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_UPLOAD && !aborted) {
      aborted = true; out.destroy(); fs.unlink(dest, () => {});
      fail(res, 413, 'File is larger than ' + (MAX_UPLOAD / 1048576) + ' MB.'); req.destroy();
    }
  });
  req.pipe(out);
  out.on('finish', async () => {
    if (aborted) return;
    if (!size) { fs.unlink(dest, () => {}); return fail(res, 400, 'Empty file.'); }
    const meta = { id, name, size, type: String(req.headers['x-file-type'] || '').slice(0, 100), public: admin && url.searchParams.get('public') === '1', createdAt: Date.now() };
    db.files[id] = meta; await save();
    send(res, 200, meta);
  });
  out.on('error', () => { if (!aborted) fail(res, 500, 'Could not store file.'); });
}

/* ------------------------------------------------------------------ developer notifications */
// Tickets submitted from Admin -> Dev Requests are always saved. These optional channels also alert the developer:
//   DEV_NOTIFY_EMAIL  who to email (comma-separated)   + RESEND_API_KEY (resend.com)   [+ MAIL_FROM]
//   DEV_WEBHOOK_URL   Slack / Discord / ntfy.sh / Teams / any URL that accepts a JSON POST
//   PUBLIC_URL        optional, e.g. https://print-hub.onrender.com (used for the link inside notifications)
const DEV_EMAILS = String(process.env.DEV_NOTIFY_EMAIL || '').split(',').map((x) => x.trim()).filter((x) => Core.isEmail(x));
const RESEND_KEY = String(process.env.RESEND_API_KEY || '').trim();
const MAIL_FROM = String(process.env.MAIL_FROM || 'Print Hub <onboarding@resend.dev>').trim();
const DEV_WEBHOOK = String(process.env.DEV_WEBHOOK_URL || '').trim();
const PUBLIC_URL = String(process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');

function webhookKind(u) {
  if (/hooks\.slack\.com/i.test(u)) return 'Slack';
  if (/(discord|discordapp)\.com\/api\/webhooks/i.test(u)) return 'Discord';
  if (/ntfy/i.test(u)) return 'ntfy';
  if (/office\.com|logic\.azure\.com|powerplatform|powerautomate/i.test(u)) return 'Teams';
  return 'Webhook';
}
const canEmailRequester = () => !!RESEND_KEY;
function maskEmail(e) { const [u, d] = String(e).split('@'); return (u[0] || '') + '***@' + (d || ''); }
function notifyChannels() {
  const out = [];
  if (RESEND_KEY && DEV_EMAILS.length) out.push({ type: 'email', label: 'Email', to: DEV_EMAILS.map(maskEmail).join(', ') });
  if (/^https?:\/\//i.test(DEV_WEBHOOK)) out.push({ type: 'webhook', label: webhookKind(DEV_WEBHOOK), to: '' });
  return out;
}
const escHtml = (x) => String(x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function baseUrl(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const proto = (TRUST_PROXY && req.headers['x-forwarded-proto']) ? String(req.headers['x-forwarded-proto']).split(',')[0].trim() : (req.socket.encrypted ? 'https' : 'http');
  return proto + '://' + (req.headers.host || 'localhost');
}
async function post(url, opts) {
  const res = await fetch(url, Object.assign({ method: 'POST', signal: AbortSignal.timeout(8000) }, opts));
  if (!res.ok) {
    let detail = '';
    try { const j = await res.json(); detail = j.message || j.error || ''; } catch (e) { /* not json */ }
    throw new Error('HTTP ' + res.status + (detail ? ' - ' + String(detail).slice(0, 160) : ''));
  }
}
function sendEmail(o) {
  const body = { from: MAIL_FROM, to: o.to, subject: String(o.subject).replace(/[\r\n]+/g, ' '), text: o.text, html: o.html };
  if (o.replyTo) body.reply_to = o.replyTo;
  if (o.attachments && o.attachments.length) body.attachments = o.attachments;
  return post('https://api.resend.com/emails', { headers: { Authorization: 'Bearer ' + RESEND_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}
async function emailAttachments(ticket) {
  const out = [];
  for (const a of ticket.attachments || []) {
    if (!/^f-[a-z0-9]+$/.test(a.id)) continue;
    try { out.push({ filename: String(a.name).replace(/[^\w.\- ]/g, '_'), content: (await fsp.readFile(path.join(UPLOAD_DIR, a.id))).toString('base64') }); }
    catch (e) { console.error('[notify] attachment missing for %s: %s', ticket.id, a.id); }
  }
  return out;
}
/* Emails the person who filed the ticket when its status / notes change. Returns a result object, or null if not possible. */
async function notifyRequester(ticket, entry, req) {
  if (!canEmailRequester() || !ticket.replyEmail) return null;
  const st = Core.TICKET_STATUS[ticket.status].label;
  const subject = entry.status ? '[Print Hub] ' + ticket.id + ' is now ' + st + ': ' + ticket.title : '[Print Hub] Update on ' + ticket.id + ': ' + ticket.title;
  const link = baseUrl(req) + '/#admin-dev';
  const text = [ticket.id + ' - ' + ticket.title, 'Status: ' + st, '', entry.message || '(Status changed.)', '', 'Reply to this email to reach the developer.', 'Open in Print Hub: ' + link].join('\n');
  const html = '<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:620px">' +
    '<h2 style="margin:0 0 4px">' + escHtml(ticket.id + ' - ' + ticket.title) + '</h2>' +
    '<p style="margin:0 0 14px"><b>Status:</b> ' + escHtml(st) + '</p>' +
    (entry.message ? '<p style="white-space:pre-wrap">' + escHtml(entry.message) + '</p>' : '') +
    '<p style="color:#555">Reply to this email to reach the developer.</p><p><a href="' + escHtml(link) + '">Open in Print Hub</a></p></div>';
  const o = { channel: 'email', label: 'Email', to: maskEmail(ticket.replyEmail), ok: true, at: Date.now() };
  try { await sendEmail({ to: [ticket.replyEmail], subject, text, html, replyTo: DEV_EMAILS[0] }); }
  catch (e) { o.ok = false; o.error = String(e.message || e).slice(0, 200); console.error('[notify] requester email failed for %s: %s', ticket.id, o.error); }
  return o;
}
/* Sends to every configured channel in parallel. Never throws. Returns [{channel, label, ok, at, error?}]. */
async function notifyDeveloper(ticket, req, reminder) {
  const link = baseUrl(req) + '/#admin-dev';
  const prefix = reminder ? 'Reminder: ' : '';
  const subject = ('[Print Hub] ' + prefix + ticket.id + ' (' + Core.TICKET_PRIORITY[ticket.priority] + '): ' + ticket.title).replace(/[\r\n]+/g, ' ');
  const text = Core.ticketText(ticket, link);
  const jobs = [];
  if (RESEND_KEY && DEV_EMAILS.length) {
    const html = '<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:620px">' +
      '<h2 style="margin:0 0 4px">' + escHtml(ticket.id + ' - ' + ticket.title) + '</h2>' +
      '<p style="margin:0 0 14px;color:#555">' + escHtml(Core.TICKET_PRIORITY[ticket.priority] + ' priority | ' + Core.TICKET_TYPES[ticket.type] + ' | ' + ticket.area) + '</p>' +
      '<p style="white-space:pre-wrap">' + escHtml(ticket.description) + '</p>' +
      (ticket.expected ? '<p><b>Expected result</b><br><span style="white-space:pre-wrap">' + escHtml(ticket.expected) + '</span></p>' : '') +
      '<p style="color:#555">Submitted by ' + escHtml(ticket.submittedBy || 'Admin') + (ticket.replyEmail ? ' (' + escHtml(ticket.replyEmail) + ')' : '') + '</p>' +
      '<p><a href="' + escHtml(link) + '">Open in Print Hub</a></p></div>';
    jobs.push(['email', 'Email', emailAttachments(ticket).then((attachments) => sendEmail({ to: DEV_EMAILS, subject, text, html, replyTo: ticket.replyEmail, attachments }))]);
  }
  if (/^https?:\/\//i.test(DEV_WEBHOOK)) {
    const kind = webhookKind(DEV_WEBHOOK);
    let opts;
    if (kind === 'ntfy') {
      const prio = { urgent: '5', high: '4', normal: '3', low: '2' }[ticket.priority] || '3';
      opts = { headers: { Title: 'Print Hub ' + ticket.id, Priority: prio, Tags: 'hammer_and_wrench', Click: link }, body: ticket.title + '\n\n' + text };
    } else {
      const msg = (reminder ? 'Reminder: ' : '') + 'New Print Hub dev request\n' + text;
      opts = { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: msg.slice(0, 3500), content: msg.slice(0, 1900), event: 'dev_ticket', ticket }) };
    }
    jobs.push(['webhook', kind, post(DEV_WEBHOOK, opts)]);
  }
  if (!jobs.length) return [{ channel: 'none', label: 'None', ok: false, at: Date.now(), error: 'No notification channel is set up on the server.' }];
  const settled = await Promise.allSettled(jobs.map((j) => j[2]));
  return settled.map((r, i) => {
    const o = { channel: jobs[i][0], label: jobs[i][1], ok: r.status === 'fulfilled', at: Date.now() };
    if (!o.ok) { const why = r.reason || {}; o.error = String(why.name === 'TimeoutError' ? 'Timed out after 8s' : (why.cause && (why.cause.code || why.cause.message)) || why.message || why).slice(0, 200); console.error('[notify] %s failed for %s: %s', jobs[i][0], ticket.id, o.error); }
    return o;
  });
}

/* ------------------------------------------------------------------ API */
const COLLECTIONS = ['library', 'printers', 'materials'];

async function api(req, res, url) {
  const p = url.pathname.replace(/\/+$/, '');
  const m = req.method;
  const ip = clientIp(req);

  if (p === '/api/health') return send(res, 200, { ok: true, app: 'print-hub', version: 1 });
  if (p === '/api/catalog' && m === 'GET') return send(res, 200, publicCatalog());
  if (p === '/api/files' && m === 'POST') return receiveUpload(req, res, url);

  if (p === '/api/requests' && m === 'POST') {
    if (!rateLimit('req:' + ip, 30, 3600 * 1000)) return fail(res, 429, 'Too many requests from this address. Try again later.');
    const body = await readJson(req, 256 * 1024);
    if (body.type === 'custom') {
      body.file = requesterFile(body.file);
      if (!body.file) return fail(res, 400, 'Upload your model file first.');
    } else delete body.file;
    const v = Core.validateRequest(db, body);
    if (!v.ok) return fail(res, 400, v.errors.join(' '));
    let id; do { id = Core.trackingId(() => crypto.randomInt(0, 1e9) / 1e9); } while (db.requests.some((r) => r.id === id));
    const r = Core.newRequest(v.data, id, Date.now());
    db.requests.unshift(r); await save();
    console.log('[request] %s %s from %s', r.id, r.type, r.requester.email);
    return send(res, 200, Core.publicRequest(r));
  }
  if (p === '/api/requests/track' && m === 'POST') {
    if (!rateLimit('track:' + ip, 60, 600 * 1000)) return fail(res, 429, 'Too many lookups. Try again in a few minutes.');
    const b = await readJson(req, 8 * 1024);
    const id = String(b.id || '').trim().toUpperCase(), email = String(b.email || '').trim().toLowerCase();
    const r = db.requests.find((x) => x.id === id && x.requester.email === email);
    if (!r) return fail(res, 404, 'No request found for that tracking ID and email.');
    return send(res, 200, Object.assign(Core.publicRequest(r), { live: Core.liveInfo(db, r) }));
  }
  if (p === '/api/requests/respond' && m === 'POST') {
    if (!rateLimit('track:' + ip, 60, 600 * 1000)) return fail(res, 429, 'Too many attempts. Try again in a few minutes.');
    const b = await readJson(req, 64 * 1024);
    let file = null;
    if (b.file) { file = requesterFile(b.file); if (!file) return fail(res, 400, 'Uploaded file not found.'); }
    const out = Core.applyRequesterAction(db, b.id, b.email, { action: b.action, message: b.message, file }, Date.now());
    if (!out.ok) return fail(res, 400, out.error);
    await save();
    return send(res, 200, Object.assign(Core.publicRequest(out.request), { live: Core.liveInfo(db, out.request) }));
  }

  /* ---- automation webhooks (Make, Zapier, scripts) — secured by the automation key ---- */
  if (p.startsWith('/api/hooks/') && m === 'POST') {
    if (!rateLimit('hook:' + ip, 120, 3600 * 1000)) return fail(res, 429, 'Too many automation calls. Try again later.');
    const key = String(req.headers['x-printhub-key'] || url.searchParams.get('key') || '');
    const good = db.auth.hookKey && key.length === db.auth.hookKey.length && crypto.timingSafeEqual(Buffer.from(key), Buffer.from(db.auth.hookKey));
    if (!good) return fail(res, 401, 'Missing or wrong automation key.');
    const b0 = await readJson(req, 3 * 1024 * 1024), b = {};
    Object.keys(b0 || {}).forEach((k) => { b[k.toLowerCase()] = b0[k]; }); // Make/Zapier capitalise field names differently
    if (typeof b.items === 'string') { try { b.items = JSON.parse(b.items); } catch (e) { /* leave as is */ } }
    let out;
    if (p === '/api/hooks/email') {
      // accepts Make/Zapier field names: subject, text|plain|body|textPlain, html|htmlBody
      out = Core.stockOp(db, { op: 'email', subject: b.subject, text: b.text || b.plain || b.body || b.textplain || b['body-plain'] || '', html: b.html || b.htmlbody || b['body-html'] || '' }, Date.now(), 'email');
    } else if (p === '/api/hooks/stock') {
      const op = ['order', 'receive', 'add'].indexOf(b.action) !== -1 ? b.action : null;
      if (!op) return fail(res, 400, 'action must be order, receive or add.');
      out = Core.stockOp(db, { op: op, items: b.items, ref: b.ref, note: b.note }, Date.now(), 'api');
    } else return fail(res, 404, 'Not found');
    if (!out.ok) return fail(res, 400, out.error);
    await save();
    console.log('[stock] %s %s', p, out.action || b.action || '');
    return send(res, 200, { ok: true, action: out.action || b.action, kind: out.parsed && out.parsed.kind, ref: out.parsed ? out.parsed.ref : (out.order && out.order.ref) || '',
      items: out.parsed ? out.parsed.items : (out.order ? out.order.items : out.results), unmatched: out.parsed ? out.parsed.unmatched : [], skipped: out.skipped || [] });
  }

  /* ---- admin ---- */
  if (p === '/api/admin/login' && m === 'POST') {
    if (!rateLimit('login:' + ip, 10, 15 * 60 * 1000)) return fail(res, 429, 'Too many login attempts. Wait 15 minutes.');
    const b = await readJson(req, 8 * 1024);
    if (!checkPassword(b.password || '')) return fail(res, 401, 'Incorrect password.');
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, Date.now() + SESSION_MS);
    return send(res, 200, { token, defaultPassword: !!db.auth.generated });
  }
  if (!p.startsWith('/api/admin/')) return fail(res, 404, 'Not found');
  if (!isAdmin(req)) return fail(res, 401, 'Admin login required.');

  if (p === '/api/admin/logout' && m === 'POST') {
    sessions.delete((/^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '') || [])[1]);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/admin/me') return send(res, 200, { ok: true, defaultPassword: !!db.auth.generated });
  if (p === '/api/admin/catalog') return send(res, 200, Object.assign({ settings: db.settings, library: db.library, printers: db.printers, materials: db.materials, brands: db.brands, products: db.products, profileInfo: Core.profileSummary(db), reserved: Core.computeReserved(db), onOrder: Core.onOrderMap(db) }, Core.adminStockView(db)));
  if (p === '/api/admin/profiles' && m === 'GET') return send(res, 200, db.profiles || { at: null, file: '', rows: [] });
  if (p === '/api/admin/profiles' && m === 'PUT') {
    const body = await readJson(req, 2 * 1024 * 1024);
    if (!body || typeof body.csv !== 'string') return fail(res, 400, 'Send the profile list as CSV text.');
    const parsed = Core.profilesFromCsv(body.csv);
    if (parsed.error) return fail(res, 400, parsed.error);
    db.profiles = { at: new Date().toISOString(), file: String(body.file || 'upload.csv').slice(0, 120), rows: parsed.rows };
    const linked = Core.autoLinkProfiles(db);
    await save();
    return send(res, 200, { ok: true, count: parsed.rows.length, skipped: parsed.skipped, linked, info: Core.profileSummary(db) });
  }
  if (p === '/api/admin/specs/fetch' && m === 'POST') {
    // Reads the maker's page from THIS server. The address comes from the product (or one the admin typed); private addresses are refused.
    const body = await readJson(req, 16 * 1024);
    const prod = body && body.productId ? (db.products || []).find((x) => x.id === body.productId) : null;
    const url = String((body && body.url) || (prod && prod.url) || '').trim();
    if (specsBusy >= 3) return fail(res, 429, 'Still reading other pages. Try again in a moment.');
    specsBusy++;
    try {
      const out = await Specs.fetchSpecs(url, { allowPrivate: process.env.ALLOW_PRIVATE_FETCH === '1' });
      return send(res, 200, Object.assign({ ok: true, at: Date.now() }, out));
    } finally { specsBusy--; }
  }
  if (p === '/api/admin/stock' && m === 'POST') {
    const b = await readJson(req, 2 * 1024 * 1024);
    const out = Core.stockOp(db, b, Date.now(), b.op === 'scan' ? 'scan' : b.op === 'email' ? 'email (pasted)' : 'admin');
    if (!out.ok) return fail(res, 400, out.error);
    if (!b.dryRun) await save();
    return send(res, 200, Object.assign(out, Core.adminStockView(db), { onOrder: Core.onOrderMap(db) }));
  }
  if (p === '/api/admin/hook-key' && (m === 'GET' || m === 'POST')) {
    if (m === 'POST' || !db.auth.hookKey) { db.auth.hookKey = crypto.randomBytes(24).toString('hex'); await save(); }
    return send(res, 200, { key: db.auth.hookKey });
  }
  if (p === '/api/admin/requests' && m === 'GET') return send(res, 200, db.requests);

  let mm;

  /* ---- developer tickets (admin -> developer) ---- */
  if (p === '/api/admin/dev-tickets' && m === 'GET') return send(res, 200, { tickets: db.devTickets, channels: notifyChannels(), requesterEmail: canEmailRequester() });
  if (p === '/api/admin/dev-tickets/test' && m === 'POST') {
    if (!rateLimit('ticket-test:' + ip, 10, 3600 * 1000)) return fail(res, 429, 'Too many test alerts. Try again later.');
    const fake = { id: 'TEST', title: 'Test alert from Print Hub', type: 'other', priority: 'normal', area: 'Whole site / other', description: 'If you can read this, developer alerts are working.', expected: '', submittedBy: 'Print Hub', replyEmail: '', attachments: [] };
    return send(res, 200, { results: await notifyDeveloper(fake, req, false) });
  }
  if (p === '/api/admin/dev-tickets' && m === 'POST') {
    if (!rateLimit('ticket:' + ip, 20, 3600 * 1000)) return fail(res, 429, 'Too many requests submitted. Try again later.');
    const body = await readJson(req, 64 * 1024);
    const atts = [];
    for (const a of (Array.isArray(body.attachments) ? body.attachments : []).slice(0, Core.TICKET_MAX_FILES)) {
      const meta = a && /^f-[a-z0-9]+$/.test(String(a.id)) ? db.files[a.id] : null;
      if (!meta || Core.IMAGE_EXT.indexOf(Core.ext(meta.name)) === -1) continue;   // only real, already-uploaded images
      if (meta.size > Core.TICKET_MAX_FILE_BYTES) return fail(res, 400, 'Screenshot "' + meta.name + '" is larger than ' + (Core.TICKET_MAX_FILE_BYTES / 1048576) + ' MB.');
      atts.push({ id: meta.id, name: meta.name, size: meta.size, type: meta.type || '' });
    }
    body.attachments = atts;
    const out = Core.createTicket(db, body, Date.now());
    if (!out.ok) return fail(res, 400, out.errors.join(' '));
    await save();                                  // saved first: a failed notification never loses the ticket
    out.ticket.notified = await notifyDeveloper(out.ticket, req, false);
    await save();
    console.log('[ticket] %s %s (%s) notified: %s', out.ticket.id, out.ticket.title, out.ticket.priority, out.ticket.notified.map((n) => n.channel + (n.ok ? ':ok' : ':FAILED')).join(','));
    return send(res, 200, out.ticket);
  }
  if ((mm = /^\/api\/admin\/dev-tickets\/(DEV-\d+)\/notify$/.exec(p)) && m === 'POST') {
    const t = db.devTickets.find((x) => x.id === mm[1]);
    if (!t) return fail(res, 404, 'Request not found.');
    t.notified = await notifyDeveloper(t, req, true); await save();
    return send(res, 200, t);
  }
  if ((mm = /^\/api\/admin\/dev-tickets\/(DEV-\d+)$/.exec(p)) && m === 'POST') {
    const b = await readJson(req, 16 * 1024);
    const out = Core.updateTicket(db, mm[1], b, Date.now());
    if (!out.ok) return fail(res, 400, out.error);
    await save();                                   // saved first; the email can never block or lose the update
    if (b.notifyRequester !== false) {
      const n = await notifyRequester(out.ticket, out.entry, req);
      if (n) { out.entry.notify = n; await save(); }
    }
    return send(res, 200, out.ticket);
  }
  if ((mm = /^\/api\/admin\/dev-tickets\/(DEV-\d+)$/.exec(p)) && m === 'DELETE') {
    const gone = db.devTickets.find((x) => x.id === mm[1]);
    ((gone && gone.attachments) || []).forEach((a) => { if (/^f-[a-z0-9]+$/.test(a.id)) { delete db.files[a.id]; fs.unlink(path.join(UPLOAD_DIR, a.id), () => {}); } });
    db.devTickets = db.devTickets.filter((x) => x.id !== mm[1]); await save(); return send(res, 200, { ok: true });
  }
  if ((mm = /^\/api\/admin\/requests\/([A-Z0-9-]+)\/action$/.exec(p)) && m === 'POST') {
    const b = await readJson(req, 64 * 1024);
    const out = Core.applyAdminAction(db, mm[1], b, Date.now());
    if (!out.ok) return fail(res, 400, out.error);
    await save(); return send(res, 200, out.request);
  }
  if ((mm = /^\/api\/admin\/requests\/([A-Z0-9-]+)$/.exec(p)) && m === 'DELETE') {
    db.requests = db.requests.filter((r) => r.id !== mm[1]); await save(); return send(res, 200, { ok: true });
  }
  if ((mm = /^\/api\/admin\/(library|printers|materials|brands|products)$/.exec(p)) && m === 'PUT') {
    const item = await readJson(req, 512 * 1024);
    if (!item || typeof item !== 'object' || Array.isArray(item)) return fail(res, 400, 'Invalid item.');
    const col = mm[1];
    if (col === 'brands' || col === 'products') {
      item.name = String(item.name || '').trim().slice(0, 80);
      if (!item.name) return fail(res, 400, 'A name is required.');
      if (col === 'brands') {
        item.website = String(item.website || '').trim().slice(0, 200);
        if (item.website && !/^https?:\/\//i.test(item.website)) item.website = 'https://' + item.website;
        if (item.website && !/^https?:\/\/[^\s]+\.[^\s]+$/i.test(item.website)) return fail(res, 400, 'Enter a valid website address.');
        db.brands = db.brands || [];
      } else {
        db.products = db.products || [];
        const cp = Core.cleanProduct(item, db);
        if (cp.error) return fail(res, 400, cp.error);
        Object.keys(item).forEach((k) => { delete item[k]; });
        Object.assign(item, cp.product);
      }
    }
    if (!item.id) item.id = newId(col === 'library' ? 'lib' : col === 'printers' ? 'prn' : col === 'brands' ? 'brd' : col === 'products' ? 'prd' : 'mat');
    item.id = String(item.id).slice(0, 80);
    if (col === 'materials') (item.colors || []).forEach((c) => { if (c && !c.id) c.id = Core.newEntryId(); });
    if (col === 'library' && !item.createdAt) item.createdAt = Date.now();
    if (col === 'printers') item.camera = Core.cleanCamera(item.camera);
    const list = db[col], i = list.findIndex((x) => x.id === item.id);
    if (i === -1) list.push(item); else list[i] = item;
    await save(); return send(res, 200, item);
  }
  if ((mm = /^\/api\/admin\/(library|printers|materials|brands|products)\/([^/]+)$/.exec(p)) && m === 'DELETE') {
    const col = mm[1], id = decodeURIComponent(mm[2]);
    db[col] = (db[col] || []).filter((x) => x.id !== id);
    if (col === 'brands') db.products = (db.products || []).filter((x) => x.brandId !== id);
    if (col === 'materials') db.printers.forEach((pr) => { pr.materials = (pr.materials || []).filter((x) => x !== id); });
    await save(); return send(res, 200, { ok: true });
  }
  if (p === '/api/admin/settings' && m === 'PUT') {
    const b = await readJson(req, 64 * 1024);
    db.settings = Object.assign({}, db.settings, b); await save(); return send(res, 200, db.settings);
  }
  if (p === '/api/admin/password' && m === 'POST') {
    const b = await readJson(req, 8 * 1024);
    if (!checkPassword(b.current || '')) return fail(res, 400, 'Current password is incorrect.');
    if (!b.next || String(b.next).length < 8) return fail(res, 400, 'New password must be at least 8 characters.');
    Object.assign(db.auth, hashPassword(b.next), { generated: false });
    fs.unlink(path.join(DATA_DIR, 'INITIAL_ADMIN_PASSWORD.txt'), () => {});
    await save(); return send(res, 200, { ok: true });
  }
  if (p === '/api/admin/export' && m === 'GET') {
    const out = clone(db); delete out.auth; delete out.devTickets; out.exportedAt = new Date().toISOString();
    return send(res, 200, out);
  }
  if (p === '/api/admin/import' && m === 'POST') {
    const b = await readJson(req, 600 * 1024 * 1024);
    if (!b || !Array.isArray(b.library) || !Array.isArray(b.printers) || !Array.isArray(b.materials)) return fail(res, 400, 'That file is not a Print Hub backup.');
    const files = b.files || {};
    const emb = b.embeddedFiles || {};
    for (const id of Object.keys(emb)) {
      if (!/^f-[a-z0-9]+$/.test(id) || !files[id]) continue;
      await fsp.writeFile(path.join(UPLOAD_DIR, id), Buffer.from(emb[id].data || '', 'base64'));
    }
    db = { version: b.version || 1, settings: b.settings || db.settings, library: b.library, printers: b.printers, materials: b.materials, profiles: b.profiles && Array.isArray(b.profiles.rows) ? b.profiles : undefined, brands: Array.isArray(b.brands) ? b.brands : undefined, products: Array.isArray(b.products) ? b.products : undefined, requests: b.requests || [], files: files, auth: db.auth,
      stockOrders: b.stockOrders || [], stockLog: b.stockLog || [], devTickets: db.devTickets || [] };
    Core.migrate(db, SEED);
    mergeMaker(); loadDefaultProfiles(); Core.autoLinkProfiles(db);
    await save(); return send(res, 200, { ok: true });
  }
  return fail(res, 404, 'Not found');
}

/* ------------------------------------------------------------------ server */
const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (e) { return fail(res, 400, 'Bad URL'); }
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (url.pathname.startsWith('/files/')) return await serveUpload(req, res, decodeURIComponent(url.pathname.slice(7)));
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'Method not allowed');
    if (url.pathname.startsWith('/data')) return fail(res, 404, 'Not found');
    return await serveStatic(req, res, url.pathname);
  } catch (e) {
    if (!res.headersSent) fail(res, e.status || 500, e.status ? e.message : 'Server error');
    if (!e.status) console.error(e);
  }
});
server.listen(PORT, HOST, () => {
  console.log('\n  PRINT HUB server online → http://localhost:' + PORT);
  console.log('  Data folder: ' + DATA_DIR);
  const ch = notifyChannels();
  console.log('  Dev-request alerts: ' + (ch.length ? ch.map((c) => c.label).join(' + ') : 'none configured (tickets are still saved; see README)'));
  if (generatedPassword) {
    console.log('\n  ┌──────────────────────────────────────────────────────┐');
    console.log('  │  First run: admin password is  ' + generatedPassword.padEnd(22) + '│');
    console.log('  │  (also saved to data/INITIAL_ADMIN_PASSWORD.txt)     │');
    console.log('  │  Change it in Admin → Settings.                      │');
    console.log('  └──────────────────────────────────────────────────────┘\n');
  }
});
