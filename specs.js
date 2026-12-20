'use strict';
/*
 * Reads a filament maker's product page (and the data sheet it links) and pulls out the specs the maker actually states.
 * Runs on the Print Hub server only. It never guesses: a value is returned only when the text contains it, in range,
 * with its unit. Anything else stays blank for the admin to type in.
 *
 * No dependencies: Node's own http(s), dns, zlib.
 */
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const zlib = require('zlib');

const UA = 'PrintHub/1.0 (spec reader for a private filament inventory; admin-triggered, one page at a time)';

/* ------------------------------------------------------------------ safe fetching */
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const p = ip.split('.').map(Number);
    return p[0] === 10 || p[0] === 127 || p[0] === 0 || p[0] >= 224 ||
      (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) ||
      (p[0] === 100 && p[1] >= 64 && p[1] <= 127) || (p[0] === 192 && p[1] === 0 && p[2] === 0) || (p[0] === 198 && (p[1] === 18 || p[1] === 19));
  }
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    if (l === '::1' || l === '::') return true;
    const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(l);
    if (dotted) return isPrivateIp(dotted[1]);
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(l);
    if (hex) { const a = parseInt(hex[1], 16), b = parseInt(hex[2], 16); return isPrivateIp([a >> 8, a & 255, b >> 8, b & 255].join('.')); }
    return /^f[cd]/.test(l) || /^fe[89ab]/.test(l) || /^ff/.test(l);
  }
  return true;
}
/* checked again at connect time, so a hostname cannot be re-pointed at a private address between check and use */
function safeLookup(allowPrivate) {
  return function (host, opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    dns.lookup(host, { all: true, verbatim: true }, (err, addrs) => {
      if (err) return cb(err);
      const ok = addrs.filter((a) => allowPrivate || !isPrivateIp(a.address));
      if (!ok.length) return cb(new Error('That address is not a public website.'));
      if (opts && opts.all) return cb(null, ok);
      cb(null, ok[0].address, ok[0].family);
    });
  };
}
function get(u, opts, hops) {
  opts = opts || {}; hops = hops || 0;
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(u); } catch (e) { return reject(new Error('That is not a valid web address.')); }
    if (!/^https?:$/.test(url.protocol)) return reject(new Error('Only http and https addresses can be read.'));
    if (url.username || url.password) return reject(new Error('Addresses with a login in them are not allowed.'));
    const bare = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(bare) && !opts.allowPrivate && isPrivateIp(bare)) return reject(new Error('That address is not a public website.'));
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(url, {
      method: 'GET', timeout: opts.timeout || 12000, lookup: safeLookup(!!opts.allowPrivate),
      headers: { 'User-Agent': UA, 'Accept': opts.accept || 'text/html,application/pdf;q=0.9,*/*;q=0.5', 'Accept-Language': 'en', 'Accept-Encoding': 'gzip, deflate, br' }
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (hops >= 4) return reject(new Error('The site redirected too many times.'));
        let next; try { next = new URL(res.headers.location, url).toString(); } catch (e) { return reject(new Error('The site sent a bad redirect.')); }
        return resolve(get(next, opts, hops + 1));
      }
      const chunks = []; let n = 0; const max = opts.maxBytes || 3 * 1024 * 1024;
      res.on('data', (c) => { n += c.length; if (n > max) { req.destroy(new Error('That file is too large to read.')); return; } chunks.push(c); });
      res.on('error', reject);
      res.on('end', () => {
        let body = Buffer.concat(chunks);
        try {
          const enc = String(res.headers['content-encoding'] || '').toLowerCase();
          if (enc === 'gzip') body = zlib.gunzipSync(body); else if (enc === 'deflate') body = zlib.inflateSync(body); else if (enc === 'br') body = zlib.brotliDecompressSync(body);
        } catch (e) { return reject(new Error('The site sent data I could not unpack.')); }
        resolve({ status: res.statusCode, headers: res.headers, body, url: url.toString() });
      });
    });
    req.on('timeout', () => req.destroy(new Error('The site took too long to answer.')));
    req.on('error', reject);
    req.end();
  });
}

/* ------------------------------------------------------------------ HTML -> text */
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', deg: '°', plusmn: '±', ndash: '–', mdash: '—', sup2: '²', sup3: '³', micro: 'µ', times: '×', middot: '·', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', hellip: '…', ordm: 'º', frac12: '½' };
function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, e) => {
    if (e[0] === '#') { const c = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ' '; }
    return ENT[e.toLowerCase()] !== undefined ? ENT[e.toLowerCase()] : m;
  });
}
function htmlToText(html) {
  let s = String(html).replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|noscript|svg|template|head)\b[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<\/(td|th)>\s*/gi, ' | ').replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|table|ul|ol|dt|dd|figcaption|header|footer|summary|details)>/gi, '\n').replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);
  return s.split('\n').map((l) => l.replace(/[ \t\u00a0]+/g, ' ').replace(/(?:\s*\|\s*)+$/, '').replace(/^(?:\s*\|\s*)+/, '').trim()).filter(Boolean).join('\n');
}
/* links to the maker's data sheet, best first. Looks at anchors and at bare .pdf addresses inside the page's own scripts. */
function findDataSheetLinks(html, baseUrl) {
  const found = new Map();
  const add = (href, text, bonus) => {
    let u; try { u = new URL(decodeEntities(href).replace(/\\\//g, '/'), baseUrl); } catch (e) { return; }
    if (!/^https?:$/.test(u.protocol)) return;
    const isPdf = /\.pdf(\?|#|$)/i.test(u.pathname + u.search);
    const named = /(technical\s*data\s*sheet|data\s*sheet|datasheet|\btds\b|technical\s*(data|specification|sheet))/i.test(text + ' ' + u.pathname);
    if (!isPdf && !named) return;
    let score = (named ? 10 : 0) + (isPdf ? 5 : 0) + (bonus || 0);
    if (/safety|\bsds\b|msds|msdr|declaration|certificate|rohs|reach|manual|guide|brochure|catalog/i.test(text + ' ' + u.pathname)) score -= 20;
    const k = u.toString();
    if (!found.has(k) || found.get(k) < score) found.set(k, score);
  };
  let m; const re = /<a\b[^>]*?href\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi;
  while ((m = re.exec(html))) add(m[2], decodeEntities(m[3].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim(), 0);
  const raw = /https?:\\?\/\\?\/(?:[^"'\s<>\\)]|\\\/)+?\.pdf(?:\?[^"'\s<>\\)]*)?/gi;
  while ((m = raw.exec(html))) add(m[0].replace(/\\\//g, '/'), '', -2);
  return [...found.entries()].filter((x) => x[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, 3).map((x) => x[0]);
}

/* ------------------------------------------------------------------ spec extraction */
const N = '(\\d{1,4}(?:[.,]\\d{1,3})?)';
const RANGE = N + '(?:\\s*(?:-|–|—|~|to)\\s*' + N + ')?';
const DEG = '\\s*(?:°|º|˚)?\\s*(?:℃|C\\b)';
const num = (s) => parseFloat(String(s).replace(',', '.'));
function fmtRange(a, b, unit) { return (b !== undefined && b !== '' ? `${a}–${b}` : `${a}`) + (unit ? ' ' + unit : ''); }
function within(a, b, lo, hi) { const x = num(a), y = b === undefined || b === '' ? x : num(b); return x >= lo && x <= hi && y >= lo && y <= hi && y >= x; }

/* each rule reads one line (and, as a second pass, a line joined with the one under it, for label-over-value layouts) */
const RULES = [
  { key: 'nozzle', label: 'Nozzle temperature',
    re: new RegExp('(nozzle|extruder|extrusion|hot\\s?end|printing|print(?:er)?)\\s*(?:temp(?:erature)?s?)?[^\\d\\n]{0,24}?' + RANGE + DEG, 'i'),
    bad: /bed|plate|platform|chamber|dry|glass|transition|deflection|softening|melting|heat\s*resist/i,
    out: (m) => within(m[2], m[3], 150, 450) ? fmtRange(m[2], m[3], '°C') : null },
  { key: 'bed', label: 'Bed temperature',
    re: new RegExp('(bed|build\\s?plate|platform|heated\\s?bed)\\s*(?:temp(?:erature)?s?)?[^\\d\\n]{0,24}?' + RANGE + DEG, 'i'),
    bad: /nozzle|dry|glass|transition/i,
    out: (m) => within(m[2], m[3], 0, 160) ? fmtRange(m[2], m[3], '°C') : null },
  { key: 'speed', label: 'Print speed',
    re: new RegExp('((?:max(?:imum)?\\s*)?(?:volumetric\\s*)?(?:print(?:ing)?\\s*)?speed)[^\\d\\n]{0,24}?(?:up\\s*to\\s*|max(?:imum)?\\s*)?' + RANGE + '\\s*(mm\\s?\\/\\s?s(?:ec)?|mm\\s?[³3]\\s?\\/\\s?s|mm3\\/s|cm\\s?[³3]\\s?\\/\\s?h)', 'i'),
    bad: /travel|acceleration|cooling|fan/i,
    out: (m) => within(m[2], m[3], 1, 1000) ? fmtRange(m[2], m[3], m[4].replace(/\s+/g, '').replace(/mm3/i, 'mm³').replace(/sec$/i, 's')) : null },
  { key: 'density', label: 'Density',
    re: new RegExp('(density)[^\\d\\n]{0,24}?(\\d\\.\\d{1,3})\\s*(g\\s?\\/\\s?cm\\s?[³3^]*|g\\s?\\/\\s?cc|g\\s?\\/\\s?ml)', 'i'),
    out: (m) => within(m[2], '', 0.8, 3.5) ? m[2] + ' g/cm³' : null },
  { key: 'density', label: 'Density',                       // "Density (g/cm³) 1.24"
    re: new RegExp('(density)\\s*\\(?\\s*(?:g\\s?\\/\\s?cm\\s?[³3^]*|g\\s?\\/\\s?cc)\\s*\\)?[\\s:|=]*(\\d\\.\\d{1,3})', 'i'),
    out: (m) => within(m[2], '', 0.8, 3.5) ? m[2] + ' g/cm³' : null },
  { key: 'strength', label: 'Tensile strength',
    re: new RegExp('(tensile\\s*strength(?:\\s*\\(?\\s*(?:at\\s*)?(?:break|yield|max)\\w*\\)?)?)[^\\d\\n]{0,24}?' + RANGE + '\\s*(?:±\\s*[\\d.]+\\s*)?(MPa|N\\s?\\/\\s?mm\\s?[²2])', 'i'),
    out: (m) => within(m[2], m[3], 5, 400) ? fmtRange(m[2], m[3], 'MPa') : null },
  { key: 'strength', label: 'Tensile strength',              // "Tensile strength (MPa) 45"
    re: new RegExp('(tensile\\s*strength)\\s*\\(\\s*(?:MPa|N\\s?\\/\\s?mm\\s?[²2])\\s*\\)[\\s:|=]*' + RANGE, 'i'),
    out: (m) => within(m[2], m[3], 5, 400) ? fmtRange(m[2], m[3], 'MPa') : null },
  { key: 'flexural', label: 'Flexural strength',
    re: new RegExp('(flexural\\s*strength)[^\\d\\n]{0,24}?' + RANGE + '\\s*(?:±\\s*[\\d.]+\\s*)?(MPa|N\\s?\\/\\s?mm\\s?[²2])', 'i'),
    out: (m) => within(m[2], m[3], 5, 600) ? fmtRange(m[2], m[3], 'MPa') : null },
  { key: 'impact', label: 'Impact strength',
    re: new RegExp('((?:izod|charpy)?\\s*impact\\s*strength[^\\d\\n]{0,20}?)' + RANGE + '\\s*(?:±\\s*[\\d.]+\\s*)?(kJ\\s?\\/\\s?m\\s?[²2]|J\\s?\\/\\s?m)', 'i'),
    out: (m) => within(m[2], m[3], 0.1, 500) ? fmtRange(m[2], m[3], m[4].replace(/\s+/g, '').replace(/m2$/, 'm²')) : null },
  { key: 'heat', label: 'Heat resistance',
    re: new RegExp('(heat\\s*(?:deflection|distortion|resistance|resistant)(?:\\s*temp(?:erature)?)?|hdt|deflection\\s*temp(?:erature)?|vicat(?:\\s*softening)?|softening\\s*(?:point|temp(?:erature)?))(?:\\s*[(@]?\\s*(\\d\\.\\d+)\\s*MPa\\s*\\)?)?[^\\d\\n]{0,40}?' + RANGE + '\\s*(?:±\\s*[\\d.]+\\s*)?(?:°|º|˚)?\\s*(?:℃|C\\b)', 'i'),
    out: (m) => {
      if (!within(m[3], m[4], 30, 320)) return null;
      const kind = /vicat/i.test(m[1]) ? 'Vicat' : /hdt|deflection|distortion/i.test(m[1]) ? 'HDT' : /softening/i.test(m[1]) ? 'softening' : '';
      return fmtRange(m[3], m[4], '°C') + (kind ? ' (' + kind + (m[2] ? ', ' + m[2] + ' MPa' : '') + ')' : '');
    } }
];
const DRY_T = new RegExp('(dry(?:ing)?)\\s*(?:temp(?:erature)?)?[^\\d\\n]{0,24}?' + RANGE + DEG, 'i');
const DRY_TIME = new RegExp('(dry(?:ing)?)\\s*(?:time|duration)?[^\\d\\n]{0,24}?' + RANGE + '\\s*(h\\b|hr\\b|hrs\\b|hours?\\b)', 'i');
const DRY_BOTH = new RegExp('(dry(?:ing)?)[^\\d\\n]{0,24}?' + RANGE + DEG + '[^\\d\\n]{0,24}?' + RANGE + '\\s*(h\\b|hr\\b|hrs\\b|hours?\\b)', 'i');

function snippet(l) { return l.length > 140 ? l.slice(0, 140) + '…' : l; }
/* returns [{ key, label, value, raw }] for what the text states. Same key twice: the first (earliest on the page) wins. */
function extractSpecs(text) {
  const lines = String(text).split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const got = {};
  const put = (key, label, value, raw) => { if (value && !got[key]) got[key] = { key, label, value, raw: snippet(raw) }; };
  const cands = [];
  lines.forEach((l, i) => { cands.push(l); if (i + 1 < lines.length && l.length < 70) cands.push(l + ' ' + lines[i + 1]); });
  cands.forEach((line) => {
    if (line.length > 600) return;
    RULES.forEach((r) => {
      const m = r.re.exec(line);
      if (!m) return;
      if (r.bad && r.bad.test(m[1] || '')) return;
      put(r.key, r.label, r.out(m, line), line);
    });
    // drying: "Drying: 55 °C for 8 h", or temperature and time given separately
    const b = DRY_BOTH.exec(line);
    if (b && within(b[2], b[3], 30, 120) && within(b[4], b[5], 1, 48)) put('drying', 'Drying', fmtRange(b[2], b[3], '°C') + ', ' + fmtRange(b[4], b[5], 'h'), line);
    else {
      const t = DRY_T.exec(line), h = DRY_TIME.exec(line);
      if (t && within(t[2], t[3], 30, 120)) got._dryT = got._dryT || { v: fmtRange(t[2], t[3], '°C'), raw: line };
      if (h && within(h[2], h[3], 1, 48)) got._dryH = got._dryH || { v: fmtRange(h[2], h[3], 'h'), raw: line };
    }
  });
  if (!got.drying && (got._dryT || got._dryH)) {
    const parts = [got._dryT && got._dryT.v, got._dryH && got._dryH.v].filter(Boolean);
    got.drying = { key: 'drying', label: 'Drying', value: parts.join(', '), raw: snippet((got._dryT || got._dryH).raw) };
  }
  delete got._dryT; delete got._dryH;
  return Object.keys(got).map((k) => got[k]);
}

/* ------------------------------------------------------------------ PDF -> text (small, dependency-free) */
function undoPng(buf, columns) {
  const stride = columns + 1, rows = Math.floor(buf.length / stride), out = Buffer.alloc(rows * columns);
  for (let r = 0; r < rows; r++) {
    const f = buf[r * stride];
    for (let c = 0; c < columns; c++) {
      const x = buf[r * stride + 1 + c], a = c > 0 ? out[r * columns + c - 1] : 0, b = r > 0 ? out[(r - 1) * columns + c] : 0, d = r > 0 && c > 0 ? out[(r - 1) * columns + c - 1] : 0;
      let v;
      if (f === 0) v = x; else if (f === 1) v = x + a; else if (f === 2) v = x + b; else if (f === 3) v = x + ((a + b) >> 1);
      else { const p = a + b - d, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - d); v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : d); }
      out[r * columns + c] = v & 255;
    }
  }
  return out;
}
function inflate(data, dict) {
  if (!/\/FlateDecode|\/Fl\b/.test(dict)) return data;
  let out;
  try { out = zlib.inflateSync(data); } catch (e) { try { out = zlib.inflateSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH }); } catch (e2) { return null; } }
  const pred = /\/Predictor\s+(\d+)/.exec(dict), cols = /\/Columns\s+(\d+)/.exec(dict);
  if (pred && +pred[1] >= 10) out = undoPng(out, cols ? +cols[1] : 1);
  return out;
}
/* read one PDF value starting at s[i]: dictionary, array, string or token. Returns [text, nextIndex] */
function readValue(s, i) {
  while (i < s.length && /\s/.test(s[i])) i++;
  const st = i;
  if (s.startsWith('<<', i)) { let d = 0; for (; i < s.length; i++) { if (s.startsWith('<<', i)) { d++; i++; } else if (s.startsWith('>>', i)) { d--; i++; if (d === 0) { i++; break; } } } return [s.slice(st, i), i]; }
  if (s[i] === '[') { let d = 0; for (; i < s.length; i++) { if (s[i] === '[') d++; else if (s[i] === ']') { d--; if (d === 0) { i++; break; } } } return [s.slice(st, i), i]; }
  if (s[i] === '(') { let d = 0; for (; i < s.length; i++) { if (s[i] === '\\') i++; else if (s[i] === '(') d++; else if (s[i] === ')') { d--; if (d === 0) { i++; break; } } } return [s.slice(st, i), i]; }
  const r = /^(\d+\s+\d+\s+R|\/?[^\s\/\[\]<>()]+)/.exec(s.slice(i, i + 80));
  return r ? [r[0], i + r[0].length] : ['', i + 1];
}
function dictGet(dict, key) {
  const re = new RegExp('/' + key + '(?![A-Za-z0-9])');
  const m = re.exec(dict);
  return m ? readValue(dict, m.index + m[0].length)[0] : null;
}
function refNum(v) { const m = v && /^(\d+)\s+\d+\s+R$/.exec(v.trim()); return m ? +m[1] : null; }
function dictEntries(d) {                       // << /F1 5 0 R /F2 6 0 R >> -> { F1: 5, F2: 6 }
  const out = {}; if (!d) return out;
  const re = /\/([^\s\/\[\]<>()]+)\s+(\d+)\s+\d+\s+R/g; let m;
  while ((m = re.exec(d))) out[m[1]] = +m[2];
  return out;
}
function parseCMap(text) {
  const map = {}; let width = 1;
  const cs = /begincodespacerange([\s\S]*?)endcodespacerange/.exec(text);
  if (cs) { const h = /<([0-9a-fA-F]+)>/.exec(cs[1]); if (h) width = Math.max(1, Math.round(h[1].length / 2)); }
  const u = (hex) => { let s = ''; for (let i = 0; i + 3 < hex.length + 1; i += 4) s += String.fromCharCode(parseInt(hex.substr(i, 4), 16)); return hex.length <= 2 ? String.fromCharCode(parseInt(hex, 16)) : s; };
  let m; const bc = /beginbfchar([\s\S]*?)endbfchar/g;
  while ((m = bc.exec(text))) { const re = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g; let p; while ((p = re.exec(m[1]))) map[parseInt(p[1], 16)] = u(p[2]); }
  const br = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = br.exec(text))) {
    const re = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(\[[^\]]*\]|<[0-9a-fA-F]+>)/g; let p;
    while ((p = re.exec(m[1]))) {
      const lo = parseInt(p[1], 16), hi = Math.min(parseInt(p[2], 16), lo + 65535);
      if (p[3][0] === '[') { const items = p[3].match(/<([0-9a-fA-F]+)>/g) || []; items.forEach((it, k) => { map[lo + k] = u(it.slice(1, -1)); }); }
      else { const base = p[3].slice(1, -1), first = parseInt(base.slice(-4), 16), pre = base.slice(0, -4); for (let c = lo; c <= hi; c++) map[c] = (pre ? u(pre) : '') + String.fromCharCode(first + (c - lo)); }
    }
  }
  return { map, width };
}
function pdfStringBytes(tok) {
  if (tok[0] === '<') { const h = tok.slice(1, -1).replace(/\s+/g, ''); const b = []; for (let i = 0; i < h.length; i += 2) b.push(parseInt((h.substr(i, 2) + '0').slice(0, 2), 16)); return b; }
  const body = tok.slice(1, -1), b = [];
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== '\\') { b.push(body.charCodeAt(i) & 255); continue; }
    const n = body[++i];
    if (n === 'n') b.push(10); else if (n === 'r') b.push(13); else if (n === 't') b.push(9); else if (n === 'b') b.push(8); else if (n === 'f') b.push(12);
    else if (n === '\n') { /* continuation */ } else if (n === '\r') { if (body[i + 1] === '\n') i++; }
    else if (/[0-7]/.test(n)) { let o = n; while (o.length < 3 && /[0-7]/.test(body[i + 1] || '')) o += body[++i]; b.push(parseInt(o, 8) & 255); }
    else b.push(n.charCodeAt(0) & 255);
  }
  return b;
}
function decodeWith(font, bytes) {
  if (font && font.cmap) {
    const w = font.cmap.width; let s = '';
    for (let i = 0; i + w <= bytes.length; i += w) { let c = 0; for (let k = 0; k < w; k++) c = c * 256 + bytes[i + k]; const ch = font.cmap.map[c]; s += ch === undefined ? '' : ch; }
    return s;
  }
  if (font && font.cid) return '';                 // two-byte glyph ids with no unicode map: unreadable, not garbage
  return String.fromCharCode.apply(null, bytes).replace(/[\u0080-\u009f]/g, '');
}
function interpret(content, fonts) {
  const out = []; let font = null, lastY = null, onLine = false;
  const tok = /\s*(<<|>>|\[|\]|\((?:\\[\s\S]|[^\\()])*\)|<[0-9a-fA-F\s]*>|\/[^\s\/\[\]<>()]*|[-+]?\d*\.?\d+|[A-Za-z'"*]+)/g;
  let m, stack = [], inArr = false, arr = [];
  const newline = () => { if (onLine) out.push('\n'); onLine = false; };
  const show = (s) => { if (s) { out.push(s); onLine = true; } };
  while ((m = tok.exec(content))) {
    const t = m[1];
    if (t === '[') { inArr = true; arr = []; continue; }
    if (t === ']') { stack.push(arr); inArr = false; continue; }
    if (inArr) { arr.push(t); continue; }
    if (t === '<<') { let d = 1; while (d && (m = tok.exec(content))) { if (m[1] === '<<') d++; else if (m[1] === '>>') d--; } stack = []; continue; }
    if (t === 'BI') { const e = content.indexOf('EI', tok.lastIndex); tok.lastIndex = e < 0 ? content.length : e + 2; stack = []; continue; }
    if (/^[A-Za-z'"*]+$/.test(t)) {
      const a = stack; stack = [];
      switch (t) {
        case 'BT': lastY = null; break;
        case 'ET': newline(); break;
        case 'Tf': font = fonts[String(a[a.length - 2] || '').replace(/^\//, '')] || null; break;
        case 'Tj': show(decodeWith(font, pdfStringBytes(String(a[a.length - 1] || '()')))); break;
        case "'": newline(); show(decodeWith(font, pdfStringBytes(String(a[a.length - 1] || '()')))); break;
        case '"': newline(); show(decodeWith(font, pdfStringBytes(String(a[a.length - 1] || '()')))); break;
        case 'TJ': {
          const parts = Array.isArray(a[a.length - 1]) ? a[a.length - 1] : [];
          parts.forEach((p) => { if (/^[(<]/.test(p)) show(decodeWith(font, pdfStringBytes(p))); else if (parseFloat(p) < -250) show(' '); });
          break;
        }
        case 'Td': case 'TD': { const ty = parseFloat(a[a.length - 1]), tx = parseFloat(a[a.length - 2]); if (Math.abs(ty) > 0.5) newline(); else if (tx > 0) show(' '); break; }
        case 'T*': newline(); break;
        case 'Tm': { const y = parseFloat(a[a.length - 1]); if (lastY !== null && Math.abs(y - lastY) > 2) newline(); else if (onLine) show(' '); lastY = y; break; }
        default: break;
      }
      continue;
    }
    stack.push(t);
    if (stack.length > 12) stack.shift();
  }
  return out.join('').replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n');
}
function pdfToText(buf) {
  const src = buf.toString('latin1');
  if (!/^%PDF-/.test(src.slice(0, 1024))) return { text: '', readable: false };
  const objs = new Map();
  const starts = []; let m; const re = /(\d+)\s+(\d+)\s+obj\b/g;
  while ((m = re.exec(src))) starts.push({ num: +m[1], at: m.index + m[0].length });
  starts.forEach((st, i) => {
    const end = i + 1 < starts.length ? starts[i + 1].at : src.length;
    const body = src.slice(st.at, end);
    const si = body.search(/\bstream\r?\n|\bstream\r(?!\n)/);
    if (si < 0) { objs.set(st.num, { dict: body, data: null }); return; }
    const dict = body.slice(0, si);
    let ds = st.at + si + 6; if (src[ds] === '\r') ds++; if (src[ds] === '\n') ds++;
    let de = src.indexOf('endstream', ds); if (de < 0) de = end;
    const data = buf.slice(ds, de);
    objs.set(st.num, { dict, data: inflate(data, dict) });
  });
  // expand object streams (PDF 1.5+): most generators put page and font dictionaries in here
  [...objs.entries()].forEach(([, o]) => {
    if (!o.data || !/\/Type\s*\/ObjStm/.test(o.dict)) return;
    const n = +(/\/N\s+(\d+)/.exec(o.dict) || [0, 0])[1], first = +(/\/First\s+(\d+)/.exec(o.dict) || [0, 0])[1];
    const text = o.data.toString('latin1'), hdr = text.slice(0, first).trim().split(/\s+/).map(Number);
    for (let k = 0; k < n; k++) { const num = hdr[2 * k], off = hdr[2 * k + 1], nxt = k + 1 < n ? hdr[2 * k + 3] : text.length - first; if (!objs.has(num)) objs.set(num, { dict: text.slice(first + off, first + nxt), data: null }); }
  });
  const fontCache = new Map();
  const fontOf = (num) => {
    if (fontCache.has(num)) return fontCache.get(num);
    const o = objs.get(num); const f = { cmap: null, cid: false };
    if (o) {
      const tu = refNum(dictGet(o.dict, 'ToUnicode'));
      if (tu && objs.get(tu) && objs.get(tu).data) f.cmap = parseCMap(objs.get(tu).data.toString('latin1'));
      if (!f.cmap && /\/Type0/.test(o.dict)) f.cid = true;
    }
    fontCache.set(num, f); return f;
  };
  const resourcesOf = (o, depth) => {
    if (!o || depth > 6) return null;
    const r = dictGet(o.dict, 'Resources');
    if (r) { if (refNum(r)) { const ro = objs.get(refNum(r)); return ro ? ro.dict : null; } return r; }
    const p = refNum(dictGet(o.dict, 'Parent')); return p ? resourcesOf(objs.get(p), depth + 1) : null;
  };
  const pages = [...objs.entries()].filter(([, o]) => /\/Type\s*\/Page(?![s\w])/.test(o.dict)).sort((a, b) => a[0] - b[0]);
  const chunks = [];
  const streamsOf = (c) => { if (!c) return []; if (c[0] === '[') return (c.match(/(\d+)\s+\d+\s+R/g) || []).map((x) => parseInt(x, 10)); return refNum(c) ? [refNum(c)] : []; };
  pages.forEach(([, o]) => {
    const res = resourcesOf(o, 0), fonts = {};
    if (res) {
      let fd = dictGet(res, 'Font');
      if (fd && refNum(fd) && objs.get(refNum(fd))) fd = objs.get(refNum(fd)).dict;
      const ent = dictEntries(fd); Object.keys(ent).forEach((k) => { fonts[k] = fontOf(ent[k]); });
    }
    const content = streamsOf(dictGet(o.dict, 'Contents')).map((n) => (objs.get(n) && objs.get(n).data ? objs.get(n).data.toString('latin1') : '')).join('\n');
    chunks.push(interpret(content, fonts));
  });
  if (!pages.length) [...objs.values()].forEach((o) => { if (o.data) { const t = o.data.toString('latin1'); if (/\bBT\b/.test(t)) chunks.push(interpret(t, {})); } });
  const text = chunks.join('\n').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
  const letters = (text.match(/[A-Za-z]/g) || []).length;
  return { text, readable: text.length > 40 && letters / Math.max(1, text.length) > 0.45 };
}

/* ------------------------------------------------------------------ the whole job */
function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return 'the site'; } }
function isPdf(r) { return /pdf/i.test(String(r.headers['content-type'] || '')) || r.body.slice(0, 5).toString('latin1') === '%PDF-'; }
function charsetDecode(r) { const ct = String(r.headers['content-type'] || ''); return /charset=(iso-8859-1|windows-1252|latin1)/i.test(ct) ? r.body.toString('latin1') : r.body.toString('utf8'); }

/* Resolves to { status, message, pageUrl, dataSheetUrl, specs:[{key,label,value,src,kind}] }. Never throws. */
async function fetchSpecs(pageUrl, opts) {
  opts = opts || {};
  const out = { status: 'failed', message: '', pageUrl: pageUrl || '', dataSheetUrl: '', specs: [] };
  if (!pageUrl) { out.status = 'nolink'; out.message = 'There is no maker page for this product yet. Paste its web address to read it, or type the specs in.'; return out; }
  let page;
  try { page = await get(pageUrl, { allowPrivate: opts.allowPrivate, maxBytes: 3 * 1024 * 1024 }); }
  catch (e) { out.message = hostOf(pageUrl) + ' could not be read: ' + e.message; return out; }
  if (page.status === 401 || page.status === 403 || page.status === 429 || page.status === 503) {
    out.status = 'blocked'; out.message = hostOf(pageUrl) + ' refused the automatic read (HTTP ' + page.status + '), so nothing was fetched. Open the page and type the values in.'; return out;
  }
  if (page.status >= 400) { out.message = hostOf(pageUrl) + ' answered HTTP ' + page.status + ' for that page.'; return out; }
  out.pageUrl = page.url;
  const take = (rows, src, kind) => { rows.forEach((r) => { if (!out.specs.some((x) => x.key === r.key)) out.specs.push({ key: r.key, label: r.label, value: r.value, src, kind }); }); };

  if (isPdf(page)) {                                   // the link itself was a data sheet
    const t = pdfToText(page.body); out.dataSheetUrl = page.url;
    if (t.readable) take(extractSpecs(t.text), page.url, 'datasheet');
    out.status = out.specs.length ? 'ok' : 'none'; out.message = out.specs.length ? '' : 'That data sheet did not list any specs I could read reliably.';
    return out;
  }
  const html = charsetDecode(page);
  const links = findDataSheetLinks(html, page.url);
  if (links.length) out.dataSheetUrl = links[0];
  let pdfNote = '';
  for (const link of links.slice(0, 2)) {
    try {
      const d = await get(link, { allowPrivate: opts.allowPrivate, maxBytes: 8 * 1024 * 1024, timeout: 15000 });
      if (d.status >= 400) { pdfNote = 'The data sheet link answered HTTP ' + d.status + '.'; continue; }
      let text = '', readable = false;
      if (isPdf(d)) { const t = pdfToText(d.body); text = t.text; readable = t.readable; if (!readable) pdfNote = 'The data sheet is a PDF I could not read as text.'; }
      else { text = htmlToText(charsetDecode(d)); readable = true; }
      if (readable) { const rows = extractSpecs(text); if (rows.length) { out.dataSheetUrl = link; take(rows, link, 'datasheet'); pdfNote = ''; break; } pdfNote = 'The data sheet did not list specs I could read reliably.'; }
    } catch (e) { pdfNote = 'The data sheet could not be read: ' + e.message; }
  }
  take(extractSpecs(htmlToText(html)), page.url, 'page');       // fills only what the data sheet did not state
  if (out.specs.length) { out.status = 'ok'; out.message = pdfNote; }
  else { out.status = 'none'; out.message = (pdfNote ? pdfNote + ' ' : '') + 'The page does not list specs I can read (many shops draw them with scripts). Open the page and type the values in.'; }
  return out;
}

module.exports = { fetchSpecs, extractSpecs, htmlToText, findDataSheetLinks, pdfToText, isPrivateIp, get };
