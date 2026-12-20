/* ===== store ===== */
/* Print Hub — data layer.
 * Two backends with the same interface:
 *   ApiBackend  — used automatically when the page is served by server.js (shared, multi-user)
 *   DemoBackend — fallback when no server answers: everything lives in this browser
 *                 (localStorage for records, IndexedDB for uploaded files)
 */
(function () {
  'use strict';
  var Core = window.PrintHubCore;
  var LS_DB = 'printhub.db.v1';
  var LS_TOKEN = 'printhub.adminToken';

  var safeStore = {
    get: function (k, area) { try { return (area || localStorage).getItem(k); } catch (e) { return null; } },
    set: function (k, v, area) { try { (area || localStorage).setItem(k, v); return true; } catch (e) { return false; } },
    del: function (k, area) { try { (area || localStorage).removeItem(k); } catch (e) { /* ignore */ } }
  };
  window.PrintHubSafeStore = safeStore;

  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function uid(p) { return (p || 'id') + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

  async function sha256(text) {
    try {
      if (window.crypto && crypto.subtle) {
        var buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
        return Array.from(new Uint8Array(buf)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
      }
    } catch (e) { /* fall through */ }
    var h = 5381; for (var i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
    return 'djb2-' + (h >>> 0).toString(16);
  }

  /* ---------- IndexedDB file store (demo mode) ---------- */
  var FileDB = {
    _db: null,
    open: function () {
      var self = this;
      if (self._db) return Promise.resolve(self._db);
      return new Promise(function (resolve, reject) {
        if (!window.indexedDB) return reject(new Error('IndexedDB unavailable'));
        var rq = indexedDB.open('printhub-files', 1);
        rq.onupgradeneeded = function () { rq.result.createObjectStore('files'); };
        rq.onsuccess = function () { self._db = rq.result; resolve(self._db); };
        rq.onerror = function () { reject(rq.error); };
      });
    },
    put: function (id, blob) {
      return this.open().then(function (db) {
        return new Promise(function (res, rej) {
          var tx = db.transaction('files', 'readwrite'); tx.objectStore('files').put(blob, id);
          tx.oncomplete = function () { res(); }; tx.onerror = function () { rej(tx.error); };
        });
      });
    },
    get: function (id) {
      return this.open().then(function (db) {
        return new Promise(function (res, rej) {
          var rq = db.transaction('files').objectStore('files').get(id);
          rq.onsuccess = function () { res(rq.result || null); }; rq.onerror = function () { rej(rq.error); };
        });
      });
    },
    del: function (id) {
      return this.open().then(function (db) {
        return new Promise(function (res) {
          var tx = db.transaction('files', 'readwrite'); tx.objectStore('files').delete(id);
          tx.oncomplete = function () { res(); }; tx.onerror = function () { res(); };
        });
      }).catch(function () {});
    },
    clear: function () {
      return this.open().then(function (db) {
        return new Promise(function (res) {
          var tx = db.transaction('files', 'readwrite'); tx.objectStore('files').clear();
          tx.oncomplete = function () { res(); }; tx.onerror = function () { res(); };
        });
      }).catch(function () {});
    }
  };

  function blobToBase64(blob) {
    return new Promise(function (res, rej) {
      var fr = new FileReader();
      fr.onload = function () { res(String(fr.result).split(',')[1] || ''); };
      fr.onerror = function () { rej(fr.error); };
      fr.readAsDataURL(blob);
    });
  }
  function base64ToBlob(b64, type) {
    var bin = atob(b64), arr = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: type || 'application/octet-stream' });
  }

  /* ======================= Demo backend ======================= */
  /* Official manufacturer products and colors (manufacturer-colors.json). Colors are read from the file, never copied into the database. */
  var Maker = window.PrintHubMaker = {
    data: null, index: null, _p: null,
    load: function () {
      if (Maker.data) return Promise.resolve(Maker);
      if (!Maker._p) Maker._p = (window.PRINTHUB_COLORS ? Promise.resolve(window.PRINTHUB_COLORS)
        : fetch('manufacturer-colors.json', { cache: 'no-cache' }).then(function (r) { return r.ok ? r.json() : null; }))
        .catch(function () { return null; })
        .then(function (d) { if (d && d.brands) { Maker.data = d; Maker.index = Core.makerIndex(d); } else Maker._p = null; return Maker.data ? Maker : null; });
      return Maker._p;
    }
  };
  function DemoBackend() {
    this.mode = 'demo';
    var raw = safeStore.get(LS_DB), db = null;
    try { db = raw ? JSON.parse(raw) : null; } catch (e) { db = null; }
    this.db = db || this._fresh();
    if (Core.migrate(this.db, window.PRINTHUB_SEED)) this._save();
    this.persistent = safeStore.set(LS_DB + '.probe', '1');
    safeStore.del(LS_DB + '.probe');
    this.memFiles = {};
  }
  DemoBackend.prototype._fresh = function () {
    var d = clone(window.PRINTHUB_SEED);
    d.files = {};
    d.auth = { hash: null }; // null = default password "admin"
    return d;
  };
  DemoBackend.prototype._save = function () {
    if (!safeStore.set(LS_DB, JSON.stringify(this.db))) console.warn('Print Hub: could not save to localStorage (private window or storage full).');
  };
  DemoBackend.prototype._admin = function () {
    if (safeStore.get(LS_TOKEN, sessionStorage) !== 'demo-admin') throw new Error('Admin login required.');
  };
  DemoBackend.prototype.catalog = async function () {
    var d = this.db;
    return clone({ settings: d.settings, library: d.library, printers: d.printers.map(Core.publicPrinter), materials: d.materials.map(Core.publicMaterial), reserved: Core.computeReserved(d), onOrder: Core.onOrderMap(d) });
  };
  DemoBackend.prototype.adminCatalog = async function () {
    this._admin();
    var mk = await Maker.load();
    if (mk && Core.mergeMakerProducts(this.db, mk.data)) this._save();
    await this._ensureProfiles();
    var d = this.db;
    return clone(Object.assign({ settings: d.settings, library: d.library, printers: d.printers, materials: d.materials, brands: d.brands, products: d.products, profileInfo: Core.profileSummary(d), reserved: Core.computeReserved(d), onOrder: Core.onOrderMap(d) }, Core.adminStockView(d)));
  };
  DemoBackend.prototype.fetchSpecs = async function (payload) {
    this._admin();
    return { ok: true, status: 'offline', specs: [], pageUrl: payload && payload.url || '', dataSheetUrl: '', at: Date.now(),
      message: 'Reading a maker’s page needs the live Print Hub server. This copy runs in your browser, so type the values in.' };
  };
  DemoBackend.prototype._ensureProfiles = async function () {
    if (this.db.profiles && this.db.profiles.rows && this.db.profiles.rows.length) return;
    var csv = window.PRINTHUB_PROFILES_CSV;
    if (!csv) { try { var r = await fetch('filament-profiles.csv'); if (r.ok) csv = await r.text(); } catch (e) { /* none shipped */ } }
    var p = csv ? Core.profilesFromCsv(csv) : {};
    if (p.rows) this.db.profiles = { at: new Date().toISOString(), file: 'filament-profiles.csv', rows: p.rows };
    if (Core.autoLinkProfiles(this.db) || p.rows) this._save();
  };
  DemoBackend.prototype.profiles = async function () { this._admin(); await this._ensureProfiles(); return clone(this.db.profiles || { at: null, file: '', rows: [] }); };
  DemoBackend.prototype.saveProfiles = async function (csv, file) {
    this._admin();
    var p = Core.profilesFromCsv(csv);
    if (p.error) throw new Error(p.error);
    this.db.profiles = { at: new Date().toISOString(), file: String(file || 'upload.csv').slice(0, 120), rows: p.rows };
    var linked = Core.autoLinkProfiles(this.db);
    this._save();
    return { ok: true, count: p.rows.length, skipped: p.skipped, linked: linked, info: Core.profileSummary(this.db) };
  };
  DemoBackend.prototype.stockOp = async function (payload) {
    this._admin();
    var src = payload.op === 'scan' ? 'scan' : payload.op === 'email' ? 'email (pasted)' : 'admin';
    var out = Core.stockOp(this.db, clone(payload), Date.now(), src);
    if (!out.ok) throw new Error(out.error);
    if (!payload.dryRun) this._save();
    return clone(Object.assign(out, Core.adminStockView(this.db), { onOrder: Core.onOrderMap(this.db) }));
  };
  DemoBackend.prototype.hookKey = async function () { return null; // webhooks need the live server
  };
  DemoBackend.prototype.uploadFile = async function (file, opts) {
    var e = Core.ext(file.name), isAdmin = safeStore.get(LS_TOKEN, sessionStorage) === 'demo-admin';
    var allowed = Core.MODEL_EXT.concat(isAdmin ? Core.IMAGE_EXT : []);
    if (allowed.indexOf(e) === -1) throw new Error('File type .' + e + ' is not allowed.');
    var id = uid('f');
    try { await FileDB.put(id, file); } catch (err) { this.memFiles[id] = file; }
    var ref = { id: id, name: file.name, size: file.size, type: file.type || '', public: !!(opts && opts.public) };
    this.db.files[id] = ref; this._save();
    return ref;
  };
  DemoBackend.prototype.fileBlob = async function (ref) {
    if (!ref) return null;
    if (this.memFiles[ref.id]) return this.memFiles[ref.id];
    try { return await FileDB.get(ref.id); } catch (e) { return null; }
  };
  DemoBackend.prototype.createRequest = async function (data) {
    var v = Core.validateRequest(this.db, data);
    if (!v.ok) throw new Error(v.errors.join(' '));
    var id; do { id = Core.trackingId(); } while (this.db.requests.some(function (r) { return r.id === id; }));
    var req = Core.newRequest(v.data, id, Date.now());
    this.db.requests.unshift(req); this._save();
    return Core.publicRequest(req);
  };
  DemoBackend.prototype.track = async function (id, email) {
    var key = String(id || '').trim().toUpperCase(), em = String(email || '').trim().toLowerCase();
    var r = this.db.requests.filter(function (x) { return x.id === key && x.requester.email === em; })[0];
    if (!r) throw new Error('No request found for that tracking ID and email.');
    return Object.assign(Core.publicRequest(r), { live: Core.liveInfo(this.db, r) });
  };
  DemoBackend.prototype.requesterAction = async function (id, email, payload) {
    var out = Core.applyRequesterAction(this.db, id, email, payload, Date.now());
    if (!out.ok) throw new Error(out.error);
    this._save(); return Object.assign(Core.publicRequest(out.request), { live: Core.liveInfo(this.db, out.request) });
  };
  DemoBackend.prototype.login = async function (pw) {
    var ok = this.db.auth.hash ? (await sha256(pw)) === this.db.auth.hash : pw === 'admin';
    if (!ok) throw new Error('Incorrect password.');
    safeStore.set(LS_TOKEN, 'demo-admin', sessionStorage);
    return true;
  };
  DemoBackend.prototype.logout = async function () { safeStore.del(LS_TOKEN, sessionStorage); };
  DemoBackend.prototype.isAdmin = async function () { return safeStore.get(LS_TOKEN, sessionStorage) === 'demo-admin'; };
  DemoBackend.prototype.usingDefaultPassword = function () { return !this.db.auth.hash; };
  DemoBackend.prototype.listRequests = async function () { this._admin(); return clone(this.db.requests); };
  DemoBackend.prototype.adminAction = async function (id, payload) {
    this._admin();
    var out = Core.applyAdminAction(this.db, id, payload, Date.now());
    if (!out.ok) throw new Error(out.error);
    this._save(); return clone(out.request);
  };
  DemoBackend.prototype.deleteRequest = async function (id) {
    this._admin();
    this.db.requests = this.db.requests.filter(function (r) { return r.id !== id; }); this._save();
  };
  DemoBackend.prototype.saveItem = async function (col, item) {
    this._admin();
    if (['library', 'printers', 'materials', 'brands', 'products'].indexOf(col) === -1) throw new Error('Unknown collection');
    var it = clone(item);
    if (col === 'brands' || col === 'products') {
      it.name = String(it.name || '').trim().slice(0, 80);
      if (!it.name) throw new Error('A name is required.');
      if (col === 'brands') {
        it.website = String(it.website || '').trim().slice(0, 200);
        if (it.website && !/^https?:\/\//i.test(it.website)) it.website = 'https://' + it.website;
        if (it.website && !/^https?:\/\/[^\s]+\.[^\s]+$/i.test(it.website)) throw new Error('Enter a valid website address.');
      } else {
        var cp = Core.cleanProduct(it, this.db);
        if (cp.error) throw new Error(cp.error);
        Object.keys(it).forEach(function (k) { delete it[k]; });
        Object.assign(it, cp.product);
      }
    }
    this.db[col] = this.db[col] || [];
    var list = this.db[col];
    if (col === 'materials') (it.colors || []).forEach(function (c) { if (c && !c.id) c.id = Core.newEntryId(); });
    if (!it.id) it.id = uid(col === 'library' ? 'lib' : col === 'printers' ? 'prn' : col === 'brands' ? 'brd' : col === 'products' ? 'prd' : 'mat');
    if (col === 'library' && !it.createdAt) it.createdAt = Date.now();
    if (col === 'printers') it.camera = Core.cleanCamera(it.camera);
    var i = list.findIndex(function (x) { return x.id === it.id; });
    if (i === -1) list.push(it); else list[i] = it;
    this._save(); return clone(it);
  };
  DemoBackend.prototype.deleteItem = async function (col, id) {
    this._admin();
    this.db[col] = (this.db[col] || []).filter(function (x) { return x.id !== id; });
    if (col === 'brands') this.db.products = (this.db.products || []).filter(function (x) { return x.brandId !== id; });
    if (col === 'materials') this.db.printers.forEach(function (p) { p.materials = (p.materials || []).filter(function (m) { return m !== id; }); });
    this._save();
  };
  DemoBackend.prototype.saveSettings = async function (s) {
    this._admin(); this.db.settings = Object.assign({}, this.db.settings, s); this._save(); return clone(this.db.settings);
  };
  DemoBackend.prototype.changePassword = async function (current, next) {
    this._admin();
    var ok = this.db.auth.hash ? (await sha256(current)) === this.db.auth.hash : current === 'admin';
    if (!ok) throw new Error('Current password is incorrect.');
    if (!next || next.length < 8) throw new Error('New password must be at least 8 characters.');
    this.db.auth.hash = await sha256(next); this._save();
  };
  DemoBackend.prototype.exportData = async function () {
    this._admin();
    var out = clone(this.db); delete out.auth; delete out.devTickets; out.embeddedFiles = {};
    var ids = Object.keys(this.db.files || {});
    for (var i = 0; i < ids.length; i++) {
      var ref = this.db.files[ids[i]], blob = await this.fileBlob(ref);
      if (blob) out.embeddedFiles[ref.id] = { type: ref.type || blob.type, data: await blobToBase64(blob) };
    }
    out.exportedAt = new Date().toISOString();
    return out;
  };
  DemoBackend.prototype.importData = async function (obj) {
    this._admin();
    if (!obj || !Array.isArray(obj.library) || !Array.isArray(obj.printers) || !Array.isArray(obj.materials)) throw new Error('That file is not a Print Hub backup.');
    var emb = obj.embeddedFiles || {};
    var ids = Object.keys(emb);
    for (var i = 0; i < ids.length; i++) {
      try { await FileDB.put(ids[i], base64ToBlob(emb[ids[i]].data, emb[ids[i]].type)); } catch (e) { /* skip */ }
    }
    var auth = this.db.auth;
    this.db = { version: obj.version || 1, settings: obj.settings || this.db.settings, library: obj.library, printers: obj.printers, materials: obj.materials, profiles: obj.profiles && Array.isArray(obj.profiles.rows) ? obj.profiles : undefined, brands: Array.isArray(obj.brands) ? obj.brands : undefined, products: Array.isArray(obj.products) ? obj.products : undefined, requests: obj.requests || [], files: obj.files || {}, auth: auth,
      stockOrders: obj.stockOrders || [], stockLog: obj.stockLog || [], devTickets: this.db.devTickets || [] };
    Core.migrate(this.db, window.PRINTHUB_SEED);
    this._save();
  };
  DemoBackend.prototype.devTickets = async function () { this._admin(); return clone({ tickets: this.db.devTickets || [], channels: [], requesterEmail: false }); };
  DemoBackend.prototype.createDevTicket = async function (d) {
    this._admin();
    var out = Core.createTicket(this.db, clone(d), Date.now());
    if (!out.ok) throw new Error(out.errors.join(' '));
    out.ticket.notified = [{ channel: 'none', label: 'None', ok: false, at: Date.now(), error: 'Demo mode cannot send alerts. Run the server to notify the developer.' }];
    this._save(); return clone(out.ticket);
  };
  DemoBackend.prototype.updateDevTicket = async function (id, patch) {
    this._admin();
    var out = Core.updateTicket(this.db, id, clone(patch), Date.now());
    if (!out.ok) throw new Error(out.error);
    this._save(); return clone(out.ticket);
  };
  DemoBackend.prototype.notifyDevTicket = async function () { this._admin(); throw new Error('Demo mode cannot send alerts. Run the server to notify the developer.'); };
  DemoBackend.prototype.testDevAlert = async function () { this._admin(); throw new Error('Demo mode cannot send alerts. Run the server first.'); };
  DemoBackend.prototype.deleteDevTicket = async function (id) {
    this._admin();
    var self = this, gone = (this.db.devTickets || []).filter(function (t) { return t.id === id; })[0];
    ((gone && gone.attachments) || []).forEach(function (a) { delete self.db.files[a.id]; delete self.memFiles[a.id]; FileDB.del(a.id); });
    this.db.devTickets = (this.db.devTickets || []).filter(function (t) { return t.id !== id; }); this._save();
  };
  DemoBackend.prototype.reset = async function () {
    this._admin();
    await FileDB.clear();
    this.db = this._fresh(); this._save();
  };

  /* ======================= API backend ======================= */
  function ApiBackend(base) { this.mode = 'server'; this.base = base; this.token = safeStore.get(LS_TOKEN) || ''; this._def = true; }
  ApiBackend.prototype._req = async function (method, path, body, raw) {
    var headers = {};
    if (this.token) headers['Authorization'] = 'Bearer ' + this.token;
    var opts = { method: method, headers: headers };
    if (raw) { opts.body = raw.body; headers['Content-Type'] = 'application/octet-stream'; Object.assign(headers, raw.headers || {}); }
    else if (body !== undefined) { opts.body = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
    var res = await fetch(this.base + path, opts);
    var data = null;
    try { data = await res.json(); } catch (e) { /* empty */ }
    if (res.status === 401 && path.indexOf('/admin') !== -1) { this.token = ''; safeStore.del(LS_TOKEN); }
    if (!res.ok) throw new Error((data && data.error) || ('Request failed (' + res.status + ')'));
    return data;
  };
  ApiBackend.prototype.catalog = function () { return this._req('GET', 'api/catalog'); };
  ApiBackend.prototype.adminCatalog = function () { return this._req('GET', 'api/admin/catalog'); };
  ApiBackend.prototype.uploadFile = function (file, opts) {
    var q = '?name=' + encodeURIComponent(file.name) + (opts && opts.public ? '&public=1' : '');
    return this._req('POST', 'api/files' + q, undefined, { body: file, headers: { 'X-File-Type': file.type || '' } });
  };
  ApiBackend.prototype.fileBlob = async function (ref) {
    if (!ref) return null;
    var headers = {};
    if (this.token) headers['Authorization'] = 'Bearer ' + this.token;
    var res = await fetch(this.base + 'files/' + encodeURIComponent(ref.id), { headers: headers });
    if (!res.ok) return null;
    return await res.blob();
  };
  ApiBackend.prototype.publicFileUrl = function (ref) { return ref ? this.base + 'files/' + encodeURIComponent(ref.id) : ''; };
  ApiBackend.prototype.createRequest = function (data) { return this._req('POST', 'api/requests', data); };
  ApiBackend.prototype.track = function (id, email) { return this._req('POST', 'api/requests/track', { id: id, email: email }); };
  ApiBackend.prototype.requesterAction = function (id, email, payload) { return this._req('POST', 'api/requests/respond', Object.assign({ id: id, email: email }, payload)); };
  ApiBackend.prototype.login = async function (pw) {
    var out = await this._req('POST', 'api/admin/login', { password: pw });
    this.token = out.token; this._def = !!out.defaultPassword; safeStore.set(LS_TOKEN, out.token); return true;
  };
  ApiBackend.prototype.logout = async function () {
    try { await this._req('POST', 'api/admin/logout', {}); } catch (e) { /* ignore */ }
    this.token = ''; safeStore.del(LS_TOKEN);
  };
  ApiBackend.prototype.isAdmin = async function () {
    if (!this.token) return false;
    try { var r = await this._req('GET', 'api/admin/me'); this._def = !!r.defaultPassword; return true; } catch (e) { return false; }
  };
  ApiBackend.prototype.usingDefaultPassword = function () { return this._def; };
  ApiBackend.prototype.listRequests = function () { return this._req('GET', 'api/admin/requests'); };
  ApiBackend.prototype.adminAction = function (id, payload) { return this._req('POST', 'api/admin/requests/' + encodeURIComponent(id) + '/action', payload); };
  ApiBackend.prototype.deleteRequest = function (id) { return this._req('DELETE', 'api/admin/requests/' + encodeURIComponent(id)); };
  ApiBackend.prototype.saveItem = function (col, item) { return this._req('PUT', 'api/admin/' + col, item); };
  ApiBackend.prototype.deleteItem = function (col, id) { return this._req('DELETE', 'api/admin/' + col + '/' + encodeURIComponent(id)); };
  ApiBackend.prototype.saveSettings = function (s) { return this._req('PUT', 'api/admin/settings', s); };
  ApiBackend.prototype.changePassword = function (cur, next) { return this._req('POST', 'api/admin/password', { current: cur, next: next }); };
  ApiBackend.prototype.fetchSpecs = function (payload) { return this._req('POST', 'api/admin/specs/fetch', payload); };
  ApiBackend.prototype.profiles = function () { return this._req('GET', 'api/admin/profiles'); };
  ApiBackend.prototype.saveProfiles = function (csv, file) { return this._req('PUT', 'api/admin/profiles', { csv: csv, file: file }); };
  ApiBackend.prototype.stockOp = function (payload) { return this._req('POST', 'api/admin/stock', payload); };
  ApiBackend.prototype.hookKey = async function (rotate) { return (await this._req(rotate ? 'POST' : 'GET', 'api/admin/hook-key', rotate ? {} : undefined)).key; };
  ApiBackend.prototype.devTickets = function () { return this._req('GET', 'api/admin/dev-tickets'); };
  ApiBackend.prototype.createDevTicket = function (d) { return this._req('POST', 'api/admin/dev-tickets', d); };
  ApiBackend.prototype.updateDevTicket = function (id, patch) { return this._req('POST', 'api/admin/dev-tickets/' + encodeURIComponent(id), patch); };
  ApiBackend.prototype.notifyDevTicket = function (id) { return this._req('POST', 'api/admin/dev-tickets/' + encodeURIComponent(id) + '/notify', {}); };
  ApiBackend.prototype.testDevAlert = function () { return this._req('POST', 'api/admin/dev-tickets/test', {}); };
  ApiBackend.prototype.deleteDevTicket = function (id) { return this._req('DELETE', 'api/admin/dev-tickets/' + encodeURIComponent(id)); };
  ApiBackend.prototype.exportData = function () { return this._req('GET', 'api/admin/export'); };
  ApiBackend.prototype.importData = function (obj) { return this._req('POST', 'api/admin/import', obj); };
  ApiBackend.prototype.reset = function () { return Promise.reject(new Error('Reset is only available in demo mode.')); };

  /* ---------- pick a backend ---------- */
  async function detect() {
    var base = '';
    if (window.PRINTHUB_ARTIFACT) return new DemoBackend();
    if (location.protocol === 'http:' || location.protocol === 'https:') {
      try {
        var ctl = new AbortController(); var t = setTimeout(function () { ctl.abort(); }, 2500);
        var res = await fetch('api/health', { signal: ctl.signal, cache: 'no-store' });
        clearTimeout(t);
        if (res.ok) {
          var j = await res.json();
          if (j && j.app === 'print-hub') return new ApiBackend(base);
        }
      } catch (e) { /* no server */ }
    }
    return new DemoBackend();
  }

  window.PrintHubStore = { detect: detect, uid: uid };
})();

;
/* ===== viewer ===== */
/* Print Hub — dependency-free 3D model viewer (WebGL).
 * Parses STL (binary/ASCII), OBJ and 3MF, reports the bounding box in mm,
 * and renders the part on a printer build plate with drag-to-orbit and wheel zoom.
 */
(function () {
  'use strict';

  /* ---------------- parsers ---------------- */
  function parseSTL(buf) {
    var dv = new DataView(buf);
    if (buf.byteLength >= 84) {
      var n = dv.getUint32(80, true);
      if (84 + n * 50 === buf.byteLength) return parseBinarySTL(dv, n);
    }
    var text = new TextDecoder().decode(new Uint8Array(buf));
    if (/facet\s+normal/i.test(text)) return parseAsciiSTL(text);
    if (buf.byteLength >= 84) return parseBinarySTL(dv, Math.floor((buf.byteLength - 84) / 50));
    throw new Error('Unrecognised STL file');
  }
  function parseBinarySTL(dv, n) {
    var pos = new Float32Array(n * 9), o = 84;
    for (var i = 0; i < n; i++) {
      o += 12; // skip stored normal; we recompute
      for (var k = 0; k < 9; k++) { pos[i * 9 + k] = dv.getFloat32(o, true); o += 4; }
      o += 2;
    }
    return pos;
  }
  function parseAsciiSTL(text) {
    var re = /vertex\s+([-+\d.eE]+)\s+([-+\d.eE]+)\s+([-+\d.eE]+)/g, m, out = [];
    while ((m = re.exec(text))) out.push(+m[1], +m[2], +m[3]);
    return new Float32Array(out.slice(0, out.length - (out.length % 9)));
  }
  function parseOBJ(text) {
    var v = [], out = [], lines = text.split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i].trim();
      if (l.charAt(0) === 'v' && l.charAt(1) === ' ') {
        var p = l.split(/\s+/); v.push([+p[1], +p[2], +p[3]]);
      } else if (l.charAt(0) === 'f' && l.charAt(1) === ' ') {
        var f = l.split(/\s+/).slice(1).map(function (t) {
          var idx = parseInt(t.split('/')[0], 10); return idx < 0 ? v.length + idx : idx - 1;
        });
        for (var j = 1; j < f.length - 1; j++) {
          var a = v[f[0]], b = v[f[j]], c = v[f[j + 1]];
          if (a && b && c) out.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
        }
      }
    }
    // OBJ is usually Y-up: rotate to Z-up for print orientation
    var pos = new Float32Array(out);
    for (var q = 0; q < pos.length; q += 3) { var y = pos[q + 1]; pos[q + 1] = -pos[q + 2]; pos[q + 2] = y; }
    return pos;
  }
  async function unzip(buf, wanted) {
    var dv = new DataView(buf), u8 = new Uint8Array(buf), eocd = -1;
    for (var i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 66000); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a valid 3MF (zip) file');
    var count = dv.getUint16(eocd + 10, true), off = dv.getUint32(eocd + 16, true), files = [];
    for (var e = 0; e < count; e++) {
      if (dv.getUint32(off, true) !== 0x02014b50) break;
      var method = dv.getUint16(off + 10, true), csize = dv.getUint32(off + 20, true);
      var nlen = dv.getUint16(off + 28, true), xlen = dv.getUint16(off + 30, true), clen = dv.getUint16(off + 32, true);
      var lho = dv.getUint32(off + 42, true);
      var name = new TextDecoder().decode(u8.subarray(off + 46, off + 46 + nlen));
      files.push({ name: name, method: method, csize: csize, lho: lho });
      off += 46 + nlen + xlen + clen;
    }
    var out = [];
    for (var f = 0; f < files.length; f++) {
      if (!wanted(files[f].name)) continue;
      var h = files[f].lho, start = h + 30 + dv.getUint16(h + 26, true) + dv.getUint16(h + 28, true);
      var data = u8.subarray(start, start + files[f].csize);
      if (files[f].method === 0) out.push(new TextDecoder().decode(data));
      else if (files[f].method === 8) {
        if (typeof DecompressionStream === 'undefined') throw new Error('This browser cannot open 3MF files');
        var stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        out.push(await new Response(stream).text());
      }
    }
    return out;
  }
  async function parse3MF(buf) {
    var models = await unzip(buf, function (n) { return /\.model$/i.test(n); });
    var out = [];
    models.forEach(function (xml) {
      var doc = new DOMParser().parseFromString(xml, 'application/xml');
      var meshes = doc.getElementsByTagNameNS('*', 'mesh');
      for (var m = 0; m < meshes.length; m++) {
        var vs = meshes[m].getElementsByTagNameNS('*', 'vertex'), ts = meshes[m].getElementsByTagNameNS('*', 'triangle'), v = [];
        for (var i = 0; i < vs.length; i++) v.push([+vs[i].getAttribute('x'), +vs[i].getAttribute('y'), +vs[i].getAttribute('z')]);
        for (var t = 0; t < ts.length; t++) {
          var a = v[+ts[t].getAttribute('v1')], b = v[+ts[t].getAttribute('v2')], c = v[+ts[t].getAttribute('v3')];
          if (a && b && c) out.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
        }
      }
    });
    if (!out.length) throw new Error('No mesh found in 3MF');
    return new Float32Array(out);
  }

  /* Returns { positions, normals, dims, triangles } with the part centred on X/Y and resting on Z=0. */
  async function parseModel(buf, name) {
    var e = (/\.([a-z0-9]+)$/i.exec(name || '') || [])[1];
    e = e ? e.toLowerCase() : '';
    var pos;
    if (e === 'stl') pos = parseSTL(buf);
    else if (e === 'obj') pos = parseOBJ(new TextDecoder().decode(new Uint8Array(buf)));
    else if (e === '3mf') pos = await parse3MF(buf);
    else throw new Error('Preview is available for STL, OBJ and 3MF files.');
    if (!pos.length) throw new Error('The file contains no triangles.');
    var min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (var i = 0; i < pos.length; i += 3) for (var k = 0; k < 3; k++) {
      if (pos[i + k] < min[k]) min[k] = pos[i + k]; if (pos[i + k] > max[k]) max[k] = pos[i + k];
    }
    var cx = (min[0] + max[0]) / 2, cy = (min[1] + max[1]) / 2, cz = min[2];
    var nrm = new Float32Array(pos.length), vol = 0;
    for (var j = 0; j < pos.length; j += 9) {
      for (var q = 0; q < 9; q += 3) { pos[j + q] -= cx; pos[j + q + 1] -= cy; pos[j + q + 2] -= cz; }
      var ux = pos[j + 3] - pos[j], uy = pos[j + 4] - pos[j + 1], uz = pos[j + 5] - pos[j + 2];
      var vx = pos[j + 6] - pos[j], vy = pos[j + 7] - pos[j + 1], vz = pos[j + 8] - pos[j + 2];
      var nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx, l = Math.hypot(nx, ny, nz) || 1;
      // signed tetrahedron volume (closed meshes) → used for the filament estimate
      vol += (pos[j] * (pos[j + 4] * pos[j + 8] - pos[j + 5] * pos[j + 7]) - pos[j + 1] * (pos[j + 3] * pos[j + 8] - pos[j + 5] * pos[j + 6]) + pos[j + 2] * (pos[j + 3] * pos[j + 7] - pos[j + 4] * pos[j + 6])) / 6;
      for (var r = 0; r < 9; r += 3) { nrm[j + r] = nx / l; nrm[j + r + 1] = ny / l; nrm[j + r + 2] = nz / l; }
    }
    var r1 = function (n) { return Math.round(n * 10) / 10; };
    return { positions: pos, normals: nrm, triangles: pos.length / 9, volume: Math.abs(vol), dims: { x: r1(max[0] - min[0]), y: r1(max[1] - min[1]), z: r1(max[2] - min[2]) } };
  }

  /* ---------------- tiny matrix helpers ---------------- */
  function persp(fovy, aspect, near, far) {
    var f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
    return [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0];
  }
  function lookAt(e, c, up) {
    var zx = e[0] - c[0], zy = e[1] - c[1], zz = e[2] - c[2], l = Math.hypot(zx, zy, zz); zx /= l; zy /= l; zz /= l;
    var xx = up[1] * zz - up[2] * zy, xy = up[2] * zx - up[0] * zz, xz = up[0] * zy - up[1] * zx; l = Math.hypot(xx, xy, xz) || 1; xx /= l; xy /= l; xz /= l;
    var yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
    return [xx, yx, zx, 0, xy, yy, zy, 0, xz, yz, zz, 0, -(xx * e[0] + xy * e[1] + xz * e[2]), -(yx * e[0] + yy * e[1] + yz * e[2]), -(zx * e[0] + zy * e[1] + zz * e[2]), 1];
  }
  function mul(a, b) {
    var o = new Array(16);
    for (var i = 0; i < 4; i++) for (var j = 0; j < 4; j++) {
      o[j * 4 + i] = a[i] * b[j * 4] + a[4 + i] * b[j * 4 + 1] + a[8 + i] * b[j * 4 + 2] + a[12 + i] * b[j * 4 + 3];
    }
    return o;
  }
  function hexToRgb(hex) {
    var m = /^#?([0-9a-f]{6})$/i.exec(hex || ''); if (!m) return [0.75, 0.78, 0.82];
    var n = parseInt(m[1], 16); return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255];
  }

  var VS_MESH = 'attribute vec3 aP; attribute vec3 aN; uniform mat4 uMVP; uniform float uS; varying vec3 vN; varying vec3 vP;' +
    'void main(){ vec3 p = aP * uS; vN = aN; vP = p; gl_Position = uMVP * vec4(p,1.0); }';
  var FS_MESH = 'precision mediump float; varying vec3 vN; varying vec3 vP; uniform vec3 uC; uniform vec3 uEye;' +
    'void main(){ vec3 n = normalize(vN); vec3 v = normalize(uEye - vP); if (dot(n,v) < 0.0) n = -n;' +
    ' vec3 l1 = normalize(vec3(0.5,-0.6,0.9)); vec3 l2 = normalize(vec3(-0.7,0.5,0.3));' +
    ' float d = max(dot(n,l1),0.0)*0.75 + max(dot(n,l2),0.0)*0.3 + 0.28;' +
    ' float rim = pow(1.0 - max(dot(n,v),0.0), 3.0) * 0.35;' +
    ' float spec = pow(max(dot(reflect(-l1,n), v),0.0), 24.0) * 0.25;' +
    ' gl_FragColor = vec4(uC * d + vec3(0.36,0.88,1.0) * rim + vec3(spec), 1.0); }';
  var VS_LINE = 'attribute vec3 aP; uniform mat4 uMVP; void main(){ gl_Position = uMVP * vec4(aP,1.0); }';
  var FS_LINE = 'precision mediump float; uniform vec4 uC; void main(){ gl_FragColor = uC; }';

  function compile(gl, vs, fs) {
    function sh(t, s) { var o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o)); return o; }
    var p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
  }

  /* ---------------- viewer ---------------- */
  function Viewer(container) {
    var self = this;
    this.el = container;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'viewer-canvas';
    container.appendChild(this.canvas);
    var gl = this.gl = this.canvas.getContext('webgl', { antialias: true, alpha: true, preserveDrawingBuffer: true });
    if (!gl) throw new Error('WebGL is not available in this browser.');
    this.mesh = compile(gl, VS_MESH, FS_MESH);
    this.line = compile(gl, VS_LINE, FS_LINE);
    this.az = -0.9; this.el_ = 0.55; this.zoom = 1; this.scale = 1; this.color = hexToRgb('#B8BCC2');
    this.auto = true; this.count = 0; this.dims = null; this.bed = null;
    this.bedBuf = gl.createBuffer(); this.bedCount = 0; this.boxBuf = gl.createBuffer(); this.boxCount = 0;
    this._bindInput();
    this._ro = new ResizeObserver(function () { self._resize(); });
    this._ro.observe(container);
    this._resize();
    this._tick = function () { if (self._dead) return; if (self.auto && !self._drag) self.az += 0.0045; self.draw(); self._raf = requestAnimationFrame(self._tick); };
    this._raf = requestAnimationFrame(this._tick);
  }
  Viewer.prototype._resize = function () {
    var dpr = Math.min(window.devicePixelRatio || 1, 2), w = this.el.clientWidth || 300, h = this.el.clientHeight || 300;
    this.canvas.width = Math.round(w * dpr); this.canvas.height = Math.round(h * dpr);
    this.canvas.style.width = w + 'px'; this.canvas.style.height = h + 'px';
  };
  Viewer.prototype._bindInput = function () {
    var self = this, c = this.canvas, last = null;
    function down(x, y) { self._drag = true; last = [x, y]; self.auto = false; }
    function move(x, y) {
      if (!self._drag || !last) return;
      self.az -= (x - last[0]) * 0.01; self.el_ = Math.max(-0.2, Math.min(1.45, self.el_ + (y - last[1]) * 0.01)); last = [x, y];
    }
    function up() { self._drag = false; last = null; }
    c.addEventListener('mousedown', function (e) { down(e.clientX, e.clientY); });
    window.addEventListener('mousemove', this._mm = function (e) { move(e.clientX, e.clientY); });
    window.addEventListener('mouseup', this._mu = up);
    c.addEventListener('touchstart', function (e) { if (e.touches.length === 1) down(e.touches[0].clientX, e.touches[0].clientY); }, { passive: true });
    c.addEventListener('touchmove', function (e) { if (e.touches.length === 1) { move(e.touches[0].clientX, e.touches[0].clientY); e.preventDefault(); } }, { passive: false });
    c.addEventListener('touchend', up);
    c.addEventListener('wheel', function (e) { e.preventDefault(); self.zoom = Math.max(0.3, Math.min(4, self.zoom * (e.deltaY > 0 ? 1.1 : 0.9))); }, { passive: false });
    c.addEventListener('dblclick', function () { self.az = -0.9; self.el_ = 0.55; self.zoom = 1; self.auto = true; });
  };
  Viewer.prototype.setModel = function (model) {
    var gl = this.gl;
    this.dims = model.dims;
    this.pBuf = this.pBuf || gl.createBuffer(); this.nBuf = this.nBuf || gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.pBuf); gl.bufferData(gl.ARRAY_BUFFER, model.positions, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.nBuf); gl.bufferData(gl.ARRAY_BUFFER, model.normals, gl.STATIC_DRAW);
    this.count = model.positions.length / 3;
    this._box();
  };
  Viewer.prototype.setColor = function (hex) { this.color = hexToRgb(hex); };
  Viewer.prototype.setScale = function (s) { this.scale = s > 0 ? s : 1; this._box(); };
  Viewer.prototype.setBed = function (bed) {
    this.bed = bed && bed.x ? bed : null;
    var gl = this.gl, L = [];
    if (this.bed) {
      var hx = bed.x / 2, hy = bed.y / 2, step = bed.x > 300 ? 20 : 10;
      for (var x = -hx; x <= hx + 0.01; x += step) L.push(x, -hy, 0, x, hy, 0);
      for (var y = -hy; y <= hy + 0.01; y += step) L.push(-hx, y, 0, hx, y, 0);
      // plate border (drawn twice, slightly offset, so it reads brighter than the grid)
      var c = [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]];
      for (var i = 0; i < 4; i++) { var a = c[i], b = c[(i + 1) % 4]; L.push(a[0], a[1], 0, b[0], b[1], 0, a[0], a[1], 0.4, b[0], b[1], 0.4); }
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bedBuf); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(L), gl.STATIC_DRAW);
    this.bedCount = L.length / 3;
  };
  Viewer.prototype._box = function () {
    if (!this.dims) return;
    var s = this.scale, hx = this.dims.x * s / 2, hy = this.dims.y * s / 2, z = this.dims.z * s, L = [];
    var c = [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]];
    for (var i = 0; i < 4; i++) { var a = c[i], b = c[(i + 1) % 4]; L.push(a[0], a[1], 0, b[0], b[1], 0, a[0], a[1], z, b[0], b[1], z, a[0], a[1], 0, a[0], a[1], z); }
    var gl = this.gl; gl.bindBuffer(gl.ARRAY_BUFFER, this.boxBuf); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(L), gl.STATIC_DRAW);
    this.boxCount = L.length / 3;
  };
  Viewer.prototype.draw = function () {
    var gl = this.gl, W = this.canvas.width, H = this.canvas.height;
    gl.viewport(0, 0, W, H); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST); gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    var d = this.dims || { x: 50, y: 50, z: 50 }, s = this.scale;
    var size = Math.max(d.x * s, d.y * s, d.z * s);
    if (this.bed) size = Math.max(size, Math.max(this.bed.x, this.bed.y) * 0.62);
    var dist = size * 1.9 * this.zoom, tz = d.z * s * 0.45;
    var eye = [Math.cos(this.el_) * Math.cos(this.az) * dist, Math.cos(this.el_) * Math.sin(this.az) * dist, tz + Math.sin(this.el_) * dist];
    var mvp = mul(persp(0.7, W / Math.max(H, 1), Math.max(dist / 100, 0.5), dist * 10), lookAt(eye, [0, 0, tz], [0, 0, 1]));

    gl.useProgram(this.line);
    var lp = gl.getAttribLocation(this.line, 'aP');
    gl.uniformMatrix4fv(gl.getUniformLocation(this.line, 'uMVP'), false, mvp);
    gl.enableVertexAttribArray(lp);
    if (this.bedCount) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.bedBuf); gl.vertexAttribPointer(lp, 3, gl.FLOAT, false, 0, 0);
      gl.uniform4f(gl.getUniformLocation(this.line, 'uC'), 0.36, 0.88, 1.0, 0.22);
      gl.drawArrays(gl.LINES, 0, this.bedCount);
    }
    if (this.boxCount) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.boxBuf); gl.vertexAttribPointer(lp, 3, gl.FLOAT, false, 0, 0);
      gl.uniform4f(gl.getUniformLocation(this.line, 'uC'), 1.0, 0.78, 0.17, 0.55);
      gl.drawArrays(gl.LINES, 0, this.boxCount);
    }
    if (this.count) {
      gl.useProgram(this.mesh);
      var ap = gl.getAttribLocation(this.mesh, 'aP'), an = gl.getAttribLocation(this.mesh, 'aN');
      gl.bindBuffer(gl.ARRAY_BUFFER, this.pBuf); gl.enableVertexAttribArray(ap); gl.vertexAttribPointer(ap, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.nBuf); gl.enableVertexAttribArray(an); gl.vertexAttribPointer(an, 3, gl.FLOAT, false, 0, 0);
      gl.uniformMatrix4fv(gl.getUniformLocation(this.mesh, 'uMVP'), false, mvp);
      gl.uniform1f(gl.getUniformLocation(this.mesh, 'uS'), s);
      gl.uniform3fv(gl.getUniformLocation(this.mesh, 'uC'), this.color);
      gl.uniform3fv(gl.getUniformLocation(this.mesh, 'uEye'), eye);
      gl.drawArrays(gl.TRIANGLES, 0, this.count);
      gl.disableVertexAttribArray(an);
    }
  };
  Viewer.prototype.dispose = function () {
    this._dead = true; cancelAnimationFrame(this._raf);
    this._ro.disconnect();
    window.removeEventListener('mousemove', this._mm); window.removeEventListener('mouseup', this._mu);
    var ext = this.gl.getExtension('WEBGL_lose_context'); if (ext) ext.loseContext();
    if (this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
  };

  window.PrintHubViewer = { parseModel: parseModel, Viewer: Viewer, canPreview: function (name) { return /\.(stl|obj|3mf)$/i.test(name || ''); } };
})();

;
/* ===== qr ===== */
/* Print Hub — small QR Code generator (byte mode, error correction M), no dependencies.
 * Follows the QR Code Model 2 spec (ISO/IEC 18004). PrintHubQR.svg(text) → SVG markup string.
 */
(function (root) {
  'use strict';
  // error-correction codewords per block and number of blocks, level M, versions 1–40
  var ECC_PER_BLOCK = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28];
  var NUM_BLOCKS = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49];
  var ECL_FORMAT_BITS = 0; // M

  function rawModules(ver) {
    var r = (16 * ver + 128) * ver + 64;
    if (ver >= 2) { var na = Math.floor(ver / 7) + 2; r -= (25 * na - 10) * na - 55; if (ver >= 7) r -= 36; }
    return r;
  }
  function dataCodewords(ver) { return Math.floor(rawModules(ver) / 8) - ECC_PER_BLOCK[ver] * NUM_BLOCKS[ver]; }

  function gfMul(x, y) { var z = 0; for (var i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11D); z ^= ((y >>> i) & 1) * x; } return z & 0xFF; }
  function rsDivisor(degree) {
    var r = []; for (var i = 0; i < degree - 1; i++) r.push(0); r.push(1);
    var root = 1;
    for (var k = 0; k < degree; k++) {
      for (var j = 0; j < r.length; j++) { r[j] = gfMul(r[j], root); if (j + 1 < r.length) r[j] ^= r[j + 1]; }
      root = gfMul(root, 0x02);
    }
    return r;
  }
  function rsRemainder(data, div) {
    var r = div.map(function () { return 0; });
    data.forEach(function (b) {
      var f = b ^ r.shift(); r.push(0);
      div.forEach(function (c, i) { r[i] ^= gfMul(c, f); });
    });
    return r;
  }

  function encode(text) {
    var bytes = Array.from(new TextEncoder().encode(String(text)));
    var ver, cap;
    for (ver = 1; ver <= 40; ver++) {
      cap = dataCodewords(ver) * 8;
      var need = 4 + (ver < 10 ? 8 : 16) + bytes.length * 8;
      if (need <= cap) break;
    }
    if (ver > 40) throw new Error('Text too long for a QR code');
    // bit stream
    var bits = [];
    function put(val, len) { for (var i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); }
    put(4, 4); put(bytes.length, ver < 10 ? 8 : 16); bytes.forEach(function (b) { put(b, 8); });
    put(0, Math.min(4, cap - bits.length));
    put(0, (8 - bits.length % 8) % 8);
    for (var pad = 0xEC; bits.length < cap; pad ^= 0xEC ^ 0x11) put(pad, 8);
    var data = [];
    for (var i = 0; i < bits.length; i += 8) { var v = 0; for (var j = 0; j < 8; j++) v = (v << 1) | bits[i + j]; data.push(v); }

    // error correction + interleave
    var nb = NUM_BLOCKS[ver], eccLen = ECC_PER_BLOCK[ver], raw = Math.floor(rawModules(ver) / 8);
    var nShort = nb - raw % nb, shortLen = Math.floor(raw / nb), div = rsDivisor(eccLen), blocks = [], k = 0;
    for (var b = 0; b < nb; b++) {
      var dat = data.slice(k, k + shortLen - eccLen + (b < nShort ? 0 : 1)); k += dat.length;
      var ecc = rsRemainder(dat, div);
      if (b < nShort) dat.push(0);
      blocks.push(dat.concat(ecc));
    }
    var cw = [];
    for (var x = 0; x < blocks[0].length; x++) blocks.forEach(function (blk, bi) { if (x !== shortLen - eccLen || bi >= nShort) cw.push(blk[x]); });

    // matrix
    var size = ver * 4 + 17, mod = [], fn = [];
    for (var y = 0; y < size; y++) { mod.push(new Array(size).fill(false)); fn.push(new Array(size).fill(false)); }
    function setF(cx, cy, dark) { mod[cy][cx] = dark; fn[cy][cx] = true; }
    for (var t = 0; t < size; t++) { setF(6, t, t % 2 === 0); setF(t, 6, t % 2 === 0); }
    [[3, 3], [size - 4, 3], [3, size - 4]].forEach(function (c) {
      for (var dy = -4; dy <= 4; dy++) for (var dx = -4; dx <= 4; dx++) {
        var d = Math.max(Math.abs(dx), Math.abs(dy)), xx = c[0] + dx, yy = c[1] + dy;
        if (xx >= 0 && xx < size && yy >= 0 && yy < size) setF(xx, yy, d !== 2 && d !== 4);
      }
    });
    var align = [];
    if (ver > 1) {
      var na = Math.floor(ver / 7) + 2, step = ver === 32 ? 26 : Math.ceil((ver * 4 + 4) / (na * 2 - 2)) * 2;
      align = [6]; for (var pos = size - 7; align.length < na; pos -= step) align.splice(1, 0, pos);
    }
    align.forEach(function (ay, i) {
      align.forEach(function (ax, j) {
        if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) return;
        for (var dy = -2; dy <= 2; dy++) for (var dx = -2; dx <= 2; dx++) setF(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      });
    });
    function drawFormat(mask) {
      var d = (ECL_FORMAT_BITS << 3) | mask, rem = d;
      for (var i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
      var fb = ((d << 10) | rem) ^ 0x5412;
      function bit(i) { return ((fb >>> i) & 1) !== 0; }
      for (var a = 0; a <= 5; a++) setF(8, a, bit(a));
      setF(8, 7, bit(6)); setF(8, 8, bit(7)); setF(7, 8, bit(8));
      for (var c = 9; c < 15; c++) setF(14 - c, 8, bit(c));
      for (var e = 0; e < 8; e++) setF(size - 1 - e, 8, bit(e));
      for (var g = 8; g < 15; g++) setF(8, size - 15 + g, bit(g));
      setF(8, size - 8, true);
    }
    drawFormat(0);
    if (ver >= 7) {
      var rem = ver; for (var q = 0; q < 12; q++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
      var vb = (ver << 12) | rem;
      for (var n = 0; n < 18; n++) { var bt = ((vb >>> n) & 1) !== 0, aa = size - 11 + n % 3, bb = Math.floor(n / 3); setF(aa, bb, bt); setF(bb, aa, bt); }
    }
    // data placement (zigzag)
    var bi2 = 0;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (var vert = 0; vert < size; vert++) for (var jj = 0; jj < 2; jj++) {
        var px = right - jj, up = ((right + 1) & 2) === 0, py = up ? size - 1 - vert : vert;
        if (!fn[py][px] && bi2 < cw.length * 8) { mod[py][px] = ((cw[bi2 >>> 3] >>> (7 - (bi2 & 7))) & 1) !== 0; bi2++; }
      }
    }
    function maskBit(m, cx, cy) {
      switch (m) {
        case 0: return (cx + cy) % 2 === 0; case 1: return cy % 2 === 0; case 2: return cx % 3 === 0; case 3: return (cx + cy) % 3 === 0;
        case 4: return (Math.floor(cx / 3) + Math.floor(cy / 2)) % 2 === 0; case 5: return cx * cy % 2 + cx * cy % 3 === 0;
        case 6: return (cx * cy % 2 + cx * cy % 3) % 2 === 0; default: return ((cx + cy) % 2 + cx * cy % 3) % 2 === 0;
      }
    }
    function applyMask(m) { for (var yy = 0; yy < size; yy++) for (var xx = 0; xx < size; xx++) if (!fn[yy][xx] && maskBit(m, xx, yy)) mod[yy][xx] = !mod[yy][xx]; }
    function penalty() {
      var p = 0, dark = 0, yy, xx;
      for (yy = 0; yy < size; yy++) { // runs in rows and columns
        for (var dir = 0; dir < 2; dir++) {
          var run = 1;
          for (xx = 1; xx < size; xx++) {
            var a = dir ? mod[xx][yy] : mod[yy][xx], b = dir ? mod[xx - 1][yy] : mod[yy][xx - 1];
            if (a === b) { run++; if (run === 5) p += 3; else if (run > 5) p++; } else run = 1;
          }
        }
      }
      for (yy = 0; yy < size - 1; yy++) for (xx = 0; xx < size - 1; xx++) {
        var c = mod[yy][xx]; if (c === mod[yy][xx + 1] && c === mod[yy + 1][xx] && c === mod[yy + 1][xx + 1]) p += 3;
      }
      for (yy = 0; yy < size; yy++) for (xx = 0; xx < size; xx++) if (mod[yy][xx]) dark++;
      p += Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
      return p;
    }
    var best = 0, bestP = Infinity;
    for (var m = 0; m < 8; m++) { applyMask(m); drawFormat(m); var pp = penalty(); if (pp < bestP) { bestP = pp; best = m; } applyMask(m); }
    applyMask(best); drawFormat(best);
    return { size: size, modules: mod, version: ver };
  }

  function svg(text, opts) {
    opts = opts || {};
    var q = encode(text), border = opts.border == null ? 4 : opts.border, n = q.size + border * 2, path = '';
    for (var y = 0; y < q.size; y++) for (var x = 0; x < q.size; x++) if (q.modules[y][x]) path += 'M' + (x + border) + ',' + (y + border) + 'h1v1h-1z';
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + n + ' ' + n + '" shape-rendering="crispEdges" role="img" aria-label="QR code">' +
      '<rect width="100%" height="100%" fill="' + (opts.light || '#ffffff') + '"/><path d="' + path + '" fill="' + (opts.dark || '#000000') + '"/></svg>';
  }

  var api = { encode: encode, svg: svg };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PrintHubQR = api;
})(typeof self !== 'undefined' ? self : this);

;
/* ===== app ===== */
/* Print Hub — application (public views, shared UI helpers, router).
 * Admin views live in admin.js and register themselves on window.PH.
 */
(function () {
  'use strict';
  var Core = window.PrintHubCore, V = window.PrintHubViewer, SS = window.PrintHubSafeStore;
  var PH = window.PH = window.PH || {};
  var appEl = document.getElementById('app');

  var state = { store: null, catalog: null, view: null, pageScope: [] };
  PH.state = state;

  /* =================== DOM helpers =================== */
  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v == null || v === false) return;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.keys(v).forEach(function (sk) { if (sk.slice(0, 2) === '--') el.style.setProperty(sk, v[sk]); else el.style[sk] = v[sk]; });
      else if (k.slice(0, 2) === 'on' && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'html') el.innerHTML = v; // only ever used with static markup
      else if (k in el && k !== 'list' && k !== 'form' && typeof v !== 'string') el[k] = v;
      else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) append(el, arguments[i]);
    return el;
  }
  function append(el, c) {
    if (c == null || c === false) return;
    if (Array.isArray(c)) { c.forEach(function (x) { append(el, x); }); return; }
    el.appendChild(c.nodeType ? c : document.createTextNode(String(c)));
  }
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

  var ICONS = {
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    upload: '<path d="M12 16V4M6 10l6-6 6 6"/><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/>',
    file: '<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5"/>',
    cube: '<path d="m12 2 9 5v10l-9 5-9-5V7z"/><path d="m3 7 9 5 9-5M12 12v10"/>',
    check: '<path d="m5 12 5 5L20 7"/>',
    x: '<path d="M6 6l12 12M18 6 6 18"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
    edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m14 6 4 4"/>',
    download: '<path d="M12 4v12M6 10l6 6 6-6"/><path d="M4 20h16"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="1"/><path d="M5 15V5a1 1 0 0 1 1-1h10"/>',
    arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    logout: '<path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 17l5-5-5-5M15 12H3"/>',
    radar: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><path d="M12 12 18 6"/>',
    star: '<path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/>'
  };
  function icon(name) {
    var s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor');
    s.setAttribute('stroke-width', '2'); s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round');
    s.setAttribute('aria-hidden', 'true'); s.innerHTML = ICONS[name] || '';
    return s;
  }

  /* =================== formatting =================== */
  function fmtDate(ts) { return ts ? new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : ''; }
  function fmtDay(s) { if (!s) return ''; var d = new Date(s + 'T00:00:00'); return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }); }
  function fmtAgo(ts) {
    var s = Math.max(1, Math.round((Date.now() - ts) / 1000));
    if (s < 60) return 'just now'; if (s < 3600) return Math.round(s / 60) + 'm ago';
    if (s < 86400) return Math.round(s / 3600) + 'h ago'; if (s < 86400 * 30) return Math.round(s / 86400) + 'd ago';
    return new Date(ts).toLocaleDateString();
  }
  function fmtBytes(n) { if (!n) return ''; if (n < 1024) return n + ' B'; if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'; return (n / 1048576).toFixed(1) + ' MB'; }
  function todayStr() { var d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); }

  function statusPill(st) { var s = Core.STATUS[st] || { label: st, tone: 'gray' }; return h('span', { class: 'pill tone-' + s.tone }, s.label); }
  function printerPill(st) { var s = Core.PRINTER_STATUS[st] || { label: st, tone: 'gray' }; return h('span', { class: 'pill tone-' + s.tone }, s.label); }
  var TONE_VAR = { green: 'var(--green)', cyan: 'var(--hud)', amber: 'var(--amber)', red: 'var(--red)', orange: 'var(--orange)', blue: 'var(--blue)', gray: 'var(--gray)' };

  /* =================== toast / modal =================== */
  function toast(msg, isErr) {
    var t = h('div', { class: 'toast' + (isErr ? ' err' : ''), role: isErr ? 'alert' : 'status' }, msg);
    document.getElementById('toasts').appendChild(t);
    setTimeout(function () { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; }, 3800);
    setTimeout(function () { t.remove(); }, 4200);
  }

  var modalStack = [];
  function modal(opts) {
    var scope = [];
    var closeBtn = h('button', { class: 'icon-btn', 'aria-label': 'Close' }, icon('x'));
    var body = h('div', { class: 'modal-body' });
    var foot = opts.foot ? h('div', { class: 'modal-foot' }) : null;
    var titleEl = h('h3', null, opts.title || '');
    var head = h('div', { class: 'modal-head' }, h('div', null, opts.eyebrow ? h('div', { class: 'eyebrow' }, opts.eyebrow) : null, titleEl), closeBtn);
    var box = h('div', { class: 'modal ' + (opts.size ? 'modal--' + opts.size : ''), role: 'dialog', 'aria-modal': 'true' }, head, body, foot);
    var root = h('div', { class: 'modal-root' }, box);
    var m = {
      root: root, body: body, foot: foot, scope: scope, titleEl: titleEl,
      close: function () {
        scope.forEach(function (v) { try { v.dispose(); } catch (e) { /* noop */ } });
        root.remove(); document.removeEventListener('keydown', onKey);
        modalStack.splice(modalStack.indexOf(m), 1);
        if (!modalStack.length) document.body.classList.remove('no-scroll');
        if (opts.onClose) opts.onClose();
      }
    };
    function onKey(e) { if (e.key === 'Escape' && modalStack[modalStack.length - 1] === m) m.close(); }
    closeBtn.onclick = m.close;
    root.addEventListener('mousedown', function (e) { if (e.target === root) m.close(); });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(root); document.body.classList.add('no-scroll');
    modalStack.push(m);
    setTimeout(function () { closeBtn.focus(); }, 30);
    return m;
  }
  function confirmBox(text, okLabel, danger) {
    return new Promise(function (resolve) {
      var done = false;
      var m = modal({ title: 'Confirm', eyebrow: 'Verify', size: 'sm', foot: true, onClose: function () { if (!done) resolve(false); } });
      m.body.appendChild(h('p', { style: { margin: 0 } }, text));
      m.foot.appendChild(h('button', { class: 'btn', onclick: function () { m.close(); } }, 'Cancel'));
      m.foot.appendChild(h('button', { class: 'btn ' + (danger ? 'btn--danger' : 'btn--primary'), onclick: function () { done = true; m.close(); resolve(true); } }, okLabel || 'OK'));
    });
  }

  /* =================== files & images =================== */
  var urlCache = {};
  async function fileUrl(ref) {
    if (!ref) return '';
    if (state.store.mode === 'server' && ref.public) return state.store.publicFileUrl(ref);
    if (urlCache[ref.id]) return urlCache[ref.id];
    var b = await state.store.fileBlob(ref);
    if (!b) return '';
    urlCache[ref.id] = URL.createObjectURL(b);
    return urlCache[ref.id];
  }
  function imgRef(ref, alt) {
    var img = h('img', { alt: alt || '', loading: 'lazy' });
    fileUrl(ref).then(function (u) { if (u) img.src = u; });
    return img;
  }
  async function downloadRef(ref) {
    var blob = await state.store.fileBlob(ref);
    if (!blob) { toast('File not available.', true); return; }
    var a = h('a', { href: URL.createObjectURL(blob), download: ref.name || 'model' });
    document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  function downloadJson(obj, name) {
    var a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' })), download: name });
    document.body.appendChild(a); a.click(); setTimeout(function () { a.remove(); }, 1000);
  }

  /* Blueprint-style isometric placeholder drawn from an item's dimensions. */
  function blueprint(dims, ref) {
    var d = Core.hasDims(dims) ? dims : { x: 60, y: 60, z: 60 };
    var W = 400, H = 300, c30 = 0.866;
    function P(x, y, z) { return [(x - y) * c30, (x + y) * 0.5 - z]; }
    var pts = [[0, 0, 0], [d.x, 0, 0], [d.x, d.y, 0], [0, d.y, 0], [0, 0, d.z], [d.x, 0, d.z], [d.x, d.y, d.z], [0, d.y, d.z]].map(function (p) { return P(p[0], p[1], p[2]); });
    var minX = Math.min.apply(null, pts.map(function (p) { return p[0]; })), maxX = Math.max.apply(null, pts.map(function (p) { return p[0]; }));
    var minY = Math.min.apply(null, pts.map(function (p) { return p[1]; })), maxY = Math.max.apply(null, pts.map(function (p) { return p[1]; }));
    var s = Math.min(230 / (maxX - minX), 160 / (maxY - minY));
    var ox = W / 2 - (minX + maxX) / 2 * s, oy = H / 2 + 8 - (minY + maxY) / 2 * s;
    var q = pts.map(function (p) { return [+(p[0] * s + ox).toFixed(1), +(p[1] * s + oy).toFixed(1)]; });
    function poly(ids) { return ids.map(function (i) { return q[i].join(','); }).join(' '); }
    function ln(a, b, extra) { return '<line x1="' + q[a][0] + '" y1="' + q[a][1] + '" x2="' + q[b][0] + '" y2="' + q[b][1] + '" ' + (extra || '') + '/>'; }
    function mid(a, b, dx, dy) { return [((q[a][0] + q[b][0]) / 2 + dx).toFixed(1), ((q[a][1] + q[b][1]) / 2 + dy).toFixed(1)]; }
    var mx = mid(1, 2, 16, 16), my = mid(2, 3, -18, 16), mz = mid(2, 6, 14, 0);
    var id = 'g' + Math.random().toString(36).slice(2, 7);
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
      '<defs><pattern id="' + id + '" width="20" height="20" patternUnits="userSpaceOnUse"><path d="M20 0H0V20" fill="none" stroke="rgba(92,225,255,0.10)" stroke-width="1"/></pattern>' +
      '<linearGradient id="' + id + 'b" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0b2257"/><stop offset="1" stop-color="#061230"/></linearGradient></defs>' +
      '<rect width="100%" height="100%" fill="url(#' + id + 'b)"/><rect width="100%" height="100%" fill="url(#' + id + ')"/>' +
      '<g stroke="#5ce1ff" stroke-width="1.4" stroke-linejoin="round">' +
      ln(0, 1, 'stroke-dasharray="4 4" opacity=".45"') + ln(0, 3, 'stroke-dasharray="4 4" opacity=".45"') + ln(0, 4, 'stroke-dasharray="4 4" opacity=".45"') +
      '<polygon points="' + poly([4, 5, 6, 7]) + '" fill="rgba(92,225,255,0.20)"/>' +
      '<polygon points="' + poly([1, 2, 6, 5]) + '" fill="rgba(92,225,255,0.10)"/>' +
      '<polygon points="' + poly([2, 3, 7, 6]) + '" fill="rgba(92,225,255,0.06)"/></g>' +
      '<g font-family="Share Tech Mono, monospace" font-size="13" fill="#ffc72c" text-anchor="middle">' +
      '<text x="' + mx[0] + '" y="' + mx[1] + '">' + d.y + '</text><text x="' + my[0] + '" y="' + my[1] + '">' + d.x + '</text>' +
      '<text x="' + mz[0] + '" y="' + mz[1] + '" text-anchor="start">' + d.z + '</text></g>' +
      '<g font-family="Share Tech Mono, monospace" font-size="10.5" fill="rgba(201,209,220,0.65)" letter-spacing="1.5">' +
      '<text x="16" y="286">' + (ref || 'PH // DWG') + '</text><text x="384" y="286" text-anchor="end">UNITS: MM</text></g>' +
      '<g stroke="rgba(201,209,220,0.4)" fill="none"><path d="M10 10h18M10 10v18M390 10h-18M390 10v18M10 290h18M10 290v-18M390 290h-18M390 290v-18"/></g></svg>';
  }
  function blueprintEl(dims, ref) { var d = h('div', { style: { width: '100%', height: '100%' } }); d.innerHTML = blueprint(dims, ref); return d; }

  /* =================== viewer helper =================== */
  async function mountModel(container, blobOrFile, name, scope) {
    clear(container);
    container.classList.add('viewer');
    var msg = h('div', { class: 'viewer-msg' }, 'Loading model…');
    container.appendChild(msg);
    try {
      var buf = await blobOrFile.arrayBuffer();
      var model = await V.parseModel(buf, name);
      var v = new V.Viewer(container);
      v.setModel(model);
      if (scope) scope.push(v);
      msg.remove();
      var hud = h('div', { class: 'viewer-hud' });
      container.appendChild(hud);
      container.appendChild(h('div', { class: 'viewer-hint' }, 'DRAG TO ORBIT · SCROLL TO ZOOM · DBL-CLICK RESET'));
      v.hud = hud;
      v.model = model;
      return v;
    } catch (e) {
      msg.textContent = '';
      msg.appendChild(icon('cube')); msg.firstChild.style.width = '36px';
      msg.appendChild(h('div', null, e.message || 'Preview unavailable.'));
      return null;
    }
  }

  /* =================== local conveniences =================== */
  function getProfile() { try { return JSON.parse(SS.get('printhub.profile') || '{}'); } catch (e) { return {}; } }
  function setProfile(p) { SS.set('printhub.profile', JSON.stringify(p)); }
  function getMine() { try { return JSON.parse(SS.get('printhub.myRequests') || '[]'); } catch (e) { return []; } }
  function addMine(r) {
    var list = getMine().filter(function (x) { return x.id !== r.id; });
    list.unshift({ id: r.id, email: r.requester.email, title: r.item ? r.item.name : r.title, at: r.createdAt });
    SS.set('printhub.myRequests', JSON.stringify(list.slice(0, 12)));
  }

  /* =================== requester fields =================== */
  function requesterFields() {
    var p = getProfile();
    var f = {
      name: h('input', { type: 'text', autocomplete: 'name', value: p.name || '', maxlength: 100 }),
      email: h('input', { type: 'email', autocomplete: 'email', value: p.email || '', maxlength: 160 }),
      unit: h('input', { type: 'text', value: p.unit || '', maxlength: 120, placeholder: 'e.g. 123 MXS / Office symbol' }),
      phone: h('input', { type: 'tel', autocomplete: 'tel', value: p.phone || '', maxlength: 40 })
    };
    f.el = h('div', { class: 'grid-2' },
      h('label', { class: 'f' }, h('span', { class: 'req' }, 'Name'), f.name),
      h('label', { class: 'f' }, h('span', { class: 'req' }, 'Email'), f.email),
      h('label', { class: 'f' }, h('span', null, 'Unit / Organization'), f.unit),
      h('label', { class: 'f' }, h('span', null, 'Phone'), f.phone));
    f.value = function () { return { name: f.name.value.trim(), email: f.email.value.trim(), unit: f.unit.value.trim(), phone: f.phone.value.trim() }; };
    return f;
  }
  function qtyStepper(max, onChange) {
    var input = h('input', { type: 'number', min: 1, max: max, value: 1, 'aria-label': 'Quantity' });
    function set(n) { input.value = Math.max(1, Math.min(max, n || 1)); if (onChange) onChange(+input.value); }
    var el = h('div', { class: 'qty' },
      h('button', { type: 'button', 'aria-label': 'Decrease', onclick: function () { set(+input.value - 1); } }, '−'),
      input,
      h('button', { type: 'button', 'aria-label': 'Increase', onclick: function () { set(+input.value + 1); } }, '+'));
    input.addEventListener('change', function () { set(parseInt(input.value, 10)); });
    return { el: el, value: function () { return parseInt(input.value, 10) || 1; } };
  }

  /* =================== filament stock display =================== */
  function lowLevel() { return (state.catalog && state.catalog.settings && state.catalog.settings.lowStockGrams) || 250; }
  function stockTone(g) { return g == null ? 'untracked' : g <= 0 ? 'out' : g < lowLevel() ? 'low' : 'ok'; }
  /* Four 1 kg "spool" segments; the last one fills partially. */
  function spoolGauge(g) {
    var el = h('span', { class: 'spools ' + stockTone(g), role: 'img', 'aria-label': g == null ? 'Stock not tracked' : Core.fmtGrams(g) + ' available' });
    for (var i = 0; i < 4; i++) {
      var seg = h('i'); seg.style.setProperty('--f', g == null ? 0 : Math.max(0, Math.min(1, g / 1000 - i)).toFixed(2)); el.appendChild(seg);
    }
    if (g > 4000) el.appendChild(h('b', null, '+'));
    return el;
  }
  PH.spoolGauge = spoolGauge; PH.stockTone = stockTone; PH.lowLevel = lowLevel;

  /* =================== configurator (size → filament → color) =================== */
  function configurator(opts) {
    var sel = Object.assign({ sizeId: null, materialId: null, colorKey: null }, opts.initial || {});
    var el = h('div', { class: 'stack-lg' });
    var api = { el: el, sel: sel, ev: null };
    var startNum = opts.startNum || 1;

    function step(num, title, selText, content, foot) {
      return h('div', { class: 'step' },
        h('div', { class: 'step-title' }, h('span', { class: 'step-num' }, String(num).padStart(2, '0') + ' //'), h('h4', null, title), h('span', { class: 'sel' }, selText || '')),
        content, foot || null);
    }
    function pick(dim, val) { sel[dim] = sel[dim] === val ? null : val; render(); }

    function render() {
      var ctx = opts.getCtx();
      var pinned = opts.showSizes === false && ctx.sizes.length ? ctx.sizes[0].id : null;
      if (pinned) sel.sizeId = pinned; // custom uploads: the single "size" is the chosen scale
      var ev = Core.evaluate(ctx, sel), guard = 0;
      // drop any selection that became invalid (e.g. scale changed on a custom upload)
      while (guard++ < 4) {
        var changed = false;
        if (!pinned && sel.sizeId && !(ev.sizes.filter(function (s) { return s.opt.id === sel.sizeId; })[0] || {}).ok) { sel.sizeId = null; changed = true; }
        if (sel.materialId && !(ev.materials.filter(function (m) { return m.opt.id === sel.materialId; })[0] || {}).ok) { sel.materialId = null; changed = true; }
        if (sel.colorKey && !(ev.colors.filter(function (c) { return c.key === sel.colorKey; })[0] || {}).ok) { sel.colorKey = null; changed = true; }
        if (!changed) break;
        ev = Core.evaluate(ctx, sel);
      }
      api.ev = ev;
      clear(el);
      var n = startNum;

      if (opts.showSizes !== false) {
        var sizeBtns = ev.sizes.map(function (s) {
          return h('button', {
            type: 'button', class: 'opt' + (sel.sizeId === s.opt.id ? ' on' : ''), disabled: !s.ok, 'data-tip': s.ok ? null : s.reason,
            'aria-pressed': String(sel.sizeId === s.opt.id), onclick: function () { pick('sizeId', s.opt.id); }
          }, h('span', { class: 'o-main' }, s.opt.label), h('span', { class: 'o-sub' }, s.dims ? s.dims.x + '×' + s.dims.y + '×' + s.dims.z + ' mm' : Math.round(s.opt.scale * 100) + '%'));
        });
        el.appendChild(step(n++, 'Size', ev.size ? ev.size.label : '', h('div', { class: 'opts' }, sizeBtns)));
      }

      var matBtns = ev.materials.map(function (m) {
        var cnt = (m.opt.colors || []).filter(function (c) { var g = Core.availableGrams(m.opt, c, ctx.reserved); return g === null ? c.inStock : g > 0; }).length;
        return h('button', {
          type: 'button', class: 'opt' + (sel.materialId === m.opt.id ? ' on' : ''), disabled: !m.ok, 'data-tip': m.ok ? null : m.reason,
          'aria-pressed': String(sel.materialId === m.opt.id), onclick: function () { pick('materialId', m.opt.id); }
        }, h('span', { class: 'o-main' }, m.opt.name), h('span', { class: 'o-sub' }, cnt + (cnt === 1 ? ' color' : ' colors') + (m.avail != null ? ' · ' + Core.fmtGrams(m.avail) : '')));
      });
      var matInfo = ev.material ? h('p', { class: 'hint', style: { margin: '10px 0 0' } }, h('b', { style: { color: 'var(--text)' } }, ev.material.fullName || ev.material.name), ' — ', ev.material.description || '') : null;
      el.appendChild(step(n++, 'Filament', ev.material ? ev.material.name : '', h('div', { class: 'opts' }, matBtns), matInfo));

      var colors = ev.colors;
      if (ev.material) colors = colors.filter(function (c) { return !!Core.findColor(ev.material, c.key); });
      var sw = colors.map(function (c) {
        return h('button', {
          type: 'button', class: 'swatch' + (sel.colorKey === c.key ? ' on' : ''), disabled: !c.ok, 'data-tip': c.ok ? null : c.reason,
          'aria-pressed': String(sel.colorKey === c.key), 'aria-label': c.name + (c.ok ? '' : ' — ' + c.reason), onclick: function () { pick('colorKey', c.key); }
        }, h('span', { class: 'dot', style: { background: c.hex } }), h('span', { class: 'nm' }, c.name),
          c.avail != null ? h('span', { class: 'amt ' + stockTone(c.avail) }, c.avail > 0 ? Core.fmtGrams(c.avail) : 'out') : null);
      });
      var colorHint = ev.material ? h('p', { class: 'hint', style: { margin: '10px 0 0' } }, 'Amounts are what\'s left of each ' + ev.material.name + ' spool after prints already in the queue. Tap ' + ev.material.name + ' again to see every color.') : null;
      var colorSel = ev.colorName ? ev.colorName + (ev.stock != null ? ' · ' + Core.fmtGrams(ev.stock) + ' available' : '') : '';
      el.appendChild(step(n++, 'Color', colorSel, colors.length ? h('div', { class: 'swatches' }, sw) : h('p', { class: 'hint' }, 'No colors available.'), colorHint));

      if (opts.onChange) opts.onChange(sel, ev);
    }
    api.render = render;
    render();
    return api;
  }

  /* opts.est = advisory filament estimate (custom uploads) */
  function sysCheck(ev, extra, opts) {
    var ok = ev.valid;
    var need = ev.need || (opts && opts.est) || null, soft = !ev.need && !!(opts && opts.est);
    var stockLine = null;
    if (ev.material && ev.colorName) {
      var txt, cls;
      if (!ev.tracked) { txt = (need ? 'needs ~' + Core.fmtGrams(need) + ' · ' : '') + 'in stock'; cls = 'sc-ok'; }
      else if (need && ev.stock < need) { txt = 'needs ~' + Core.fmtGrams(need) + ' · only ' + Core.fmtGrams(ev.stock) + ' available' + (soft ? ' (admin will confirm)' : ''); cls = soft ? 'sc-wait' : 'sc-bad'; }
      else { txt = (need ? 'needs ~' + Core.fmtGrams(need) + ' of ' : '') + Core.fmtGrams(ev.stock) + ' available' + (ev.reservedSel ? ' (' + Core.fmtGrams(ev.reservedSel) + ' reserved for queued prints)' : ''); cls = ev.stock < lowLevel() ? 'sc-wait' : 'sc-ok'; }
      stockLine = h('div', { class: 'sc-line' }, h('span', { class: 'k' }, 'STOCK'), h('span', { class: cls }, '■'), h('span', { class: 'v' }, txt));
    } else if (need) stockLine = line('STOCK', 'this print needs ~' + Core.fmtGrams(need) + (soft ? ' (estimate)' : ''), false);
    function line(k, v, good) { return h('div', { class: 'sc-line' }, h('span', { class: 'k' }, k), h('span', { class: good ? 'sc-ok' : 'sc-wait' }, good ? '■' : '□'), h('span', { class: 'v' }, v)); }
    var printers = ev.capable.length
      ? h('div', null, ev.capable.map(function (p) {
        var st = Core.PRINTER_STATUS[p.status] || {};
        return h('span', { class: 'printer-chip', title: p.name + ' — ' + (st.label || '') }, h('i', { style: { '--c': TONE_VAR[st.tone] || 'var(--green)' } }), p.callsign || p.name);
      }))
      : h('span', { class: 'sc-bad' }, 'NO CAPABLE PRINTER');
    return h('div', { class: 'syscheck', 'aria-live': 'polite' },
      h('div', { class: 'sc-title' }, h('span', null, 'SYSTEMS CHECK'), h('span', { class: ok ? 'sc-ok' : 'sc-wait' }, ok ? 'ALL SYSTEMS GO' : 'AWAITING INPUT')),
      extra || null,
      (function () {
        var st = ev.size ? ev.sizes.filter(function (s) { return s.opt.id === ev.size.id; })[0] : null;
        if (st && !st.ok) return h('div', { class: 'sc-line' }, h('span', { class: 'k' }, 'SIZE'), h('span', { class: 'sc-bad' }, '■'), h('span', { class: 'v sc-bad' }, ev.size.label + ' — ' + st.reason));
        return line('SIZE', ev.size ? ev.size.label + (st && st.dims ? ' · ' + st.dims.x + '×' + st.dims.y + '×' + st.dims.z + ' mm' : '') : 'select a size', !!ev.size);
      })(),
      line('FILAMENT', ev.material ? ev.material.name : 'select a filament', !!ev.material),
      line('COLOR', ev.colorName || 'select a color', !!ev.colorName),
      stockLine,
      h('div', { class: 'sc-line' }, h('span', { class: 'k' }, 'PRINTERS'), printers));
  }

  /* =================== banners & chrome =================== */
  function applySettings() {
    var s = state.catalog.settings || {};
    document.querySelectorAll('[data-bind]').forEach(function (el) { el.textContent = s[el.getAttribute('data-bind')] || ''; });
    document.title = (s.siteName || 'Print Hub').replace(/\b\w+/g, function (w) { return w.charAt(0) + w.slice(1).toLowerCase(); });
    var b = clear(document.getElementById('banners'));
    if (state.store.mode === 'demo') {
      b.appendChild(h('div', { class: 'banner banner--demo' }, h('span', null,
        (window.PRINTHUB_ARTIFACT ? 'PREVIEW (DEMO MODE) — data is saved in this browser only.' : 'DEMO MODE — data is saved in this browser only. Run the included server to go live.') + (state.store.usingDefaultPassword() ? ' Admin password: admin' : ''))));
    }
    if (s.announcement) b.appendChild(h('div', { class: 'banner banner--note' }, s.announcement));
    document.getElementById('modeLabel').textContent = state.store.mode === 'demo' ? 'MODE: DEMO (BROWSER)' : 'MODE: LIVE SERVER';
  }
  PH.refreshCatalog = async function () {
    state.catalog = await state.store.catalog();
    applySettings();
    return state.catalog;
  };

  /* =================== LIBRARY =================== */
  var libFilter = { q: '', cat: 'All', mat: '', sort: 'featured' };

  function renderLibrary() {
    var c = state.catalog, s = c.settings || {};
    var ready = c.printers.filter(function (p) { return p.status === 'ready' || p.status === 'printing'; }).length;
    var colors = {};
    var onHand = 0;
    c.materials.forEach(function (m) { (m.colors || []).forEach(function (cl) {
      var g = Core.availableGrams(m, cl, c.reserved); if (g === null ? cl.inStock : g > 0) colors[m.id + cl.name] = 1; if (g) onHand += g;
    }); });
    var delivered = c.library.reduce(function (a, i) { return a + (i.timesPrinted || 0); }, 0);

    var hero = h('section', { class: 'hero' }, h('div', { class: 'wrap hero-grid' },
      h('div', null,
        h('div', { class: 'eyebrow' }, 'AM Flight // On Station'),
        h('h1', null, s.siteName || 'PRINT HUB'),
        s.unitName ? h('div', { class: 'unit' }, s.unitName) : null,
        h('p', { class: 'lead' }, 'Browse proven prints from the hangar, choose a size, filament and color that our printers can actually run, and we\'ll get it on the build plate. Got your own design? Send it in for review.'),
        h('div', { class: 'hero-cta' },
          h('a', { class: 'btn btn--primary', href: '#library', onclick: function (e) { e.preventDefault(); document.getElementById('hangar').scrollIntoView(); } }, 'Browse the Library', icon('arrow')),
          h('a', { class: 'btn btn--hud', href: '#custom' }, icon('upload'), 'Submit Your Design')),
        h('div', { class: 'readouts' },
          h('div', { class: 'readout' }, h('div', { class: 'v' }, String(c.library.length).padStart(2, '0')), h('div', { class: 'k' }, 'Designs')),
          h('div', { class: 'readout' }, h('div', { class: 'v' }, ready + '/' + c.printers.length), h('div', { class: 'k' }, 'Printers Up')),
          h('div', { class: 'readout' }, h('div', { class: 'v' }, onHand ? Core.fmtGrams(onHand) : String(Object.keys(colors).length).padStart(2, '0')), h('div', { class: 'k' }, onHand ? 'Filament Ready' : 'Spools Ready')),
          h('div', { class: 'readout' }, h('div', { class: 'v' }, String(delivered)), h('div', { class: 'k' }, 'Delivered')))),
      h('div', null, (function () {
        var r = h('div', { class: 'radar' },
          h('img', { class: 'badge', src: 'badge.png', alt: 'Maintenance badge' }),
          h('span', { class: 'tick t-n' }, '000'), h('span', { class: 'tick t-e' }, '090'), h('span', { class: 'tick t-s' }, '180'), h('span', { class: 'tick t-w' }, '270'),
          h('span', { class: 'blip', style: { left: '22%', top: '30%' } }), h('span', { class: 'blip', style: { left: '74%', top: '64%', animationDelay: '1s' } }));
        return r;
      })())));

    var cats = ['All'].concat(Array.from(new Set(c.library.map(function (i) { return i.category || 'Other'; }))).sort());
    var grid = h('div', { class: 'lib-grid' });
    var search = h('input', { type: 'search', placeholder: 'Search the library…', value: libFilter.q, 'aria-label': 'Search library' });
    var chipBox = h('div', { class: 'chips' });
    var matSel = h('select', { 'aria-label': 'Filter by filament', style: { width: 'auto' } },
      h('option', { value: '' }, 'Any filament'), c.materials.map(function (m) { return h('option', { value: m.id, selected: libFilter.mat === m.id }, m.name); }));
    var sortSel = h('select', { 'aria-label': 'Sort', style: { width: 'auto' } },
      [['featured', 'Featured'], ['popular', 'Most printed'], ['newest', 'Newest'], ['name', 'Name A–Z']].map(function (o) { return h('option', { value: o[0], selected: libFilter.sort === o[0] }, o[1]); }));

    function drawChips() {
      clear(chipBox);
      cats.forEach(function (ct) { chipBox.appendChild(h('button', { class: 'chip' + (libFilter.cat === ct ? ' on' : ''), onclick: function () { libFilter.cat = ct; drawChips(); drawGrid(); } }, ct)); });
    }
    function drawGrid() {
      clear(grid);
      var q = libFilter.q.toLowerCase();
      var items = c.library.filter(function (i) {
        if (libFilter.cat !== 'All' && (i.category || 'Other') !== libFilter.cat) return false;
        if (libFilter.mat && i.materials && i.materials.length && i.materials.indexOf(libFilter.mat) === -1) return false;
        if (q && (i.name + ' ' + (i.description || '') + ' ' + (i.category || '')).toLowerCase().indexOf(q) === -1) return false;
        return true;
      });
      items.sort(function (a, b) {
        if (libFilter.sort === 'name') return a.name.localeCompare(b.name);
        if (libFilter.sort === 'newest') return (b.createdAt || 0) - (a.createdAt || 0);
        if (libFilter.sort === 'popular') return (b.timesPrinted || 0) - (a.timesPrinted || 0);
        return (b.featured ? 1 : 0) - (a.featured ? 1 : 0) || (b.timesPrinted || 0) - (a.timesPrinted || 0);
      });
      if (!items.length) {
        grid.appendChild(h('div', { class: 'empty', style: { gridColumn: '1 / -1' } }, h('h3', null, 'No prints match'), h('div', null, 'Try a different search or filter — or submit your own design.')));
        return;
      }
      items.forEach(function (item, idx) { grid.appendChild(libCard(item, idx)); });
    }
    search.addEventListener('input', function () { libFilter.q = search.value; drawGrid(); });
    matSel.addEventListener('change', function () { libFilter.mat = matSel.value; drawGrid(); });
    sortSel.addEventListener('change', function () { libFilter.sort = sortSel.value; drawGrid(); });
    drawChips(); drawGrid();

    var section = h('section', { class: 'section', id: 'hangar' }, h('div', { class: 'wrap' },
      h('div', { class: 'section-head' }, h('div', null, h('div', { class: 'eyebrow' }, 'Hangar // 01'), h('h2', null, 'Print Library')),
        h('p', { class: 'muted', style: { margin: 0, maxWidth: '46ch' } }, 'Every option you see is checked against the fleet and filament on hand, so anything you can select can be printed.')),
      h('div', { class: 'toolbar' }, h('div', { class: 'search' }, icon('search'), search), matSel, sortSel),
      h('div', { style: { marginBottom: '20px' } }, chipBox),
      grid));
    clear(appEl); appEl.appendChild(hero); appEl.appendChild(section);
  }

  function libCard(item, idx) {
    var media = h('div', { class: 'card-media' });
    if (item.photos && item.photos.length) media.appendChild(imgRef(item.photos[0], item.name));
    else media.appendChild(blueprintEl(item.dims, 'PH-' + String(idx + 1).padStart(3, '0')));
    if (item.featured) media.appendChild(h('span', { class: 'ribbon' }, '★ FEATURED'));
    var mats = (item.materials && item.materials.length ? item.materials : state.catalog.materials.map(function (m) { return m.id; }))
      .map(function (id) { return state.catalog.materials.filter(function (m) { return m.id === id; })[0]; }).filter(Boolean);
    return h('article', { class: 'card', tabindex: 0, role: 'button', 'aria-label': 'Request ' + item.name,
      onclick: function () { location.hash = '#item-' + item.id; },
      onkeydown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); location.hash = '#item-' + item.id; } } },
      media,
      h('div', { class: 'card-body' },
        h('div', { class: 'card-cat' }, item.category || 'Other'),
        h('h3', null, item.name),
        h('div', { class: 'tags' }, mats.map(function (m) { return h('span', { class: 'tag' }, m.name); })),
        h('div', { class: 'card-meta' }, h('span', null, Core.fmtDims(item.dims)), h('span', null, (item.timesPrinted || 0) + '× printed'))));
  }

  /* =================== ITEM DETAIL / REQUEST =================== */
  function openItem(id) {
    var item = state.catalog.library.filter(function (i) { return i.id === id; })[0];
    if (!item) { toast('That print is no longer in the library.', true); location.hash = '#library'; return; }
    var m = modal({ title: item.name, eyebrow: (item.category || 'Library') + ' // Request a print', onClose: function () { if (!m.noReturn && /^#item-/.test(location.hash)) { state.skipRender = true; location.hash = '#library'; } } });
    var viewer = null;

    // ----- media column
    var mediaMain = h('div', { class: 'media-main' });
    var thumbs = h('div', { class: 'thumbs' });
    var tabs = h('div', { class: 'media-tabs' });
    var modes = [];
    if (item.photos && item.photos.length) modes.push('Photos');
    if (item.model && V.canPreview(item.model.name)) modes.push('3D');
    modes.push('Blueprint');
    function showMode(mode) {
      if (viewer) { viewer.dispose(); m.scope.splice(m.scope.indexOf(viewer), 1); viewer = null; }
      clear(mediaMain); clear(thumbs); mediaMain.classList.remove('viewer');
      Array.from(tabs.children).forEach(function (b) { b.classList.toggle('on', b.textContent === mode); });
      if (mode === 'Photos') {
        var big = imgRef(item.photos[0], item.name); mediaMain.appendChild(big);
        if (item.photos.length > 1) item.photos.forEach(function (p, i) {
          var b = h('button', { class: i === 0 ? 'on' : '', 'aria-label': 'Photo ' + (i + 1), onclick: function () {
            fileUrl(p).then(function (u) { big.src = u; }); Array.from(thumbs.children).forEach(function (x) { x.classList.remove('on'); }); b.classList.add('on');
          } }, imgRef(p, ''));
          thumbs.appendChild(b);
        });
      } else if (mode === '3D') {
        state.store.fileBlob(item.model).then(function (blob) {
          if (!blob) { mediaMain.appendChild(h('div', { class: 'viewer-msg' }, 'Model file unavailable.')); return; }
          return mountModel(mediaMain, blob, item.model.name, m.scope).then(function (v) { viewer = v; syncViewer(); });
        });
      } else mediaMain.appendChild(blueprintEl(item.dims, 'PH // ' + (item.category || 'DWG').toUpperCase()));
      mediaMain.appendChild(tabs);
    }
    if (modes.length > 1) modes.forEach(function (md) { tabs.appendChild(h('button', { class: 'chip', type: 'button', onclick: function () { showMode(md); } }, md)); });

    var specs = h('div', { class: 'specs' },
      h('div', null, h('div', { class: 'k' }, 'Base size'), h('div', { class: 'v' }, Core.fmtDims(item.dims))),
      h('div', null, h('div', { class: 'k' }, 'Print time'), h('div', { class: 'v' }, item.printTime || '—')),
      h('div', null, h('div', { class: 'k' }, 'Filament per print'), h('div', { class: 'v' }, item.filamentGrams ? '~' + Core.fmtGrams(item.filamentGrams) + ' (100%)' : '—')),
      h('div', null, h('div', { class: 'k' }, 'Printed'), h('div', { class: 'v' }, (item.timesPrinted || 0) + '×')));
    var left = h('div', null, mediaMain, thumbs, specs, item.description ? h('p', { class: 'muted', style: { marginTop: '16px', whiteSpace: 'pre-wrap' } }, item.description) : null);

    // ----- configurator column
    var ctx = Core.libraryContext(state.catalog, item, 1);
    var defaultSize = (ctx.sizes.filter(function (s) { return s.scale === 1; })[0] || ctx.sizes[0] || {}).id;
    var maxQ = (state.catalog.settings && state.catalog.settings.maxQuantity) || 10;
    var qty = qtyStepper(maxQ, function () { if (cfg) cfg.render(); }); // more copies → more filament needed
    var needed = h('input', { type: 'date', min: todayStr() });
    var notes = h('textarea', { placeholder: 'Anything we should know? Text to add, use case, pickup details…', maxlength: 2000 });
    var who = requesterFields();
    var errBox = h('div', { class: 'form-error hidden', role: 'alert' });
    var submit = h('button', { class: 'btn btn--primary btn--block', type: 'button' }, 'Submit Request', icon('arrow'));
    var checkBox = h('div');
    var cfg = configurator({
      getCtx: function () { return Core.libraryContext(state.catalog, item, qty.value()); },
      initial: { sizeId: defaultSize },
      onChange: function (sel, ev) {
        clear(checkBox).appendChild(sysCheck(ev));
        submit.disabled = !ev.valid;
        syncViewer();
      }
    });
    function syncViewer() {
      if (!viewer || !cfg) return;
      var ev = cfg.ev; var col = ev.colors.filter(function (c) { return c.key === cfg.sel.colorKey; })[0];
      viewer.setColor(col ? col.hex : '#B8BCC2');
      var scaleK = ev.size ? ev.size.scale : 1;
      var md = item.model ? viewer.model.dims : null;
      viewer.setScale(md && Core.hasDims(item.dims) ? (item.dims.x * scaleK) / md.x : scaleK);
      var bedP = ev.capable[0]; viewer.setBed(bedP ? bedP.bed : null);
      viewer.hud.textContent = bedP ? 'PLATE: ' + (bedP.callsign || bedP.name) + ' ' + bedP.bed.x + '×' + bedP.bed.y : '';
    }

    submit.addEventListener('click', async function () {
      errBox.classList.add('hidden');
      var ev = cfg.ev, r = who.value();
      var data = {
        type: 'library', itemId: item.id, sizeId: cfg.sel.sizeId, materialId: cfg.sel.materialId,
        color: ev.colorName, quantity: qty.value(), neededBy: needed.value, notes: notes.value, requester: r
      };
      var v = Core.validateRequest(state.catalog, data);
      if (!v.ok) { errBox.textContent = v.errors.join(' '); errBox.classList.remove('hidden'); return; }
      submit.disabled = true; submit.textContent = 'Transmitting…';
      try {
        var req = await state.store.createRequest(data);
        setProfile(r); addMine(req);
        showSuccess(m, req);
        PH.refreshCatalog().catch(function () {}); // stock now reflects this request's reservation
      } catch (e) {
        errBox.textContent = e.message; errBox.classList.remove('hidden');
        submit.disabled = false; submit.textContent = 'Submit Request';
      }
    });

    var right = h('div', { class: 'stack-lg' },
      cfg.el,
      h('div', { class: 'step' }, h('div', { class: 'step-title' }, h('span', { class: 'step-num' }, '04 //'), h('h4', null, 'Details')),
        h('div', { class: 'grid-2' },
          h('div', null, h('span', { class: 'f-label' }, 'Quantity'), qty.el),
          h('label', { class: 'f' }, h('span', null, 'Needed by (optional)'), needed))),
      h('div', { class: 'step' }, h('div', { class: 'step-title' }, h('span', { class: 'step-num' }, '05 //'), h('h4', null, 'Requester')),
        h('div', { class: 'stack' }, who.el, h('label', { class: 'f' }, h('span', null, 'Notes'), notes))),
      checkBox, errBox, submit);

    m.body.appendChild(h('div', { class: 'detail' }, left, right));
    showMode(modes[0]);
  }

  function showSuccess(m, req) {
    m.scope.forEach(function (v) { try { v.dispose(); } catch (e) { /* noop */ } }); m.scope.length = 0;
    clear(m.body);
    m.titleEl.textContent = 'Request logged';
    m.body.appendChild(h('div', { class: 'success' },
      h('div', { class: 'stamp' }, req.type === 'custom' ? 'SUBMITTED FOR REVIEW' : 'REQUEST LOGGED'),
      h('div', { class: 'mono muted' }, 'YOUR TRACKING NUMBER'),
      h('div', { class: 'code' }, req.id),
      h('p', { class: 'muted', style: { maxWidth: '48ch', margin: '8px auto 22px' } },
        'Save this number. You can check status any time on the Track page using it and your email (' + req.requester.email + ').'),
      h('div', { class: 'row', style: { justifyContent: 'center' } },
        h('button', { class: 'btn', onclick: function () { copyText(req.id); } }, icon('copy'), 'Copy number'),
        h('a', { class: 'btn btn--primary', href: '#track', onclick: function (e) { e.preventDefault(); modalStack.slice().forEach(function (x) { x.noReturn = true; x.close(); }); goTrack(req); } }, 'Track this request', icon('arrow')))));
  }
  function copyText(t) {
    var done = function () { toast('Copied ' + t); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t).then(done, function () { fallback(); });
    else fallback();
    function fallback() { var ta = h('textarea', { value: t }); document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); done(); } catch (e) { /* noop */ } ta.remove(); }
  }

  /* =================== CUSTOM DESIGN SUBMISSION =================== */
  function renderCustom() {
    var c = state.catalog;
    var file = null, detected = null, viewer = null, scale = 1;
    var scope = state.pageScope;

    var fileInput = h('input', { type: 'file', accept: '.stl,.3mf,.obj,.step,.stp', class: 'sr-only', id: 'modelFile' });
    var drop = h('label', { class: 'dropzone', for: 'modelFile' },
      icon('upload'), h('strong', null, 'Drop your model here'),
      h('div', { class: 'muted' }, 'or click to browse — STL, 3MF, OBJ or STEP'),
      h('div', { class: 'mono dim', style: { marginTop: '8px', fontSize: '12px' } }, 'STL / 3MF / OBJ get a live 3D preview and automatic sizing'));
    var stage = h('div');
    var fileLine = h('div');
    var dimX = h('input', { type: 'number', min: 0.1, step: 0.1, placeholder: 'X' });
    var dimY = h('input', { type: 'number', min: 0.1, step: 0.1, placeholder: 'Y' });
    var dimZ = h('input', { type: 'number', min: 0.1, step: 0.1, placeholder: 'Z' });
    var dimSrc = h('span', { class: 'hint' }, 'Enter the approximate size of the part at 100%.');
    var scaleInput = h('input', { type: 'number', min: 5, max: 1000, step: 1, value: 100, style: { width: '92px' }, 'aria-label': 'Scale percent' });
    var scaleRow = h('div', { class: 'scale-row' });
    var finalOut = h('div', { class: 'mono', style: { color: 'var(--gold)', marginTop: '10px' } });

    var modelInfo = null; // { dims, volume } of the uploaded mesh, for the filament estimate
    function dims() {
      var d = { x: +dimX.value, y: +dimY.value, z: +dimZ.value };
      return Core.hasDims(d) ? d : null;
    }
    function volAt100() {
      var d = dims();
      if (!modelInfo || !d || !(modelInfo.dims.x > 0)) return null;
      var k = d.x / modelInfo.dims.x; return modelInfo.volume * k * k * k;
    }
    function estNow(ev) {
      var mat = ev && ev.material;
      return Core.estimateGrams(volAt100(), mat ? mat.density : 1.24, scale, qty ? qty.value() : 1);
    }
    function updateFinal() {
      var d = dims(), est = estNow(cfg && cfg.ev);
      finalOut.textContent = (d ? 'FINAL SIZE: ' + Core.fmtDims(Core.scaled(d, scale)) : 'FINAL SIZE: enter dimensions to check printer fit') +
        (est ? '  ·  EST. FILAMENT ~' + Core.fmtGrams(est) : '');
    }
    function drawScale() {
      clear(scaleRow);
      [50, 75, 100, 125, 150, 200].forEach(function (p) {
        var ctx = Core.customContext(c, dims(), p / 100);
        var anyFit = c.printers.some(function (pr) { return Core.printerActive(pr) && Core.fits(pr, ctx.dims, p / 100); });
        scaleRow.appendChild(h('button', { type: 'button', class: 'opt' + (Math.round(scale * 100) === p ? ' on' : ''), disabled: !anyFit,
          'data-tip': anyFit ? null : 'Too large for every printer at ' + p + '%', onclick: function () { setScale(p / 100); } }, h('span', { class: 'o-main' }, p + '%')));
      });
      scaleRow.appendChild(h('span', { class: 'row', style: { gap: '6px', flexWrap: 'nowrap', marginLeft: '4px' } }, h('span', { class: 'mono muted' }, 'or'), scaleInput, h('span', { class: 'mono muted' }, '%')));
      updateFinal();
    }
    function setScale(s) { scale = Math.max(0.05, Math.min(10, s)); scaleInput.value = Math.round(scale * 100); drawScale(); cfg.render(); }
    scaleInput.addEventListener('change', function () { setScale((+scaleInput.value || 100) / 100); });
    [dimX, dimY, dimZ].forEach(function (inp) { inp.addEventListener('input', function () { if (detected) { detected = null; dimSrc.textContent = 'Manually adjusted size.'; } drawScale(); cfg.render(); }); });

    var checkBox = h('div');
    var submit = h('button', { class: 'btn btn--primary btn--block', type: 'button' }, 'Submit for Review', icon('arrow'));
    var cfg = configurator({
      showSizes: false, startNum: 3,
      getCtx: function () { return Core.customContext(c, dims(), scale); },
      onChange: function (sel, ev) {
        clear(checkBox).appendChild(sysCheck(ev, h('div', { class: 'sc-line' }, h('span', { class: 'k' }, 'MODEL'),
          h('span', { class: file ? 'sc-ok' : 'sc-wait' }, file ? '■' : '□'), h('span', { class: 'v' }, file ? file.name : 'attach a file')), { est: estNow(ev) }));
        submit.disabled = !(ev.valid && file);
        updateFinal();
        if (viewer) {
          var col = ev.colors.filter(function (x) { return x.key === sel.colorKey; })[0];
          viewer.setColor(col ? col.hex : '#B8BCC2');
          viewer.setScale(detected && dims() ? scale * (dims().x / detected.x) : scale);
          var p = ev.capable[0]; viewer.setBed(p ? p.bed : null);
          viewer.hud.textContent = (dims() ? Core.fmtDims(Core.scaled(dims(), scale)) : '') + (p ? '\nPLATE: ' + (p.callsign || p.name) + ' ' + p.bed.x + '×' + p.bed.y + '×' + p.bed.z : '\nNO PRINTER FITS');
          viewer.hud.style.whiteSpace = 'pre';
        }
      }
    });

    async function takeFile(f) {
      if (!f) return;
      var e = Core.ext(f.name);
      if (Core.MODEL_EXT.indexOf(e) === -1) { toast('Please choose an STL, 3MF, OBJ or STEP file.', true); return; }
      file = f; detected = null; modelInfo = null;
      scope.forEach(function (v) { try { v.dispose(); } catch (x) { /* noop */ } }); scope.length = 0; viewer = null;
      clear(stage); clear(fileLine);
      fileLine.appendChild(h('div', { class: 'file-line' }, icon('file'), h('span', { class: 'nm' }, f.name), h('span', { class: 'sz' }, fmtBytes(f.size)),
        h('button', { class: 'btn btn--sm', type: 'button', onclick: function () { fileInput.value = ''; fileInput.click(); } }, 'Replace')));
      drop.classList.add('hidden');
      if (V.canPreview(f.name)) {
        var box = h('div', { class: 'viewer' }); stage.appendChild(box);
        viewer = await mountModel(box, f, f.name, scope);
        if (viewer) {
          detected = viewer.model.dims;
          modelInfo = { dims: viewer.model.dims, volume: viewer.model.volume };
          dimX.value = detected.x; dimY.value = detected.y; dimZ.value = detected.z;
          dimSrc.textContent = 'Detected from your file (' + viewer.model.triangles.toLocaleString() + ' triangles). Units assumed to be mm.';
        }
      } else {
        stage.appendChild(h('div', { class: 'viewer' }, h('div', { class: 'viewer-msg' }, icon('cube'), h('div', null, 'No preview for .' + e + ' files.'), h('div', { class: 'dim' }, 'Enter the part size below so we can check printer fit.'))));
        stage.querySelector('svg').style.width = '40px';
        dimSrc.textContent = 'Enter the approximate size of the part at 100%.';
      }
      drawScale(); cfg.render();
    }
    fileInput.addEventListener('change', function () { takeFile(fileInput.files[0]); });
    ['dragenter', 'dragover'].forEach(function (t) { drop.addEventListener(t, function (e) { e.preventDefault(); drop.classList.add('over'); }); });
    ['dragleave', 'drop'].forEach(function (t) { drop.addEventListener(t, function (e) { e.preventDefault(); drop.classList.remove('over'); }); });
    drop.addEventListener('drop', function (e) { takeFile(e.dataTransfer.files[0]); });

    var title = h('input', { type: 'text', maxlength: 120, placeholder: 'e.g. Radio mount bracket' });
    var purpose = h('textarea', { maxlength: 2000, placeholder: 'What is it for? Where will it be used? Any strength, heat or fit requirements?' });
    var maxQ = (c.settings && c.settings.maxQuantity) || 10;
    var qty = qtyStepper(maxQ, function () { cfg.render(); });
    var needed = h('input', { type: 'date', min: todayStr() });
    var who = requesterFields();
    var notes = h('textarea', { maxlength: 2000, placeholder: 'Optional notes for the reviewer' });
    var errBox = h('div', { class: 'form-error hidden', role: 'alert' });

    submit.addEventListener('click', async function () {
      errBox.classList.add('hidden');
      var ev = cfg.ev, r = who.value();
      var data = {
        type: 'custom', title: title.value, purpose: purpose.value, dims: dims(), dimsSource: detected ? 'detected' : 'entered', scale: scale, volumeMm3: volAt100(),
        sizeId: 'custom', materialId: cfg.sel.materialId, color: ev.colorName, quantity: qty.value(), neededBy: needed.value, notes: notes.value, requester: r,
        file: file ? { id: 'pending', name: file.name, size: file.size } : null
      };
      var v = Core.validateRequest(c, data);
      if (!v.ok) { errBox.textContent = v.errors.join(' '); errBox.classList.remove('hidden'); return; }
      submit.disabled = true; submit.textContent = 'Uploading model…';
      try {
        data.file = await state.store.uploadFile(file, { public: false });
        submit.textContent = 'Transmitting…';
        var req = await state.store.createRequest(data);
        setProfile(r); addMine(req);
        scope.forEach(function (x) { try { x.dispose(); } catch (y) { /* noop */ } }); scope.length = 0;
        var m = modal({ title: 'Submitted', eyebrow: 'Custom design', size: 'md', onClose: function () { if (!m.noReturn) goTrack(req); } });
        showSuccess(m, req);
        PH.refreshCatalog().catch(function () {});
      } catch (e) {
        errBox.textContent = e.message; errBox.classList.remove('hidden');
        submit.disabled = false; submit.textContent = 'Submit for Review';
      }
    });

    drawScale();
    var page = h('section', { class: 'section' }, h('div', { class: 'wrap' },
      h('div', { class: 'section-head' }, h('div', null, h('div', { class: 'eyebrow' }, 'Custom Sortie // 02'), h('h2', null, 'Submit Your Design')),
        h('p', { class: 'muted', style: { margin: 0, maxWidth: '52ch' } }, 'Upload a model and pick your filament and color. The admin reviews every design and will approve it, suggest modifications, or decline with a reason.')),
      h('div', { class: 'upload-grid' },
        h('div', { class: 'stack-lg' },
          h('div', { class: 'hud pad' },
            h('div', { class: 'step-title' }, h('span', { class: 'step-num' }, '01 //'), h('h4', null, 'Model File')),
            fileInput, drop, stage, fileLine),
          h('div', { class: 'hud pad' },
            h('div', { class: 'step-title' }, h('span', { class: 'step-num' }, '02 //'), h('h4', null, 'Size & Scale')),
            h('div', { class: 'dims-in' },
              h('label', { class: 'f' }, h('span', null, 'X mm'), dimX), h('label', { class: 'f' }, h('span', null, 'Y mm'), dimY), h('label', { class: 'f' }, h('span', null, 'Z mm'), dimZ)),
            h('div', { style: { margin: '6px 0 14px' } }, dimSrc),
            h('span', { class: 'f-label' }, 'Scale'), scaleRow, finalOut)),
        h('div', { class: 'hud pad stack-lg' },
          cfg.el,
          h('div', { class: 'step' }, h('div', { class: 'step-title' }, h('span', { class: 'step-num' }, '06 //'), h('h4', null, 'About the part')),
            h('div', { class: 'stack' },
              h('label', { class: 'f' }, h('span', null, 'Part name'), title),
              h('label', { class: 'f' }, h('span', { class: 'req' }, 'Purpose / requirements'), purpose),
              h('div', { class: 'grid-2' }, h('div', null, h('span', { class: 'f-label' }, 'Quantity'), qty.el), h('label', { class: 'f' }, h('span', null, 'Needed by (optional)'), needed)))),
          h('div', { class: 'step' }, h('div', { class: 'step-title' }, h('span', { class: 'step-num' }, '07 //'), h('h4', null, 'Requester')),
            h('div', { class: 'stack' }, who.el, h('label', { class: 'f' }, h('span', null, 'Notes'), notes))),
          checkBox, errBox, submit))));
    clear(appEl); appEl.appendChild(page);
  }

  /* =================== LIVE CAMERA =================== */
  var HLS_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/hls.js/1.5.8/hls.min.js';
  function loadHls() {
    if (window.Hls) return Promise.resolve(window.Hls);
    if (loadHls.p) return loadHls.p;
    loadHls.p = new Promise(function (res, rej) {
      var sc = document.createElement('script'); sc.src = HLS_SRC; sc.async = true;
      sc.onload = function () { if (window.Hls) res(window.Hls); else rej(new Error('The stream player did not load.')); };
      sc.onerror = function () { loadHls.p = null; rej(new Error('Could not load the stream player. Check the internet connection, or use an MJPEG / embed link.')); };
      document.head.appendChild(sc);
    });
    return loadHls.p;
  }
  /* Renders a printer camera. Types: hls (HLS/MP4), mjpeg, snapshot, embed (iframe), link. */
  function cameraPlayer(cam, scope) {
    var stage = h('div', { class: 'cam-stage' });
    var openLink = h('a', { class: 'cam-open', href: cam.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open in new tab ↗');
    var box = h('div', { class: 'cam' }, stage, h('div', { class: 'cam-bar' }, h('span', { class: 'rec' }, 'LIVE'), h('span', { class: 'mono' }, cam.label || 'Printer camera'), openLink));
    var timer = null, hls = null;
    function msg(t, withLink) {
      clear(stage).appendChild(h('div', { class: 'viewer-msg' }, h('div', null, t),
        withLink ? h('a', { class: 'btn btn--hud btn--sm', href: cam.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open live view') : null));
    }
    if (cam.type === 'link') msg('This camera opens in its own app or site (for example the Ring app). You may need to sign in.', true);
    else if (window.PRINTHUB_ARTIFACT) msg('Camera feeds play on the hosted site. This claude.ai preview blocks outside video.', true);
    else if (cam.type === 'mjpeg') {
      var im = h('img', { alt: 'Live printer camera', src: cam.url });
      im.onerror = function () { msg('The camera feed isn\'t reachable right now.', true); };
      stage.appendChild(im);
    } else if (cam.type === 'snapshot') {
      var sn = h('img', { alt: 'Printer camera snapshot' });
      var tick = function () { sn.src = cam.url + (cam.url.indexOf('?') === -1 ? '?' : '&') + '_t=' + Date.now(); };
      sn.onerror = function () { if (timer) clearInterval(timer); msg('The camera snapshot isn\'t reachable right now.', true); };
      tick(); timer = setInterval(tick, (cam.refresh || 10) * 1000);
      stage.appendChild(sn);
      box.querySelector('.rec').textContent = 'EVERY ' + (cam.refresh || 10) + 'S';
    } else if (cam.type === 'embed') {
      stage.appendChild(h('iframe', { src: cam.url, title: 'Live printer camera', allow: 'autoplay; fullscreen; picture-in-picture', referrerpolicy: 'no-referrer', loading: 'lazy' }));
    } else {
      var v = h('video', { autoplay: true, muted: true, playsinline: true, controls: true });
      v.muted = true; stage.appendChild(v);
      v.addEventListener('error', function () { msg('The stream isn\'t reachable right now.', true); });
      if (!/\.m3u8(\?|$)/i.test(cam.url) || v.canPlayType('application/vnd.apple.mpegurl')) v.src = cam.url;
      else loadHls().then(function (Hls) {
        if (!Hls.isSupported()) throw new Error('This browser cannot play the stream.');
        hls = new Hls({ liveDurationInfinity: true }); hls.loadSource(cam.url); hls.attachMedia(v);
        hls.on(Hls.Events.ERROR, function (e, d) { if (d && d.fatal) msg('The stream isn\'t reachable right now.', true); });
      }).catch(function (e) { msg(e.message, true); });
    }
    var api = { el: box, dispose: function () {
      if (timer) clearInterval(timer); if (hls) { try { hls.destroy(); } catch (e) { /* noop */ } }
      var vv = stage.querySelector('video'); if (vv) { vv.pause(); vv.removeAttribute('src'); vv.load(); }
    } };
    if (scope) scope.push(api);
    return api;
  }
  function fmtLeft(ms) { var m = Math.max(1, Math.round(ms / 60000)); if (m < 60) return m + ' min'; return Math.floor(m / 60) + ' h ' + (m % 60) + ' min'; }
  function progressBlock(pr) {
    pr = pr || {};
    var pct = Math.max(0, Math.min(100, pr.percent || 0));
    var eta = pr.etaAt ? 'ETA ' + new Date(pr.etaAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) + (pr.etaAt > Date.now() ? ' · ' + fmtLeft(pr.etaAt - Date.now()) + ' left' : '') : 'ETA not set yet';
    return h('div', { class: 'stack', style: { gap: '8px' } },
      h('div', { class: 'progress', role: 'progressbar', 'aria-valuenow': String(pct), 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-label': 'Print progress' }, h('i', { style: { width: pct + '%' } })),
      h('div', { class: 'spread mono', style: { fontSize: '12.5px' } }, h('span', null, pct + '% complete'), h('span', { class: 'muted' }, eta)),
      pr.updatedAt ? h('div', { class: 'mono dim', style: { fontSize: '11.5px' } }, 'Updated ' + fmtAgo(pr.updatedAt)) : null);
  }
  function liveBlock(live, scope) {
    return h('div', { class: 'hud pad stack live' },
      h('div', { class: 'spread' }, h('h4', { class: 'row', style: { gap: '10px' } }, h('span', { class: 'rec' }, 'LIVE'), 'On the build plate'),
        live.printer ? h('span', { class: 'mono', style: { color: 'var(--hud)', fontSize: '13px' } }, (live.printer.callsign ? live.printer.callsign + ' · ' : '') + live.printer.name) : null),
      progressBlock(live.progress),
      live.camera ? cameraPlayer(live.camera, scope).el : h('p', { class: 'hint', style: { margin: 0 } }, 'No camera is linked to this printer.'));
  }
  PH.cameraPlayer = cameraPlayer; PH.progressBlock = progressBlock;

  /* =================== TRACK =================== */
  function renderTrack(params) {
    var idIn = h('input', { type: 'text', placeholder: 'PH-XXXXXX', value: params.id || '', autocomplete: 'off', style: { textTransform: 'uppercase', fontFamily: 'var(--f-mono)', letterSpacing: '0.1em' } });
    var emIn = h('input', { type: 'email', placeholder: 'you@example.com', value: params.email || getProfile().email || '' });
    var err = h('div', { class: 'form-error hidden', role: 'alert' });
    var result = h('div');
    var go = h('button', { class: 'btn btn--primary btn--block', type: 'submit' }, icon('radar'), 'Locate Request');
    var form = h('form', { class: 'stack', onsubmit: function (e) { e.preventDefault(); lookup(); } },
      h('label', { class: 'f' }, h('span', null, 'Tracking number'), idIn), h('label', { class: 'f' }, h('span', null, 'Email used on the request'), emIn), err, go);

    async function lookup() {
      err.classList.add('hidden');
      try {
        var r = await state.store.track(idIn.value, emIn.value);
        drawResult(r);
      } catch (e) { err.textContent = e.message; err.classList.remove('hidden'); clear(result).appendChild(placeholder()); }
    }
    function placeholder() {
      return h('div', { class: 'hud pad empty', style: { border: 'none' } }, h('h3', null, 'Awaiting coordinates'), h('div', null, 'Enter your tracking number and email to see status, admin feedback and history.'));
    }
    // While a request is approved or printing, re-check every 30 s so progress and status stay current.
    var liveScope = [], poll = null, lastSig = '';
    function sig(r) { return JSON.stringify([r.status, r.updatedAt, r.progress, r.live && r.live.camera && r.live.camera.url]); }
    function stopPoll() { if (poll) clearInterval(poll); poll = null; }
    state.pageScope.push({ dispose: function () { stopPoll(); liveScope.forEach(function (x) { x.dispose(); }); liveScope.length = 0; } });
    function drawResult(r) {
      liveScope.forEach(function (x) { x.dispose(); }); liveScope.length = 0;
      lastSig = sig(r);
      stopPoll();
      if (['approved', 'printing'].indexOf(r.status) !== -1) {
        poll = setInterval(async function () {
          try { var up = await state.store.track(r.id, emIn.value); if (sig(up) !== lastSig) drawResult(up); } catch (e) { /* keep last view */ }
        }, 30000);
      }
      clear(result);
      var st = Core.STATUS[r.status] || {};
      var o = r.options || {};
      var head = h('div', { class: 'spread' },
        h('div', null, h('div', { class: 'eyebrow' }, r.type === 'custom' ? 'Custom design' : 'Library print'), h('h2', { style: { marginTop: '6px' } }, r.item ? r.item.name : r.title),
          h('div', { class: 'mono', style: { color: 'var(--gold)', marginTop: '4px', letterSpacing: '0.1em' } }, r.id)),
        statusPill(r.status));
      var kv = h('div', { class: 'kv' },
        h('div', { class: 'k' }, 'Size'), h('div', null, (o.sizeLabel || '') + (o.finalDims ? ' — ' + Core.fmtDims(o.finalDims) : '')),
        h('div', { class: 'k' }, 'Filament'), h('div', null, o.materialName || ''),
        h('div', { class: 'k' }, 'Color'), h('div', null, h('span', { class: 'color-dot', style: { background: o.colorHex || '#888' } }), o.color || ''),
        h('div', { class: 'k' }, 'Quantity'), h('div', null, String(r.quantity || 1)),
        r.neededBy ? [h('div', { class: 'k' }, 'Needed by'), h('div', null, fmtDay(r.neededBy))] : null,
        r.file ? [h('div', { class: 'k' }, 'Model file'), h('div', { class: 'mono' }, r.file.name)] : null,
        h('div', { class: 'k' }, 'Submitted'), h('div', null, fmtDate(r.createdAt)));

      var tl = h('ul', { class: 'timeline' }, r.history.slice().reverse().map(function (ev) {
        var s = ev.status ? Core.STATUS[ev.status] : null;
        return h('li', { style: { '--c': s ? TONE_VAR[s.tone] : 'var(--hud)' } },
          h('div', null, h('span', { class: 'when' }, fmtDate(ev.at)), h('span', { class: 'who' }, ev.by === 'admin' ? 'Print Hub admin' : 'You'), s ? h('span', { style: { marginLeft: '10px' } }, statusPill(ev.status)) : null),
          ev.message ? h('div', { class: 'msg' + (ev.by === 'admin' ? ' admin' : '') }, ev.message) : null,
          ev.file ? h('div', { class: 'mono dim', style: { fontSize: '12px', marginTop: '4px' } }, 'File: ' + ev.file.name) : null);
      }));

      var actions = null;
      if (r.status === 'changes' || (r.status === 'review' && r.type === 'custom')) {
        var msg = h('textarea', { placeholder: r.status === 'changes' ? 'Reply to the suggested changes…' : 'Add information for the reviewer…', maxlength: 2000 });
        var fin = h('input', { type: 'file', accept: '.stl,.3mf,.obj,.step,.stp' });
        var send = h('button', { class: 'btn btn--primary', type: 'button' }, icon('upload'), r.status === 'changes' ? 'Submit Revision' : 'Send Update');
        send.addEventListener('click', async function () {
          send.disabled = true;
          try {
            var ref = null;
            if (fin.files[0]) {
              if (Core.MODEL_EXT.indexOf(Core.ext(fin.files[0].name)) === -1) throw new Error('Model must be STL, 3MF, OBJ or STEP.');
              ref = await state.store.uploadFile(fin.files[0], { public: false });
            }
            var up = await state.store.requesterAction(r.id, emIn.value, { action: 'revise', message: msg.value, file: ref });
            toast('Revision sent. Status is back to Pending Review.');
            drawResult(up);
          } catch (e) { toast(e.message, true); send.disabled = false; }
        });
        actions = h('div', { class: 'hud pad stack', style: { marginTop: '18px' } },
          h('h4', null, r.status === 'changes' ? 'Respond to suggested changes' : 'Add to your request'),
          msg, h('label', { class: 'f' }, h('span', null, r.type === 'custom' ? 'Revised model (optional)' : 'Attachment'), fin), h('div', null, send));
      }
      var cancel = ['review', 'changes', 'approved'].indexOf(r.status) !== -1
        ? h('button', { class: 'btn btn--danger btn--sm', type: 'button', onclick: async function () {
          if (!(await confirmBox('Cancel request ' + r.id + '? This cannot be undone.', 'Cancel request', true))) return;
          try { drawResult(await state.store.requesterAction(r.id, emIn.value, { action: 'cancel' })); toast('Request cancelled.'); } catch (e) { toast(e.message, true); }
        } }, 'Cancel request') : null;

      result.appendChild(h('div', { class: 'hud pad stack-lg' },
        head,
        h('p', { class: 'muted', style: { margin: 0 } }, st.hint || ''),
        r.status === 'printing' && r.live ? liveBlock(r.live, liveScope) : null,
        kv,
        h('div', null, h('h4', { style: { marginBottom: '14px' } }, 'Flight log'), tl),
        cancel ? h('div', null, cancel) : null));
      if (actions) result.appendChild(actions);
    }

    var mine = getMine();
    var recent = mine.length ? h('div', { class: 'hud pad', style: { marginTop: '18px' } }, h('h4', { style: { marginBottom: '10px' } }, 'Requests from this device'),
      h('div', { class: 'recent' }, mine.map(function (x) {
        return h('button', { type: 'button', onclick: function () { idIn.value = x.id; emIn.value = x.email; lookup(); } },
          h('span', null, h('span', { class: 'mono', style: { color: 'var(--gold)' } }, x.id), ' ', h('span', { class: 'muted' }, x.title || '')), h('span', { class: 'dim mono', style: { fontSize: '12px' } }, fmtAgo(x.at)));
      }))) : null;

    var page = h('section', { class: 'section' }, h('div', { class: 'wrap' },
      h('div', { class: 'section-head' }, h('div', null, h('div', { class: 'eyebrow' }, 'Tracking // 03'), h('h2', null, 'Track a Request'))),
      h('div', { class: 'track-grid' }, h('div', null, h('div', { class: 'hud pad' }, form), recent), result)));
    clear(appEl); appEl.appendChild(page);
    result.appendChild(placeholder());
    if (params.id && emIn.value) lookup();
  }

  /* =================== FLEET =================== */
  function bedSvg(bed) {
    var mx = Math.max(bed.x, bed.y), w = 60 * bed.x / mx, d = 60 * bed.y / mx;
    var el = h('div'); el.innerHTML = '<svg viewBox="0 0 74 74" aria-hidden="true"><rect x="' + (37 - w / 2).toFixed(1) + '" y="' + (37 - d / 2).toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + d.toFixed(1) + '" fill="rgba(92,225,255,0.12)" stroke="#5ce1ff" stroke-width="1.2"/><path d="M37 ' + (37 - d / 2 + 4).toFixed(1) + 'V' + (37 + d / 2 - 4).toFixed(1) + 'M' + (37 - w / 2 + 4).toFixed(1) + ' 37H' + (37 + w / 2 - 4).toFixed(1) + '" stroke="rgba(92,225,255,0.35)" stroke-dasharray="2 3"/></svg>';
    return el.firstChild;
  }
  function printerCard(p, mats) {
    var st = Core.PRINTER_STATUS[p.status] || {};
    function sp(k, v) { return h('div', null, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v)); }
    var watch = p.camera ? h('button', { class: 'btn btn--hud btn--sm', type: 'button', onclick: function () {
      var m = modal({ title: (p.callsign ? p.callsign + ' — ' : '') + p.name, eyebrow: 'Live camera', size: 'md' });
      m.body.appendChild(cameraPlayer(p.camera, m.scope).el);
    } }, h('span', { class: 'rec' }, ''), 'Watch live') : null;
    return h('article', { class: 'hud printer' },
      h('div', { class: 'spread' }, h('span', { class: 'cs' }, p.callsign || 'UNASSIGNED'), h('div', { class: 'row', style: { gap: '8px' } }, watch, printerPill(p.status))),
      h('div', null, h('h3', null, p.name), p.location ? h('div', { class: 'muted', style: { fontSize: '13px' } }, p.location) : null),
      p.photo ? h('div', { class: 'photo' }, imgRef(p.photo, p.name)) : null,
      h('div', { class: 'bed-viz' }, bedSvg(p.bed || { x: 1, y: 1 }), h('div', null, h('div', { class: 'f-label', style: { margin: 0 } }, 'Build volume'), h('div', { class: 'mono', style: { fontSize: '18px' } }, Core.fmtDims(p.bed)))),
      h('div', { class: 'spec-grid' },
        sp('Nozzles', (p.nozzles || []).map(function (n) { return n + ' mm'; }).join(' / ') || '—'),
        sp('Nozzle type', p.nozzleMaterial || '—'),
        sp('Max hotend', p.maxHotend ? p.maxHotend + ' °C' : '—'),
        sp('Max bed', p.maxBed ? p.maxBed + ' °C' : '—'),
        sp('Enclosure', p.enclosed ? 'Enclosed' : 'Open frame'),
        sp('Extruder', p.extruder || '—'),
        sp('Multi-color', p.multiMaterial > 1 ? p.multiMaterial + ' slots' : 'Single'),
        sp('Status', st.label || p.status)),
      h('div', null, h('div', { class: 'f-label' }, 'Filaments'), h('div', { class: 'tags' }, (p.materials || []).map(function (id) {
        var m = mats.filter(function (x) { return x.id === id; })[0]; return m ? h('span', { class: 'tag' }, m.name) : null;
      }))));
  }
  function renderFleet() {
    var c = state.catalog;
    var mats = c.materials;
    var reserved = c.reserved || {};
    var matRows = mats.map(function (m) {
      var total = Core.materialAvailable(m, reserved);
      var stockRows = (m.colors || []).map(function (cl) {
        var g = Core.availableGrams(m, cl, reserved), res = reserved[Core.stockKey(m.id, cl)] || 0, tone = stockTone(g);
        var inbound = (c.onOrder || {})[Core.stockKey(m.id, cl)] || 0;
        return h('div', { class: 'stock-row' },
          h('i', { class: 'sw', style: { background: cl.hex } }),
          h('span', { class: 'nm' }, cl.name, res ? h('small', null, Core.fmtGrams(res) + ' reserved for queued prints') : null,
            inbound ? h('small', { class: 'inbound' }, '+' + Core.fmtGrams(inbound) + ' on order') : null),
          spoolGauge(g),
          h('span', { class: 'amt mono ' + tone }, g == null ? (cl.inStock ? 'In stock' : 'Out') : g <= 0 ? 'Out' : Core.fmtGrams(g)));
      });
      var flags = [];
      if (m.enclosure) flags.push('Enclosure'); if (m.abrasive) flags.push('Hardened nozzle'); if (m.flexible) flags.push('Direct drive');
      var runners = c.printers.filter(function (p) { return Core.runs(p, m); }).map(function (p) { return p.callsign || p.name; });
      return h('div', { class: 'mat-row' },
        h('div', null, h('div', { class: 'mat-name' }, m.name), h('div', { class: 'mono dim', style: { fontSize: '12px' } }, m.nozzleTemp + ' °C / ' + m.bedTemp + ' °C bed'),
          total != null ? h('div', { class: 'mat-total' }, Core.fmtGrams(total) + ' available') : null,
          flags.length ? h('div', { class: 'flags' }, flags.map(function (f) { return h('span', { class: 'flag' }, f); })) : null),
        h('div', { style: { minWidth: 0 } }, h('div', { class: 'muted', style: { marginBottom: '8px' } }, m.description || ''),
          h('div', { class: 'stock-grid' }, stockRows),
          h('div', { class: 'mono dim', style: { fontSize: '12px', marginTop: '6px' } }, runners.length ? 'RUNS ON: ' + runners.join(', ') : 'NO ACTIVE PRINTER')));
    });
    var page = h('div', null,
      h('section', { class: 'section' }, h('div', { class: 'wrap' },
        h('div', { class: 'section-head' }, h('div', null, h('div', { class: 'eyebrow' }, 'Fleet // 04'), h('h2', null, 'Printer Fleet')),
          h('p', { class: 'muted', style: { margin: 0, maxWidth: '50ch' } }, 'Build volumes, nozzles and filament capability for every printer. Request options are limited to what this fleet can run.')),
        c.printers.length ? h('div', { class: 'fleet-grid' }, c.printers.map(function (p) { return printerCard(p, mats); })) : h('div', { class: 'empty' }, h('h3', null, 'No printers listed yet')))),
      h('section', { class: 'section', style: { paddingTop: 0 } }, h('div', { class: 'wrap' },
        h('div', { class: 'section-head' }, h('div', null, h('div', { class: 'eyebrow' }, 'Armory // 05'), h('h2', null, 'Filament Inventory')),
          h('div', { class: 'stack', style: { gap: '6px', maxWidth: '52ch' } },
            h('p', { class: 'muted', style: { margin: 0 } }, 'What each color has left after the prints already in the queue. Numbers go down when a request is submitted and update again when a print is finished or cancelled.'),
            h('div', { class: 'row mono dim', style: { fontSize: '12px', gap: '8px' } }, spoolGauge(2600), 'Each bar = one 1 kg spool · amber = low · red = out'))),
        h('div', { class: 'hud pad' }, matRows))));
    var y = window.scrollY;
    clear(appEl); appEl.appendChild(page);
    if (renderFleet.again) window.scrollTo(0, y);
    renderFleet.again = false;
    // keep stock and printer status current while this page is open (live server only)
    if (state.store.mode === 'server' && !renderFleet.timer) {
      renderFleet.timer = setInterval(async function () {
        if (state.view !== 'fleet' || modalStack.length) return;
        try { await PH.refreshCatalog(); renderFleet.again = true; renderFleet(); } catch (e) { /* offline: keep last view */ }
      }, 30000);
      state.pageScope.push({ dispose: function () { clearInterval(renderFleet.timer); renderFleet.timer = null; } });
    }
  }

  /* =================== SPOOL LABELS & SCANNING =================== */
  function scanUrl(code) { return location.href.split('#')[0] + '#scan-' + code; }
  async function renderScan(code) {
    var c = state.catalog, hit = Core.parseScanCode(c, code);
    var wrap = h('section', { class: 'section' }, h('div', { class: 'wrap', style: { maxWidth: '560px' } }));
    var inner = wrap.firstChild;
    clear(appEl).appendChild(wrap);
    if (!hit) {
      inner.appendChild(h('div', { class: 'hud pad empty', style: { border: 'none' } }, h('h3', null, 'Label not recognised'),
        h('div', null, 'This filament or color may have been renamed or removed. Print a fresh label from Admin → Filament.')));
      return;
    }
    var m = hit.material, col = hit.color, key = Core.stockKey(m.id, col);
    var admin = await state.store.isAdmin();
    var onHand = Core.colorGrams(col), avail = Core.availableGrams(m, col, c.reserved), inbound = (c.onOrder || {})[key] || 0;
    function stat(k, v) { return h('div', null, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v)); }
    var card = h('div', { class: 'hud pad stack-lg scan-card' },
      h('div', { class: 'row', style: { gap: '18px', flexWrap: 'nowrap' } },
        h('span', { class: 'scan-dot', style: { background: col.hex } }),
        h('div', { style: { minWidth: 0 } }, h('div', { class: 'eyebrow' }, 'Spool label'), h('h2', { style: { marginTop: '6px' } }, m.name + ' — ' + col.name))),
      h('div', { class: 'specs' }, stat('On hand', onHand == null ? 'Not tracked' : Core.fmtGrams(onHand)), stat('Available', avail == null ? '—' : Core.fmtGrams(avail)),
        stat('On order', inbound ? Core.fmtGrams(inbound) : 'None'), stat('Reserved', Core.fmtGrams((c.reserved || {})[key] || 0) || '0 g')));
    inner.appendChild(card);
    if (!admin) {
      var pw = h('input', { type: 'password', placeholder: 'Admin password', autocomplete: 'current-password', 'aria-label': 'Admin password' });
      var err = h('div', { class: 'form-error hidden', role: 'alert' });
      card.appendChild(h('form', { class: 'stack', onsubmit: async function (e) {
        e.preventDefault();
        try { await state.store.login(pw.value); if (PH.updatePendingBadge) PH.updatePendingBadge(); renderScan(code); }
        catch (x) { err.textContent = x.message; err.classList.remove('hidden'); }
      } }, h('h4', null, 'Sign in to add this spool'), pw, err, h('button', { class: 'btn btn--primary btn--block', type: 'submit' }, 'Sign in')));
      return;
    }
    var size = 1000;
    var sizes = h('div', { class: 'opts' });
    function drawSizes() {
      clear(sizes);
      [250, 500, 750, 1000, 2000, 3000].forEach(function (g) {
        sizes.appendChild(h('button', { type: 'button', class: 'opt' + (size === g ? ' on' : ''), onclick: function () { size = g; drawSizes(); } }, h('span', { class: 'o-main' }, Core.fmtGrams(g))));
      });
    }
    drawSizes();
    var add = h('button', { class: 'btn btn--primary btn--block', type: 'button' }, icon('plus'), 'Add to stock');
    add.addEventListener('click', async function () {
      add.disabled = true;
      try {
        var out = await state.store.stockOp({ op: 'scan', materialId: m.id, color: col.name, grams: size });
        await PH.refreshCatalog();
        var r = out.results[0];
        clear(card).appendChild(h('div', { class: 'success', style: { padding: '10px 0' } },
          h('div', { class: 'stamp' }, 'SPOOL LOGGED'),
          h('div', { class: 'code', style: { fontSize: '40px' } }, '+' + Core.fmtGrams(r.added)),
          h('p', { class: 'muted' }, m.name + ' ' + col.name + ' now has ' + Core.fmtGrams(r.total) + ' on hand.' + (r.clearedFromOrders ? ' Matched ' + Core.fmtGrams(r.clearedFromOrders) + ' that was on order.' : '')),
          h('div', { class: 'row', style: { justifyContent: 'center' } },
            h('button', { class: 'btn', onclick: function () { renderScan(code); } }, 'Add another'),
            h('a', { class: 'btn btn--hud', href: '#admin-filament' }, 'Open filament stock'))));
      } catch (e) { toast(e.message, true); add.disabled = false; }
    });
    card.appendChild(h('div', { class: 'stack' }, h('h4', null, 'Spool size'), sizes, add,
      h('p', { class: 'hint', style: { margin: 0 } }, 'Adding a spool also clears the same amount from any open order for this color.')));
  }

  async function renderLabels() {
    var page = h('section', { class: 'section labels-page' }, h('div', { class: 'wrap' }));
    var inner = page.firstChild;
    clear(appEl).appendChild(page);
    if (!(await state.store.isAdmin())) {
      inner.appendChild(h('div', { class: 'hud pad empty' }, h('h3', null, 'Admins only'), h('div', null, h('a', { href: '#admin' }, 'Sign in'), ' to print spool labels.')));
      return;
    }
    var mats = state.catalog.materials, filter = '';
    var sel = h('select', { style: { width: 'auto' }, 'aria-label': 'Filament' }, h('option', { value: '' }, 'All filaments'), mats.map(function (m) { return h('option', { value: m.id }, m.name); }));
    var grid = h('div', { class: 'label-grid' });
    function draw() {
      clear(grid);
      mats.filter(function (m) { return !filter || m.id === filter; }).forEach(function (m) {
        (m.colors || []).forEach(function (col) {
          var qr = h('div', { class: 'label-qr' }); qr.innerHTML = window.PrintHubQR.svg(scanUrl(Core.scanCode(m.id, col)), { border: 2 });
          grid.appendChild(h('div', { class: 'label' }, qr,
            h('div', { class: 'label-text' },
              h('div', { class: 'label-mat' }, m.name),
              h('div', { class: 'label-col' }, h('i', { style: { background: col.hex } }), col.name),
              h('div', { class: 'label-hint' }, 'Scan to add a spool'))));
        });
      });
    }
    sel.addEventListener('change', function () { filter = sel.value; draw(); });
    inner.appendChild(h('div', { class: 'section-head no-print' },
      h('div', null, h('div', { class: 'eyebrow' }, 'Armory // Labels'), h('h2', null, 'Spool QR Labels')),
      h('div', { class: 'row' }, sel,
        window.PRINTHUB_ARTIFACT ? h('span', { class: 'hint' }, 'Printing works on the hosted site.') : h('button', { class: 'btn btn--primary', onclick: function () { window.print(); } }, 'Print labels'))));
    inner.appendChild(h('p', { class: 'muted no-print', style: { marginTop: '-10px' } }, 'Stick a label on each spool, box or shelf bin. Scanning it with a phone camera opens a page that adds a spool to stock. You need to be signed in as admin on that phone.'));
    inner.appendChild(grid);
    draw();
  }

  /* =================== ROUTER =================== */
  /* Routes are plain hash names (#library, #item-<id>, #admin-fleet …) so they also work inside sandboxed hosts. */
  function parseHash() {
    var raw = decodeURIComponent((location.hash || '#library').replace(/^#\/?/, ''));
    var m = /^(item|admin|scan)-(.+)$/.exec(raw);
    if (m) return { name: m[1], arg: m[2] };
    return { name: raw.split(/[/?]/)[0] || 'library', arg: '' };
  }
  function go(hash) { if (location.hash === hash) route(); else location.hash = hash; }
  function goTrack(req) { state.trackParams = { id: req.id, email: req.requester.email }; go('#track'); }
  function disposePage() { state.pageScope.forEach(function (v) { try { v.dispose(); } catch (e) { /* noop */ } }); state.pageScope.length = 0; }
  async function route() {
    var r = parseHash();
    var navName = r.name === 'item' ? 'library' : r.name === 'scan' || r.name === 'labels' ? 'fleet' : r.name;
    document.querySelectorAll('#nav a').forEach(function (a) { a.classList.toggle('active', a.getAttribute('data-route') === navName); });
    document.getElementById('nav').classList.remove('open');
    if (state.skipRender) { state.skipRender = false; if (state.view === 'library' && navName === 'library') return; }
    if (r.name !== 'item') modalStack.slice().forEach(function (m) { m.close(); });
    if (r.name === 'item') {
      if (state.view !== 'library') { disposePage(); renderLibrary(); state.view = 'library'; }
      openItem(r.arg); return;
    }
    disposePage();
    state.view = r.name;
    try { window.scrollTo({ top: 0, left: 0, behavior: 'instant' }); } catch (e) { window.scrollTo(0, 0); }
    if (r.name === 'custom') renderCustom();
    else if (r.name === 'track') { renderTrack(state.trackParams || {}); state.trackParams = null; }
    else if (r.name === 'fleet') renderFleet();
    else if (r.name === 'scan') await renderScan(r.arg);
    else if (r.name === 'labels') await renderLabels();
    else if (r.name === 'admin') await PH.renderAdmin(appEl, r.arg || 'requests');
    else { state.view = 'library'; renderLibrary(); }
  }
  PH.route = route;

  async function start() {
    var t = document.getElementById('navToggle');
    t.addEventListener('click', function () { var n = document.getElementById('nav'); n.classList.toggle('open'); t.setAttribute('aria-expanded', String(n.classList.contains('open'))); });
    try {
      state.store = await window.PrintHubStore.detect();
      await PH.refreshCatalog();
    } catch (e) {
      clear(appEl).appendChild(h('div', { class: 'boot' }, 'UPLINK FAILED — ' + (e.message || e)));
      return;
    }
    window.addEventListener('hashchange', route);
    if (PH.updatePendingBadge) PH.updatePendingBadge();
    route();
  }

  // expose helpers for admin.js
  Object.assign(PH, {
    h: h, clear: clear, icon: icon, toast: toast, modal: modal, confirmBox: confirmBox,
    fmtDate: fmtDate, fmtAgo: fmtAgo, fmtBytes: fmtBytes, fmtDay: fmtDay, statusPill: statusPill, printerPill: printerPill, TONE_VAR: TONE_VAR,
    fileUrl: fileUrl, imgRef: imgRef, downloadRef: downloadRef, downloadJson: downloadJson, blueprintEl: blueprintEl, mountModel: mountModel,
    sysCheck: sysCheck, modalStack: modalStack, copyText: copyText
  });
  PH.canDownload = !window.PRINTHUB_ARTIFACT; // sandboxed previews block file downloads
  PH.go = go;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else setTimeout(start, 0);
})();

;
/* ===== admin ===== */
/* Print Hub — Mission Control (admin): requests review, library, fleet, filament, settings. */
(function () {
  'use strict';
  var PH = window.PH, Core = window.PrintHubCore, V = window.PrintHubViewer;
  var h = PH.h, clear = PH.clear, icon = PH.icon, toast = PH.toast, modal = PH.modal, confirmBox = PH.confirmBox;

  var A = { cat: null, requests: [], tickets: [], devChannels: [], tab: 'requests', root: null, content: null };
  var devFilter = 'open';
  var reqFilter = { status: 'review', q: '', type: '' };
  function store() { return PH.state.store; }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function slug(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 24) || 'mat'; }
  function num(v) { var n = parseFloat(v); return isFinite(n) ? n : 0; }

  PH.updatePendingBadge = async function () {
    var b = document.getElementById('pendingBadge');
    try {
      if (!(await store().isAdmin())) { b.classList.add('hidden'); return; }
      A.requests = await store().listRequests();
      var n = A.requests.filter(function (r) { return r.status === 'review'; }).length;
      b.textContent = n; b.classList.toggle('hidden', !n);
    } catch (e) { b.classList.add('hidden'); }
  };

  async function reload() {
    A.cat = await store().adminCatalog();
    await PH.refreshCatalog();
  }

  /* ================= LOGIN ================= */
  function renderLogin(root, tab) {
    var pw = h('input', { type: 'password', autocomplete: 'current-password', placeholder: 'Password', 'aria-label': 'Admin password' });
    var err = h('div', { class: 'form-error hidden', role: 'alert' });
    var btn = h('button', { class: 'btn btn--primary btn--block', type: 'submit' }, 'Authenticate');
    var form = h('form', { class: 'stack', onsubmit: async function (e) {
      e.preventDefault(); err.classList.add('hidden'); btn.disabled = true;
      try { await store().login(pw.value); await PH.renderAdmin(root, tab); PH.updatePendingBadge(); }
      catch (x) { err.textContent = x.message; err.classList.remove('hidden'); btn.disabled = false; pw.select(); }
    } }, pw, err, btn);
    clear(root).appendChild(h('section', { class: 'section' }, h('div', { class: 'wrap' },
      h('div', { class: 'hud login-card' },
        h('img', { src: 'badge.png', alt: '' }),
        h('div', { class: 'eyebrow', style: { justifyContent: 'center' } }, 'Restricted Area'),
        h('h2', { style: { margin: '8px 0 6px' } }, 'Mission Control'),
        h('p', { class: 'muted', style: { marginTop: 0 } }, 'Authorized personnel only. Sign in to review requests and manage the library, fleet and filament.'),
        form,
        store().mode === 'demo' && store().usingDefaultPassword() ? h('p', { class: 'hint', style: { marginBottom: 0 } }, 'Demo mode default password: ', h('span', { class: 'mono', style: { color: 'var(--gold)' } }, 'admin')) : null))));
    setTimeout(function () { pw.focus(); }, 50);
  }

  /* ================= SHELL ================= */
  PH.renderAdmin = async function (root, tab) {
    A.root = root;
    if (!(await store().isAdmin())) return renderLogin(root, tab);
    A.tab = ['requests', 'library', 'fleet', 'filament', 'settings', 'dev'].indexOf(tab) !== -1 ? tab : 'requests';
    try { A.cat = await store().adminCatalog(); A.requests = await store().listRequests(); var dt = await store().devTickets(); A.tickets = dt.tickets; A.devChannels = dt.channels; A.requesterEmail = !!dt.requesterEmail; }
    catch (e) { return renderLogin(root, tab); }
    var pending = A.requests.filter(function (r) { return r.status === 'review'; }).length;
    var tabs = h('div', { class: 'tabs', role: 'tablist' }, [
      ['requests', 'Requests', pending], ['library', 'Library'], ['fleet', 'Fleet'], ['filament', 'Filament'], ['settings', 'Settings'],
      ['dev', 'Dev Requests', (A.tickets || []).filter(function (t) { return Core.TICKET_OPEN.indexOf(t.status) !== -1; }).length]
    ].map(function (t) {
      return h('button', { class: A.tab === t[0] ? 'on' : '', role: 'tab', 'aria-selected': String(A.tab === t[0]), onclick: function () { location.hash = '#admin-' + t[0]; } },
        t[1], t[2] ? h('span', { class: 'count-badge' }, String(t[2])) : null);
    }));
    A.content = h('div');
    var warn = store().usingDefaultPassword()
      ? h('div', { class: 'form-error', style: { marginBottom: '18px' } }, 'You are using the default admin password. Change it under Settings before sharing this site.') : null;
    clear(root).appendChild(h('div', { class: 'admin-shell' }, h('div', { class: 'wrap' },
      h('div', { class: 'admin-top' },
        h('img', { src: 'badge.png', alt: '' }),
        h('div', null, h('div', { class: 'eyebrow' }, 'Admin // ' + (store().mode === 'demo' ? 'Demo mode' : 'Live server')), h('h2', { style: { marginTop: '4px' } }, 'Mission Control')),
        h('div', { style: { marginLeft: 'auto' } }, h('button', { class: 'btn btn--sm', onclick: async function () {
          await store().logout(); PH.updatePendingBadge(); renderLogin(root, A.tab); toast('Signed out.');
        } }, icon('logout'), 'Sign out'))),
      warn, tabs, A.content)));
    drawTab();
  };
  function drawTab() {
    clear(A.content);
    ({ requests: tabRequests, library: tabLibrary, fleet: tabFleet, filament: tabFilament, settings: tabSettings, dev: tabDev })[A.tab](A.content);
  }

  /* ================= REQUESTS ================= */
  function tabRequests(box) {
    var counts = { all: A.requests.length };
    Core.STATUS_ORDER.forEach(function (s) { counts[s] = 0; });
    A.requests.forEach(function (r) { counts[r.status] = (counts[r.status] || 0) + 1; });
    var tiles = [['all', 'All requests', 'silver']].concat(Core.STATUS_ORDER.map(function (s) { return [s, Core.STATUS[s].label, Core.STATUS[s].tone]; }));
    var statRow = h('div', { class: 'stat-row' }, tiles.map(function (t) {
      return h('button', { class: 'stat' + (reqFilter.status === t[0] ? ' on' : ''), style: { '--c': PH.TONE_VAR[t[2]] || 'var(--silver)' }, onclick: function () { reqFilter.status = t[0]; drawTab(); } },
        h('div', { class: 'v' }, String(counts[t[0]] || 0)), h('div', { class: 'k' }, t[1]));
    }));
    var search = h('input', { type: 'search', placeholder: 'Search ID, name, email, item…', value: reqFilter.q });
    var typeSel = h('select', { style: { width: 'auto' } }, [['', 'All types'], ['library', 'Library prints'], ['custom', 'Custom designs']].map(function (o) { return h('option', { value: o[0], selected: reqFilter.type === o[0] }, o[1]); }));
    var tableBox = h('div');
    function drawTable() {
      clear(tableBox);
      var q = reqFilter.q.toLowerCase();
      var rows = A.requests.filter(function (r) {
        if (reqFilter.status !== 'all' && r.status !== reqFilter.status) return false;
        if (reqFilter.type && r.type !== reqFilter.type) return false;
        if (q) { var hay = [r.id, r.requester.name, r.requester.email, r.requester.unit, r.item ? r.item.name : r.title].join(' ').toLowerCase(); if (hay.indexOf(q) === -1) return false; }
        return true;
      }).sort(function (a, b) { return b.createdAt - a.createdAt; });
      if (!rows.length) { tableBox.appendChild(h('div', { class: 'empty' }, h('h3', null, 'No requests here'), h('div', null, reqFilter.status === 'review' ? 'Queue is clear. Nice work.' : 'Nothing matches this filter.'))); return; }
      tableBox.appendChild(h('div', { class: 'panel', style: { overflowX: 'auto' } }, h('table', { class: 'table' },
        h('thead', null, h('tr', null, h('th', null, 'Tracking'), h('th', null, 'Requester'), h('th', null, 'Item'), h('th', { class: 'hide-sm' }, 'Type'), h('th', { class: 'hide-sm' }, 'Spec'), h('th', null, 'Status'), h('th', { class: 'hide-sm' }, 'Submitted'))),
        h('tbody', null, rows.map(function (r) {
          var o = r.options || {};
          return h('tr', { tabindex: 0, onclick: function () { openRequest(r.id); }, onkeydown: function (e) { if (e.key === 'Enter') openRequest(r.id); } },
            h('td', { class: 'id' }, r.id),
            h('td', null, h('div', null, r.requester.name), h('div', { class: 'dim', style: { fontSize: '12px' } }, r.requester.unit || r.requester.email)),
            h('td', null, (r.item ? r.item.name : r.title), r.quantity > 1 ? h('span', { class: 'mono dim' }, ' ×' + r.quantity) : null),
            h('td', { class: 'hide-sm' }, h('span', { class: 'type-badge ' + r.type }, r.type)),
            h('td', { class: 'hide-sm mono', style: { fontSize: '12.5px' } }, h('span', { class: 'color-dot', style: { background: o.colorHex || '#777' } }), (o.materialName || '') + ' · ' + (o.sizeLabel || '')),
            h('td', null, PH.statusPill(r.status)),
            h('td', { class: 'hide-sm mono dim', style: { fontSize: '12px' } }, PH.fmtAgo(r.createdAt)));
        })))));
    }
    search.addEventListener('input', function () { reqFilter.q = search.value; drawTable(); });
    typeSel.addEventListener('change', function () { reqFilter.type = typeSel.value; drawTable(); });
    box.appendChild(statRow);
    box.appendChild(h('div', { class: 'toolbar' }, h('div', { class: 'search' }, icon('search'), search), typeSel,
      h('button', { class: 'btn btn--sm', style: { marginLeft: 'auto' }, onclick: async function () { A.requests = await store().listRequests(); drawTab(); PH.updatePendingBadge(); toast('Queue refreshed.'); } }, 'Refresh')));
    box.appendChild(tableBox);
    drawTable();
  }

  function evalRequest(r) {
    var o = r.options || {}, ctx;
    // this request's own reservation shouldn't count against it
    var reserved = Object.assign({}, A.cat.reserved || {});
    if (r.estGrams > 0 && Core.OPEN_STATUSES.indexOf(r.status) !== -1) { var k = Core.stockKey(o.materialId, o.color); reserved[k] = Math.max(0, (reserved[k] || 0) - r.estGrams); }
    var cat = Object.assign({}, A.cat, { reserved: reserved });
    if (r.type === 'library') {
      var item = A.cat.library.filter(function (i) { return r.item && i.id === r.item.id; })[0];
      ctx = item ? Core.libraryContext(cat, item, r.quantity) : { dims: r.dims, sizes: [{ id: o.sizeId, label: o.sizeLabel, scale: o.scale }], materials: A.cat.materials, printers: A.cat.printers, reserved: reserved };
    } else ctx = Core.customContext(cat, r.dims, o.scale);
    return Core.evaluate(ctx, { sizeId: r.type === 'custom' ? 'custom' : o.sizeId, materialId: o.materialId, colorKey: Core.colorKey(o.color) });
  }

  var ACTION_SETS = {
    review: ['approve', 'changes', 'decline', 'printing'],
    changes: ['approve', 'decline'],
    approved: ['printing', 'complete', 'changes', 'decline'],
    printing: ['complete', 'reopen'],
    completed: ['reopen'], declined: ['reopen'], cancelled: ['reopen']
  };
  var ACTION_UI = {
    approve: ['Approve', 'btn--green', 'check'], changes: ['Suggest Changes', 'btn--orange', 'edit'], decline: ['Decline', 'btn--danger', 'x'],
    printing: ['Start Printing', 'btn--hud', 'cube'], complete: ['Mark Complete', 'btn--green', 'check'], reopen: ['Reopen', '', 'arrow']
  };

  function openRequest(id) {
    var m = modal({ title: id, eyebrow: 'Request review' });
    async function draw() {
      var r = A.requests.filter(function (x) { return x.id === id; })[0];
      if (!r) { m.close(); return; }
      m.scope.forEach(function (v) { try { v.dispose(); } catch (e) { /* noop */ } }); m.scope.length = 0;
      clear(m.body);
      var o = r.options || {}, ev = evalRequest(r);
      m.titleEl.textContent = r.id + ' — ' + (r.item ? r.item.name : r.title);

      // ---- left: media + summary
      var media = h('div', { class: 'media-main' });
      var viewer = null;
      if (r.file) {
        store().fileBlob(r.file).then(function (blob) {
          if (!blob) { media.appendChild(h('div', { class: 'viewer-msg' }, 'File unavailable.')); return; }
          if (!V.canPreview(r.file.name)) { media.appendChild(h('div', { class: 'viewer-msg' }, icon('cube'), h('div', null, 'No preview for this file type — download to inspect.'))); media.querySelector('svg').style.width = '36px'; return; }
          PH.mountModel(media, blob, r.file.name, m.scope).then(function (v) {
            viewer = v; if (!v) return;
            v.setColor(o.colorHex || '#B8BCC2');
            v.setScale(r.dims && v.model.dims.x ? (r.dims.x * (o.scale || 1)) / v.model.dims.x : (o.scale || 1));
            var p = ev.capable[0]; v.setBed(p ? p.bed : null);
            v.hud.textContent = 'MODEL ' + Core.fmtDims(v.model.dims) + (p ? ' · PLATE ' + (p.callsign || p.name) : '');
          });
        });
      } else {
        var item = A.cat.library.filter(function (i) { return r.item && i.id === r.item.id; })[0];
        if (item && item.photos && item.photos.length) media.appendChild(PH.imgRef(item.photos[0], item.name));
        else media.appendChild(PH.blueprintEl(r.dims, 'PH // ' + r.id));
      }
      var fileBar = r.file ? h('div', { class: 'file-line' }, icon('file'), h('span', { class: 'nm' }, r.file.name), h('span', { class: 'sz' }, PH.fmtBytes(r.file.size)),
        PH.canDownload ? h('button', { class: 'btn btn--sm', onclick: function () { PH.downloadRef(r.file); } }, icon('download'), 'Download') : null) : null;

      var kv = h('div', { class: 'kv' },
        h('div', { class: 'k' }, 'Type'), h('div', null, h('span', { class: 'type-badge ' + r.type }, r.type)),
        r.type === 'custom' && r.purpose ? [h('div', { class: 'k' }, 'Purpose'), h('div', { style: { whiteSpace: 'pre-wrap' } }, r.purpose)] : null,
        h('div', { class: 'k' }, 'Size'), h('div', null, (o.sizeLabel || '') + ' — ' + Core.fmtDims(o.finalDims) + (r.type === 'custom' ? ' (' + (r.dimsSource || 'unknown') + ')' : '')),
        h('div', { class: 'k' }, 'Filament'), h('div', null, o.materialName || ''),
        h('div', { class: 'k' }, 'Color'), h('div', null, h('span', { class: 'color-dot', style: { background: o.colorHex || '#888' } }), o.color || ''),
        h('div', { class: 'k' }, 'Quantity'), h('div', null, String(r.quantity || 1)),
        h('div', { class: 'k' }, 'Filament use'), h('div', null, r.gramsUsed ? Core.fmtGrams(r.gramsUsed) + ' used' : r.estGrams ? '~' + Core.fmtGrams(r.estGrams) + ' estimated' + (Core.OPEN_STATUSES.indexOf(r.status) !== -1 ? ' (reserved from stock)' : '') : 'No estimate'),
        r.neededBy ? [h('div', { class: 'k' }, 'Needed by'), h('div', null, PH.fmtDay(r.neededBy))] : null,
        r.notes ? [h('div', { class: 'k' }, 'Notes'), h('div', { style: { whiteSpace: 'pre-wrap' } }, r.notes)] : null,
        h('div', { class: 'k' }, 'Submitted'), h('div', null, PH.fmtDate(r.createdAt)));
      var who = h('div', { class: 'kv' },
        h('div', { class: 'k' }, 'Name'), h('div', null, r.requester.name),
        h('div', { class: 'k' }, 'Email'), h('div', { class: 'row', style: { gap: '8px' } }, PH.canDownload ? h('a', { href: 'mailto:' + r.requester.email + '?subject=' + encodeURIComponent('Print request ' + r.id) }, r.requester.email) : h('span', { class: 'mono' }, r.requester.email), h('button', { class: 'icon-btn', 'aria-label': 'Copy email', title: 'Copy email', onclick: function () { PH.copyText(r.requester.email); } }, icon('copy'))),
        r.requester.unit ? [h('div', { class: 'k' }, 'Unit'), h('div', null, r.requester.unit)] : null,
        r.requester.phone ? [h('div', { class: 'k' }, 'Phone'), h('div', null, r.requester.phone)] : null);

      var left = h('div', { class: 'stack-lg' }, h('div', null, media, fileBar), h('div', { class: 'panel pad' }, h('h4', { style: { marginBottom: '12px' } }, 'Request'), kv), h('div', { class: 'panel pad' }, h('h4', { style: { marginBottom: '12px' } }, 'Requester'), who));

      // ---- right: status, compatibility, actions, log
      var assign = h('select', null, h('option', { value: '' }, '— Unassigned —'), A.cat.printers.map(function (p) {
        var ok = ev.capable.indexOf(p) !== -1;
        return h('option', { value: p.id, selected: r.assignedPrinter === p.id }, (p.callsign ? p.callsign + ' — ' : '') + p.name + (ok ? '  ✓ compatible' : '  ✗ not compatible'));
      }));
      assign.addEventListener('change', function () { act('assign', { printerId: assign.value }); });
      var msg = h('textarea', { placeholder: 'Message to the requester — required for Suggest Changes and Decline. Use "Add internal note" for notes only admins see.', maxlength: 2000 });
      var acts = ACTION_SETS[r.status] || [];
      var usedIn = h('input', { type: 'number', min: 0, step: 1, value: r.estGrams || '', placeholder: 'grams', 'aria-label': 'Filament used in grams' });
      var btns = acts.map(function (a) {
        var u = ACTION_UI[a];
        return h('button', { class: 'btn btn--sm ' + u[1], onclick: function () { act(a, { message: msg.value, grams: a === 'complete' ? usedIn.value : undefined }); } }, icon(u[2]), u[0]);
      });
      btns.push(h('button', { class: 'btn btn--sm', onclick: function () { act('note', { message: msg.value }); } }, icon('plus'), 'Add internal note'));
      var usedRow = acts.indexOf('complete') !== -1 ? h('label', { class: 'f' }, h('span', null, 'Filament used (g) — subtracted from ' + (o.materialName || '') + ' ' + (o.color || '') + ' stock when you mark complete'),
        h('div', { class: 'grams-in' }, usedIn, h('span', { class: 'mono dim' }, r.estGrams ? 'estimate ~' + Core.fmtGrams(r.estGrams) : 'enter the slicer\'s figure'))) : null;

      // live tracking: progress + the assigned printer's camera
      var printer = A.cat.printers.filter(function (x) { return x.id === r.assignedPrinter; })[0];
      var live = null;
      if (r.status === 'printing' || r.status === 'approved') {
        var pr = r.progress || {};
        var pctIn = h('input', { type: 'range', min: 0, max: 100, step: 1, value: pr.percent || 0, 'aria-label': 'Percent complete', style: { flex: '1', accentColor: 'var(--hud)' } });
        var pctOut = h('span', { class: 'mono', style: { width: '44px', textAlign: 'right' } }, (pr.percent || 0) + '%');
        pctIn.addEventListener('input', function () { pctOut.textContent = pctIn.value + '%'; });
        var minsIn = h('input', { type: 'number', min: 0, step: 5, placeholder: 'minutes', value: pr.etaAt && pr.etaAt > Date.now() ? Math.round((pr.etaAt - Date.now()) / 60000) : '', style: { width: '110px' } });
        var cam = printer && printer.camera && printer.camera.url ? PH.cameraPlayer(printer.camera, m.scope).el : null;
        live = h('div', { class: 'panel pad stack live' },
          h('div', { class: 'spread' }, h('h4', { class: 'row', style: { gap: '10px', margin: 0 } }, r.status === 'printing' ? h('span', { class: 'rec' }, 'LIVE') : null, 'Live tracking'),
            printer && printer.camera ? h('span', { class: 'cam-flag' }, 'Camera: ' + ({ public: 'public', requesters: 'requesters see it', admin: 'admin only' })[printer.camera.visibility]) : null),
          r.status === 'printing' ? PH.progressBlock(r.progress) : h('p', { class: 'hint', style: { margin: 0 } }, 'Progress and the camera appear for the requester once you start printing.'),
          r.status === 'printing' ? h('div', { class: 'stack', style: { gap: '10px' } },
            h('div', { class: 'row', style: { flexWrap: 'nowrap' } }, h('span', { class: 'f-label', style: { margin: 0, width: '74px' } }, 'Progress'), pctIn, pctOut),
            h('div', { class: 'row' }, h('span', { class: 'f-label', style: { margin: 0, width: '74px' } }, 'Time left'), minsIn, h('span', { class: 'mono dim' }, 'min'),
              h('button', { class: 'btn btn--sm btn--hud', style: { marginLeft: 'auto' }, onclick: function () {
                var mins = parseFloat(minsIn.value);
                act('progress', { percent: pctIn.value, etaAt: mins > 0 ? Date.now() + mins * 60000 : null });
              } }, 'Update progress'))) : null,
          cam || h('p', { class: 'hint', style: { margin: 0 } }, printer ? 'No camera linked to ' + (printer.callsign || printer.name) + '. Add one under Fleet → Edit printer.' : 'Assign a printer to show its camera here and to requesters.'));
      }

      var log = h('ul', { class: 'timeline' }, r.history.slice().reverse().map(function (e) {
        var s = e.status ? Core.STATUS[e.status] : null;
        return h('li', { class: e.internal ? 'internal' : '', style: { '--c': s ? PH.TONE_VAR[s.tone] : 'var(--gray)' } },
          h('div', null, h('span', { class: 'when' }, PH.fmtDate(e.at)), h('span', { class: 'who' }, e.by === 'admin' ? (e.internal ? 'Admin · internal' : 'Admin') : 'Requester'), s ? h('span', { style: { marginLeft: '8px' } }, PH.statusPill(e.status)) : null),
          e.message ? h('div', { class: 'msg' + (e.by === 'admin' && !e.internal ? ' admin' : '') }, e.message) : null,
          e.file ? h('div', { style: { marginTop: '6px' } }, PH.canDownload ? h('button', { class: 'btn btn--sm', onclick: function () { PH.downloadRef(e.file); } }, icon('download'), e.file.name) : h('span', { class: 'mono dim', style: { fontSize: '12px' } }, 'File: ' + e.file.name)) : null);
      }));

      var compatWarn = (!ev.valid && ['review', 'changes', 'approved'].indexOf(r.status) !== -1)
        ? h('div', { class: 'form-error' }, 'This combination is no longer available with the current fleet / filament stock' + (ev.capable.length ? '' : ' — no capable printer') + '. Consider suggesting changes.') : null;

      var right = h('div', { class: 'stack-lg' },
        h('div', { class: 'spread' }, PH.statusPill(r.status), h('span', { class: 'mono dim', style: { fontSize: '12px' } }, 'Updated ' + PH.fmtAgo(r.updatedAt))),
        PH.sysCheck(ev), compatWarn,
        h('label', { class: 'f' }, h('span', null, 'Assigned printer'), assign),
        live,
        h('div', { class: 'panel pad stack' }, h('h4', null, 'Actions'), msg, usedRow, h('div', { class: 'action-bar' }, btns)),
        h('div', null, h('h4', { style: { marginBottom: '14px' } }, 'Flight log'), log),
        h('div', null, h('button', { class: 'btn btn--danger btn--sm', onclick: async function () {
          if (!(await confirmBox('Delete request ' + r.id + ' permanently?', 'Delete', true))) return;
          try { await store().deleteRequest(r.id); A.requests = A.requests.filter(function (x) { return x.id !== r.id; }); m.close(); drawTab(); PH.updatePendingBadge(); toast('Request deleted.'); }
          catch (e) { toast(e.message, true); }
        } }, icon('trash'), 'Delete request')));

      m.body.appendChild(h('div', { class: 'detail-cols' }, left, right));
    }
    async function act(action, payload) {
      try {
        var up = await store().adminAction(id, Object.assign({ action: action }, payload));
        A.requests = A.requests.map(function (x) { return x.id === id ? up : x; });
        if (action === 'complete') await reload();
        if (action === 'decline' || action === 'reopen' || action === 'approve' || action === 'changes' || action === 'printing') await reload(); // reservations changed
        toast(action === 'assign' ? 'Printer assignment saved.' : action === 'note' ? 'Internal note added.' : action === 'progress' ? 'Progress updated.' :
          action === 'complete' && up.gramsUsed ? 'Completed. ' + Core.fmtGrams(up.gramsUsed) + ' taken out of stock.' : 'Status: ' + Core.STATUS[up.status].label);
        draw(); drawTab(); PH.updatePendingBadge();
      } catch (e) { toast(e.message, true); }
    }
    draw();
  }

  /* ================= LIBRARY ================= */
  function tabLibrary(box) {
    box.appendChild(h('div', { class: 'spread', style: { marginBottom: '18px' } },
      h('p', { class: 'muted', style: { margin: 0 } }, A.cat.library.length + ' prints in the library. Visitors only see size / filament / color options your fleet can run.'),
      h('button', { class: 'btn btn--primary', onclick: function () { editLibrary(null); } }, icon('plus'), 'Add print')));
    if (!A.cat.library.length) { box.appendChild(h('div', { class: 'empty' }, h('h3', null, 'Library is empty'), h('div', null, 'Add your first print to get started.'))); return; }
    A.cat.library.slice().sort(function (a, b) { return a.name.localeCompare(b.name); }).forEach(function (it) {
      var th = h('div', { class: 'thumb' });
      if (it.photos && it.photos.length) th.appendChild(PH.imgRef(it.photos[0], '')); else th.appendChild(PH.blueprintEl(it.dims, ''));
      box.appendChild(h('div', { class: 'list-row' }, th,
        h('div', { class: 'grow' },
          h('div', { class: 'title' }, it.featured ? h('span', { style: { color: 'var(--gold)' } }, '★ ') : null, it.name),
          h('div', { class: 'mono dim', style: { fontSize: '12px' } }, (it.category || 'Other') + ' · ' + Core.fmtDims(it.dims) + ' · ' + (it.sizes || []).length + ' size(s) · ' + (it.timesPrinted || 0) + '× printed'),
          h('div', { class: 'tags', style: { marginTop: '6px' } }, (it.materials || []).map(function (id) { var mt = A.cat.materials.filter(function (x) { return x.id === id; })[0]; return mt ? h('span', { class: 'tag' }, mt.name) : null; }))),
        h('button', { class: 'btn btn--sm', onclick: function () { editLibrary(it); } }, icon('edit'), 'Edit')));
    });
  }

  function editLibrary(orig) {
    var it = orig ? clone(orig) : { name: '', category: '', description: '', dims: { x: '', y: '', z: '' }, sizes: [{ id: 'std', label: 'Standard', scale: 1 }], materials: A.cat.materials.map(function (x) { return x.id; }), printTime: '', featured: false, timesPrinted: 0, photos: [], model: null };
    var m = modal({ title: orig ? 'Edit print' : 'Add print', eyebrow: 'Library', size: 'md', foot: true });
    var cats = Array.from(new Set(A.cat.library.map(function (i) { return i.category; }).filter(Boolean)));
    var dl = h('datalist', { id: 'catlist' }, cats.map(function (c) { return h('option', { value: c }); }));
    var f = {
      name: h('input', { type: 'text', value: it.name, maxlength: 120 }),
      category: h('input', { type: 'text', value: it.category || '', list: 'catlist', maxlength: 60 }),
      description: h('textarea', { value: it.description || '', maxlength: 2000 }),
      x: h('input', { type: 'number', min: 0.1, step: 0.1, value: it.dims.x }),
      y: h('input', { type: 'number', min: 0.1, step: 0.1, value: it.dims.y }),
      z: h('input', { type: 'number', min: 0.1, step: 0.1, value: it.dims.z }),
      printTime: h('input', { type: 'text', value: it.printTime || '', placeholder: 'e.g. 3h 10m' }),
      grams: h('input', { type: 'number', min: 0, step: 1, value: it.filamentGrams || '', placeholder: 'from your slicer' }),
      times: h('input', { type: 'number', min: 0, step: 1, value: it.timesPrinted || 0 }),
      featured: h('input', { type: 'checkbox', checked: !!it.featured })
    };
    f.category.setAttribute('list', 'catlist');
    var sizeBox = h('div', { class: 'size-rows' });
    function curDims() { return { x: num(f.x.value), y: num(f.y.value), z: num(f.z.value) }; }
    function drawSizes() {
      clear(sizeBox);
      it.sizes.forEach(function (s, i) {
        var lab = h('input', { type: 'text', value: s.label, placeholder: 'Label', maxlength: 30 });
        var sc = h('input', { type: 'number', min: 5, max: 1000, step: 1, value: Math.round(s.scale * 100), 'aria-label': 'Scale %' });
        var dimsOut = h('span', { class: 'mono dim size-dims', style: { fontSize: '12px' } }, Core.fmtDims(Core.scaled(curDims(), s.scale)));
        lab.addEventListener('input', function () { s.label = lab.value; });
        sc.addEventListener('input', function () { s.scale = num(sc.value) / 100; dimsOut.textContent = Core.fmtDims(Core.scaled(curDims(), s.scale)); });
        sizeBox.appendChild(h('div', { class: 'size-row' }, lab, h('div', { class: 'row', style: { flexWrap: 'nowrap', gap: '4px' } }, sc, h('span', { class: 'mono dim' }, '%')), dimsOut,
          h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Remove size', onclick: function () { it.sizes.splice(i, 1); drawSizes(); } }, icon('trash'))));
      });
    }
    [f.x, f.y, f.z].forEach(function (inp) { inp.addEventListener('input', drawSizes); });
    var matBox = h('div', { class: 'checks' }, A.cat.materials.map(function (mt) {
      var cb = h('input', { type: 'checkbox', checked: it.materials.indexOf(mt.id) !== -1 });
      cb.addEventListener('change', function () { it.materials = cb.checked ? it.materials.concat(mt.id) : it.materials.filter(function (x) { return x !== mt.id; }); });
      return h('label', { class: 'check' }, cb, mt.name);
    }));
    var photoBox = h('div', { class: 'img-grid' });
    var photoIn = h('input', { type: 'file', accept: 'image/*', multiple: true, class: 'sr-only' });
    function drawPhotos() {
      clear(photoBox);
      it.photos.forEach(function (p, i) {
        photoBox.appendChild(h('div', { class: 'im', title: i === 0 ? 'Cover photo' : '' }, PH.imgRef(p, ''), h('button', { type: 'button', 'aria-label': 'Remove photo', onclick: function () { it.photos.splice(i, 1); drawPhotos(); } }, '×')));
      });
      photoBox.appendChild(h('button', { class: 'btn btn--sm', type: 'button', onclick: function () { photoIn.click(); } }, icon('upload'), 'Add photos'));
    }
    photoIn.addEventListener('change', async function () {
      for (var i = 0; i < photoIn.files.length; i++) {
        try { it.photos.push(await store().uploadFile(photoIn.files[i], { public: true })); } catch (e) { toast(e.message, true); }
      }
      photoIn.value = ''; drawPhotos();
    });
    var modelBox = h('div');
    var modelIn = h('input', { type: 'file', accept: '.stl,.obj,.3mf', class: 'sr-only' });
    function drawModel() {
      clear(modelBox);
      if (it.model) {
        modelBox.appendChild(h('div', { class: 'file-line' }, icon('cube'), h('span', { class: 'nm' }, it.model.name), h('span', { class: 'sz' }, PH.fmtBytes(it.model.size))));
        modelBox.appendChild(h('div', { class: 'row', style: { marginTop: '8px' } },
          h('button', { class: 'btn btn--sm btn--hud', type: 'button', onclick: async function () {
            try {
              var blob = await store().fileBlob(it.model); var md = await V.parseModel(await blob.arrayBuffer(), it.model.name);
              f.x.value = md.dims.x; f.y.value = md.dims.y; f.z.value = md.dims.z; drawSizes(); toast('Dimensions set from model: ' + Core.fmtDims(md.dims));
            } catch (e) { toast(e.message, true); }
          } }, 'Use model dimensions'),
          h('button', { class: 'btn btn--sm btn--hud', type: 'button', onclick: async function () {
            try {
              var blob = await store().fileBlob(it.model); var md = await V.parseModel(await blob.arrayBuffer(), it.model.name);
              var mat = A.cat.materials.filter(function (x) { return it.materials.indexOf(x.id) !== -1; })[0];
              var est = Core.estimateGrams(md.volume, mat ? mat.density : 1.24, 1, 1);
              if (est) { f.grams.value = est; toast('Estimated ~' + Core.fmtGrams(est) + ' per print from the model volume. Replace with your slicer\'s figure if you have it.'); }
            } catch (e) { toast(e.message, true); }
          } }, 'Estimate filament from model'),
          h('button', { class: 'btn btn--sm btn--danger', type: 'button', onclick: function () { it.model = null; drawModel(); } }, 'Remove')));
      } else modelBox.appendChild(h('button', { class: 'btn btn--sm', type: 'button', onclick: function () { modelIn.click(); } }, icon('upload'), 'Attach STL / 3MF / OBJ'));
    }
    modelIn.addEventListener('change', async function () {
      var file = modelIn.files[0]; if (!file) return;
      try {
        it.model = await store().uploadFile(file, { public: true });
        try { var md = await V.parseModel(await file.arrayBuffer(), file.name); if (!num(f.x.value)) { f.x.value = md.dims.x; f.y.value = md.dims.y; f.z.value = md.dims.z; drawSizes(); } } catch (e) { /* preview optional */ }
      } catch (e) { toast(e.message, true); }
      modelIn.value = ''; drawModel();
    });
    var err = h('div', { class: 'form-error hidden' });

    m.body.appendChild(h('div', { class: 'stack-lg' }, dl,
      h('div', { class: 'grid-2' }, h('label', { class: 'f' }, h('span', { class: 'req' }, 'Name'), f.name), h('label', { class: 'f' }, h('span', null, 'Category'), f.category)),
      h('label', { class: 'f' }, h('span', null, 'Description'), f.description),
      h('div', { class: 'editor-section' }, h('h4', null, 'Base dimensions (mm, as printed at 100%)'),
        h('div', { class: 'grid-3' }, h('label', { class: 'f' }, h('span', { class: 'req' }, 'X'), f.x), h('label', { class: 'f' }, h('span', { class: 'req' }, 'Y'), f.y), h('label', { class: 'f' }, h('span', { class: 'req' }, 'Z (height)'), f.z))),
      h('div', { class: 'editor-section' }, h('h4', null, 'Size options'), sizeBox,
        h('button', { class: 'btn btn--sm', type: 'button', style: { marginTop: '10px' }, onclick: function () { it.sizes.push({ id: 's' + Date.now().toString(36), label: '', scale: 1 }); drawSizes(); } }, icon('plus'), 'Add size'),
        h('p', { class: 'hint', style: { marginBottom: 0 } }, 'Sizes too big for every printer are shown disabled to visitors automatically.')),
      h('div', { class: 'editor-section' }, h('h4', null, 'Allowed filaments'), matBox),
      h('div', { class: 'grid-2' }, h('label', { class: 'f' }, h('span', null, 'Filament per print (g, at 100%)'), f.grams), h('label', { class: 'f' }, h('span', null, 'Typical print time'), f.printTime)),
      h('p', { class: 'hint', style: { margin: '-12px 0 0' } }, 'Used to reserve stock and block colors that don\'t have enough left. Larger sizes scale it by volume (e.g. 150% ≈ 3.4×).'),
      h('div', { class: 'grid-2' }, h('label', { class: 'f' }, h('span', null, 'Times printed'), f.times),
        h('label', { class: 'check', style: { alignSelf: 'end', paddingBottom: '10px' } }, f.featured, 'Featured')),
      h('div', { class: 'editor-section' }, h('h4', null, 'Photos'), photoIn, photoBox, h('p', { class: 'hint', style: { marginBottom: 0 } }, 'The first photo is the cover image.')),
      h('div', { class: 'editor-section' }, h('h4', null, '3D model (optional — enables the 3D preview)'), modelIn, modelBox),
      err));
    drawSizes(); drawPhotos(); drawModel();

    if (orig) m.foot.appendChild(h('button', { class: 'btn btn--danger', style: { marginRight: 'auto' }, onclick: async function () {
      if (!(await confirmBox('Remove "' + orig.name + '" from the library? Existing requests keep their details.', 'Remove', true))) return;
      try { await store().deleteItem('library', orig.id); await reload(); m.close(); drawTab(); toast('Removed from library.'); } catch (e) { toast(e.message, true); }
    } }, icon('trash'), 'Delete'));
    m.foot.appendChild(h('button', { class: 'btn', onclick: function () { m.close(); } }, 'Cancel'));
    m.foot.appendChild(h('button', { class: 'btn btn--primary', onclick: async function () {
      err.classList.add('hidden');
      it.name = f.name.value.trim(); it.category = f.category.value.trim(); it.description = f.description.value.trim();
      it.dims = curDims(); it.printTime = f.printTime.value.trim(); it.filamentGrams = Math.max(0, Math.round(num(f.grams.value))) || null; it.timesPrinted = Math.max(0, parseInt(f.times.value, 10) || 0); it.featured = f.featured.checked;
      it.sizes = it.sizes.filter(function (s) { return s.label && s.scale > 0; });
      var errs = [];
      if (!it.name) errs.push('Name is required.');
      if (!Core.hasDims(it.dims)) errs.push('Enter all three base dimensions.');
      if (!it.sizes.length) errs.push('Add at least one size option.');
      if (!it.materials.length) errs.push('Allow at least one filament.');
      if (errs.length) { err.textContent = errs.join(' '); err.classList.remove('hidden'); drawSizes(); return; }
      try { await store().saveItem('library', it); await reload(); m.close(); drawTab(); toast('Library saved.'); } catch (e) { err.textContent = e.message; err.classList.remove('hidden'); }
    } }, 'Save print'));
  }

  /* ================= FLEET ================= */
  function tabFleet(box) {
    box.appendChild(h('div', { class: 'spread', style: { marginBottom: '18px' } },
      h('p', { class: 'muted', style: { margin: 0 } }, 'Grounded printers are excluded from request options. Maintenance and printing printers still count as available.'),
      h('button', { class: 'btn btn--primary', onclick: function () { editPrinter(null); } }, icon('plus'), 'Add printer')));
    if (!A.cat.printers.length) { box.appendChild(h('div', { class: 'empty' }, h('h3', null, 'No printers yet'), h('div', null, 'Add a printer so requests can be matched to it.'))); return; }
    A.cat.printers.forEach(function (p) {
      var stSel = h('select', { style: { width: 'auto' }, 'aria-label': 'Status' }, Object.keys(Core.PRINTER_STATUS).map(function (k) { return h('option', { value: k, selected: p.status === k }, Core.PRINTER_STATUS[k].label); }));
      stSel.addEventListener('change', async function () {
        var c = clone(p); c.status = stSel.value;
        try { await store().saveItem('printers', c); await reload(); drawTab(); toast((p.callsign || p.name) + ': ' + Core.PRINTER_STATUS[c.status].label); } catch (e) { toast(e.message, true); }
      });
      var th = h('div', { class: 'thumb' });
      if (p.photo) th.appendChild(PH.imgRef(p.photo, '')); else th.appendChild(h('div', { class: 'viewer-msg', style: { position: 'static', height: '100%', padding: '4px' } }, icon('cube')));
      var sv = th.querySelector('svg'); if (sv) sv.style.width = '26px';
      box.appendChild(h('div', { class: 'list-row' }, th,
        h('div', { class: 'grow' },
          h('div', { class: 'mono', style: { color: 'var(--hud)', fontSize: '12px', letterSpacing: '0.16em' } }, p.callsign || '—'),
          h('div', { class: 'title' }, p.name),
          h('div', { class: 'mono dim', style: { fontSize: '12px' } }, Core.fmtDims(p.bed) + ' · ' + (p.nozzles || []).join('/') + ' mm ' + (p.nozzleMaterial || '') + ' · ' + (p.materials || []).length + ' filaments'),
          p.camera && p.camera.url ? h('div', { class: 'cam-flag', style: { marginTop: '4px' } }, h('span', { class: 'rec' }, ''), 'Camera linked · ' + ({ public: 'public', requesters: 'requesters', admin: 'admin only' })[p.camera.visibility || 'requesters']) : null),
        PH.printerPill(p.status), stSel,
        h('button', { class: 'btn btn--sm', onclick: function () { editPrinter(p); } }, icon('edit'), 'Edit')));
    });
  }

  function editPrinter(orig) {
    var p = orig ? clone(orig) : { name: '', callsign: '', status: 'ready', bed: { x: 256, y: 256, z: 256 }, nozzles: [0.4], nozzleMaterial: 'Brass', maxHotend: 300, maxBed: 100, enclosed: false, extruder: 'Direct Drive', multiMaterial: 1, materials: [], location: '', notes: '', photo: null, camera: null };
    var cam0 = p.camera || {};
    var m = modal({ title: orig ? 'Edit printer' : 'Add printer', eyebrow: 'Fleet', size: 'md', foot: true });
    var f = {
      name: h('input', { type: 'text', value: p.name, maxlength: 80, placeholder: 'Make & model' }),
      callsign: h('input', { type: 'text', value: p.callsign || '', maxlength: 30, placeholder: 'e.g. RAPTOR-01', style: { textTransform: 'uppercase' } }),
      status: h('select', null, Object.keys(Core.PRINTER_STATUS).map(function (k) { return h('option', { value: k, selected: p.status === k }, Core.PRINTER_STATUS[k].label); })),
      location: h('input', { type: 'text', value: p.location || '', maxlength: 80 }),
      bx: h('input', { type: 'number', min: 1, value: p.bed.x }), by: h('input', { type: 'number', min: 1, value: p.bed.y }), bz: h('input', { type: 'number', min: 1, value: p.bed.z }),
      nozzles: h('input', { type: 'text', value: (p.nozzles || []).join(', '), placeholder: '0.4, 0.6' }),
      nozzleMaterial: h('select', null, ['Brass', 'Hardened Steel', 'Stainless Steel', 'Ruby', 'Tungsten Carbide', 'Other'].map(function (n) { return h('option', { value: n, selected: p.nozzleMaterial === n }, n); })),
      maxHotend: h('input', { type: 'number', min: 0, value: p.maxHotend }), maxBed: h('input', { type: 'number', min: 0, value: p.maxBed }),
      enclosed: h('input', { type: 'checkbox', checked: !!p.enclosed }),
      extruder: h('select', null, ['Direct Drive', 'Bowden'].map(function (n) { return h('option', { value: n, selected: p.extruder === n }, n); })),
      multi: h('input', { type: 'number', min: 1, max: 32, value: p.multiMaterial || 1 }),
      notes: h('textarea', { value: p.notes || '', maxlength: 1000, placeholder: 'Only admins see this' }),
      camType: h('select', null, Object.keys(Core.CAMERA_TYPES).map(function (k) { return h('option', { value: k, selected: (cam0.type || 'mjpeg') === k }, Core.CAMERA_TYPES[k]); })),
      camUrl: h('input', { type: 'text', value: cam0.url || '', maxlength: 1000, placeholder: 'https://camera.example/stream.m3u8', spellcheck: false, autocomplete: 'off' }),
      camLabel: h('input', { type: 'text', value: cam0.label || '', maxlength: 60, placeholder: 'e.g. Bay 1 overhead' }),
      camVis: h('select', null, [['requesters', 'Requesters while their print is running'], ['public', 'Everyone (Fleet page + Track)'], ['admin', 'Admins only']].map(function (o) { return h('option', { value: o[0], selected: (cam0.visibility || 'requesters') === o[0] }, o[1]); })),
      camRefresh: h('input', { type: 'number', min: 2, max: 300, value: cam0.refresh || 10 })
    };
    var camPreview = h('div');
    function camDraft() { return { type: f.camType.value, url: f.camUrl.value.trim(), label: f.camLabel.value.trim(), visibility: f.camVis.value, refresh: f.camRefresh.value }; }
    function syncCamFields() { f.camRefresh.closest('label').classList.toggle('hidden', f.camType.value !== 'snapshot'); }
    f.camType.addEventListener('change', syncCamFields);
    function specs() {
      return { maxHotend: num(f.maxHotend.value), maxBed: num(f.maxBed.value), enclosed: f.enclosed.checked, nozzleMaterial: f.nozzleMaterial.value, extruder: f.extruder.value };
    }
    var matBox = h('div', { class: 'stack', style: { gap: '8px' } });
    function drawMats() {
      clear(matBox);
      var sp = specs();
      A.cat.materials.forEach(function (mt) {
        var cb = h('input', { type: 'checkbox', checked: p.materials.indexOf(mt.id) !== -1 });
        var issues = Core.hardwareIssues(sp, mt);
        cb.addEventListener('change', function () { p.materials = cb.checked ? p.materials.concat(mt.id) : p.materials.filter(function (x) { return x !== mt.id; }); drawMats(); });
        matBox.appendChild(h('div', { class: 'row', style: { gap: '12px' } }, h('label', { class: 'check', style: { minWidth: '110px' } }, cb, mt.name),
          issues.length ? h('span', { class: 'warn' }, (cb.checked ? '⚠ ' : '') + issues.join(' · ')) : h('span', { class: 'mono dim', style: { fontSize: '12px' } }, 'specs OK')));
      });
    }
    [f.maxHotend, f.maxBed, f.enclosed, f.nozzleMaterial, f.extruder].forEach(function (el) { el.addEventListener('change', drawMats); el.addEventListener('input', drawMats); });
    var photoBox = h('div');
    var photoIn = h('input', { type: 'file', accept: 'image/*', class: 'sr-only' });
    function drawPhoto() {
      clear(photoBox);
      var g = h('div', { class: 'img-grid' });
      if (p.photo) g.appendChild(h('div', { class: 'im' }, PH.imgRef(p.photo, ''), h('button', { type: 'button', 'aria-label': 'Remove photo', onclick: function () { p.photo = null; drawPhoto(); } }, '×')));
      g.appendChild(h('button', { class: 'btn btn--sm', type: 'button', onclick: function () { photoIn.click(); } }, icon('upload'), p.photo ? 'Replace photo' : 'Add photo'));
      photoBox.appendChild(g);
    }
    photoIn.addEventListener('change', async function () { if (!photoIn.files[0]) return; try { p.photo = await store().uploadFile(photoIn.files[0], { public: true }); } catch (e) { toast(e.message, true); } photoIn.value = ''; drawPhoto(); });
    var err = h('div', { class: 'form-error hidden' });

    m.body.appendChild(h('div', { class: 'stack-lg' },
      h('div', { class: 'grid-2' }, h('label', { class: 'f' }, h('span', { class: 'req' }, 'Printer (make & model)'), f.name), h('label', { class: 'f' }, h('span', null, 'Callsign'), f.callsign)),
      h('div', { class: 'grid-2' }, h('label', { class: 'f' }, h('span', null, 'Status'), f.status), h('label', { class: 'f' }, h('span', null, 'Location'), f.location)),
      h('div', { class: 'editor-section' }, h('h4', null, 'Build volume (mm)'),
        h('div', { class: 'grid-3' }, h('label', { class: 'f' }, h('span', { class: 'req' }, 'Bed X'), f.bx), h('label', { class: 'f' }, h('span', { class: 'req' }, 'Bed Y'), f.by), h('label', { class: 'f' }, h('span', { class: 'req' }, 'Max Z'), f.bz))),
      h('div', { class: 'editor-section' }, h('h4', null, 'Hardware'),
        h('div', { class: 'stack' },
          h('div', { class: 'grid-2' }, h('label', { class: 'f' }, h('span', null, 'Nozzle sizes (mm, comma separated)'), f.nozzles), h('label', { class: 'f' }, h('span', null, 'Nozzle material'), f.nozzleMaterial)),
          h('div', { class: 'grid-3' }, h('label', { class: 'f' }, h('span', null, 'Max hotend °C'), f.maxHotend), h('label', { class: 'f' }, h('span', null, 'Max bed °C'), f.maxBed), h('label', { class: 'f' }, h('span', null, 'Extruder'), f.extruder)),
          h('div', { class: 'grid-2' }, h('label', { class: 'f' }, h('span', null, 'Multi-color slots (1 = single)'), f.multi), h('label', { class: 'check', style: { alignSelf: 'end', paddingBottom: '10px' } }, f.enclosed, 'Enclosed chamber')))),
      h('div', { class: 'editor-section' },
        h('div', { class: 'spread', style: { marginBottom: '12px' } }, h('h4', { style: { margin: 0 } }, 'Filaments this printer runs'),
          h('button', { class: 'btn btn--sm btn--hud', type: 'button', onclick: function () {
            var sp = specs(); p.materials = A.cat.materials.filter(function (mt) { return !Core.hardwareIssues(sp, mt).length; }).map(function (mt) { return mt.id; }); drawMats(); toast('Selected every filament the specs support.');
          } }, 'Auto-select from specs')),
        matBox, h('p', { class: 'hint', style: { marginBottom: 0 } }, 'Only checked filaments are offered for this printer. Warnings are based on the hardware specs above.')),
      h('div', { class: 'editor-section' }, h('h4', null, 'Photo'), photoIn, photoBox),
      h('div', { class: 'editor-section stack' }, h('h4', { style: { margin: 0 } }, 'Live camera (optional)'),
        h('div', { class: 'grid-2' }, h('label', { class: 'f' }, h('span', null, 'Feed type'), f.camType), h('label', { class: 'f' }, h('span', null, 'Who can watch'), f.camVis)),
        h('label', { class: 'f' }, h('span', null, 'Stream or page URL'), f.camUrl),
        h('div', { class: 'grid-2' }, h('label', { class: 'f' }, h('span', null, 'Label'), f.camLabel), h('label', { class: 'f' }, h('span', null, 'Refresh every (seconds)'), f.camRefresh)),
        h('div', { class: 'row' },
          h('button', { class: 'btn btn--sm btn--hud', type: 'button', onclick: function () {
            m.scope.forEach(function (v) { try { v.dispose(); } catch (e) { /* noop */ } }); m.scope.length = 0;
            var c = Core.cleanCamera(camDraft());
            clear(camPreview);
            if (!c) { toast('Enter a URL that starts with http:// or https://', true); return; }
            camPreview.appendChild(PH.cameraPlayer(c, m.scope).el);
          } }, 'Test feed'),
          h('button', { class: 'btn btn--sm', type: 'button', onclick: function () { f.camUrl.value = ''; clear(camPreview); m.scope.forEach(function (v) { try { v.dispose(); } catch (e) { /* noop */ } }); m.scope.length = 0; } }, 'Remove camera')),
        camPreview,
        h('div', { class: 'hint', style: { lineHeight: '1.6' } },
          h('div', null, h('b', null, 'OctoPrint / Klipper / most IP cameras: '), 'use MJPEG (e.g. http://printer.local/webcam/?action=stream) or a snapshot URL.'),
          h('div', null, h('b', null, 'HLS or MP4 streams: '), 'choose Video stream. Chrome loads a small player from cdnjs for .m3u8 links.'),
          h('div', null, h('b', null, 'Ring: '), 'Ring has no public stream URL. Either choose Link only (opens the Ring app or ring.com, so viewers need Ring shared access), or restream it with Scrypted or Home Assistant + go2rtc and paste the MJPEG/HLS URL or player page here.'),
          h('div', null, h('b', null, 'HTTPS sites '), 'can only show cameras that are also served over HTTPS.'))),
      h('label', { class: 'f' }, h('span', null, 'Internal notes'), f.notes),
      err));
    drawMats(); drawPhoto(); syncCamFields();

    if (orig) m.foot.appendChild(h('button', { class: 'btn btn--danger', style: { marginRight: 'auto' }, onclick: async function () {
      if (!(await confirmBox('Remove ' + (orig.callsign || orig.name) + ' from the fleet?', 'Remove', true))) return;
      try { await store().deleteItem('printers', orig.id); await reload(); m.close(); drawTab(); toast('Printer removed.'); } catch (e) { toast(e.message, true); }
    } }, icon('trash'), 'Delete'));
    m.foot.appendChild(h('button', { class: 'btn', onclick: function () { m.close(); } }, 'Cancel'));
    m.foot.appendChild(h('button', { class: 'btn btn--primary', onclick: async function () {
      err.classList.add('hidden');
      var sp = specs();
      Object.assign(p, sp, {
        name: f.name.value.trim(), callsign: f.callsign.value.trim().toUpperCase(), status: f.status.value, location: f.location.value.trim(),
        bed: { x: num(f.bx.value), y: num(f.by.value), z: num(f.bz.value) },
        nozzles: f.nozzles.value.split(/[,\s]+/).map(parseFloat).filter(function (n) { return n > 0; }),
        multiMaterial: Math.max(1, parseInt(f.multi.value, 10) || 1), notes: f.notes.value.trim()
      });
      var errs = [];
      var cd = camDraft();
      p.camera = cd.url ? Core.cleanCamera(cd) : null;
      if (cd.url && !p.camera) errs.push('Camera URL must start with http:// or https://.');
      if (!p.name) errs.push('Printer name is required.');
      if (!Core.hasDims(p.bed)) errs.push('Enter the full build volume.');
      if (errs.length) { err.textContent = errs.join(' '); err.classList.remove('hidden'); return; }
      try { await store().saveItem('printers', p); await reload(); m.close(); drawTab(); toast('Printer saved.'); } catch (e) { err.textContent = e.message; err.classList.remove('hidden'); }
    } }, 'Save printer'));
  }

  /* ================= FILAMENT ================= */
  var UNKNOWN_BRAND = '[Unknown brand]';
  var VARIANT_HINTS = ['Basic', 'Matte', 'Silk', 'Silk+', 'Pro', 'High Speed', 'Metal', 'Marble', 'Glow', 'Wood', 'Translucent', 'CF', 'GF'];
  function byName(a, b) { return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0; }
  function brandOf(id) { return (A.cat.brands || []).filter(function (b) { return b.id === id; })[0] || null; }
  function productOf(id) { return (A.cat.products || []).filter(function (p) { return p.id === id; })[0] || null; }
  function entryTitle(e) {
    var b = brandOf(e.brandId), p = productOf(e.productId);
    return b ? b.name + (p ? ' ' + p.name : '') : UNKNOWN_BRAND;
  }
  function entryLive(e) { var g = Core.colorGrams(e); return g === null ? !!e.inStock : g > 0; }
  /* one page per material; CF-type variants live on their base material's page */
  function pageMats() { return A.cat.materials.filter(function (m) { return !m.baseId || !A.cat.materials.some(function (x) { return x.id === m.baseId; }); }); }
  function baseOf(mat) { return (mat.baseId && A.cat.materials.filter(function (x) { return x.id === mat.baseId; })[0]) || mat; }
  function pageItems(base) {
    var out = [];
    [base].concat(A.cat.materials.filter(function (m) { return m.baseId === base.id; })).forEach(function (m) {
      (m.colors || []).forEach(function (e) { out.push({ mat: m, entry: e, variant: m === base ? (e.variant || 'Basic') : (m.variantName || m.name) }); });
    });
    return out;
  }
  function variantOrder(a, b) { if (a === 'Basic') return -1; if (b === 'Basic') return 1; return a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0; }
  function totalGrams(items) { var t = 0, tr = false; items.forEach(function (x) { var g = Core.colorGrams(x.entry); if (g !== null) { t += g; tr = true; } }); return tr ? t : null; }
  function openMatPage(id) { A.matPage = id; A.matTab = null; drawTab(); window.scrollTo(0, 0); }

  function tabFilament(box) {
    var prod = A.prodPage ? (A.cat.products || []).filter(function (p) { return p.id === A.prodPage; })[0] : null;
    if (!prod) A.prodPage = null;
    if (prod) return productPage(box, prod);
    var base = A.matPage ? pageMats().filter(function (m) { return m.id === A.matPage; })[0] : null;
    if (!base) A.matPage = null;
    if (base) return materialPage(box, base);

    var low = PH.lowLevel(), reserved = A.cat.reserved || {}, lows = [];
    A.cat.materials.forEach(function (mt) {
      Core.colorGroups(mt).forEach(function (cl) {
        var g = Core.availableGrams(mt, cl, reserved), onHand = Core.colorGrams(cl);
        if (g === null || !(onHand > 0) || g >= low) return;
        var res = reserved[Core.stockKey(mt.id, cl)] || 0;
        lows.push(h('button', { class: 'stock-chip', type: 'button', title: 'Open ' + baseOf(mt).name, onclick: function () { openMatPage(baseOf(mt).id); } },
          swatch(cl.hex), mt.name + ' ' + cl.name, PH.spoolGauge(g),
          h('span', { class: 'amt ' + PH.stockTone(g) }, g <= 0 ? 'all reserved' : Core.fmtGrams(g) + (res ? ' · ' + Core.fmtGrams(res) + ' reserved' : ''))));
      });
    });
    box.appendChild(h('div', { class: 'spread', style: { marginBottom: '18px' } },
      h('p', { class: 'muted', style: { margin: 0, maxWidth: '62ch' } }, 'One page per material, with a tab for each kind you have in stock. Requests reserve filament when submitted; finished prints subtract what was used; orders add it when they arrive.'),
      h('div', { class: 'row' },
        h('button', { class: 'btn btn--sm', onclick: function () { logOrder(); } }, icon('plus'), 'Log order'),
        h('button', { class: 'btn btn--sm', onclick: function () { pasteEmail(); } }, icon('file'), 'Paste order email'),
        h('a', { class: 'btn btn--sm btn--hud', href: '#labels' }, 'Print QR labels'),
        h('button', { class: 'btn btn--primary btn--sm', onclick: function () { entryModal(null, null); } }, icon('plus'), 'Add filament'))));
    if (lows.length) box.appendChild(h('div', { class: 'stock-alert' }, h('b', null, 'Low stock (under ' + Core.fmtGrams(low) + ')'), h('div', null, lows)));
    ordersPanel(box);
    pageMats().forEach(function (mt) {
      var items = pageItems(mt), live = items.filter(function (x) { return entryLive(x.entry); }), tot = totalGrams(live);
      var vars = []; live.forEach(function (x) { if (vars.indexOf(x.variant) === -1) vars.push(x.variant); }); vars.sort(variantOrder);
      var flags = [];
      if (mt.enclosure) flags.push('Enclosure'); if (mt.abrasive) flags.push('Abrasive'); if (mt.flexible) flags.push('Flexible');
      var runners = A.cat.printers.filter(function (p) { return Core.runs(p, mt); }).length;
      box.appendChild(h('button', { class: 'list-row mat-card', type: 'button', onclick: function () { openMatPage(mt.id); } },
        h('div', { style: { width: '130px', flex: 'none' } }, h('div', { class: 'mat-name', style: { fontSize: '20px' } }, mt.name),
          h('div', { class: 'mono dim', style: { fontSize: '11.5px' } }, mt.nozzleTemp + '° / ' + mt.bedTemp + '°'),
          tot !== null ? h('div', { class: 'mat-total', style: { fontSize: '12px' } }, Core.fmtGrams(tot) + ' on hand') : null,
          flags.length ? h('div', { class: 'flags' }, flags.map(function (x) { return h('span', { class: 'flag' }, x); })) : null),
        h('div', { class: 'grow' },
          h('div', { class: 'mono', style: { fontSize: '12.5px' } }, vars.length ? vars.join(' · ') : 'Nothing in stock'),
          h('div', { class: 'mono dim', style: { fontSize: '11.5px', marginTop: '6px' } }, live.length + ' color' + (live.length === 1 ? '' : 's') + ' in stock · ' + runners + ' active printer(s) run this')),
        h('span', { class: 'mono dim' }, 'Open ›')));
    });
    box.appendChild(h('div', { style: { marginTop: '12px' } }, h('button', { class: 'btn btn--sm', onclick: function () { editMaterial(null); } }, icon('plus'), 'New material type')));
    profilesPanel(box);
    brandsPanel(box);
  }

  function materialPage(box, base) {
    var items = pageItems(base);
    var live = items.filter(function (x) { return entryLive(x.entry); });
    var used = items.filter(function (x) { return !entryLive(x.entry); });
    var variants = []; live.forEach(function (x) { if (variants.indexOf(x.variant) === -1) variants.push(x.variant); }); variants.sort(variantOrder);
    var tab = A.matTab;
    if (tab !== '__used' && variants.indexOf(tab) === -1) tab = variants[0] || (used.length ? '__used' : null);
    A.matTab = tab;

    box.appendChild(h('div', { class: 'crumbs mono' },
      h('button', { class: 'linkish', type: 'button', onclick: function () { A.matPage = null; A.matTab = null; drawTab(); } }, 'Filament'),
      h('span', { class: 'dim' }, '  ›  '), base.name));
    var flags = [];
    if (base.enclosure) flags.push('Enclosure'); if (base.abrasive) flags.push('Abrasive'); if (base.flexible) flags.push('Flexible');
    box.appendChild(h('div', { class: 'spread', style: { margin: '10px 0 18px' } },
      h('div', null, h('div', { class: 'mat-name', style: { fontSize: '32px' } }, base.name),
        flags.length ? h('div', { class: 'flags' }, flags.map(function (x) { return h('span', { class: 'flag' }, x); })) : null),
      h('div', { class: 'row' },
        h('button', { class: 'btn btn--sm', onclick: function () { editMaterial(base); } }, icon('edit'), 'Edit material'),
        h('button', { class: 'btn btn--primary btn--sm', onclick: function () { entryModal(base, null); } }, icon('plus'), 'Add filament'))));

    var tabs = h('div', { class: 'tabs', role: 'tablist' });
    variants.forEach(function (v) {
      tabs.appendChild(h('button', { type: 'button', role: 'tab', class: tab === v ? 'on' : '', onclick: function () { A.matTab = v; drawTab(); } }, v));
    });
    tabs.appendChild(h('span', { style: { flex: 1 } }));
    tabs.appendChild(h('button', { type: 'button', role: 'tab', class: tab === '__used' ? 'on' : '', onclick: function () { A.matTab = '__used'; drawTab(); } },
      'Colors used before' + (used.length ? ' (' + used.length + ')' : '')));
    box.appendChild(tabs);

    var list = tab === '__used' ? used : live.filter(function (x) { return x.variant === tab; });
    list.sort(function (a, b) { return entryTitle(a.entry).toLowerCase() < entryTitle(b.entry).toLowerCase() ? -1 : entryTitle(a.entry).toLowerCase() > entryTitle(b.entry).toLowerCase() ? 1 : a.entry.name.toLowerCase() < b.entry.name.toLowerCase() ? -1 : 1; });
    if (!list.length) {
      box.appendChild(h('p', { class: 'hint' }, tab === '__used'
        ? 'Colors that run out wait here. Add a spool to bring one back.'
        : 'Nothing in stock yet. Use “Add filament” to log your first spool.'));
    }
    list.forEach(function (x) { box.appendChild(entryRow(base, x)); });
    if (tab && tab !== '__used' && list.length) {
      var tot = totalGrams(list);
      box.appendChild(h('div', { class: 'mono dim', style: { fontSize: '12px', marginTop: '14px', textTransform: 'uppercase', letterSpacing: '0.08em' } },
        list.length + ' color' + (list.length === 1 ? '' : 's') + (tot !== null ? ' · ' + Core.fmtGrams(tot) + ' in stock' : '')));
    }
    var runners = A.cat.printers.filter(function (p) { return Core.runs(p, base); }).length;
    box.appendChild(h('div', { class: 'mono dim', style: { fontSize: '11.5px', marginTop: '10px' } }, runners + ' active printer(s) run ' + base.name));
  }
  function entryRow(base, x) {
    var e = x.entry, g = Core.colorGrams(e), low = g !== null && g > 0 && g < PH.lowLevel();
    var reserved = (A.cat.reserved || {})[Core.stockKey(x.mat.id, e)] || 0;
    var amt = g === null ? (e.inStock ? 'not tracked' : 'out') : g <= 0 ? '0 g' : Core.fmtGrams(g) + (low ? ' · LOW' : '');
    var prod = e.productId ? productOf(e.productId) : null;
    var rowBtn = h('button', { class: 'entry-row', type: 'button', title: 'Edit ' + entryTitle(e) + ' ' + e.name, onclick: function () { entryModal(base, x); } },
      swatch(e.hex, 'big'),
      h('span', { class: 'grow' }, entryTitle(e), h('span', { class: 'dim' }, ' · ' + e.name),
        reserved ? h('span', { class: 'mono dim', style: { fontSize: '11.5px', marginLeft: '8px' } }, Core.fmtGrams(reserved) + ' reserved (all ' + x.mat.name + ' ' + e.name + ')') : null),
      PH.spoolGauge(g),
      h('span', { class: 'amt mono ' + PH.stockTone(g) }, amt));
    return h('div', { class: 'entry-wrap' }, rowBtn,
      prod ? h('button', { class: 'btn btn--sm', type: 'button', title: 'Open the product page', onclick: function () { openProduct(prod.id); } }, 'Product ›') : null);
  }

  /* ================= PRODUCT PAGE + SLICER PROFILES ================= */
  function coreDb() { return { brands: A.cat.brands, products: A.cat.products, materials: A.cat.materials, profiles: A.profData }; }
  async function loadProfiles(force) {
    if (force || !A.profData) A.profData = await store().profiles();
    return A.profData;
  }
  function openProduct(id) { A.prodPage = id; drawTab(); window.scrollTo(0, 0); }
  function productStock(p) {
    var out = [];
    A.cat.materials.forEach(function (m) { (m.colors || []).forEach(function (e) { if (e.productId === p.id) out.push({ mat: m, entry: e }); }); });
    return out;
  }
  function productVariantTab(p) { return p.variant || 'Basic'; }

  function productPage(box, p) {
    var brand = brandOf(p.brandId), base = A.cat.materials.filter(function (m) { return m.id === p.materialId; })[0] || { id: p.materialId, name: p.materialId };
    var title = (brand ? brand.name + ' ' : '') + p.name;
    box.appendChild(h('div', { class: 'crumbs mono' },
      h('button', { class: 'linkish', type: 'button', onclick: function () { A.prodPage = null; A.matPage = null; drawTab(); } }, 'Filament'), h('span', { class: 'dim' }, '  ›  '),
      h('button', { class: 'linkish', type: 'button', onclick: function () { A.prodPage = null; A.matPage = base.id; A.matTab = productVariantTab(p); drawTab(); } }, base.name), h('span', { class: 'dim' }, '  ›  '),
      h('button', { class: 'linkish', type: 'button', onclick: function () { A.prodPage = null; A.matPage = base.id; A.matTab = productVariantTab(p); drawTab(); } }, productVariantTab(p)), h('span', { class: 'dim' }, '  ›  '), title));
    var body = h('div'), topEl = h('div'), restEl = h('div');
    // the specifications editor is built once, so what you are typing survives the redraw when the profile list finishes loading
    var specEd = specsEditor();
    specEd.load({ productId: p.id, saved: p.specs, url: p.url, at: p.specsAt, specsUrl: p.specsUrl, dataSheet: p.dataSheet });
    var specSave = h('button', { class: 'btn btn--primary btn--sm', type: 'button', onclick: async function () {
      var pay = specEd.payload();
      if (!pay) { toast('No changes to save.'); return; }
      var q = clone(p); Object.assign(q, pay); if (p.dataSheet) q.dataSheet = p.dataSheet;
      try {
        await store().saveItem('products', q); await reload(); specEd.clean();
        var fresh = (A.cat.products || []).filter(function (x) { return x.id === p.id; })[0];
        if (fresh) { p.specs = fresh.specs; p.specsAt = fresh.specsAt; p.specsUrl = fresh.specsUrl; p.dataSheet = fresh.dataSheet; }
        toast('Specifications saved.'); draw();
      } catch (e) { toast(e.message, true); }
    } }, 'Save specifications');
    var specSec = h('div', { style: { marginTop: '22px' } },
      h('div', { class: 'spread', style: { marginBottom: '8px' } }, h('div', { class: 'mono dim', style: { letterSpacing: '0.12em', fontSize: '12px' } }, 'SPECIFICATIONS'), specSave), specEd.el);
    body.appendChild(topEl); body.appendChild(specSec); body.appendChild(restEl); box.appendChild(body);
    var mine = p.id;
    function draw() {
      if (A.prodPage !== mine) return;
      clear(topEl); clear(restEl);
      var realBody = body; body = topEl;
      var db = coreDb(), links = Core.SLICERS.map(function (s) { return { s: s, st: Core.productProfile(db, p, s.id) }; });
      var specRow = (links.filter(function (l) { return l.st.row; })[0] || {}).st;
      var specFrom = specRow ? links.filter(function (l) { return l.st === specRow; })[0].s : null, sr = specRow && specRow.row;
      function spec(label, val) { return h('div', { class: 'spec-row' }, h('span', { class: 'mono dim' }, label), h('span', null, val)); }
      var range = sr && sr.tempRange ? ' (' + sr.tempRange.replace('-', '–') + ')' : '';

      body.appendChild(h('div', { class: 'spread', style: { margin: '10px 0 18px' } },
        h('div', { class: 'mat-name', style: { fontSize: '30px' } }, title),
        h('div', { class: 'row' },
          p.url ? h('a', { class: 'btn btn--sm', href: p.url, target: '_blank', rel: 'noopener noreferrer' }, 'Maker page ↗') : null,
          p.dataSheet ? h('a', { class: 'btn btn--sm btn--hud', href: p.dataSheet, target: '_blank', rel: 'noopener noreferrer' }, 'Data sheet ↗') : null,
          h('button', { class: 'btn btn--sm', type: 'button', onclick: function () { productEditModal(p); } }, icon('edit'), p.dataSheet || p.photoUrl ? 'Edit links' : 'Add data sheet / photo'))));

      body.appendChild(h('div', { class: 'prod-top' },
        p.photoUrl ? h('img', { class: 'prod-photo', src: p.photoUrl, alt: title, referrerpolicy: 'no-referrer' })
                   : h('button', { class: 'prod-photo prod-photo--empty mono', type: 'button', onclick: function () { productEditModal(p); } }, 'MAKER PHOTO', h('span', null, '+ add a photo link')),
        h('div', { class: 'prod-specs' },
          h('div', { class: 'mono dim', style: { fontSize: '12px', letterSpacing: '0.12em', marginBottom: '6px' } }, 'SLICER PROFILE SETTINGS'),
          sr ? [spec('NOZZLE', sr.temp != null ? sr.temp + ' °C' + range : '—'), spec('TEXTURED PLATE', sr.plate != null ? sr.plate + ' °C' : '—'),
                spec('DENSITY', sr.density != null ? sr.density + ' g/cm³' : '—'), spec('MAX FLOW', sr.flow != null ? sr.flow + ' mm³/s' : '—'),
                h('div', { class: 'mono dim', style: { fontSize: '11.5px', marginTop: '10px' } }, 'Read from the ' + specFrom.label + ' profile list, not stored on the product.')]
             : h('p', { class: 'hint', style: { margin: 0 } }, 'Link a slicer profile below to see its temperatures, density and flow here.'))));

      body = restEl;
      body.appendChild(h('div', { class: 'mono dim', style: { margin: '22px 0 8px', letterSpacing: '0.12em', fontSize: '12px' } }, 'SELECT THIS PROFILE'));
      links.forEach(function (l) {
        var st = l.st, label = l.s.label.toUpperCase() + ' · ' + l.s.printer;
        body.appendChild(h('div', { class: 'prof-row' },
          h('span', { class: 'mono dim prof-label' }, label),
          h('span', { class: 'grow' },
            st.status === 'none' ? h('span', { class: 'dim' }, 'No profile linked')
              : [h('span', { class: 'prof-name mono' }, st.name),
                 st.row ? h('span', { class: 'prof-tag' }, st.row.source) : h('span', { class: 'prof-tag prof-tag--bad' }, 'Not in the latest profile list')]),
          st.status !== 'none' ? h('button', { class: 'btn btn--sm', type: 'button', onclick: function () { copyText(st.name); } }, icon('copy'), 'Copy') : null,
          h('button', { class: 'btn btn--sm', type: 'button', onclick: function () { profilePicker(p, l.s, draw); } }, st.status === 'none' ? 'Link a profile' : 'Change'),
          st.status !== 'none' ? h('button', { class: 'btn btn--sm btn--danger', type: 'button', title: 'Unlink', onclick: async function () { await saveProductLinks(p, l.s.id, ''); draw(); } }, icon('trash')) : null));
      });

      var stock = productStock(p).sort(function (a, b) { return a.entry.name < b.entry.name ? -1 : 1; });
      body.appendChild(h('div', { class: 'mono dim', style: { margin: '22px 0 8px', letterSpacing: '0.12em', fontSize: '12px' } }, 'STOCK BY COLOR'));
      if (!stock.length) body.appendChild(h('p', { class: 'hint', style: { margin: 0 } }, 'None in stock. Use “Add filament” on the ' + base.name + ' page.'));
      else body.appendChild(h('div', { class: 'row', style: { flexWrap: 'wrap', gap: '8px' } }, stock.map(function (x) {
        var g = Core.colorGrams(x.entry);
        return h('button', { class: 'stock-chip', type: 'button', title: 'Edit ' + x.entry.name, onclick: function () { entryModal(base, x); } },
          swatch(x.entry.hex), x.entry.name, h('span', { class: 'amt ' + PH.stockTone(g) }, g === null ? (x.entry.inStock ? 'not tracked' : 'out') : Core.fmtGrams(g)));
      })));
      body = realBody;
    }
    draw();   // shows what we know now, then again once the profile list has loaded
    loadProfiles().then(draw, draw);
  }

  async function saveProductLinks(p, slicerId, name) {
    var q = clone(p); q.profiles = Object.assign({}, p.profiles || {});
    if (name) q.profiles[slicerId] = name; else delete q.profiles[slicerId];
    try { await store().saveItem('products', q); await reload(); }
    catch (e) { toast(e.message, true); return; }
    var fresh = (A.cat.products || []).filter(function (x) { return x.id === p.id; })[0]; if (fresh) { p.profiles = fresh.profiles; }
  }

  function profilePicker(p, s, done) {
    var m = modal({ title: 'Link a ' + s.label + ' profile', eyebrow: brandOf(p.brandId) ? brandOf(p.brandId).name + ' ' + p.name : p.name, size: 'md', foot: true });
    var ranked = Core.profileCandidates(coreDb(), p, s.id), cur = (p.profiles || {})[s.id] || '';
    var search = h('input', { type: 'text', placeholder: 'Search ' + ranked.length + ' ' + s.label + ' profiles…', 'aria-label': 'Search profiles', autocomplete: 'off' });
    var list = h('div', { class: 'prof-list', role: 'listbox' });
    function draw() {
      var q = search.value.trim().toLowerCase(), n = 0; clear(list);
      ranked.forEach(function (r) {
        if (q && (r.name + ' ' + r.brand + ' ' + r.type).toLowerCase().indexOf(q) === -1) return;
        if (++n > 60) return;
        list.appendChild(h('button', { class: 'prof-opt' + (r.name === cur ? ' on' : ''), type: 'button', role: 'option', onclick: async function () {
          await saveProductLinks(p, s.id, r.name); m.close(); toast('Linked ' + r.name + '.'); done();
        } },
          h('span', { class: 'mono' }, r.name),
          h('span', { class: 'mono dim', style: { fontSize: '11.5px' } }, [r.brand, r.type, r.source === 'Built-in' ? 'built-in' : 'custom', r.temp != null ? r.temp + ' °C' : '', r.note].filter(Boolean).join(' · '))));
      });
      if (!n) list.appendChild(h('p', { class: 'hint' }, ranked.length ? 'No profile matches that search.' : 'No ' + s.label + ' profiles loaded yet. Upload the list from the Filament page.'));
      else if (n > 60) list.appendChild(h('p', { class: 'hint' }, 'Showing the 60 best matches. Type to narrow it down.'));
    }
    search.addEventListener('input', draw);
    m.body.appendChild(h('div', { class: 'stack' }, search, h('p', { class: 'hint', style: { margin: 0 } }, 'Best matches first: same brand, similar name. Nothing is linked until you pick one.'), list));
    m.foot.appendChild(h('button', { class: 'btn', onclick: function () { m.close(); } }, 'Cancel'));
    draw(); setTimeout(function () { search.focus(); }, 60);
  }

  function productEditModal(p) {
    var m = modal({ title: 'Product links', eyebrow: (brandOf(p.brandId) ? brandOf(p.brandId).name + ' ' : '') + p.name, size: 'md', foot: true });
    var ds = h('input', { type: 'url', maxlength: 500, value: p.dataSheet || '', placeholder: 'https://… (technical data sheet)' });
    var ph = h('input', { type: 'url', maxlength: 500, value: p.photoUrl || '', placeholder: 'https://… (link to an image)' });
    var mu = h('input', { type: 'url', maxlength: 500, value: p.url || '', placeholder: 'https://… (the maker’s product page)' });
    var err = h('div', { class: 'form-error hidden' });
    m.body.appendChild(h('div', { class: 'stack' },
      h('label', { class: 'f' }, h('span', null, 'Data sheet link'), ds), h('label', { class: 'f' }, h('span', null, 'Photo link'), ph),
      h('label', { class: 'f' }, h('span', null, 'Maker page link'), mu),
      h('p', { class: 'hint', style: { margin: 0 } }, 'Paste a web address for each. Leave one blank to remove it.'), err));
    m.foot.appendChild(h('button', { class: 'btn', onclick: function () { m.close(); } }, 'Cancel'));
    m.foot.appendChild(h('button', { class: 'btn btn--primary', onclick: async function () {
      var q = clone(p); q.dataSheet = ds.value.trim(); q.photoUrl = ph.value.trim(); q.url = mu.value.trim();
      try { await store().saveItem('products', q); await reload(); m.close(); drawTab(); toast('Saved.'); }
      catch (e) { err.textContent = e.message; err.classList.remove('hidden'); }
    } }, 'Save'));
    setTimeout(function () { ds.focus(); }, 60);
  }

  /* ---------- profile list upload + missing-profile flags (Filament overview) ---------- */
  function profilesPanel(box) {
    var info = A.cat.profileInfo || { count: {}, missing: [], unlinked: 0 };
    var panel = h('div', { class: 'panel pad stack', style: { marginTop: '22px' } });
    var file = h('input', { type: 'file', accept: '.csv,text/csv', class: 'hidden', 'aria-label': 'Profile list file' });
    file.addEventListener('change', async function () {
      var f = file.files && file.files[0]; if (!f) return;
      try {
        var out = await store().saveProfiles(await f.text(), f.name);
        A.profData = null; await reload(); drawTab();
        toast('Loaded ' + out.count + ' profiles' + (out.linked ? ', linked ' + out.linked + ' more product(s)' : '') + (out.info && out.info.missing.length ? '. ' + out.info.missing.length + ' linked profile(s) are missing from this list.' : '.'));
      } catch (e) { toast(e.message, true); }
      file.value = '';
    });
    var when = info.at ? ' · ' + (info.file || 'list') + ', ' + new Date(info.at).toLocaleDateString() : '';
    panel.appendChild(h('div', { class: 'spread' }, h('h4', { style: { margin: 0 } }, 'Slicer profiles'),
      h('button', { class: 'btn btn--sm', type: 'button', onclick: function () { file.click(); } }, icon('file'), 'Upload profile list (CSV)')));
    panel.appendChild(file);
    panel.appendChild(h('p', { class: 'mono dim', style: { margin: 0, fontSize: '12.5px' } },
      Core.SLICERS.map(function (s) { return s.label + ' (' + s.printer + '): ' + (info.count[s.id] || 0); }).join('   ·   ') + when));
    panel.appendChild(h('p', { class: 'hint', style: { margin: 0 } }, 'Re-export your profile list whenever you change profiles in the slicers and upload it here. Products link to a profile by name only, and any link that is no longer in the list is flagged.'));
    if (info.missing.length) {
      panel.appendChild(h('div', { class: 'stock-alert' }, h('b', null, info.missing.length + ' linked profile' + (info.missing.length === 1 ? ' is' : 's are') + ' missing from the latest list'),
        h('div', null, info.missing.slice(0, 12).map(function (x) {
          var sl = Core.SLICERS.filter(function (s) { return s.id === x.slicer; })[0];
          return h('button', { class: 'stock-chip', type: 'button', onclick: function () { openProduct(x.productId); } }, x.product, h('span', { class: 'amt dim' }, sl.label + ': ' + x.profile));
        })), info.missing.length > 12 ? h('div', { class: 'mono dim', style: { fontSize: '12px' } }, '+ ' + (info.missing.length - 12) + ' more') : null));
    }
    if (info.unlinked) panel.appendChild(h('p', { class: 'hint', style: { margin: 0 } }, info.unlinked + ' product' + (info.unlinked === 1 ? '' : 's') + ' you have in stock ' + (info.unlinked === 1 ? 'has' : 'have') + ' no slicer profile linked yet. Open one with “Product ›” on its material page to link it.'));
    box.appendChild(panel);
  }

  /* ---------- brands ---------- */
  function brandUse(id) {
    var n = 0;
    A.cat.materials.forEach(function (m) { (m.colors || []).forEach(function (c) { if (c.brandId === id) n++; }); });
    return n;
  }
  function brandsPanel(box) {
    var brands = (A.cat.brands || []).slice().sort(byName);
    var unknown = 0; A.cat.materials.forEach(function (m) { (m.colors || []).forEach(function (c) { if (!c.brandId) unknown++; }); });
    var panel = h('div', { class: 'panel pad stack', style: { marginTop: '22px' } });
    panel.appendChild(h('div', { class: 'spread' }, h('h4', { style: { margin: 0 } }, 'Brands'),
      h('button', { class: 'btn btn--sm', onclick: function () { brandModal(null); } }, icon('plus'), 'Add brand')));
    if (unknown) panel.appendChild(h('p', { class: 'hint', style: { margin: 0 } }, unknown + ' stock entr' + (unknown === 1 ? 'y is' : 'ies are') + ' filed under ' + UNKNOWN_BRAND + '. Open one on its material page to pick its brand and product.'));
    panel.appendChild(h('div', null, brands.map(function (b) {
      var n = brandUse(b.id);
      return h('button', { class: 'stock-chip', type: 'button', title: 'Edit ' + b.name, onclick: function () { brandModal(b); } }, b.name, n ? h('span', { class: 'amt dim' }, n) : null);
    })));
    box.appendChild(panel);
  }
  function brandModal(orig) {
    var b = orig ? clone(orig) : { id: '', name: '', website: '' };
    var m = modal({ title: orig ? 'Edit brand' : 'Add brand', eyebrow: 'Filament', size: 'sm', foot: true });
    var name = h('input', { type: 'text', maxlength: 60, value: b.name, placeholder: 'e.g. Bambu Lab' });
    var site = h('input', { type: 'text', maxlength: 200, value: b.website || '', placeholder: 'https://…' });
    var err = h('div', { class: 'form-error hidden' });
    m.body.appendChild(h('div', { class: 'stack' }, h('label', { class: 'f' }, h('span', { class: 'req' }, 'Name'), name), h('label', { class: 'f' }, h('span', null, 'Website'), site), err));
    if (orig) {
      var used = brandUse(orig.id), prods = (A.cat.products || []).filter(function (p) { return p.brandId === orig.id; }).length;
      m.foot.appendChild(h('button', { class: 'btn btn--danger', style: { marginRight: 'auto' }, disabled: used > 0, title: used ? 'Still used by ' + used + ' stock entr' + (used === 1 ? 'y' : 'ies') : '', onclick: async function () {
        if (!(await confirmBox('Delete ' + orig.name + (prods ? ' and its ' + prods + ' product(s)' : '') + '?', 'Delete', true))) return;
        try { await store().deleteItem('brands', orig.id); await reload(); m.close(); drawTab(); toast('Brand deleted.'); } catch (e) { toast(e.message, true); }
      } }, icon('trash'), 'Delete'));
    }
    m.foot.appendChild(h('button', { class: 'btn', onclick: function () { m.close(); } }, 'Cancel'));
    m.foot.appendChild(h('button', { class: 'btn btn--primary', onclick: async function () {
      err.classList.add('hidden');
      var nm = name.value.trim();
      if (!nm) { err.textContent = 'Enter the brand name.'; err.classList.remove('hidden'); return; }
      if ((A.cat.brands || []).some(function (x) { return x.id !== b.id && x.name.toLowerCase() === nm.toLowerCase(); })) { err.textContent = 'That brand already exists.'; err.classList.remove('hidden'); return; }
      b.name = nm; b.website = site.value.trim();
      if (!b.id) b.id = uniqueBrandId(nm);
      try { await store().saveItem('brands', b); await reload(); m.close(); drawTab(); toast('Brand saved.'); } catch (e) { err.textContent = e.message; err.classList.remove('hidden'); }
    } }, 'Save brand'));
    setTimeout(function () { name.focus(); }, 60);
  }
  function uniqueBrandId(name) {
    var base = slug(name) || 'brand', id = base, n = 2;
    while ((A.cat.brands || []).some(function (x) { return x.id === id; })) id = base + '-' + n++;
    return id;
  }

  /* ---------- filament orders ---------- */
  function matLabel(mt) { var b = mt.baseId && A.cat.materials.filter(function (x) { return x.id === mt.baseId; })[0]; return b ? b.name + ' › ' + (mt.variantName || mt.name) : mt.name; }
  function matOptions(selected) { return A.cat.materials.map(function (mt) { return h('option', { value: mt.id, selected: mt.id === selected }, matLabel(mt)); }); }
  function colorSelect(matSel, selected) {
    var cs = h('select', { 'aria-label': 'Color' });
    function fill() {
      clear(cs); var mt = A.cat.materials.filter(function (x) { return x.id === matSel.value; })[0];
      (mt ? Core.colorGroups(mt) : []).forEach(function (c) { cs.appendChild(h('option', { value: c.name, selected: c.name === selected }, c.name)); });
    }
    matSel.addEventListener('change', fill); fill();
    return cs;
  }
  async function runStock(payload, msg) {
    try {
      var out = await store().stockOp(payload);
      await reload(); drawTab();
      if (msg) toast(typeof msg === 'function' ? msg(out) : msg);
      return out;
    } catch (e) { toast(e.message, true); return null; }
  }
  function ordersPanel(box) {
    var orders = A.cat.stockOrders || [];
    var open = orders.filter(function (o) { return o.status === 'ordered' || (o.unmatched || []).length; });
    var log = (A.cat.stockLog || []).slice(0, 8);
    if (!open.length && !log.length) return;
    var panel = h('div', { class: 'panel pad stack', style: { marginBottom: '18px' } });
    if (open.length) {
      panel.appendChild(h('h4', null, 'On order & to review'));
      open.forEach(function (o) {
        var items = o.items.map(function (it) {
          var mt = A.cat.materials.filter(function (x) { return x.id === it.materialId; })[0];
          var col = mt ? Core.findColor(mt, Core.colorKey(it.color)) : null;
          var got = it.receivedGrams || 0;
          return h('div', { class: 'order-item' }, swatch(it.hex || (col && col.hex) || ''),
            h('span', null, Core.fmtGrams(it.grams) + ' ' + Core.itemName({ materials: A.cat.materials, brands: A.cat.brands, products: A.cat.products }, it)),
            got >= it.grams ? h('span', { class: 'mono', style: { color: 'var(--green)', fontSize: '12px' } }, 'received') : got ? h('span', { class: 'mono dim', style: { fontSize: '12px' } }, Core.fmtGrams(got) + ' in so far') : null);
        });
        var raws = (o.unmatched || []).map(function (raw, idx) {
          var ms = h('select', { 'aria-label': 'Filament' }, matOptions(A.cat.materials[0] && A.cat.materials[0].id));
          var cs = colorSelect(ms);
          var gi = h('input', { type: 'number', min: 1, step: 50, value: 1000, 'aria-label': 'Grams' });
          return h('div', null, h('div', { class: 'order-raw' }, 'Couldn\'t match: ' + raw),
            h('div', { class: 'resolve-row' }, ms, cs, gi, h('span', { class: 'mono dim' }, 'g'),
              h('button', { class: 'btn btn--sm btn--green', onclick: function () { runStock({ op: 'resolve', orderId: o.id, index: idx, materialId: ms.value, color: cs.value, grams: gi.value }, 'Line added to the order.'); } }, 'Add'),
              h('button', { class: 'btn btn--sm', onclick: function () { runStock({ op: 'resolve', orderId: o.id, index: idx, dismiss: true }, 'Line dismissed.'); } }, 'Dismiss')));
        });
        panel.appendChild(h('div', { class: 'order-card' },
          h('div', { class: 'spread' },
            h('div', null, h('span', { class: 'mono', style: { color: 'var(--gold)' } }, o.ref || 'No order number'), ' ',
              h('span', { class: 'mono dim', style: { fontSize: '12px' } }, '· ' + o.source + ' · ' + PH.fmtAgo(o.createdAt))),
            o.status === 'ordered' ? h('div', { class: 'row' },
              h('button', { class: 'btn btn--sm btn--green', onclick: function () { runStock({ op: 'receive', orderId: o.id }, function (r) { return 'Received: ' + (r.added.join(', ') || 'nothing left'); }); } }, icon('check'), 'Mark received'),
              h('button', { class: 'btn btn--sm btn--danger', onclick: async function () { if (await confirmBox('Cancel this order? Nothing is added to stock.', 'Cancel order', true)) runStock({ op: 'cancel', orderId: o.id }, 'Order cancelled.'); } }, 'Cancel'))
              : h('span', { class: 'pill tone-green' }, 'Received')),
          o.subject ? h('div', { class: 'hint', style: { margin: '4px 0' } }, o.subject) : null,
          items, raws));
      });
    }
    if (log.length) {
      panel.appendChild(h('h4', { style: { marginTop: open.length ? '8px' : 0 } }, 'Stock activity'));
      panel.appendChild(h('ul', { class: 'activity' }, log.map(function (l) {
        return h('li', null, h('span', { class: 'when' }, PH.fmtAgo(l.at)), h('span', { class: 'src' }, l.source), h('span', null, l.text));
      })));
    }
    box.appendChild(panel);
  }
  function pasteEmail() {
    var m = modal({ title: 'Paste an order email', eyebrow: 'Filament', size: 'md', foot: true });
    var subj = h('input', { type: 'text', placeholder: 'Subject line', maxlength: 300 });
    var body = h('textarea', { placeholder: 'Paste the email text here (order confirmation, shipping or delivery email)', style: { minHeight: '180px' } });
    var preview = h('div');
    async function run(dry) {
      try {
        var out = await store().stockOp({ op: 'email', subject: subj.value, text: body.value, dryRun: dry });
        var pz = out.parsed;
        clear(preview).appendChild(h('div', { class: 'panel pad stack', style: { gap: '6px' } },
          h('div', { class: 'mono', style: { fontSize: '12.5px' } }, 'Type: ' + ({ ordered: 'order confirmation', shipped: 'shipping notice', delivered: 'delivery', unknown: 'unclear (treated as an order)' })[pz.kind] + (pz.ref ? ' · Order ' + pz.ref : ' · no order number found')),
          pz.items.length ? pz.items.map(function (it) { return h('div', { class: 'order-item' }, h('span', { class: 'mono', style: { color: 'var(--green)' } }, '+'), Core.fmtGrams(it.grams) + ' ' + it.materialId.toUpperCase() + ' ' + it.color, h('span', { class: 'dim', style: { fontSize: '12px' } }, '← ' + it.raw.slice(0, 70))); }) : h('div', { class: 'hint' }, 'No stocked filament recognised.'),
          pz.unmatched.map(function (u) { return h('div', { class: 'order-raw' }, 'Needs review: ' + u); })));
        if (!dry) { await reload(); drawTab(); m.close(); toast(out.action === 'duplicate' ? 'Already logged: that order number was seen before.' : out.action === 'ignored' ? 'No filament found in that email.' : out.action === 'received' ? 'Delivery recorded and stock updated.' : 'Order logged as on order.'); }
      } catch (e) { toast(e.message, true); }
    }
    m.body.appendChild(h('div', { class: 'stack' },
      h('p', { class: 'hint', style: { margin: 0 } }, 'This runs the same reader your email automation uses, so it is also a good way to test it. Confirmations go on order; delivery emails add to stock.'),
      h('label', { class: 'f' }, h('span', null, 'Subject'), subj), h('label', { class: 'f' }, h('span', null, 'Email text'), body), preview));
    m.foot.appendChild(h('button', { class: 'btn', onclick: function () { run(true); } }, 'Preview'));
    m.foot.appendChild(h('button', { class: 'btn btn--primary', onclick: function () { run(false); } }, 'Apply'));
  }

  /* ---------- swatches: a blank hex shows a hatched chip, never a guessed color ---------- */
  function swatch(hex, cls) {
    return h('i', { class: 'sw' + (cls ? ' ' + cls : '') + (hex ? '' : ' nohex'), title: hex ? '' : 'The maker publishes no hex for this color', style: hex ? { background: hex } : {} });
  }

  /* ---------- color dropdown with swatches (a plain <select> cannot show them) ---------- */
  function colorDropdown(onPick) {
    var items = [], isOpen = false;
    var label = h('span', { class: 'cdd-label' }, h('span', null, 'Choose a color…'));
    var btn = h('button', { type: 'button', class: 'cdd-btn', 'aria-haspopup': 'listbox', 'aria-expanded': 'false' }, label, h('span', { class: 'dim', 'aria-hidden': 'true' }, '▾'));
    var search = h('input', { type: 'text', class: 'cdd-search', placeholder: 'Search colors…', 'aria-label': 'Search colors', autocomplete: 'off' });
    var list = h('div', { class: 'cdd-list', role: 'listbox' });
    var panel = h('div', { class: 'cdd-panel hidden' }, search, list);
    var wrap = h('div', { class: 'cdd' }, btn, panel);
    function optBtn(o, custom) {
      var b = h('button', { type: 'button', role: 'option', class: 'cdd-opt' + (custom ? ' cdd-custom' : '') },
        custom ? h('span', null, 'Custom color…') : [swatch(o.hex), h('span', null, o.color), o.maker_code ? h('span', { class: 'code mono' }, o.maker_code) : null]);
      b.addEventListener('click', function () { close(); onPick(custom ? { custom: true } : o); });
      return b;
    }
    function draw() {
      var q = search.value.trim().toLowerCase(), n = 0;
      clear(list);
      items.forEach(function (o) {
        if (q && o.color.toLowerCase().indexOf(q) === -1 && String(o.maker_code || '').toLowerCase().indexOf(q) === -1) return;
        n++; list.appendChild(optBtn(o, false));
      });
      if (!n) list.appendChild(h('div', { class: 'cdd-empty' }, 'No color matches “' + search.value.trim() + '”.'));
      list.appendChild(optBtn(null, true));
      search.classList.toggle('hidden', items.length < 9);
    }
    function onDoc(e) { if (!wrap.contains(e.target)) close(); }
    function open() { if (isOpen) return; isOpen = true; panel.classList.remove('hidden'); btn.setAttribute('aria-expanded', 'true'); search.value = ''; draw(); document.addEventListener('click', onDoc, true); setTimeout(function () { (items.length >= 9 ? search : list.firstChild || btn).focus(); }, 0); }
    function close() { if (!isOpen) return; isOpen = false; panel.classList.add('hidden'); btn.setAttribute('aria-expanded', 'false'); document.removeEventListener('click', onDoc, true); }
    btn.addEventListener('click', function () { isOpen ? close() : open(); });
    search.addEventListener('input', draw);
    wrap.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && isOpen) { e.stopPropagation(); e.preventDefault(); close(); btn.focus(); return; }
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !isOpen && e.target === btn) { e.preventDefault(); open(); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        var opts = list.children.filter ? list.children.filter(function (n) { return n.tagName === 'BUTTON'; }) : [].slice.call(list.querySelectorAll('button'));
        var at = opts.indexOf(document.activeElement), next = e.key === 'ArrowDown' ? Math.min(opts.length - 1, at + 1) : Math.max(0, at - 1);
        if (opts[next]) { e.preventDefault(); opts[next].focus(); }
      }
    });
    return {
      el: wrap,
      setItems: function (arr) { items = arr || []; if (isOpen) draw(); },
      setValue: function (o) {
        clear(label);
        if (!o) label.appendChild(h('span', null, 'Choose a color…'));
        else if (o.custom) label.appendChild(h('span', null, 'Custom color…'));
        else { label.appendChild(swatch(o.hex)); label.appendChild(h('span', null, o.color)); if (o.maker_code) label.appendChild(h('span', { class: 'mono dim' }, o.maker_code)); }
      },
      close: close
    };
  }

  /* a CF/GF product with no variant material yet gets one (e.g. PETG-CF), marked abrasive, so its stock can never be
   * handed to a plain PETG request. It runs on no printer until you enable it under Fleet. */
  async function ensureTarget(base, variant) {
    var t = Core.stockTarget(A.cat.materials, base.id, variant);
    if (t && t.id !== base.id) return t;
    var v = String(variant || '').trim();
    if (/^(cf|gf)$/i.test(v) && !base.abrasive) {
      var nm = base.name + '-' + v.toUpperCase(), id = slug(nm) || 'variant', n = 2;
      while (A.cat.materials.some(function (x) { return x.id === id; })) id = slug(nm) + n++;
      var mt = await store().saveItem('materials', { id: id, name: nm, fullName: (base.fullName || base.name) + ' ' + v.toUpperCase(), description: '', density: base.density || 1.24,
        nozzleTemp: base.nozzleTemp, bedTemp: base.bedTemp, enclosure: !!base.enclosure, abrasive: true, flexible: false, baseId: base.id, variantName: v.toUpperCase(), colors: [] });
      A.cat.materials.push(mt);
      A.madeVariant = mt;
      return mt;
    }
    return base;
  }

  /* ---------- specifications editor: maker values + your own, every field editable ---------- */
  function specsEditor() {
    var S = { rows: [], productId: '', url: '', at: 0, specsUrl: '', dataSheet: '', dirty: false, loading: false };
    var list = h('div', { class: 'spec-list' });
    var status = h('div', { class: 'hint spec-status', role: 'status', style: { margin: 0 } });
    var linkIn = h('input', { type: 'url', maxlength: 500, placeholder: 'https://… the maker’s product page', 'aria-label': 'Maker product page link' });
    var linkBox = h('div', { class: 'row hidden' }, h('div', { style: { flex: 1, minWidth: '200px' } }, linkIn), h('span', { class: 'hint', style: { margin: 0 } }, 'then press Refresh specs'));
    var refreshBtn = h('button', { class: 'btn btn--sm', type: 'button', onclick: function () { api.refresh(); } }, 'Refresh specs');
    var addBtn = h('button', { class: 'btn btn--sm', type: 'button', onclick: function () { S.rows.push({ key: '', label: '', std: false, value: '', by: '', src: '', orig: '', fresh: true }); draw(); } }, icon('plus'), 'Add a row');
    var el = h('div', { class: 'stack' }, list, h('div', { class: 'row' }, refreshBtn, addBtn), linkBox, status);

    function rowsFrom(saved) {
      var by = {}; (saved || []).forEach(function (r) { if (r.key) by[r.key] = r; });
      var rows = Core.STANDARD_SPECS.map(function (sd) { var r = by[sd.key]; return { key: sd.key, label: sd.label, std: true, value: r ? r.value : '', by: r ? r.by : '', src: r && r.src || '', orig: r && r.by === 'maker' ? r.value : '' }; });
      (saved || []).forEach(function (r) {
        if (r.key && Core.STANDARD_SPECS.some(function (s) { return s.key === r.key; })) return;
        rows.push({ key: r.key || '', label: r.label, std: false, value: r.value, by: r.by, src: r.src || '', orig: r.by === 'maker' ? r.value : '' });
      });
      return rows;
    }
    function toSaved() {
      return Core.cleanSpecs(S.rows.map(function (r) { return { key: r.key, label: r.label, value: r.value, by: r.by === 'maker' ? 'maker' : 'me', src: r.src }; }));
    }
    function badge(r) {
      if (r.by === 'maker') return r.src ? h('a', { class: 'spec-badge spec-badge--maker', href: r.src, target: '_blank', rel: 'noopener noreferrer' }, 'from maker ↗') : h('span', { class: 'spec-badge spec-badge--maker' }, 'from maker');
      if (r.by === 'me' && String(r.value).trim()) return h('span', { class: 'spec-badge spec-badge--me' }, 'entered by me');
      return h('span', { class: 'spec-badge spec-badge--none' }, 'not listed');
    }
    function draw() {
      clear(list);
      S.rows.forEach(function (r, i) {
        var slot = h('span', { class: 'spec-slot' }, badge(r));
        var val = h('input', { type: 'text', maxlength: 160, value: r.value, placeholder: 'blank: type it in', 'aria-label': (r.label || 'Value') });
        val.addEventListener('input', function () {
          r.value = val.value; S.dirty = true;
          if (r.by === 'maker' && val.value.trim() !== r.orig) r.by = 'me'; else if (r.by !== 'maker') r.by = val.value.trim() ? 'me' : '';
          clear(slot); slot.appendChild(badge(r));
        });
        var lab;
        if (r.std) lab = h('span', { class: 'spec-label' }, r.label);
        else { lab = h('input', { type: 'text', maxlength: 60, value: r.label, placeholder: 'Name, e.g. Spool width', 'aria-label': 'Row name', class: 'spec-label-in' }); lab.addEventListener('input', function () { r.label = lab.value; S.dirty = true; }); }
        list.appendChild(h('div', { class: 'spec-edit-row' }, lab, val, slot,
          r.std ? h('span') : h('button', { class: 'btn btn--sm btn--danger', type: 'button', title: 'Remove this row', 'aria-label': 'Remove row', onclick: function () { S.rows.splice(i, 1); S.dirty = true; draw(); } }, icon('trash'))));
        if (r.fresh) { r.fresh = false; setTimeout(function () { if (lab.focus) lab.focus(); }, 0); }
      });
    }
    function flat(a) { return [].concat(a).reduce(function (x, y) { return x.concat(Array.isArray(y) ? flat(y) : [y]); }, []); }
    function say(parts, bad) { clear(status); status.classList.toggle('spec-status--bad', !!bad); flat(parts).forEach(function (p) { if (p === '' || p == null) return; status.appendChild(typeof p === 'string' ? document.createTextNode(p) : p); }); }
    var ext = function (url, text) { return h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, text); };

    var api = {
      el: el,
      load: function (info) {
        S.productId = info.productId || ''; S.url = info.url || ''; S.at = info.at || 0; S.specsUrl = info.specsUrl || ''; S.dataSheet = info.dataSheet || ''; S.dirty = false;
        S.rows = rowsFrom(Core.cleanSpecs(info.saved)); linkIn.value = ''; linkBox.classList.toggle('hidden', !!S.url);
        draw();
        var has = Core.cleanSpecs(info.saved).length;
        if (has) say(['Saved on this product' + (S.at ? ' (' + new Date(S.at).toLocaleDateString() + ')' : '') + '. ', S.specsUrl ? ext(S.specsUrl, 'Source ↗') : '', ' Change any value, or press Refresh specs: values you entered are never replaced.']);
        else say(S.url ? 'Nothing saved yet for this product.' : 'No maker page is known for this product. Paste its link below to read it, or type the values in.');
      },
      refresh: async function () {
        if (S.loading) return;
        var url = S.url || linkIn.value.trim();
        S.loading = true; refreshBtn.disabled = true; say('Reading the maker’s page…');
        try {
          var res = await store().fetchSpecs({ productId: S.productId || undefined, url: url || undefined });
          var merged = Core.mergeSpecs(toSaved(), res.specs || []);
          var typed = S.rows.filter(function (r) { return !r.std && !r.key && !String(r.value).trim() && r.label; });   // keep rows you named but have not filled yet
          S.rows = rowsFrom(merged).concat(typed);
          if (res.pageUrl) S.specsUrl = res.pageUrl; if (res.dataSheetUrl) S.dataSheet = res.dataSheetUrl; if (res.at) S.at = res.at;
          if ((res.specs || []).length) S.dirty = true;
          draw();
          var n = (res.specs || []).length, fromSheet = (res.specs || []).some(function (x) { return x.kind === 'datasheet'; }), fromPage = (res.specs || []).some(function (x) { return x.kind === 'page'; });
          if (n) say(['Read ' + n + ' value' + (n === 1 ? '' : 's') + ' from the maker’s ', fromSheet ? ext(res.dataSheetUrl, 'data sheet ↗') : ext(res.pageUrl, 'page ↗'), fromSheet && fromPage ? [' and ', ext(res.pageUrl, 'page ↗')] : '', '. Blank fields were not listed, so they are left for you. ', res.message || '']);
          else say([res.message || 'Nothing was read.', ' ', res.pageUrl ? ext(res.pageUrl, 'Open the page ↗') : ''], true);
        } catch (e) { say(e.message, true); }
        S.loading = false; refreshBtn.disabled = false;
      },
      dirty: function () { return S.dirty; },
      /* what to store on the product, or null when nothing changed */
      payload: function () {
        if (!S.dirty) return null;
        var p = { specs: toSaved(), specsAt: S.at || Date.now() };
        if (S.specsUrl) p.specsUrl = S.specsUrl;
        if (S.dataSheet) p.dataSheet = S.dataSheet;
        return p;
      },
      clean: function () { S.dirty = false; }
    };
    return api;
  }

  /* ---------- Brand → Filament type → Product → Specifications → Color & amount, shared by Add filament and Log order ---------- */
  var pickerSeq = 0;
  function filamentPicker(opts) {
    var edit = !!opts.edit, e0 = opts.entry || null, orig = opts.orig || null, pages = pageMats(), seq = ++pickerSeq, tok = 0;
    var st = { base: opts.base || pages[0], official: null, rec: null, recList: [], specKey: '' };
    var Mk = window.PrintHubMaker;

    // 1 · brand
    var brandSel = h('select', { 'aria-label': 'Brand' });
    var nbName = h('input', { type: 'text', maxlength: 60, placeholder: 'Brand name' });
    var nbSite = h('input', { type: 'text', maxlength: 200, placeholder: 'https://…' });
    var nbBox = h('div', { class: 'grid-2 hidden' }, h('label', { class: 'f' }, h('span', { class: 'req' }, 'New brand'), nbName), h('label', { class: 'f' }, h('span', null, 'Website'), nbSite));
    function fillBrands(sel) {
      clear(brandSel);
      brandSel.appendChild(h('option', { value: '' }, edit ? UNKNOWN_BRAND : 'Choose a brand…'));
      (A.cat.brands || []).slice().sort(byName).forEach(function (b) { brandSel.appendChild(h('option', { value: b.id }, b.name)); });
      brandSel.appendChild(h('option', { value: '__new' }, '+ Add brand…'));
      brandSel.value = sel || '';
    }

    // 2 · filament type (only the types the brand makes; defaults to the page you are on)
    var typeSel = h('select', { 'aria-label': 'Filament type' });
    function typeLabel(m) { return Core.MAKER_LABEL[m.id] || m.name; }
    function typeList() {
      var bid = brandSel.value, all = pages.map(function (m) { return { page: m.id, label: typeLabel(m) }; });
      if (!bid || bid === '__new') return all;
      var b = brandOf(bid), set = {};
      if (Mk.data && b) Core.makerTypes(Mk.data, b.name).forEach(function (t) { set[t.page] = 1; });
      (A.cat.products || []).forEach(function (p) { if (p.brandId === bid) set[p.materialId] = 1; });
      if (edit) set[st.base.id] = 1;
      var out = all.filter(function (x) { return set[x.page]; });
      return out.length ? out : all;
    }
    function fillTypes() {
      var list = typeList(); clear(typeSel);
      list.forEach(function (t) { typeSel.appendChild(h('option', { value: t.page }, t.label)); });
      if (!list.some(function (t) { return t.page === st.base.id; }) && list[0]) st.base = pages.filter(function (x) { return x.id === list[0].page; })[0];
      typeSel.value = st.base.id; typeSel.disabled = edit;
    }

    // 3 · product: an existing one, or a new one picked from the maker's list (or typed under Other…)
    var prodSel = h('select', { 'aria-label': 'Product' });
    var variantSel = h('select', { 'aria-label': 'Variant' });
    var npName = h('input', { type: 'text', maxlength: 80, placeholder: 'e.g. PLA Matte' });
    var npVar = h('input', { type: 'text', maxlength: 40, list: 'variant-hints-' + seq, value: 'Basic', placeholder: 'Basic, Matte, Silk+, CF…' });
    var otherBox = h('div', { class: 'grid-2 hidden' }, h('label', { class: 'f' }, h('span', { class: 'req' }, 'Product name'), npName), h('label', { class: 'f' }, h('span', null, 'Variant tab'), npVar));
    var variantNote = h('div', { class: 'hint', style: { margin: 0 } });
    var newBox = h('div', { class: 'stack hidden' }, h('label', { class: 'f' }, h('span', { class: 'req' }, 'Variant'), variantSel), variantNote, otherBox);
    var note = h('div', { class: 'hint', style: { marginTop: '8px' } });
    var hints = h('datalist', { id: 'variant-hints-' + seq }, VARIANT_HINTS.map(function (v) { return h('option', { value: v }); }));
    function prodLabel(p) { return p.name + (p.variant && p.variant !== 'Basic' && p.name.toLowerCase().indexOf(p.variant.toLowerCase()) === -1 ? ' · ' + p.variant : ''); }
    function fillProducts(sel) {
      clear(prodSel);
      var bid = brandSel.value, real = bid && bid !== '__new';
      prodSel.appendChild(h('option', { value: '' }, real ? (edit ? '(no product chosen)' : 'Choose a product…') : bid === '__new' ? 'Add the new brand’s product below' : 'Choose a brand first'));
      if (real) (A.cat.products || []).filter(function (p) { return p.brandId === bid && p.materialId === st.base.id; }).sort(byName)
        .forEach(function (p) { prodSel.appendChild(h('option', { value: p.id }, prodLabel(p))); });
      if (bid) prodSel.appendChild(h('option', { value: '__new' }, '+ New product…'));
      prodSel.value = bid === '__new' ? '__new' : (sel || '');
      prodSel.disabled = !bid || bid === '__new';
      if (prodSel.value === '__new') fillVariants();
      refresh();
    }
    function fillVariants() {
      clear(variantSel); st.rec = null;
      var b = brandSel.value && brandSel.value !== '__new' ? brandOf(brandSel.value) : null;
      st.recList = b && Mk.data ? Core.makerProductsFor(Mk.data, b.name, st.base.id) : [];
      if (!st.recList.length) {
        variantSel.appendChild(h('option', { value: '__other' }, 'Other…')); variantSel.value = '__other'; variantSel.disabled = true;
        variantNote.textContent = b ? 'There is no official ' + typeLabel(st.base) + ' list for ' + b.name + ', so type the product below.' : 'Type the product below.';
        return;
      }
      variantSel.disabled = false; variantNote.textContent = '';
      variantSel.appendChild(h('option', { value: '' }, 'Choose a variant…'));
      var groups = {}, order = [];
      st.recList.forEach(function (r) { if (!groups[r.variant]) { groups[r.variant] = h('optgroup', { label: r.variant }); order.push(r.variant); } groups[r.variant].appendChild(h('option', { value: r.makerKey }, r.name)); });
      order.forEach(function (v) { variantSel.appendChild(groups[v]); });
      variantSel.appendChild(h('option', { value: '__other' }, 'Other…'));
      variantSel.value = '';
    }
    function existingByKey(key) { return (A.cat.products || []).filter(function (p) { return p.makerKey === key && p.brandId === brandSel.value; })[0] || null; }
    function otherShown() { return prodSel.value === '__new' && variantSel.value === '__other'; }
    function currentProduct() {
      if (prodSel.value && prodSel.value !== '__new') { var p = productOf(prodSel.value); return p ? { kind: 'existing', p: p } : null; }
      if (prodSel.value === '__new') { if (st.rec) return { kind: 'maker', rec: st.rec }; if (otherShown()) return { kind: 'other' }; }
      return null;
    }
    function chosenVariant() {
      var c = currentProduct(); if (!c) return null;
      return c.kind === 'existing' ? (c.p.variant || 'Basic') : c.kind === 'maker' ? c.rec.variant : (npVar.value.trim() || 'Basic');
    }

    // 4 · specifications
    var specEd = opts.noSpecs ? null : specsEditor();
    var specSec = specEd ? h('div', { class: 'editor-section hidden' }, h('h4', null, '4 · Specifications'), specEd.el) : null;
    function syncSpecs() {
      if (!specEd) return;
      var c = currentProduct();
      var key = !c ? '' : c.kind === 'existing' ? 'p:' + c.p.id : c.kind === 'maker' ? 'm:' + c.rec.makerKey : 'other';
      if (key === st.specKey) return;
      st.specKey = key; specSec.classList.toggle('hidden', !key);
      if (!key) return;
      if (c.kind === 'existing') {
        var p = c.p; specEd.load({ productId: p.id, saved: p.specs, url: p.url, at: p.specsAt, specsUrl: p.specsUrl, dataSheet: p.dataSheet });
        if (!edit && !(p.specs && p.specs.length) && p.url) specEd.refresh();
      } else if (c.kind === 'maker') { specEd.load({ productId: '', saved: [], url: c.rec.url }); if (c.rec.url) specEd.refresh(); }
      else specEd.load({ productId: '', saved: [], url: '' });
    }

    // 5 · color: the maker's official list (dropdown) or typed
    var cName = h('input', { type: 'text', maxlength: 40, value: e0 ? e0.name : '', placeholder: 'e.g. Charcoal', 'aria-label': 'Color name' });
    var startHex = e0 && /^#[0-9a-f]{6}$/i.test(e0.hex || '') ? e0.hex : '';
    var cPick = h('input', { type: 'color', value: startHex || '#888888', 'aria-label': 'Color' });
    var cHex = h('input', { type: 'text', maxlength: 7, class: 'mono', value: startHex, placeholder: 'no hex', 'aria-label': 'Hex color', style: { width: '96px' } });
    var cNote = h('div', { class: 'hint', style: { margin: 0 } });
    var dd = colorDropdown(pickColor);
    var ddBox = h('div', { class: 'hidden' }, dd.el);
    function setHexNote() { cNote.textContent = st.official && !st.official.hex ? 'The maker publishes no hex for this color, so the swatch stays blank until you set one.' : ''; }
    function pickColor(o) {
      if (o.custom) { st.official = null; dd.setValue({ custom: true }); setHexNote(); cName.focus(); return; }
      st.official = o; dd.setValue(o);
      cName.value = o.color; cHex.value = o.hex || ''; if (o.hex) cPick.value = o.hex;
      setHexNote();
    }
    cPick.addEventListener('input', function () { cHex.value = cPick.value.toUpperCase(); });
    cHex.addEventListener('input', function () { if (/^#[0-9a-f]{6}$/i.test(cHex.value)) cPick.value = cHex.value; });
    cName.addEventListener('input', function () { if (st.official && cName.value.trim() !== st.official.color) { st.official = null; dd.setValue({ custom: true }); setHexNote(); } });

    async function refreshColors() {
      var mine = ++tok, c = currentProduct(), list = [], why = '';
      var mk = c ? (c.kind === 'existing' ? c.p.makerKey : c.kind === 'maker' ? c.rec.makerKey : '') : '';
      if (mk) {
        var loaded = await Mk.load();
        var rec = loaded && loaded.index[mk];
        if (rec) list = rec.colors; else why = 'The official color list could not be loaded, so type the color.';
      } else if (c) why = 'No official color list for this product, so type the color.';
      if (mine !== tok) return;
      ddBox.classList.toggle('hidden', !list.length);
      dd.setItems(list);
      var nm = cName.value.trim().toLowerCase(), hit = nm ? list.filter(function (x) { return x.color.toLowerCase() === nm; })[0] : null;
      if (hit) { st.official = hit; dd.setValue(hit); }
      else if (st.official && list.indexOf(st.official) !== -1) dd.setValue(st.official);
      else { st.official = null; dd.setValue(nm && list.length ? { custom: true } : null); }
      cNote.textContent = why; if (!why) setHexNote();
    }
    function refresh() {
      nbBox.classList.toggle('hidden', brandSel.value !== '__new');
      var isNew = prodSel.value === '__new';
      newBox.classList.toggle('hidden', !isNew);
      otherBox.classList.toggle('hidden', !otherShown());
      var v = chosenVariant(), c = currentProduct();
      note.textContent = c && c.kind === 'maker' ? 'This creates “' + c.rec.name + '” in the “' + c.rec.variant + '” tab on the ' + st.base.name + ' page.'
        : v ? 'This goes in the “' + v + '” tab on the ' + st.base.name + ' page.' : (edit && prodSel.value === '' && brandSel.value ? '' : 'The product sets which tab it appears under.');
      syncSpecs();
      refreshColors();
    }
    function resetOfficial() { if (st.official) { st.official = null; cName.value = ''; cHex.value = ''; dd.setValue(null); } }
    brandSel.addEventListener('change', function () { resetOfficial(); fillTypes(); fillProducts(''); });
    typeSel.addEventListener('change', function () { st.base = pages.filter(function (x) { return x.id === typeSel.value; })[0]; resetOfficial(); fillProducts(''); });
    prodSel.addEventListener('change', function () { resetOfficial(); if (prodSel.value === '__new') fillVariants(); refresh(); });
    variantSel.addEventListener('change', function () {
      var v = variantSel.value; st.rec = null;
      if (v && v !== '__other') {
        var rec = st.recList.filter(function (r) { return r.makerKey === v; })[0], ex = rec && existingByKey(rec.makerKey);
        if (ex) { fillProducts(ex.id); return; }          // already in your list: just select it
        st.rec = rec;
      }
      resetOfficial(); refresh();
    });
    npVar.addEventListener('input', refresh);

    var colorNo = specEd ? '5' : '4';
    var el = h('div', { class: 'stack-lg' },
      h('div', { class: 'editor-section' }, h('h4', null, '1 · Brand'), h('div', { class: 'stack' }, brandSel, nbBox)),
      h('div', { class: 'editor-section' }, h('h4', null, '2 · Filament type'), typeSel),
      h('div', { class: 'editor-section' }, h('h4', null, '3 · Product'), h('div', { class: 'stack' }, prodSel, newBox), note),
      specSec,
      h('div', { class: 'editor-section' }, h('h4', null, colorNo + ' · Color & amount'),
        h('div', { class: 'stack' }, ddBox, h('div', { class: 'row' }, cPick, h('div', { style: { flex: 1, minWidth: '140px' } }, cName), cHex), cNote, opts.amountEl || null)),
      hints);
    fillBrands(e0 ? e0.brandId || '' : '');
    fillTypes();
    fillProducts(e0 ? e0.productId || '' : '');
    Mk.load().then(function () { fillTypes(); if (prodSel.value === '__new' && !st.recList.length) fillVariants(); refresh(); });

    function check() {
      var errs = [], bid = brandSel.value, pid = prodSel.value, nbn = nbName.value.trim();
      if (!cName.value.trim()) errs.push('Enter the color name.');
      if (bid === '__new') {
        if (!nbn) errs.push('Enter the new brand’s name.');
        else if ((A.cat.brands || []).some(function (b) { return b.name.toLowerCase() === nbn.toLowerCase(); })) errs.push('That brand already exists. Pick it from the list.');
      } else if (!bid && !edit) errs.push('Choose a brand.');
      if (bid && pid === '__new') {
        if (st.recList.length && !variantSel.value) errs.push('Choose a variant, or pick Other….');
        else if (otherShown()) {
          var pn = npName.value.trim().toLowerCase();
          if (!pn) errs.push('Enter the new product’s name.');
          else if ((A.cat.products || []).some(function (p) { return p.brandId === bid && p.materialId === st.base.id && p.name.toLowerCase() === pn; })) errs.push('That product already exists for this brand. Pick it from the list.');
        }
      } else if (bid && bid !== '__new' && !pid && !edit) errs.push('Choose a product.');
      return errs;
    }
    function remember(p) {
      var i = (A.cat.products || []).findIndex(function (x) { return x.id === p.id; });
      if (i >= 0) A.cat.products[i] = p; else (A.cat.products = A.cat.products || []).push(p);
    }
    async function commit() {
      var bid = brandSel.value, pid = prodSel.value, brandId = bid === '__new' ? '' : bid;
      if (bid === '__new') {
        var nb = await store().saveItem('brands', { id: uniqueBrandId(nbName.value.trim()), name: nbName.value.trim(), website: nbSite.value.trim() });
        brandId = nb.id; (A.cat.brands = A.cat.brands || []).push(nb);
      }
      var productId = '', variant = null, sp = specEd ? specEd.payload() : null, c = currentProduct();
      if (brandId && c && c.kind === 'maker') {
        var rec = c.rec, ex = existingByKey(rec.makerKey);
        if (ex) { productId = ex.id; variant = ex.variant || 'Basic'; }
        else {
          var mp = await store().saveItem('products', Object.assign({ brandId: brandId, name: rec.name, materialId: st.base.id, variant: rec.variant, makerKey: rec.makerKey, source: 'maker', url: rec.url }, sp || {}));
          remember(mp); productId = mp.id; variant = mp.variant || 'Basic'; sp = null; if (specEd) specEd.clean();
        }
      } else if (brandId && pid === '__new') {
        var np = await store().saveItem('products', Object.assign({ brandId: brandId, name: npName.value.trim(), materialId: st.base.id, variant: npVar.value.trim() || 'Basic' }, sp || {}));
        remember(np); productId = np.id; variant = np.variant || 'Basic'; sp = null; if (specEd) specEd.clean();
      } else if (pid) { productId = pid; variant = (productOf(pid) || {}).variant || 'Basic'; }
      if (sp && productId) {                              // specs changed on an existing product: save them on the product so the next spool reuses them
        var before = productOf(productId), cur = clone(before); Object.assign(cur, sp);
        if (before.dataSheet) cur.dataSheet = before.dataSheet;                  // never replace a data sheet link you set
        remember(await store().saveItem('products', cur)); specEd.clean();
      }
      var target = productId ? await ensureTarget(st.base, variant) : (edit && orig ? orig.mat : st.base);
      var hex = /^#[0-9a-f]{6}$/i.test(cHex.value.trim()) ? cHex.value.trim().toUpperCase() : '';
      var name = cName.value.trim();
      var code = st.official ? (st.official.maker_code || '') : (e0 && e0.makerCode && e0.name.toLowerCase() === name.toLowerCase() ? e0.makerCode : '');
      return { brandId: brandId, productId: productId, variant: variant, target: target, base: st.base, color: { name: name, hex: hex, makerCode: code } };
    }
    return { el: el, st: st, check: check, commit: commit, focus: function () { (edit ? cName : brandSel).focus(); }, specs: specEd };
  }

  /* ---------- add / edit one stock entry ---------- */
  function entryModal(base0, orig) {
    var edit = !!orig, e0 = orig ? orig.entry : null;
    if (!pageMats().length) { toast('Add a material type first.', true); return; }
    var m = modal({ title: edit ? 'Edit filament' : 'Add filament', eyebrow: 'Filament', size: 'md', foot: true });
    var spools = h('input', { type: 'number', min: 1, max: 50, step: 1, value: 1, 'aria-label': 'Spools', style: { width: '84px' } });
    var size = h('select', { 'aria-label': 'Spool size', style: { width: 'auto' } }, [250, 500, 750, 1000, 2000, 3000].map(function (g) { return h('option', { value: g, selected: g === 1000 }, Core.fmtGrams(g)); }));
    size.value = '1000';
    var total = h('span', { class: 'mono' });
    function showTotal() { total.textContent = '= ' + Core.fmtGrams((parseInt(spools.value, 10) || 0) * parseInt(size.value, 10)); }
    spools.addEventListener('input', showTotal); size.addEventListener('change', showTotal); showTotal();
    var g0 = e0 ? Core.colorGrams(e0) : null;
    var gramsIn = h('input', { type: 'number', min: 0, step: 1, value: g0 == null ? '' : g0, placeholder: 'not tracked', 'aria-label': 'Grams on hand', style: { width: '120px' } });
    function bump(d) { gramsIn.value = Math.max(0, Math.round((parseFloat(gramsIn.value) || 0) + d)); }
    var amount = edit
      ? h('div', { class: 'stack' },
          h('div', { class: 'row' }, h('label', { class: 'f' }, h('span', null, 'Grams on hand'), gramsIn),
            h('button', { class: 'btn btn--sm btn--green', type: 'button', onclick: function () { bump(1000); } }, '+1 kg spool'),
            h('button', { class: 'btn btn--sm', type: 'button', onclick: function () { bump(-100); } }, '−100 g'),
            h('button', { class: 'btn btn--sm btn--danger', type: 'button', onclick: function () { gramsIn.value = 0; } }, 'Empty')),
          h('p', { class: 'hint', style: { margin: 0 } }, 'At 0 g it moves to “Colors used before”. Leave blank to stop tracking grams for this entry.'))
      : h('div', { class: 'row' }, spools, h('span', { class: 'mono dim' }, 'spool(s) ×'), size, total);
    var pk = filamentPicker({ base: base0, edit: edit, entry: e0, orig: orig, amountEl: amount });
    var err = h('div', { class: 'form-error hidden' });
    m.body.appendChild(h('div', { class: 'stack-lg' }, pk.el, err));
    setTimeout(function () { pk.focus(); }, 60);

    if (edit) m.foot.appendChild(h('button', { class: 'btn btn--danger', style: { marginRight: 'auto' }, onclick: async function () {
      if (!(await confirmBox('Remove ' + entryTitle(e0) + ' · ' + e0.name + ' from stock?', 'Remove', true))) return;
      try {
        var t = clone(orig.mat); t.colors = t.colors.filter(function (c) { return c.id !== e0.id; });
        await store().saveItem('materials', t); await reload(); m.close(); drawTab(); toast('Removed.');
      } catch (e) { toast(e.message, true); }
    } }, icon('trash'), 'Remove'));
    m.foot.appendChild(h('button', { class: 'btn', onclick: function () { m.close(); } }, 'Cancel'));
    m.foot.appendChild(h('button', { class: 'btn btn--primary', onclick: async function () {
      err.classList.add('hidden');
      var errs = pk.check(), grams = null;
      if (edit) {
        var gv = String(gramsIn.value).trim();
        if (gv !== '') { grams = Math.round(parseFloat(gv)); if (!(grams >= 0)) errs.push('Grams on hand must be 0 or more.'); }
      } else {
        var sp = parseInt(spools.value, 10);
        if (!(sp >= 1)) errs.push('Enter how many spools.'); else grams = sp * parseInt(size.value, 10);
      }
      if (errs.length) { err.textContent = errs.join(' '); err.classList.remove('hidden'); return; }
      try {
        A.madeVariant = null;
        var r = await pk.commit(), base = r.base, target = r.target;
        var entry = { id: e0 ? e0.id : Core.newEntryId(), name: r.color.name, hex: r.color.hex, brandId: r.brandId, productId: r.productId };
        if (r.color.makerCode) entry.makerCode = r.color.makerCode;
        if (e0 && e0.aliases) entry.aliases = e0.aliases;
        if (target.id === base.id) entry.variant = r.variant || (e0 && e0.variant) || 'Basic';
        if (grams === null) entry.inStock = true; else { entry.grams = grams; entry.inStock = grams > 0; }
        var merged = false;
        if (!edit) {
          var t = clone(target);
          var dup = t.colors.filter(function (c) { return (c.brandId || '') === r.brandId && (c.productId || '') === r.productId && Core.colorKey(c) === Core.colorKey(entry); })[0];
          if (dup) { dup.grams = (Core.colorGrams(dup) || 0) + grams; dup.inStock = true; if (!dup.hex && entry.hex) dup.hex = entry.hex; merged = true; } else t.colors.push(entry);
          await store().saveItem('materials', t);
        } else if (target.id === orig.mat.id) {
          var t1 = clone(orig.mat); t1.colors = t1.colors.map(function (c) { return c.id === e0.id ? entry : c; });
          await store().saveItem('materials', t1);
        } else {
          var o2 = clone(orig.mat); o2.colors = o2.colors.filter(function (c) { return c.id !== e0.id; });
          var t2 = clone(target); t2.colors.push(entry);
          await store().saveItem('materials', t2); await store().saveItem('materials', o2);
        }
        await reload(); m.close(); drawTab();
        toast((A.madeVariant ? 'Created ' + A.madeVariant.name + ' as its own material (abrasive), so it is never used for plain ' + base.name + ' requests. Turn it on for a hardened-nozzle printer under Fleet. ' : '') +
          (edit ? 'Saved.' : merged ? 'Added to the existing ' + entryTitle(entry) + ' · ' + entry.name + ' stock.' : entryTitle(entry) + ' · ' + entry.name + ' added.'));
      } catch (e) { err.textContent = e.message; err.classList.remove('hidden'); }
    } }, edit ? 'Save' : 'Add to stock'));
  }

  function logOrder() {
    if (!pageMats().length) { toast('Add a material type first.', true); return; }
    var m = modal({ title: 'Log a filament order', eyebrow: 'Filament', size: 'md', foot: true });
    var ref = h('input', { type: 'text', maxlength: 40, placeholder: 'Order number (optional)' });
    var rows = h('div', { class: 'stack', style: { gap: '14px' } });
    var err = h('div', { class: 'form-error hidden' });
    function addRow() {
      var n = h('input', { type: 'number', min: 1, max: 50, value: 1, 'aria-label': 'Spools', style: { width: '84px' } });
      var sz = h('select', { 'aria-label': 'Spool size', style: { width: 'auto' } }, [250, 500, 750, 1000, 2000, 3000].map(function (g) { return h('option', { value: g, selected: g === 1000 }, Core.fmtGrams(g)); }));
      sz.value = '1000';
      var tot = h('span', { class: 'mono' });
      function showTot() { tot.textContent = '= ' + Core.fmtGrams((parseInt(n.value, 10) || 0) * parseInt(sz.value, 10)); }
      n.addEventListener('input', showTot); sz.addEventListener('change', showTot); showTot();
      var pk = filamentPicker({ base: null, noSpecs: true, amountEl: h('div', { class: 'row' }, n, h('span', { class: 'mono dim' }, 'spool(s) ×'), sz, tot) });
      var row = h('div', { class: 'order-line' }, pk.el,
        h('button', { class: 'btn btn--sm btn--danger', type: 'button', style: { marginTop: '10px' }, onclick: function () { row.remove(); } }, icon('trash'), 'Remove this line'));
      row._pk = pk; row._amount = function () { var s = parseInt(n.value, 10); return s >= 1 ? s * parseInt(sz.value, 10) : 0; };
      rows.appendChild(row);
    }
    addRow();
    m.body.appendChild(h('div', { class: 'stack' }, h('label', { class: 'f' }, h('span', null, 'Order number'), ref), h('span', { class: 'f-label' }, 'Filament ordered'), rows,
      h('div', null, h('button', { class: 'btn btn--sm', type: 'button', onclick: addRow }, icon('plus'), 'Add line')),
      h('p', { class: 'hint', style: { margin: 0 } }, 'It shows as “on order” until you mark it received, scan the spools in, or the delivery email arrives. The color is added to stock when it arrives.'), err));
    m.foot.appendChild(h('button', { class: 'btn', onclick: function () { m.close(); } }, 'Cancel'));
    m.foot.appendChild(h('button', { class: 'btn btn--primary', onclick: async function () {
      err.classList.add('hidden');
      var lines = Array.from(rows.children), errs = [];
      if (!lines.length) errs.push('Add at least one line.');
      lines.forEach(function (r, i) {
        var e = r._pk.check(); if (!r._amount()) e.push('Enter how many spools.');
        if (e.length) errs.push((lines.length > 1 ? 'Line ' + (i + 1) + ': ' : '') + e.join(' '));
      });
      if (errs.length) { err.textContent = errs.join(' '); err.classList.remove('hidden'); return; }
      try {
        var items = [];
        for (var i = 0; i < lines.length; i++) {
          var r = await lines[i]._pk.commit();
          items.push({ materialId: r.target.id, color: r.color.name, grams: lines[i]._amount(), brandId: r.brandId, productId: r.productId,
            variant: r.target.id === r.base.id ? (r.variant || '') : '', hex: r.color.hex, makerCode: r.color.makerCode });
        }
        var out = await runStock({ op: 'order', ref: ref.value.trim(), items: items }, 'Order logged.');
        if (out) m.close();
      } catch (e) { err.textContent = e.message; err.classList.remove('hidden'); }
    } }, 'Save order'));
  }

  function editMaterial(orig) {
    var mt = orig ? clone(orig) : { id: '', name: '', fullName: '', description: '', density: 1.24, nozzleTemp: 210, bedTemp: 60, enclosure: false, abrasive: false, flexible: false, colors: [] };
    var m = modal({ title: orig ? 'Edit material' : 'New material type', eyebrow: 'Filament', size: 'md', foot: true });
    var others = A.cat.materials.filter(function (x) { return x.id !== mt.id && !x.baseId; });
    var f = {
      name: h('input', { type: 'text', value: mt.name, maxlength: 30, placeholder: 'e.g. PETG' }),
      fullName: h('input', { type: 'text', value: mt.fullName || '', maxlength: 80 }),
      aliases: h('input', { type: 'text', value: (mt.aliases || []).join(', '), maxlength: 300, placeholder: 'e.g. PLA+, PLA Basic, Matte PLA' }),
      description: h('textarea', { value: mt.description || '', maxlength: 400, placeholder: 'Shown to visitors when they select this filament' }),
      nozzle: h('input', { type: 'number', min: 0, value: mt.nozzleTemp }), bed: h('input', { type: 'number', min: 0, value: mt.bedTemp }),
      density: h('input', { type: 'number', min: 0.5, max: 3, step: 0.01, value: mt.density || 1.24 }),
      enclosure: h('input', { type: 'checkbox', checked: !!mt.enclosure }), abrasive: h('input', { type: 'checkbox', checked: !!mt.abrasive }), flexible: h('input', { type: 'checkbox', checked: !!mt.flexible }),
      baseId: h('select', { 'aria-label': 'Variant of' }, h('option', { value: '' }, 'No, this is its own material page'), others.map(function (x) { return h('option', { value: x.id }, 'Yes, a tab on the ' + x.name + ' page'); })),
      variantName: h('input', { type: 'text', value: mt.variantName || '', maxlength: 30, placeholder: 'e.g. CF' })
    };
    f.baseId.value = mt.baseId && others.some(function (x) { return x.id === mt.baseId; }) ? mt.baseId : '';
    var err = h('div', { class: 'form-error hidden' });
    m.body.appendChild(h('div', { class: 'stack-lg' },
      h('div', { class: 'grid-2' }, h('label', { class: 'f' }, h('span', { class: 'req' }, 'Short name'), f.name), h('label', { class: 'f' }, h('span', null, 'Full name'), f.fullName)),
      h('label', { class: 'f' }, h('span', null, 'Description'), f.description),
      h('label', { class: 'f' }, h('span', null, 'Also known as (comma separated, used to read order emails)'), f.aliases),
      h('div', { class: 'editor-section' }, h('h4', null, 'Print requirements'),
        h('div', { class: 'stack' },
          h('div', { class: 'grid-3' }, h('label', { class: 'f' }, h('span', null, 'Nozzle temp °C'), f.nozzle), h('label', { class: 'f' }, h('span', null, 'Bed temp °C'), f.bed), h('label', { class: 'f' }, h('span', null, 'Density g/cm³'), f.density)),
          h('div', { class: 'checks' }, h('label', { class: 'check' }, f.enclosure, 'Needs enclosure'), h('label', { class: 'check' }, f.abrasive, 'Abrasive (hardened nozzle)'), h('label', { class: 'check' }, f.flexible, 'Flexible (direct drive)')),
          h('p', { class: 'hint', style: { margin: 0 } }, 'Used by the printer editor\'s "Auto-select from specs" and its warnings.'))),
      h('div', { class: 'editor-section' }, h('h4', null, 'Variant'),
        h('div', { class: 'grid-2' }, h('label', { class: 'f' }, h('span', null, 'Is this a variant of another material?'), f.baseId), h('label', { class: 'f' }, h('span', null, 'Tab name'), f.variantName)),
        h('p', { class: 'hint', style: { marginBottom: 0 } }, 'CF and GF filaments show as a tab on their base material\'s page. They stay a separate material for printers and requests, so hardened-nozzle rules still apply.')),
      orig ? h('p', { class: 'hint', style: { margin: 0 } }, 'Colors and grams are managed on the material page with “Add filament”.') : null,
      err));

    if (orig) m.foot.appendChild(h('button', { class: 'btn btn--danger', style: { marginRight: 'auto' }, onclick: async function () {
      var used = A.cat.library.filter(function (i) { return (i.materials || []).indexOf(orig.id) !== -1; }).length;
      var n = (orig.colors || []).length;
      if (!(await confirmBox('Delete ' + orig.name + (n ? ' and its ' + n + ' stock entr' + (n === 1 ? 'y' : 'ies') : '') + '? It will be removed from every printer' + (used ? ' and is allowed on ' + used + ' library print(s)' : '') + '.', 'Delete', true))) return;
      try { await store().deleteItem('materials', orig.id); await reload(); m.close(); A.matPage = null; drawTab(); toast('Material deleted.'); } catch (e) { toast(e.message, true); }
    } }, icon('trash'), 'Delete'));
    m.foot.appendChild(h('button', { class: 'btn', onclick: function () { m.close(); } }, 'Cancel'));
    m.foot.appendChild(h('button', { class: 'btn btn--primary', onclick: async function () {
      err.classList.add('hidden');
      mt.name = f.name.value.trim(); mt.fullName = f.fullName.value.trim(); mt.description = f.description.value.trim();
      mt.aliases = f.aliases.value.split(',').map(function (x) { return x.trim(); }).filter(Boolean).slice(0, 30);
      mt.nozzleTemp = num(f.nozzle.value); mt.bedTemp = num(f.bed.value); mt.density = num(f.density.value) || 1.24;
      mt.enclosure = f.enclosure.checked; mt.abrasive = f.abrasive.checked; mt.flexible = f.flexible.checked;
      if (f.baseId.value) { mt.baseId = f.baseId.value; mt.variantName = f.variantName.value.trim(); } else { delete mt.baseId; delete mt.variantName; }
      var errs = [];
      if (!mt.name) errs.push('Name is required.');
      if (mt.baseId && !mt.variantName) errs.push('Give the variant a tab name, e.g. CF.');
      if (errs.length) { err.textContent = errs.join(' '); err.classList.remove('hidden'); return; }
      var isNew = !mt.id;
      if (isNew) { var base = slug(mt.name), id = base, n = 2; while (A.cat.materials.some(function (x) { return x.id === id; })) id = base + n++; mt.id = id; }
      try {
        await store().saveItem('materials', mt); await reload(); m.close(); drawTab();
        toast(isNew ? mt.name + ' added. Use “Add filament” to log stock, then enable it on printers under Fleet and on prints under Library.' : 'Material saved.');
      } catch (e) { if (isNew) mt.id = ''; err.textContent = e.message; err.classList.remove('hidden'); }
    } }, 'Save material'));
  }

  /* ================= AUTOMATION ================= */
  function automationCard() {
    var card = h('div', { class: 'panel pad stack' }, h('h4', null, 'Filament order automation'));
    var emailUrl = new URL('api/hooks/email', location.href.split('#')[0]).href;
    var stockUrl = new URL('api/hooks/stock', location.href.split('#')[0]).href;
    function urlRow(label, u) { return h('div', null, h('span', { class: 'f-label' }, label), h('div', { class: 'url-box' }, h('code', null, u), h('button', { class: 'icon-btn', 'aria-label': 'Copy', onclick: function () { PH.copyText(u); } }, icon('copy')))); }
    if (store().mode !== 'server') {
      card.appendChild(h('p', { class: 'hint', style: { margin: 0 } }, 'Email automation needs the live server, because your email service has to reach a web address. Until then, test the reader under Filament → Paste order email. Setup steps are in the README.'));
      return card;
    }
    var keyCode = h('code', null, 'loading…'), key = '', shown = false;
    function showKey() { keyCode.textContent = !key ? '—' : shown ? key : key.slice(0, 6) + '•'.repeat(18); }
    store().hookKey().then(function (k) { key = k; showKey(); }).catch(function (e) { keyCode.textContent = e.message; });
    card.appendChild(urlRow('Email webhook (for forwarded order emails)', emailUrl));
    card.appendChild(urlRow('Stock webhook (for scripts and other tools)', stockUrl));
    card.appendChild(h('div', null, h('span', { class: 'f-label' }, 'Automation key — send as header X-PrintHub-Key'),
      h('div', { class: 'key-box' }, keyCode,
        h('button', { class: 'btn btn--sm', onclick: function () { shown = !shown; showKey(); } }, 'Show'),
        h('button', { class: 'btn btn--sm', onclick: function () { PH.copyText(key); } }, icon('copy'), 'Copy'),
        h('button', { class: 'btn btn--sm btn--danger', onclick: async function () {
          if (!(await confirmBox('Make a new key? Automations using the old key stop working until you paste the new one.', 'New key', true))) return;
          key = await store().hookKey(true); shown = true; showKey(); toast('New automation key created.');
        } }, 'New key'))));
    card.appendChild(h('ol', { class: 'steps' },
      h('li', null, 'In ', h('b', null, 'Make'), ', create a scenario that starts with ', h('b', null, 'Webhooks → Custom mailhook'), '. Make gives you an email address for it.'),
      h('li', null, 'Add ', h('b', null, 'HTTP → Make a request'), ': method POST, the email webhook URL above, header ', h('b', null, 'X-PrintHub-Key'), ' = your key, body type ', h('b', null, 'application/x-www-form-urlencoded'), ' with fields subject, text and html mapped from the mailhook. Turn the scenario on.'),
      h('li', null, 'In ', h('b', null, 'Outlook.com (Hotmail)'), ': Settings → Mail → Rules → Add new rule. Condition: from your filament stores (e.g. amazon.com, bambulab.com) and subject includes "order" or "delivered". Action: ', h('b', null, 'Forward to'), ' the Make mailhook address.'),
      h('li', null, 'Forward one old order email to the mailhook address and watch ', h('b', null, 'Filament → Stock activity'), '.')));
    return card;
  }

  /* ================= SETTINGS ================= */
  function tabSettings(box) {
    var s = A.cat.settings || {};
    var f = {
      siteName: h('input', { type: 'text', value: s.siteName || '', maxlength: 40 }),
      tagline: h('input', { type: 'text', value: s.tagline || '', maxlength: 90 }),
      unitName: h('input', { type: 'text', value: s.unitName || '', maxlength: 90, placeholder: 'e.g. 123rd Maintenance Squadron' }),
      contactEmail: h('input', { type: 'email', value: s.contactEmail || '', maxlength: 120 }),
      announcement: h('input', { type: 'text', value: s.announcement || '', maxlength: 200, placeholder: 'Optional banner shown at the top of every page' }),
      maxQuantity: h('input', { type: 'number', min: 1, max: 100, value: s.maxQuantity || 10 }),
      lowStock: h('input', { type: 'number', min: 0, step: 50, value: s.lowStockGrams != null ? s.lowStockGrams : 250 }),
      disclaimer: h('textarea', { value: s.disclaimer || '', maxlength: 400 })
    };
    var saveBtn = h('button', { class: 'btn btn--primary', onclick: async function () {
      var out = { siteName: f.siteName.value.trim() || 'PRINT HUB', tagline: f.tagline.value.trim(), unitName: f.unitName.value.trim(), contactEmail: f.contactEmail.value.trim(),
        announcement: f.announcement.value.trim(), maxQuantity: Math.max(1, Math.min(100, parseInt(f.maxQuantity.value, 10) || 10)), lowStockGrams: Math.max(0, parseInt(f.lowStock.value, 10) || 0), disclaimer: f.disclaimer.value.trim() };
      try { await store().saveSettings(out); await reload(); toast('Settings saved.'); } catch (e) { toast(e.message, true); }
    } }, 'Save settings');

    var cur = h('input', { type: 'password', autocomplete: 'current-password' }), nx = h('input', { type: 'password', autocomplete: 'new-password' }), nx2 = h('input', { type: 'password', autocomplete: 'new-password' });
    var pwBtn = h('button', { class: 'btn', onclick: async function () {
      if (nx.value !== nx2.value) { toast('New passwords do not match.', true); return; }
      try { await store().changePassword(cur.value, nx.value); cur.value = nx.value = nx2.value = ''; toast('Password changed.'); PH.renderAdmin(A.root, 'settings'); PH.refreshCatalog(); } catch (e) { toast(e.message, true); }
    } }, 'Change password');

    var importIn = h('input', { type: 'file', accept: '.json,application/json', class: 'sr-only' });
    importIn.addEventListener('change', async function () {
      var file = importIn.files[0]; importIn.value = ''; if (!file) return;
      try {
        var obj = JSON.parse(await file.text());
        if (!(await confirmBox('Replace ALL current data (library, fleet, filament, requests, settings) with this backup?', 'Import', true))) return;
        await store().importData(obj); await reload(); PH.renderAdmin(A.root, 'settings'); toast('Backup imported.');
      } catch (e) { toast('Import failed: ' + e.message, true); }
    });

    box.appendChild(h('div', { class: 'detail-cols' },
      h('div', { class: 'panel pad stack' }, h('h4', null, 'Site'),
        h('div', { class: 'grid-2' }, h('label', { class: 'f' }, h('span', null, 'Site name'), f.siteName), h('label', { class: 'f' }, h('span', null, 'Max quantity per request'), f.maxQuantity)),
        h('label', { class: 'f' }, h('span', null, 'Low-stock warning below (grams)'), f.lowStock),
        h('label', { class: 'f' }, h('span', null, 'Tagline'), f.tagline),
        h('label', { class: 'f' }, h('span', null, 'Unit / organization'), f.unitName),
        h('label', { class: 'f' }, h('span', null, 'Contact email (shown nowhere yet — for your records)'), f.contactEmail),
        h('label', { class: 'f' }, h('span', null, 'Announcement banner'), f.announcement),
        h('label', { class: 'f' }, h('span', null, 'Footer disclaimer'), f.disclaimer),
        h('div', null, saveBtn)),
      h('div', { class: 'stack-lg' },
        h('div', { class: 'panel pad stack' }, h('h4', null, 'Admin password'),
          h('label', { class: 'f' }, h('span', null, 'Current password'), cur), h('div', { class: 'grid-2' }, h('label', { class: 'f' }, h('span', null, 'New password'), nx), h('label', { class: 'f' }, h('span', null, 'Confirm'), nx2)),
          h('div', null, pwBtn)),
        automationCard(),
        h('div', { class: 'panel pad stack' }, h('h4', null, 'Data & backups'),
          h('p', { class: 'hint', style: { margin: 0 } }, store().mode === 'demo'
            ? 'Demo mode keeps everything in this browser. Export a backup to move your library, fleet and filament (including photos and models) onto the live server.'
            : 'Data is stored on the server in data/db.json, uploads in data/uploads/. Export includes records only; back up the uploads folder separately.'),
          h('div', { class: 'row' },
            PH.canDownload ? h('button', { class: 'btn', onclick: async function () { try { PH.downloadJson(await store().exportData(), 'printhub-backup-' + new Date().toISOString().slice(0, 10) + '.json'); } catch (e) { toast(e.message, true); } } }, icon('download'), 'Export backup') : h('span', { class: 'hint' }, 'Export is available on the hosted site.'),
            h('button', { class: 'btn', onclick: function () { importIn.click(); } }, icon('upload'), 'Import backup'), importIn),
          store().mode === 'demo' ? h('div', null, h('button', { class: 'btn btn--danger btn--sm', onclick: async function () {
            if (!(await confirmBox('Reset all demo data back to the starter library, fleet and filament? Requests and uploads will be erased.', 'Reset', true))) return;
            await store().reset(); await reload(); PH.renderAdmin(A.root, 'settings'); PH.updatePendingBadge(); toast('Demo data reset.');
          } }, 'Reset demo data')) : null),
        h('div', { class: 'panel pad' }, h('h4', { style: { marginBottom: '8px' } }, 'Mode'),
          h('p', { class: 'hint', style: { margin: 0 } }, store().mode === 'demo'
            ? 'DEMO — no server detected. Requests only exist in the browser that submitted them. Start server.js (see README) to accept requests from everyone.'
            : 'LIVE — connected to the Print Hub server. Requests, uploads and admin changes are shared with all visitors.')))));
  }

  /* ================= DEV REQUESTS (admin -> developer tickets) ================= */
  var PRIORITY_TONE = { low: 'gray', normal: 'blue', high: 'amber', urgent: 'red' };
  function priorityPill(p) { return h('span', { class: 'pill tone-' + (PRIORITY_TONE[p] || 'gray') }, Core.TICKET_PRIORITY[p] || p); }
  function ticketPill(st) { var s = Core.TICKET_STATUS[st] || { label: st, tone: 'gray' }; return h('span', { class: 'pill tone-' + s.tone }, s.label); }

  function notifyLines(t) {
    var list = t.notified || [];
    if (!list.length) return h('div', { class: 'hint' }, 'No alert has been sent for this request.');
    return h('div', { class: 'stack', style: { gap: '6px' } }, list.map(function (n) {
      return h('div', { class: 'notify-line ' + (n.ok ? 'ok' : 'bad') },
        h('span', { class: 'mark' }, n.ok ? '✓' : '✕'),
        h('span', null, n.ok ? ((n.label || n.channel) + ' alert sent ' + PH.fmtAgo(n.at)) : ((n.label && n.label !== 'None' ? n.label + ' alert failed: ' : '') + (n.error || 'Not sent'))));
    }));
  }
  function notifyToast(t) {
    var list = t.notified || [], ok = list.filter(function (n) { return n.ok; });
    if (ok.length) toast(t.id + ' submitted. Developer alerted via ' + ok.map(function (n) { return n.label || n.channel; }).join(' + ') + '.');
    else toast(t.id + ' saved, but no alert went out: ' + ((list[0] && list[0].error) || 'unknown error'), true);
  }

  async function refreshTickets() {
    var d = await store().devTickets(); A.tickets = d.tickets; A.devChannels = d.channels; A.requesterEmail = !!d.requesterEmail;
  }

  function tabDev(box) {
    var channels = A.devChannels || [], demo = store().mode === 'demo';
    box.appendChild(channels.length
      ? h('div', { class: 'panel pad', style: { marginBottom: '18px' } }, h('div', { class: 'row', style: { gap: '10px', alignItems: 'center', flexWrap: 'wrap' } },
          h('span', { class: 'pill tone-green' }, 'Alerts on'),
          h('span', { class: 'hint', style: { margin: 0, flex: '1 1 260px' } }, 'New requests are sent to the developer via ' + channels.map(function (c) { return c.label + (c.to ? ' (' + c.to + ')' : ''); }).join(' + ') + '.' + (A.requesterEmail ? ' Status updates can be emailed to the requester.' : '')),
          h('button', { class: 'btn btn--sm', onclick: async function (e) {
            var b = e.currentTarget; b.disabled = true; var l = b.textContent; b.textContent = 'Sending…';
            try {
              var r = (await store().testDevAlert()).results, ok = r.filter(function (x) { return x.ok; }), bad = r.filter(function (x) { return !x.ok; });
              if (ok.length) toast('Test alert sent via ' + ok.map(function (x) { return x.label; }).join(' + ') + '. Check your inbox / channel.' + (bad.length ? ' Failed: ' + bad.map(function (x) { return x.label + ' (' + x.error + ')'; }).join(', ') : ''), !!bad.length);
              else toast('Test alert failed: ' + (bad[0] && bad[0].error || 'unknown error'), true);
            } catch (err) { toast(err.message, true); }
            b.disabled = false; b.textContent = l;
          } }, 'Send test alert')))
      : h('div', { class: 'form-error', style: { marginBottom: '18px' } }, demo
          ? 'Demo mode: requests are saved in this browser only and no alerts can be sent. Run the server to notify the developer.'
          : 'No alert channel is set up on the server yet. Requests are saved here, but nobody is notified. Set DEV_NOTIFY_EMAIL + RESEND_API_KEY and/or DEV_WEBHOOK_URL (see README).'));

    /* ---- form ---- */
    var settings = (A.cat && A.cat.settings) || {};
    var f = {
      title: h('input', { type: 'text', maxlength: 120, placeholder: 'Short summary, e.g. “Add a dark/light theme toggle”' }),
      type: h('select', null, Object.keys(Core.TICKET_TYPES).map(function (k) { return h('option', { value: k, selected: k === 'change' }, Core.TICKET_TYPES[k]); })),
      priority: h('select', null, Object.keys(Core.TICKET_PRIORITY).map(function (k) { return h('option', { value: k, selected: k === 'normal' }, Core.TICKET_PRIORITY[k]); })),
      area: h('select', null, Core.TICKET_AREAS.map(function (a) { return h('option', { value: a, selected: a === 'Whole site / other' }, a); })),
      description: h('textarea', { rows: 6, maxlength: 4000, placeholder: 'What should change? Include what you see today and what is wrong or missing. Steps to reproduce help for bugs.' }),
      expected: h('textarea', { rows: 3, maxlength: 1500, placeholder: 'Optional: how should it look or work when it is done?' }),
      submittedBy: h('input', { type: 'text', maxlength: 80, placeholder: 'Your name' }),
      replyEmail: h('input', { type: 'email', maxlength: 120, value: settings.contactEmail || '', placeholder: 'Where the developer can reach you' })
    };
    var pending = [];
    var attachBox = h('div', { class: 'attach-list' });
    var fileIn = h('input', { type: 'file', accept: '.png,.jpg,.jpeg,.webp,.gif,image/*', multiple: true, class: 'sr-only' });
    function drawAttach() {
      clear(attachBox);
      pending.forEach(function (p, i) {
        attachBox.appendChild(h('div', { class: 'attach-chip' }, h('img', { src: p.url, alt: p.file.name }),
          h('button', { type: 'button', class: 'x', 'aria-label': 'Remove ' + p.file.name, onclick: function () { URL.revokeObjectURL(p.url); pending.splice(i, 1); drawAttach(); } }, icon('x')),
          h('div', { class: 'nm' }, p.file.name)));
      });
    }
    function addFiles(list) {
      Array.prototype.slice.call(list).forEach(function (file) {
        if (Core.IMAGE_EXT.indexOf(Core.ext(file.name)) === -1) {
          if (/^image\/(png|jpe?g|webp|gif)$/.test(file.type)) file = new File([file], 'screenshot-' + Date.now() + '.' + file.type.split('/')[1].replace('jpeg', 'jpg'), { type: file.type });
          else { toast('“' + file.name + '” is not a PNG, JPG, WebP or GIF image.', true); return; }
        }
        if (pending.length >= Core.TICKET_MAX_FILES) { toast('You can attach up to ' + Core.TICKET_MAX_FILES + ' screenshots.', true); return; }
        if (file.size > Core.TICKET_MAX_FILE_BYTES) { toast(file.name + ' is larger than ' + (Core.TICKET_MAX_FILE_BYTES / 1048576) + ' MB.', true); return; }
        pending.push({ file: file, ref: null, url: URL.createObjectURL(file) });
      });
      drawAttach();
    }
    fileIn.addEventListener('change', function () { addFiles(fileIn.files); fileIn.value = ''; });
    var err = h('div', { class: 'form-error hidden' });
    var submit = h('button', { class: 'btn btn--primary', onclick: async function () {
      err.classList.add('hidden');
      submit.disabled = true; var label = submit.textContent; submit.textContent = 'Sending…';
      try {
        for (var i = 0; i < pending.length; i++) if (!pending[i].ref) pending[i].ref = await store().uploadFile(pending[i].file);
        var t = await store().createDevTicket({ title: f.title.value, type: f.type.value, priority: f.priority.value, area: f.area.value,
          description: f.description.value, expected: f.expected.value, submittedBy: f.submittedBy.value, replyEmail: f.replyEmail.value,
          attachments: pending.map(function (p) { return p.ref; }) });
        pending.forEach(function (p) { URL.revokeObjectURL(p.url); });
        devFilter = 'open';
        await PH.renderAdmin(A.root, 'dev');
        window.scrollTo(0, 0);
        notifyToast(t);
      } catch (e) { err.textContent = e.message; err.classList.remove('hidden'); submit.disabled = false; submit.textContent = label; }
    } }, icon('plus'), 'Submit request');

    var form = h('div', { class: 'panel pad stack' }, h('h4', null, 'New development request'),
      h('p', { class: 'hint', style: { margin: 0 } }, 'Describe a change, fix or new feature for Print Hub. The developer is alerted as soon as you submit.'),
      h('label', { class: 'f' }, h('span', null, 'Title'), f.title),
      h('div', { class: 'grid-2' }, h('label', { class: 'f' }, h('span', null, 'Type'), f.type), h('label', { class: 'f' }, h('span', null, 'Priority'), f.priority)),
      h('label', { class: 'f' }, h('span', null, 'Where in the app?'), f.area),
      h('label', { class: 'f' }, h('span', null, 'Details'), f.description),
      h('label', { class: 'f' }, h('span', null, 'Expected result (optional)'), f.expected),
      h('div', null, h('span', { class: 'f-label' }, 'Screenshots (optional)'), h('div', { class: 'hint', style: { marginBottom: '8px' } }, 'Up to ' + Core.TICKET_MAX_FILES + ' images, 5 MB each. You can also paste one with Ctrl/⌘ + V.'),
        h('div', null, h('button', { type: 'button', class: 'btn btn--sm', onclick: function () { fileIn.click(); } }, icon('upload'), 'Add screenshots'), fileIn), attachBox),
      h('div', { class: 'grid-2' }, h('label', { class: 'f' }, h('span', null, 'Your name'), f.submittedBy), h('label', { class: 'f' }, h('span', null, 'Reply email'), f.replyEmail)),
      err, h('div', null, submit));
    form.addEventListener('paste', function (e) { var fl = e.clipboardData && e.clipboardData.files; if (fl && fl.length) { e.preventDefault(); addFiles(fl); } });

    /* ---- list ---- */
    var counts = { all: A.tickets.length, open: A.tickets.filter(function (t) { return Core.TICKET_OPEN.indexOf(t.status) !== -1; }).length };
    Core.TICKET_STATUS_ORDER.forEach(function (s) { counts[s] = A.tickets.filter(function (t) { return t.status === s; }).length; });
    var tiles = [['open', 'Open', 'amber'], ['all', 'All', 'silver']].concat(Core.TICKET_STATUS_ORDER.map(function (s) { return [s, Core.TICKET_STATUS[s].label, Core.TICKET_STATUS[s].tone]; }));
    var statRow = h('div', { class: 'stat-row' }, tiles.map(function (t) {
      return h('button', { class: 'stat' + (devFilter === t[0] ? ' on' : ''), style: { '--c': PH.TONE_VAR[t[2]] || 'var(--silver)' }, onclick: function () { devFilter = t[0]; drawTab(); } },
        h('div', { class: 'v' }, String(counts[t[0]] || 0)), h('div', { class: 'k' }, t[1]));
    }));
    var rows = A.tickets.filter(function (t) {
      return devFilter === 'all' ? true : devFilter === 'open' ? Core.TICKET_OPEN.indexOf(t.status) !== -1 : t.status === devFilter;
    }).sort(function (a, b) { return b.createdAt - a.createdAt; });
    var list = rows.length
      ? h('div', { class: 'panel', style: { overflowX: 'auto' } }, h('table', { class: 'table' },
          h('thead', null, h('tr', null, h('th', null, 'ID'), h('th', null, 'Request'), h('th', { class: 'hide-sm' }, 'Priority'), h('th', null, 'Status'), h('th', { class: 'hide-sm' }, 'Submitted'))),
          h('tbody', null, rows.map(function (t) {
            return h('tr', { tabindex: 0, onclick: function () { openTicket(t.id); }, onkeydown: function (e) { if (e.key === 'Enter') openTicket(t.id); } },
              h('td', { class: 'id' }, t.id),
              h('td', null, h('div', null, t.title), h('div', { class: 'dim', style: { fontSize: '12px' } }, t.area + ' · ' + Core.TICKET_TYPES[t.type])),
              h('td', { class: 'hide-sm' }, priorityPill(t.priority)),
              h('td', null, ticketPill(t.status)),
              h('td', { class: 'hide-sm mono dim', style: { fontSize: '12px' } }, PH.fmtAgo(t.createdAt)));
          }))))
      : h('div', { class: 'empty' }, h('h3', null, 'No requests here'), h('div', null, A.tickets.length ? 'Nothing matches this filter.' : 'Submit your first development request using the form.'));

    box.appendChild(h('div', { class: 'detail-cols' }, form, h('div', null, statRow, list)));
  }

  function viewShot(a) {
    var v = modal({ title: a.name, eyebrow: 'Screenshot', size: 'md' });
    var img = PH.imgRef(a, a.name); img.style.maxWidth = '100%'; img.style.display = 'block'; img.style.margin = '0 auto';
    v.body.appendChild(img);
    if (PH.canDownload) v.body.appendChild(h('div', { style: { marginTop: '14px' } }, h('button', { class: 'btn btn--sm', onclick: function () { PH.downloadRef(a); } }, icon('download'), 'Download')));
  }

  function openTicket(id) {
    var m = modal({ title: id, eyebrow: 'Development request', size: 'md' });
    function find() { return A.tickets.filter(function (x) { return x.id === id; })[0]; }
    async function sync() { await refreshTickets(); draw(); drawTab(); }
    function draw() {
      var t = find();
      if (!t) { m.close(); return; }
      clear(m.body); m.titleEl.textContent = t.id + ' — ' + t.title;
      var channels = A.devChannels || [];
      var statusSel = h('select', null, Core.TICKET_STATUS_ORDER.map(function (s) { return h('option', { value: s, selected: s === t.status }, Core.TICKET_STATUS[s].label); }));
      var note = h('textarea', { rows: 3, maxlength: 2000, placeholder: 'Add a progress note, question or resolution (optional if you only change the status)' });
      var canMail = !!(A.requesterEmail && t.replyEmail);
      var mailCb = h('input', { type: 'checkbox', checked: canMail, disabled: !canMail });
      var mailWhy = canMail ? 'Email the requester about this update (' + t.replyEmail + ')'
        : (!t.replyEmail ? 'No reply email on this request, so the requester can’t be emailed.' : 'Email isn’t set up on the server, so the requester can’t be emailed.');
      var timeline = h('ul', { class: 'timeline' }, t.history.slice().reverse().map(function (e) {
        var s = e.status ? Core.TICKET_STATUS[e.status] : null;
        return h('li', { style: { '--c': s ? PH.TONE_VAR[s.tone] : 'var(--gray)' } },
          h('div', null, h('span', { class: 'when' }, PH.fmtDate(e.at)), s ? h('span', { style: { marginLeft: '8px' } }, ticketPill(e.status)) : null),
          e.message ? h('div', { class: 'msg' }, e.message) : null,
          e.notify ? h('div', { class: 'notify-line ' + (e.notify.ok ? 'ok' : 'bad'), style: { marginTop: '6px' } }, h('span', { class: 'mark' }, e.notify.ok ? '✓' : '✕'),
            h('span', null, e.notify.ok ? 'Requester emailed (' + e.notify.to + ')' : 'Requester email failed: ' + (e.notify.error || 'unknown error'))) : null);
      }));
      m.body.appendChild(h('div', { class: 'stack-lg' },
        h('div', { class: 'row', style: { gap: '8px', flexWrap: 'wrap', alignItems: 'center' } }, ticketPill(t.status), priorityPill(t.priority),
          h('span', { class: 'type-badge custom' }, Core.TICKET_TYPES[t.type]), h('span', { class: 'mono dim', style: { fontSize: '12px' } }, t.area + ' · submitted ' + PH.fmtDate(t.createdAt))),
        h('div', { class: 'stack' },
          h('div', { class: 'ticket-text' }, t.description),
          t.expected ? h('div', null, h('div', { class: 'eyebrow' }, 'Expected result'), h('div', { class: 'ticket-text' }, t.expected)) : null,
          (t.attachments && t.attachments.length) ? h('div', null, h('div', { class: 'eyebrow', style: { marginBottom: '8px' } }, 'Screenshots'),
            h('div', { class: 'attach-list' }, t.attachments.map(function (a) { return h('button', { type: 'button', class: 'attach-thumb', title: a.name, onclick: function () { viewShot(a); } }, PH.imgRef(a, a.name)); }))) : null,
          h('div', { class: 'hint' }, 'From ' + (t.submittedBy || 'Admin') + (t.replyEmail ? ' · ' + t.replyEmail : ''))),
        h('div', { class: 'panel pad stack' }, h('h4', null, 'Developer alert'), notifyLines(t),
          h('div', null, h('button', { class: 'btn btn--sm', disabled: !channels.length, title: channels.length ? '' : 'No alert channel configured', onclick: async function () {
            try { var r = await store().notifyDevTicket(id); await sync(); notifyToast(r); } catch (e) { toast(e.message, true); }
          } }, 'Send alert again'))),
        h('div', { class: 'panel pad stack' }, h('h4', null, 'Update status'),
          h('label', { class: 'f' }, h('span', null, 'Status'), statusSel), h('label', { class: 'f' }, h('span', null, 'Note'), note),
          h('label', { class: 'check' + (canMail ? '' : ' dim') }, mailCb, mailWhy),
          h('div', null, h('button', { class: 'btn btn--primary', onclick: async function () {
            try {
              var u = await store().updateDevTicket(id, { status: statusSel.value, message: note.value, notifyRequester: mailCb.checked });
              await sync();
              var n = u.history[u.history.length - 1].notify;
              if (n && n.ok) toast('Request updated. Requester emailed.'); else if (n) toast('Request updated, but the email failed: ' + (n.error || 'unknown error'), true); else toast('Request updated.');
            } catch (e) { toast(e.message, true); }
          } }, 'Save update'))),
        h('div', null, h('h4', { style: { marginBottom: '12px' } }, 'History'), timeline),
        h('div', null, h('button', { class: 'btn btn--danger btn--sm', onclick: async function () {
          if (!(await confirmBox('Delete ' + id + ' permanently?', 'Delete', true))) return;
          try { await store().deleteDevTicket(id); await refreshTickets(); m.close(); drawTab(); toast('Request deleted.'); } catch (e) { toast(e.message, true); }
        } }, icon('trash'), 'Delete request'))));
    }
    draw();
  }
})();

;
/* ===== pwa ===== */
/* Print Hub — "Install as app" support (PWA).
 * Registers the service worker and shows an Install App button.
 *   Android / Chrome / Edge / desktop: one tap opens the native install prompt.
 *   iPhone / iPad (Safari): shows Add-to-Home-Screen instructions (Apple has no install prompt).
 * Does nothing when the site is opened as a plain file (demo mode from double-clicking index.html).
 */
(function () {
  'use strict';
  var secure = location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  var standalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  var ua = navigator.userAgent || '';
  var isIOS = /iphone|ipad|ipod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var deferred = null;
  var btn = document.getElementById('installBtn');

  function show() { if (btn && !standalone) btn.classList.remove('hidden'); }
  function hide() { if (btn) btn.classList.add('hidden'); }

  /* ---- service worker ---- */
  if ('serviceWorker' in navigator && secure) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('sw.js').then(function (reg) {
        reg.addEventListener('updatefound', function () {
          var w = reg.installing;
          if (!w) return;
          w.addEventListener('statechange', function () {
            if (w.state === 'installed' && navigator.serviceWorker.controller) w.postMessage('SKIP_WAITING');
          });
        });
      }).catch(function () { /* install still works on most browsers without it; ignore */ });
    });
  }

  /* ---- Android / Chrome / Edge ---- */
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    deferred = e;
    show();
  });
  window.addEventListener('appinstalled', function () { deferred = null; hide(); });

  /* ---- iOS: show the button, explain the steps ---- */
  if (isIOS && !standalone) show();

  function iosHelp() {
    var root = document.createElement('div');
    root.className = 'modal-root';
    root.innerHTML =
      '<div class="modal modal--sm" role="dialog" aria-modal="true" aria-label="Install Print Hub">' +
      '<div class="modal-head"><div><div class="eyebrow">MOBILE APP</div><b>Install Print Hub</b></div>' +
      '<button class="btn btn--sm" data-close aria-label="Close">✕</button></div>' +
      '<div class="pwa-steps">' +
      '<ol><li>Open this page in <b>Safari</b>.</li>' +
      '<li>Tap the <b>Share</b> button <span class="pwa-ico">⎋</span> (the square with an arrow).</li>' +
      '<li>Scroll down and tap <b>Add to Home Screen</b>.</li>' +
      '<li>Tap <b>Add</b>. Print Hub now opens full-screen like an app.</li></ol>' +
      '</div></div>';
    function close() { if (root.parentNode) root.parentNode.removeChild(root); }
    root.addEventListener('click', function (ev) { if (ev.target === root || ev.target.hasAttribute('data-close')) close(); });
    document.addEventListener('keydown', function esc(ev) { if (ev.key === 'Escape') { close(); document.removeEventListener('keydown', esc); } });
    document.body.appendChild(root);
  }
  function genericHelp() {
    var root = document.createElement('div');
    root.className = 'modal-root';
    root.innerHTML =
      '<div class="modal modal--sm" role="dialog" aria-modal="true" aria-label="Install Print Hub">' +
      '<div class="modal-head"><div><div class="eyebrow">MOBILE APP</div><b>Install Print Hub</b></div>' +
      '<button class="btn btn--sm" data-close aria-label="Close">✕</button></div>' +
      '<div class="pwa-steps"><p>Open your browser menu (<b>⋮</b> or <b>⋯</b>) and choose <b>Install app</b> or <b>Add to Home screen</b>.</p></div></div>';
    root.addEventListener('click', function (ev) { if (ev.target === root || ev.target.hasAttribute('data-close')) root.remove(); });
    document.body.appendChild(root);
  }

  if (btn) {
    btn.addEventListener('click', function () {
      if (deferred) {
        deferred.prompt();
        deferred.userChoice.then(function () { deferred = null; hide(); });
      } else if (isIOS) {
        iosHelp();
      } else {
        genericHelp();
      }
    });
  }
})();

;
