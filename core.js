/* Print Hub — shared core logic (browser + Node).
 * - Compatibility engine: which size / filament / color / printer combinations are valid
 * - Request workflow: statuses, admin actions, requester revisions
 * - Validation used by both the page and the server (the server re-checks everything)
 */
(function (root) {
  'use strict';

  var HARD_NOZZLES = ['hardened steel', 'ruby', 'tungsten carbide', 'diamondback'];

  var STATUS = {
    review:    { label: 'Pending Review',    tone: 'amber',  hint: 'Waiting for the admin to review your request.' },
    changes:   { label: 'Changes Suggested', tone: 'orange', hint: 'The admin suggested modifications. Review the note and submit a revision.' },
    approved:  { label: 'Approved',          tone: 'green',  hint: 'Cleared for printing. It is in the queue.' },
    printing:  { label: 'Printing',          tone: 'cyan',   hint: 'On the build plate now.' },
    completed: { label: 'Completed',         tone: 'blue',   hint: 'Printed and ready for pickup.' },
    declined:  { label: 'Declined',          tone: 'red',    hint: 'This request was not approved. See the note for details.' },
    cancelled: { label: 'Cancelled',         tone: 'gray',   hint: 'Cancelled by the requester.' }
  };
  var STATUS_ORDER = ['review', 'changes', 'approved', 'printing', 'completed', 'declined', 'cancelled'];

  var PRINTER_STATUS = {
    ready:       { label: 'Mission Ready', tone: 'green' },
    printing:    { label: 'Printing',      tone: 'cyan' },
    maintenance: { label: 'Maintenance',   tone: 'amber' },
    grounded:    { label: 'Grounded',      tone: 'red' }
  };

  var MODEL_EXT = ['stl', '3mf', 'obj', 'step', 'stp'];
  var IMAGE_EXT = ['png', 'jpg', 'jpeg', 'webp', 'gif'];

  /* ---------- small helpers ---------- */
  function ext(name) { var m = /\.([a-z0-9]+)$/i.exec(name || ''); return m ? m[1].toLowerCase() : ''; }
  function colorKey(c) { return String(c && c.name || c || '').trim().toLowerCase(); }
  function round1(n) { return Math.round(n * 10) / 10; }
  function scaled(dims, scale) {
    if (!hasDims(dims)) return null;
    return { x: round1(dims.x * scale), y: round1(dims.y * scale), z: round1(dims.z * scale) };
  }
  function hasDims(d) { return !!d && d.x > 0 && d.y > 0 && d.z > 0; }
  function fmtDims(d) { return hasDims(d) ? d.x + ' × ' + d.y + ' × ' + d.z + ' mm' : 'Unknown size'; }
  function isEmail(s) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || '').trim()); }
  function str(v, max) { return String(v == null ? '' : v).trim().slice(0, max || 500); }

  /* ---------- printers & materials ---------- */
  function printerActive(p) { return p && p.status !== 'grounded'; }
  function runs(p, mat) { return printerActive(p) && (p.materials || []).indexOf(mat.id) !== -1; }
  function fits(p, dims, scale) {
    if (!hasDims(dims)) return true; // unknown size: admin checks during review
    var s = scale || 1, x = dims.x * s, y = dims.y * s, z = dims.z * s, b = p.bed || {};
    if (z > b.z) return false;
    return (x <= b.x && y <= b.y) || (y <= b.x && x <= b.y); // allow rotating on the plate
  }
  /* ---------- filament stock ----------
   * Each color can track `grams` on hand. Grams are "reserved" by open requests (their estGrams)
   * so what visitors can pick is: on hand − reserved. Colors without `grams` fall back to the
   * simple `inStock` flag (stock not tracked).
   */
  var PRINT_FILL = 0.45; // rough share of a part's solid volume that a typical print uses (walls + infill)
  var OPEN_STATUSES = ['review', 'changes', 'approved', 'printing'];
  function colorGrams(c) { return c && typeof c.grams === 'number' && isFinite(c.grams) ? Math.max(0, c.grams) : null; }
  function stockKey(matId, c) { return matId + '|' + colorKey(c); }
  function fmtGrams(g) { if (g == null || !isFinite(g)) return ''; g = Math.max(0, g); return g >= 1000 ? (Math.round(g / 100) / 10) + ' kg' : Math.round(g) + ' g'; }
  function estimateGrams(volumeMm3, density, scale, qty) {
    if (!(volumeMm3 > 0)) return null;
    var s = scale || 1;
    return Math.max(1, Math.round(volumeMm3 / 1000 * (density || 1.24) * PRINT_FILL * s * s * s * (qty || 1)));
  }
  function computeReserved(db) {
    var map = {};
    (db.requests || []).forEach(function (r) {
      var o = r.options || {};
      if (OPEN_STATUSES.indexOf(r.status) === -1 || !(r.estGrams > 0) || !o.materialId) return;
      var k = stockKey(o.materialId, o.color);
      map[k] = (map[k] || 0) + r.estGrams;
    });
    return map;
  }
  /* grams a new request may still use for this color (null = not tracked) */
  function availableGrams(mat, c, reserved) {
    var g = colorGrams(c);
    if (g === null) return null;
    return Math.max(0, g - ((reserved && reserved[stockKey(mat.id, c)]) || 0));
  }
  function colorAvailable(mat, c, need, reserved) {
    var g = availableGrams(mat, c, reserved);
    if (g === null) return !!(c && c.inStock);
    return g > 0 && (!need || g >= need);
  }
  /* ---------- stock entries & color groups ----------
   * mat.colors holds one ENTRY per spool group: { id, name, hex, grams, inStock, brandId, productId, variant }.
   * Two brands of "Black" PLA are two entries. Everything that decides availability reads colorGroups(mat),
   * which merges entries by color name (grams are summed), so requests keep working per material + color.
   */
  var NEUTRAL_HEX = '#8A93A3';   // shown when a maker publishes no hex. The data itself stays blank.
  function hexOf(c) { return c && /^#[0-9a-f]{6}$/i.test(c.hex || '') ? c.hex : NEUTRAL_HEX; }
  function colorGroups(mat) {
    var order = [], map = {};
    ((mat && mat.colors) || []).forEach(function (c) {
      var k = colorKey(c);
      if (!map[k]) { map[k] = []; order.push(k); }
      map[k].push(c);
    });
    return order.map(function (k) {
      var list = map[k];
      if (list.length === 1) return list[0];
      var tracked = false, g = 0, untrackedIn = false, best = list[0], aliases = [];
      list.forEach(function (c) {
        var cg = colorGrams(c);
        if (cg !== null) { tracked = true; g += cg; if (cg > (colorGrams(best) || 0)) best = c; }
        else if (c.inStock) untrackedIn = true;
        (c.aliases || []).forEach(function (a) { if (aliases.indexOf(a) === -1) aliases.push(a); });
      });
      var out = { name: best.name, hex: best.hex || (list.filter(function (c) { return c.hex; })[0] || {}).hex || '' };
      if (aliases.length) out.aliases = aliases;
      if (tracked && (g > 0 || !untrackedIn)) { out.grams = g; out.inStock = g > 0; } else { out.inStock = untrackedIn; }
      return out;
    });
  }
  /* what visitors get: merged colors only, no brand / product / entry ids */
  function publicMaterial(mat) {
    var out = {};
    Object.keys(mat).forEach(function (k) { if (k !== 'colors') out[k] = mat[k]; });
    out.colors = colorGroups(mat).map(function (c) {
      var o = { name: c.name, hex: hexOf(c), inStock: !!c.inStock };
      if (!c.hex) o.noHex = true;
      if (colorGrams(c) !== null) o.grams = c.grams;
      if (c.aliases && c.aliases.length) o.aliases = c.aliases;
      return o;
    });
    return out;
  }
  function inStock(mat, reserved) { return colorGroups(mat).some(function (c) { return colorAvailable(mat, c, 0, reserved); }); }
  function hasColor(mat, key, needStock, need, reserved) {
    return colorGroups(mat).some(function (c) { return colorKey(c) === key && (!needStock || colorAvailable(mat, c, need, reserved)); });
  }
  function findColor(mat, key) {
    return colorGroups(mat).filter(function (c) { return colorKey(c) === key; })[0] || null;
  }
  function entriesFor(mat, key) { return ((mat && mat.colors) || []).filter(function (c) { return colorKey(c) === key; }); }
  function materialAvailable(mat, reserved) {
    var t = 0, tracked = false;
    colorGroups(mat).forEach(function (c) { var g = availableGrams(mat, c, reserved); if (g !== null) { t += g; tracked = true; } });
    return tracked ? t : null;
  }
  function newEntryId() { return 's' + Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4); }
  function brandName(db, id) { var b = ((db && db.brands) || []).filter(function (x) { return x.id === id; })[0]; return b ? b.name : ''; }
  function productName(db, id) { var p = ((db && db.products) || []).filter(function (x) { return x.id === id; })[0]; return p ? p.name : ''; }
  function entryLabel(db, e) { return [brandName(db, e.brandId), productName(db, e.productId)].filter(Boolean).join(' '); }
  /* which material holds stock for a product's variant: a variant material (e.g. PLA-CF under PLA) or the base itself */
  function stockTarget(materials, baseId, variant) {
    var v = String(variant || '').trim().toLowerCase();
    var hit = v ? materials.filter(function (m) { return m.baseId === baseId && String(m.variantName || '').trim().toLowerCase() === v; })[0] : null;
    return hit || materials.filter(function (m) { return m.id === baseId; })[0] || null;
  }
  /* take grams out of one color's entries: the smallest entry that covers it, else drain the biggest first.
   * Returns [{ entry, grams }] for what was actually taken. */
  function deductGrams(mat, key, used) {
    var list = entriesFor(mat, key).filter(function (c) { return colorGrams(c) !== null && c.grams > 0; });
    var fit = list.filter(function (c) { return c.grams >= used; }).sort(function (a, b) { return a.grams - b.grams; })[0];
    if (fit) { fit.grams -= used; fit.inStock = fit.grams > 0; return [{ entry: fit, grams: used }]; }
    var left = used, took = [];
    list.sort(function (a, b) { return b.grams - a.grams; }).forEach(function (c) {
      if (left <= 0) return;
      var t = Math.min(c.grams, left); c.grams -= t; c.inStock = c.grams > 0; left -= t; took.push({ entry: c, grams: t });
    });
    return took;
  }

  /* Spec-based check used by the admin "auto-select" helper and warnings. */
  function hardwareIssues(p, mat) {
    var issues = [];
    if (mat.nozzleTemp && p.maxHotend && p.maxHotend < mat.nozzleTemp) issues.push('Hotend max ' + p.maxHotend + ' °C < ' + mat.nozzleTemp + ' °C needed');
    if (mat.bedTemp && p.maxBed && p.maxBed < mat.bedTemp) issues.push('Bed max ' + p.maxBed + ' °C < ' + mat.bedTemp + ' °C needed');
    if (mat.enclosure && !p.enclosed) issues.push('Needs an enclosure');
    if (mat.abrasive && HARD_NOZZLES.indexOf(String(p.nozzleMaterial || '').toLowerCase()) === -1) issues.push('Abrasive: needs a hardened nozzle');
    if (mat.flexible && !/direct/i.test(p.extruder || '')) issues.push('Flexible: needs a direct-drive extruder');
    return issues;
  }

  /* ---------- compatibility engine ----------
   * ctx = { dims, sizes:[{id,label,scale}], materials:[material], printers:[printer] }
   * sel = { sizeId, materialId, colorKey }
   * An option is enabled only if at least one complete, valid combination exists with the
   * other current choices — and some active printer can run that filament at that size.
   */
  function evaluate(ctx, sel) {
    sel = sel || {};
    var sizes = ctx.sizes || [], mats = ctx.materials || [], printers = ctx.printers || [], dims = ctx.dims;
    var size = sizes.filter(function (s) { return s.id === sel.sizeId; })[0] || null;
    var mat = mats.filter(function (m) { return m.id === sel.materialId; })[0] || null;
    var ckey = sel.colorKey || null;
    var reserved = ctx.reserved || {};
    function needFor(s) { return ctx.needGrams && s ? ctx.needGrams(s) : 0; }
    function enough(m, key, need) {
      return key ? hasColor(m, key, true, need, reserved) : colorGroups(m).some(function (c) { return colorAvailable(m, c, need, reserved); });
    }

    function exists(sizeList, matList, key) {
      for (var i = 0; i < sizeList.length; i++) {
        var need = needFor(sizeList[i]);
        for (var j = 0; j < matList.length; j++) {
          var m = matList[j];
          if (!enough(m, key, need)) continue;
          for (var k = 0; k < printers.length; k++) {
            if (runs(printers[k], m) && fits(printers[k], dims, sizeList[i].scale)) return true;
          }
        }
      }
      return false;
    }
    var sizePool = size ? [size] : sizes;
    var matPool = mat ? [mat] : mats;

    // colour universe = union of colours across allowed materials (by name)
    var colorMap = {}, colorList = [];
    mats.forEach(function (m) {
      colorGroups(m).forEach(function (c) {
        var k = colorKey(c);
        if (!colorMap[k]) { colorMap[k] = { key: k, name: c.name, hex: hexOf(c) }; colorList.push(colorMap[k]); }
      });
    });
    if (mat) colorList.forEach(function (c) { var mc = findColor(mat, c.key); if (mc) c.hex = hexOf(mc); });
    var colorName = ckey && colorMap[ckey] ? colorMap[ckey].name : '';

    var sizeStates = sizes.map(function (s) {
      var ok = exists([s], matPool, ckey), reason = '';
      if (!ok) {
        var anyFit = printers.some(function (p) { return printerActive(p) && fits(p, dims, s.scale); });
        if (!anyFit) reason = 'Too large for every printer (' + fmtDims(scaled(dims, s.scale)) + ')';
        else if (needFor(s) && !matPool.some(function (m) { return enough(m, ckey, needFor(s)); }) && matPool.some(function (m) { return enough(m, ckey, 0); }))
          reason = 'Not enough filament on hand for this size (needs ~' + fmtGrams(needFor(s)) + ')';
        else if (mat) reason = 'No ' + mat.name + '-capable printer can fit this size';
        else if (ckey) reason = 'Not available in ' + colorName + ' at this size';
        else reason = 'No compatible printer';
      }
      return { opt: s, ok: ok, reason: reason, dims: scaled(dims, s.scale) };
    });

    var matStates = mats.map(function (m) {
      var ok = exists(sizePool, [m], ckey), reason = '';
      if (!ok) {
        if (!inStock(m, reserved)) reason = 'Out of stock';
        else if (ckey && !hasColor(m, ckey, false)) reason = 'Not offered in ' + colorName;
        else if (ckey && !hasColor(m, ckey, true, 0, reserved)) reason = colorName + ' is out of stock';
        else if (size && needFor(size) && !enough(m, ckey, needFor(size))) reason = 'Not enough ' + m.name + ' on hand for this size (needs ~' + fmtGrams(needFor(size)) + ')';
        else if (!printers.some(function (p) { return runs(p, m); })) reason = 'No active printer runs ' + m.name;
        else if (size) reason = 'No ' + m.name + '-capable printer fits ' + (size.id === 'custom' ? 'this scale' : 'the ' + size.label + ' size');
        else reason = 'Not available';
      }
      return { opt: m, ok: ok, reason: reason };
    });

    var colorStates = colorList.map(function (c) {
      var ok = exists(sizePool, matPool, c.key), reason = '';
      var mc = mat ? findColor(mat, c.key) : null;
      var avail = mc ? availableGrams(mat, mc, reserved) : null;
      if (!ok) {
        var need = size ? needFor(size) : 0;
        if (mat && !mc) reason = 'Not offered in ' + mat.name;
        else if (mat && !hasColor(mat, c.key, true, 0, reserved)) reason = colorGrams(mc) > 0 ? 'All ' + fmtGrams(colorGrams(mc)) + ' is reserved for queued prints' : 'Out of stock';
        else if (!mats.some(function (m) { return hasColor(m, c.key, true, 0, reserved); })) reason = 'Out of stock';
        else if (need && mat && avail !== null && avail < need) reason = 'Only ' + fmtGrams(avail) + ' left (needs ~' + fmtGrams(need) + ')';
        else if (need && !mats.some(function (m) { return hasColor(m, c.key, true, need, reserved); })) reason = 'Not enough on hand for this size (needs ~' + fmtGrams(need) + ')';
        else reason = 'Not available with the current size/filament';
      }
      return { key: c.key, name: c.name, hex: c.hex, ok: ok, reason: reason, grams: mc ? colorGrams(mc) : null, avail: avail,
        reserved: mc ? (reserved[stockKey(mat.id, mc)] || 0) : 0 };
    });

    var capable = printers.filter(function (p) {
      var matOk = mat ? runs(p, mat) : mats.some(function (m) { return runs(p, m); });
      var sizeOk = size ? fits(p, dims, size.scale) : sizes.some(function (s) { return fits(p, dims, s.scale); });
      return matOk && sizeOk;
    });

    var valid = !!(size && mat && ckey) && exists([size], [mat], ckey);
    var selColor = mat && ckey ? findColor(mat, ckey) : null;
    matStates.forEach(function (ms) { ms.avail = materialAvailable(ms.opt, reserved); });
    return { sizes: sizeStates, materials: matStates, colors: colorStates, capable: capable, valid: valid, size: size, material: mat, colorName: colorName,
      need: size ? needFor(size) || null : null,
      stock: selColor ? availableGrams(mat, selColor, reserved) : null,
      onHand: selColor ? colorGrams(selColor) : null,
      reservedSel: selColor ? (reserved[stockKey(mat.id, selColor)] || 0) : 0,
      tracked: selColor ? colorGrams(selColor) !== null : false };
  }

  /* Build the evaluation context for a library item or a custom upload. */
  function reservedOf(catalog) { return catalog.reserved || (catalog.requests ? computeReserved(catalog) : {}); }
  /* qty multiplies the filament a library print needs (item.filamentGrams is per print at 100%) */
  function libraryContext(catalog, item, qty) {
    var allowed = item.materials && item.materials.length ? item.materials : catalog.materials.map(function (m) { return m.id; });
    var per = Number(item.filamentGrams) || 0;
    return {
      dims: item.dims,
      sizes: item.sizes && item.sizes.length ? item.sizes : [{ id: 'std', label: 'Standard', scale: 1 }],
      materials: catalog.materials.filter(function (m) { return allowed.indexOf(m.id) !== -1; }),
      printers: catalog.printers,
      reserved: reservedOf(catalog),
      needGrams: per > 0 ? function (s) { var k = s.scale || 1; return Math.ceil(per * k * k * k * (qty || 1)); } : null
    };
  }
  /* custom uploads: the filament estimate is advisory (shown, not enforced) */
  function customContext(catalog, dims, scale) {
    return {
      dims: hasDims(dims) ? dims : null,
      sizes: [{ id: 'custom', label: Math.round((scale || 1) * 100) + '%', scale: scale || 1 }],
      materials: catalog.materials,
      printers: catalog.printers,
      reserved: reservedOf(catalog)
    };
  }

  /* ---------- validation of new requests ---------- */
  function validateRequest(catalog, d) {
    var errors = [];
    d = d || {};
    var r = d.requester || {};
    var clean = {
      type: d.type === 'custom' ? 'custom' : 'library',
      requester: { name: str(r.name, 100), email: str(r.email, 160).toLowerCase(), unit: str(r.unit, 120), phone: str(r.phone, 40) },
      notes: str(d.notes, 2000),
      neededBy: /^\d{4}-\d{2}-\d{2}$/.test(d.neededBy || '') ? d.neededBy : '',
      quantity: Math.max(1, Math.min(parseInt(d.quantity, 10) || 1, (catalog.settings && catalog.settings.maxQuantity) || 10))
    };
    if (!clean.requester.name) errors.push('Name is required.');
    if (!isEmail(clean.requester.email)) errors.push('A valid email is required.');

    var ctx, sel;
    if (clean.type === 'library') {
      var item = catalog.library.filter(function (i) { return i.id === d.itemId; })[0];
      if (!item) { errors.push('That print is no longer in the library.'); return { ok: false, errors: errors }; }
      ctx = libraryContext(catalog, item, clean.quantity);
      sel = { sizeId: d.sizeId, materialId: d.materialId, colorKey: colorKey(d.color) };
      clean.item = { id: item.id, name: item.name };
      clean.dims = item.dims;
    } else {
      var scale = Number(d.scale) || 1;
      if (scale < 0.05 || scale > 10) errors.push('Scale must be between 5% and 1000%.');
      var dims = d.dims && hasDims({ x: +d.dims.x, y: +d.dims.y, z: +d.dims.z }) ? { x: round1(+d.dims.x), y: round1(+d.dims.y), z: round1(+d.dims.z) } : null;
      ctx = customContext(catalog, dims, scale);
      sel = { sizeId: 'custom', materialId: d.materialId, colorKey: colorKey(d.color) };
      clean.title = str(d.title, 120) || 'Custom design';
      clean.purpose = str(d.purpose, 2000);
      clean.dims = dims;
      clean.dimsSource = dims ? (d.dimsSource === 'detected' ? 'detected' : 'entered') : 'unknown';
      var vol = Number(d.volumeMm3);
      clean.volumeMm3 = vol > 0 && vol < 1e10 ? Math.round(vol) : null;
      if (!clean.purpose) errors.push('Tell us what the part is for.');
      if (!d.file || !d.file.id) errors.push('Attach your 3D model file.');
      else if (MODEL_EXT.indexOf(ext(d.file.name)) === -1) errors.push('Model must be STL, 3MF, OBJ or STEP.');
      clean.file = d.file ? { id: str(d.file.id, 80), name: str(d.file.name, 200), size: +d.file.size || 0 } : null;
    }
    var ev = evaluate(ctx, sel);
    if (!ev.size) errors.push('Choose a size.');
    if (!ev.material) errors.push('Choose a filament.');
    if (!sel.colorKey) errors.push('Choose a color.');
    if (ev.size && ev.material && sel.colorKey && !ev.valid) errors.push('That size / filament / color combination is not available.');
    if (ev.size && ev.material) {
      var c = findColor(ev.material, sel.colorKey);
      clean.options = {
        sizeId: ev.size.id, sizeLabel: ev.size.label, scale: ev.size.scale,
        finalDims: scaled(clean.dims, ev.size.scale),
        materialId: ev.material.id, materialName: ev.material.name,
        color: c ? c.name : '', colorHex: c ? c.hex : ''
      };
      clean.estGrams = clean.type === 'library'
        ? (ev.need || null)
        : estimateGrams(clean.volumeMm3, ev.material.density, ev.size.scale, clean.quantity);
    }
    return { ok: errors.length === 0, errors: errors, data: clean };
  }

  /* ---------- workflow ---------- */
  var CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  function trackingId(rand) {
    var s = 'PH-';
    for (var i = 0; i < 6; i++) s += CODE_CHARS[Math.floor((rand ? rand() : Math.random()) * CODE_CHARS.length)];
    return s;
  }

  function newRequest(clean, id, at) {
    var req = JSON.parse(JSON.stringify(clean));
    req.id = id; req.createdAt = at; req.updatedAt = at; req.status = 'review';
    req.assignedPrinter = null;
    req.history = [{ at: at, by: 'requester', status: 'review', message: clean.type === 'custom' ? 'Design submitted for review.' : 'Print requested from the library.', file: clean.file || null }];
    return req;
  }

  var ACTIONS = {
    approve:  { to: 'approved',  from: ['review', 'changes'], needMsg: false },
    changes:  { to: 'changes',   from: ['review', 'approved'], needMsg: true },
    decline:  { to: 'declined',  from: ['review', 'changes', 'approved'], needMsg: true },
    printing: { to: 'printing',  from: ['approved', 'review'], needMsg: false },
    complete: { to: 'completed', from: ['printing', 'approved'], needMsg: false },
    reopen:   { to: 'review',    from: ['declined', 'completed', 'cancelled', 'approved', 'printing', 'changes'], needMsg: false },
    progress: { to: null, from: ['printing'], needMsg: false },
    note:     { to: null, from: null, needMsg: true },
    assign:   { to: null, from: null, needMsg: false }
  };

  /* Mutates db. Returns { ok, error, request }. */
  function applyAdminAction(db, id, payload, at) {
    var req = (db.requests || []).filter(function (r) { return r.id === id; })[0];
    if (!req) return { ok: false, error: 'Request not found.' };
    var a = ACTIONS[payload && payload.action];
    if (!a) return { ok: false, error: 'Unknown action.' };
    var msg = str(payload.message, 2000);
    if (a.needMsg && !msg) return { ok: false, error: 'Please add a message for this action.' };
    if (a.from && a.from.indexOf(req.status) === -1) return { ok: false, error: 'Cannot ' + payload.action + ' a request that is ' + STATUS[req.status].label + '.' };

    if (payload.action === 'assign') {
      var p = (db.printers || []).filter(function (x) { return x.id === payload.printerId; })[0];
      req.assignedPrinter = p ? p.id : null;
      req.history.push({ at: at, by: 'admin', internal: true, message: p ? 'Assigned to ' + (p.callsign || p.name) + '.' : 'Printer unassigned.' });
    } else if (payload.action === 'note') {
      req.history.push({ at: at, by: 'admin', internal: true, message: msg });
    } else if (payload.action === 'progress') {
      var pct = Math.max(0, Math.min(100, Math.round(Number(payload.percent) || 0)));
      var eta = Number(payload.etaAt) > at ? Math.round(Number(payload.etaAt)) : null;
      req.progress = { percent: pct, etaAt: eta, updatedAt: at };
    } else {
      req.status = a.to;
      req.history.push({ at: at, by: 'admin', status: a.to, message: msg });
      if (a.to === 'printing') req.progress = req.progress || { percent: 0, etaAt: null, updatedAt: at };
      if (a.to === 'completed') {
        req.progress = { percent: 100, etaAt: null, updatedAt: at };
        var used = Math.round(Number(payload.grams));
        var o = req.options || {};
        var mt = (db.materials || []).filter(function (m) { return m.id === o.materialId; })[0];
        var ckey = colorKey(o.color);
        var col = mt ? findColor(mt, ckey) : null;
        if (used > 0 && col) {
          var before = colorGrams(col);
          var took = before !== null ? deductGrams(mt, ckey, used) : [];
          var after = before !== null ? colorGrams(findColor(mt, ckey)) : null;
          var srcs = took.map(function (t) { return entryLabel(db, t.entry) || '[Unknown brand]'; });
          req.gramsUsed = used;
          req.history.push({ at: at, by: 'admin', internal: true, message: 'Used ' + used + ' g of ' + mt.name + ' ' + col.name +
            (srcs.length ? ' (' + srcs.join(', ') + ')' : '') +
            (before !== null ? '. ' + fmtGrams(after) + ' left on hand.' : ' (stock not tracked for this color).') });
        }
      }
      if (a.to === 'completed' && req.type === 'library' && req.item) {
        var item = (db.library || []).filter(function (i) { return i.id === req.item.id; })[0];
        if (item) item.timesPrinted = (item.timesPrinted || 0) + (req.quantity || 1);
      }
    }
    req.updatedAt = at;
    return { ok: true, request: req };
  }

  /* Requester side: revision after "changes", or cancel. */
  function applyRequesterAction(db, id, email, payload, at) {
    var req = (db.requests || []).filter(function (r) { return r.id === String(id || '').toUpperCase().trim(); })[0];
    if (!req || req.requester.email !== String(email || '').trim().toLowerCase()) return { ok: false, error: 'No request found for that tracking ID and email.' };
    var msg = str(payload.message, 2000);
    if (payload.action === 'revise') {
      if (['changes', 'review'].indexOf(req.status) === -1) return { ok: false, error: 'This request is not waiting on a revision.' };
      if (!msg && !payload.file) return { ok: false, error: 'Add a message or a revised file.' };
      if (payload.file) {
        if (MODEL_EXT.indexOf(ext(payload.file.name)) === -1) return { ok: false, error: 'Model must be STL, 3MF, OBJ or STEP.' };
        req.file = { id: str(payload.file.id, 80), name: str(payload.file.name, 200), size: +payload.file.size || 0 };
      }
      req.status = 'review';
      req.history.push({ at: at, by: 'requester', status: 'review', message: msg || 'Revised file submitted.', file: payload.file ? req.file : null });
    } else if (payload.action === 'cancel') {
      if (['review', 'changes', 'approved'].indexOf(req.status) === -1) return { ok: false, error: 'This request can no longer be cancelled.' };
      req.status = 'cancelled';
      req.history.push({ at: at, by: 'requester', status: 'cancelled', message: msg || 'Cancelled by requester.' });
    } else return { ok: false, error: 'Unknown action.' };
    req.updatedAt = at;
    return { ok: true, request: req };
  }

  /* What a requester is allowed to see. */
  function publicRequest(req) {
    var r = JSON.parse(JSON.stringify(req));
    r.history = (r.history || []).filter(function (h) { return !h.internal; });
    delete r.assignedPrinter;
    return r;
  }
  function publicPrinter(p) {
    var c = JSON.parse(JSON.stringify(p));
    delete c.notes;
    if (!c.camera || c.camera.visibility !== 'public' || !c.camera.url) delete c.camera;
    return c;
  }

  /* ---------- live tracking ---------- */
  var CAMERA_TYPES = {
    hls: 'Video stream (HLS .m3u8 / MP4)',
    mjpeg: 'MJPEG / image stream',
    snapshot: 'Snapshot image (auto-refresh)',
    embed: 'Embeddable player page (iframe)',
    link: 'Link only (opens in a new tab)'
  };
  function cleanCamera(cam) {
    if (!cam || !cam.url) return null;
    var url = String(cam.url).trim().slice(0, 1000);
    if (!/^https?:\/\//i.test(url)) return null;
    return {
      type: CAMERA_TYPES[cam.type] ? cam.type : 'link', url: url,
      label: str(cam.label, 60),
      visibility: ['public', 'requesters', 'admin'].indexOf(cam.visibility) !== -1 ? cam.visibility : 'requesters',
      refresh: Math.max(2, Math.min(300, parseInt(cam.refresh, 10) || 10))
    };
  }
  /* What a requester sees while their print is on the plate. */
  function liveInfo(db, req) {
    if (!req || req.status !== 'printing') return null;
    var p = (db.printers || []).filter(function (x) { return x.id === req.assignedPrinter; })[0];
    var cam = p && p.camera && p.camera.visibility !== 'admin' ? cleanCamera(p.camera) : null;
    return { printer: p ? { callsign: p.callsign || '', name: p.name } : null, camera: cam, progress: req.progress || null };
  }

  /* ---------- filament orders & automation ----------
   * db.stockOrders: [{ id, ref, source, subject, status: ordered|received|cancelled, createdAt, updatedAt,
   *                    items: [{ materialId, color, grams, receivedGrams, raw }], unmatched: [raw line] }]
   * db.stockLog:    [{ at, source, text }]  (newest first, capped)
   * Ordered filament is shown as "on order"; it becomes stock when received (delivery email, QR scan or admin).
   */
  function slugify(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''); }
  function scanCode(matId, color) { return matId + '--' + slugify(color && color.name || color); }
  function parseScanCode(db, code) {
    var i = String(code || '').indexOf('--'); if (i < 1) return null;
    var mid = code.slice(0, i), cs = code.slice(i + 2);
    var mat = (db.materials || []).filter(function (m) { return m.id === mid; })[0];
    var col = mat ? (mat.colors || []).filter(function (c) { return slugify(c.name) === cs; })[0] : null;
    return mat && col ? { material: mat, color: col } : null;
  }
  function stockLog(db, at, source, text) {
    db.stockLog = db.stockLog || [];
    db.stockLog.unshift({ at: at, source: source, text: String(text).slice(0, 300) });
    if (db.stockLog.length > 60) db.stockLog.length = 60;
  }
  function onOrderMap(db) {
    var map = {};
    (db.stockOrders || []).forEach(function (o) {
      if (o.status !== 'ordered') return;
      (o.items || []).forEach(function (it) {
        var left = Math.max(0, (it.grams || 0) - (it.receivedGrams || 0));
        if (left > 0) { var k = stockKey(it.materialId, it.color); map[k] = (map[k] || 0) + left; }
      });
    });
    return map;
  }
  function addGrams(mat, col, grams) {
    var key = colorKey(col), t = entriesFor(mat, key)[0] || col;
    var g = colorGrams(t);
    t.grams = Math.max(0, (g === null ? 0 : g) + grams);
    t.inStock = t.grams > 0;
    var tot = findColor(mat, key);
    return tot && colorGrams(tot) !== null ? colorGrams(tot) : t.grams;
  }
  function findMatColor(db, materialId, colorName) {
    var mat = (db.materials || []).filter(function (m) { return m.id === materialId; })[0];
    var col = mat ? findColor(mat, colorKey(colorName)) : null;
    return { mat: mat, col: col };
  }
  function itemName(db, it) {
    if (it.brandId) return [entryLabel(db, it) || it.brandId, it.color].join(' ');
    var f = findMatColor(db, it.materialId, it.color);
    return (f.mat ? f.mat.name : it.materialId) + ' ' + (f.col ? f.col.name : it.color);
  }
  function itemLabel(db, it) { return fmtGrams(it.grams) + ' ' + itemName(db, it); }
  /* put grams on the right stock entry. Items picked by brand/product go to that exact entry (created if new);
   * older items (emails, QR scans) go to the first entry with that color. */
  function addToEntry(db, it, grams) {
    var mat = (db.materials || []).filter(function (m) { return m.id === it.materialId; })[0];
    if (!mat) return null;
    if (it.brandId) {
      var key = colorKey(it.color), pid = it.productId || '';
      var e = (mat.colors || []).filter(function (c) { return (c.brandId || '') === it.brandId && (c.productId || '') === pid && colorKey(c) === key; })[0];
      if (!e) {
        e = { id: newEntryId(), name: it.color, hex: it.hex || '', brandId: it.brandId, productId: pid, grams: 0, inStock: false };
        if (it.makerCode) e.makerCode = it.makerCode;
        if (!mat.baseId && it.variant) e.variant = it.variant;
        (mat.colors = mat.colors || []).push(e);
      }
      var g = colorGrams(e); e.grams = Math.max(0, (g === null ? 0 : g) + grams); e.inStock = e.grams > 0;
      var tot = findColor(mat, key);
      return { mat: mat, col: tot, total: tot && colorGrams(tot) !== null ? colorGrams(tot) : e.grams };
    }
    var f = findMatColor(db, it.materialId, it.color);
    if (!f.col) return null;
    return { mat: f.mat, col: f.col, total: addGrams(f.mat, f.col, grams) };
  }
  /* receive what's left on every item of an order */
  function receiveOrder(db, o, at, source) {
    var added = [];
    (o.items || []).forEach(function (it) {
      var left = Math.max(0, (it.grams || 0) - (it.receivedGrams || 0));
      if (!left) return;
      var r = addToEntry(db, it, left);
      if (!r) return;
      it.receivedGrams = it.grams;
      added.push(fmtGrams(left) + ' ' + itemName(db, it));
    });
    o.status = 'received'; o.updatedAt = at;
    stockLog(db, at, source, 'Received' + (o.ref ? ' order ' + o.ref : '') + ': ' + (added.join(', ') || 'nothing left to add'));
    return added;
  }

  /* material/color matching for free text (emails, API) */
  var COLOR_SYNONYMS = [[/\bgrey\b/g, 'gray'], [/\btransparent\b/g, 'translucent'], [/\bcolour\b/g, 'color']];
  function normText(s) {
    var t = ' ' + String(s || '').toLowerCase().replace(/[‐-―]/g, '-').replace(/\s+/g, ' ') + ' ';
    COLOR_SYNONYMS.forEach(function (p) { t = t.replace(p[0], p[1]); });
    return t;
  }
  function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
  function hasTerm(text, term) {
    var t = normText(term).trim(); if (!t) return false;
    return new RegExp('(^|[^a-z0-9])' + escRe(t) + '([^a-z0-9]|$)').test(text);
  }
  function materialTerms(m) {
    var a = [m.name, m.id].concat(Array.isArray(m.aliases) ? m.aliases : String(m.aliases || '').split(','));
    return a.map(function (x) { return String(x || '').trim(); }).filter(Boolean);
  }
  function matchMaterial(materials, text) {
    var best = null, bestLen = 0;
    (materials || []).forEach(function (m) {
      materialTerms(m).forEach(function (term) {
        if (term.length > bestLen && hasTerm(text, term)) { best = m; bestLen = term.length; }
      });
    });
    return best;
  }
  function matchColor(mat, text) {
    var best = null, bestLen = 0;
    colorGroups(mat).forEach(function (c) {
      var names = [c.name].concat(Array.isArray(c.aliases) ? c.aliases : []);
      names.forEach(function (n) { if (n.length > bestLen && hasTerm(text, n)) { best = c; bestLen = n.length; } });
    });
    return best;
  }
  /* every stocked color named in the text (skips names contained in a longer match, e.g. "Blue" in "Ultramarine Blue") */
  function matchColors(mat, text) {
    var hits = colorGroups(mat).filter(function (c) { return hasTerm(text, c.name) || (c.aliases || []).some(function (a) { return hasTerm(text, a); }); });
    return hits.filter(function (c) { return !hits.some(function (o) { return o !== c && o.name.length > c.name.length && normText(o.name).indexOf(normText(c.name).trim()) !== -1; }); });
  }
  function resolveMaterial(db, ref) {
    var r = String(ref || '').trim(); if (!r) return null;
    return (db.materials || []).filter(function (m) { return m.id === r; })[0] || matchMaterial(db.materials, normText(r));
  }

  /* ---------- order email parser ---------- */
  function htmlToText(html) {
    return String(html || '')
      .replace(/<(style|script|head)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h[1-6]|table|td|th)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
      .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&times;/gi, '×').replace(/&#(\d+);/g, function (m, n) { return String.fromCharCode(+n); });
  }
  function spoolGramsIn(line) {
    var m = /(\d+(?:\.\d+)?)\s*(kg|kilograms?|kgs|g|grams?|lbs?|pounds?)(?![a-z])/i.exec(line);
    if (!m) return null;
    var n = parseFloat(m[1]), u = m[2].toLowerCase();
    var g = /^k/.test(u) ? n * 1000 : /^(lb|pound)/.test(u) ? n * 453.6 : n;
    return g >= 50 && g <= 20000 ? Math.round(g) : null; // ignore tiny numbers like "1.75 g"
  }
  function packIn(line) {
    var m = /(\d+)\s*(?:-|\s)?\s*(?:pack|pk|pcs|rolls?|spools?)(?![a-z])/i.exec(line) || /(?:pack|set)\s+of\s+(\d+)/i.exec(line);
    var n = m ? parseInt(m[1], 10) : 1;
    return n >= 1 && n <= 50 ? n : 1;
  }
  function qtyIn(line) {
    var m = /\b(?:qty|quantity|quant\.?)\s*[:x×]?\s*(\d{1,3})\b/i.exec(line) || /(?:^|\s)[x×]\s?(\d{1,3})(?:\s|$)/i.exec(line) || /^\s*(\d{1,3})\s*[x×]\s/i.exec(line);
    return m ? Math.max(1, Math.min(99, parseInt(m[1], 10))) : null;
  }
  function parseOrderEmail(materials, email) {
    email = email || {};
    var subject = String(email.subject || '');
    var body = email.text && String(email.text).trim() ? String(email.text) : htmlToText(email.html);
    var lines = (subject + '\n' + body).split(/\r?\n/).map(function (l) { return l.replace(/\s+/g, ' ').trim(); }).filter(Boolean);
    var head = normText(subject + ' ' + lines.slice(0, 25).join(' '));
    var kind = /\b(delivered|has arrived|was delivered|been delivered|left at|handed to resident)\b/.test(normText(subject)) || /\b(your (package|order|item)s? (was|were|has been|have been) delivered)\b/.test(head) ? 'delivered'
      : /\b(shipped|on (its|the) way|out for delivery|in transit|has shipped|dispatched)\b/.test(head) ? 'shipped'
      : /(order (confirmation|confirmed|received|placed|summary)|thank(s| you) for (your )?(order|purchase|shopping)|we('ve| have) received your order|ordered:|\byour [a-z.]{0,20} ?order\b)/.test(head) ? 'ordered' : 'unknown';
    var refM = /order\s*(?:#|number|no\.?|id)?\s*[:#]?\s*([A-Z0-9][A-Z0-9-]{4,30})/i.exec(subject + ' ' + body.slice(0, 4000));
    var ref = refM && /\d/.test(refM[1]) ? refM[1].toUpperCase() : '';
    var items = [], unmatched = [], seen = {};
    lines.forEach(function (line, idx) {
      var t = normText(line);
      if (line.length > 240) return; // long paragraphs are marketing/legal text, not item lines
      var mat = matchMaterial(materials, t);
      var looksLikeFilament = /\b(filament|spool|1\.75|2\.85)\b/.test(t) || (mat && spoolGramsIn(line));
      if (!mat || !looksLikeFilament) {
        if (/\bfilament\b/.test(t) && spoolGramsIn(line) && !seen['u' + t]) { seen['u' + t] = 1; unmatched.push(line); }
        return;
      }
      if (seen[t]) return; // same line repeated in a summary section
      seen[t] = 1;
      var cols = matchColors(mat, t);
      if (!cols.length) { if (spoolGramsIn(line)) unmatched.push(line); return; }
      var qty = qtyIn(line);
      for (var j = 1; qty === null && j <= 3 && idx + j < lines.length; j++) {
        var nx = lines[idx + j];
        if (matchMaterial(materials, normText(nx))) break;
        qty = qtyIn(nx);
      }
      // a multi-color pack ("2-Pack, Gold & Silver") is split evenly across the colors named
      var total = (spoolGramsIn(line) || 1000) * Math.max(packIn(line), cols.length) * (qty || 1);
      cols.forEach(function (col) {
        items.push({ materialId: mat.id, color: col.name, grams: Math.round(total / cols.length), receivedGrams: 0, raw: line });
      });
    });
    return { kind: kind, ref: ref, subject: subject.slice(0, 200), items: items, unmatched: unmatched.slice(0, 20) };
  }

  /* Apply a parsed email: confirmations → on order; delivery → received. */
  function applyParsedEmail(db, parsed, at, source) {
    db.stockOrders = db.stockOrders || [];
    var existing = parsed.ref ? db.stockOrders.filter(function (o) { return o.ref === parsed.ref; })[0] : null;
    if (parsed.kind === 'delivered') {
      if (existing && existing.status === 'ordered') { receiveOrder(db, existing, at, source); return { action: 'received', order: existing }; }
      if (existing) return { action: 'duplicate', order: existing };
      if (!parsed.items.length && !parsed.unmatched.length) { stockLog(db, at, source, 'Delivery email with no filament found' + (parsed.subject ? ': "' + parsed.subject + '"' : '')); return { action: 'ignored' }; }
      var o1 = newOrder(db, parsed, at, source);
      if (o1.items.length) receiveOrder(db, o1, at, source);
      return { action: o1.items.length ? 'received' : 'review', order: o1 };
    }
    if (existing) return { action: 'duplicate', order: existing };
    if (!parsed.items.length && !parsed.unmatched.length) { stockLog(db, at, source, 'Email with no filament found' + (parsed.subject ? ': "' + parsed.subject + '"' : '')); return { action: 'ignored' }; }
    var o = newOrder(db, parsed, at, source);
    stockLog(db, at, source, 'On order' + (o.ref ? ' ' + o.ref : '') + ': ' + (o.items.map(function (it) { return itemLabel(db, it); }).join(', ') || 'needs review') +
      (o.unmatched.length ? ' · ' + o.unmatched.length + ' line(s) to review' : ''));
    return { action: 'ordered', order: o };
  }
  function newOrder(db, data, at, source) {
    var o = { id: 'ord-' + at.toString(36) + Math.random().toString(36).slice(2, 6), ref: str(data.ref, 40), source: source, subject: str(data.subject, 200),
      status: 'ordered', createdAt: at, updatedAt: at, items: (data.items || []).slice(0, 40), unmatched: (data.unmatched || []).slice(0, 20) };
    db.stockOrders = db.stockOrders || [];
    db.stockOrders.unshift(o);
    if (db.stockOrders.length > 200) db.stockOrders.length = 200;
    return o;
  }
  /* items from the API / admin: [{ material|materialId, color, grams? spools? spoolGrams? }] */
  function cleanItems(db, list) {
    var ok = [], bad = [];
    (list || []).slice(0, 40).forEach(function (x) {
      var mat = resolveMaterial(db, x.materialId || x.material);
      var col = mat ? (findColor(mat, colorKey(x.color)) || matchColor(mat, normText(x.color))) : null;
      var grams = Number(x.grams) > 0 ? Math.round(Number(x.grams)) : Math.round((Number(x.spoolGrams) || 1000) * (Number(x.spools) || Number(x.qty) || 1));
      if (x.brandId && mat && String(x.color || '').trim() && (db.brands || []).some(function (b) { return b.id === x.brandId; }) && grams > 0 && grams <= 100000) {
        // picked from Brand → Product → Color: the color may not be in stock yet, it is created when the filament arrives
        ok.push({ materialId: mat.id, color: String(x.color).trim().slice(0, 40), grams: grams, receivedGrams: 0, raw: '',
          brandId: x.brandId, productId: String(x.productId || '').slice(0, 80), variant: String(x.variant || '').slice(0, 40),
          hex: /^#[0-9a-f]{6}$/i.test(x.hex || '') ? String(x.hex).toUpperCase() : '', makerCode: String(x.makerCode || '').slice(0, 40) });
      } else if (mat && col && grams > 0 && grams <= 100000) ok.push({ materialId: mat.id, color: col.name, grams: grams, receivedGrams: 0, raw: '' });
      else bad.push(String((x.material || x.materialId || '?') + ' ' + (x.color || '?')));
    });
    return { items: ok, bad: bad };
  }

  /* One entry point for every stock change. Returns { ok, error, ...result }. */
  function stockOp(db, p, at, source) {
    p = p || {}; source = source || 'admin';
    db.stockOrders = db.stockOrders || []; db.stockLog = db.stockLog || [];
    var order = p.orderId ? db.stockOrders.filter(function (o) { return o.id === p.orderId; })[0] : null;
    switch (p.op) {
      case 'email': {
        var parsed = parseOrderEmail(db.materials, { subject: p.subject, text: p.text, html: p.html });
        if (p.dryRun) return { ok: true, parsed: parsed };
        var res = applyParsedEmail(db, parsed, at, source);
        return { ok: true, parsed: parsed, action: res.action, order: res.order || null };
      }
      case 'order': {
        var ci = cleanItems(db, p.items);
        if (!ci.items.length) return { ok: false, error: 'No recognised filament in that order' + (ci.bad.length ? ' (' + ci.bad.join(', ') + ')' : '') + '.' };
        var o = newOrder(db, { ref: p.ref, subject: p.note, items: ci.items }, at, source);
        stockLog(db, at, source, 'On order' + (o.ref ? ' ' + o.ref : '') + ': ' + o.items.map(function (it) { return itemLabel(db, it); }).join(', '));
        return { ok: true, order: o, skipped: ci.bad };
      }
      case 'receive': {
        if (!order && p.ref) order = db.stockOrders.filter(function (o2) { return o2.ref === String(p.ref).toUpperCase() && o2.status === 'ordered'; })[0];
        if (!order) return { ok: false, error: 'Order not found.' };
        if (order.status !== 'ordered') return { ok: false, error: 'That order is already ' + order.status + '.' };
        return { ok: true, added: receiveOrder(db, order, at, source), order: order };
      }
      case 'cancel': {
        if (!order || order.status !== 'ordered') return { ok: false, error: 'Only open orders can be cancelled.' };
        order.status = 'cancelled'; order.updatedAt = at;
        stockLog(db, at, source, 'Cancelled order' + (order.ref ? ' ' + order.ref : ''));
        return { ok: true, order: order };
      }
      case 'resolve': { // turn an unmatched email line into an item (or dismiss it)
        if (!order) return { ok: false, error: 'Order not found.' };
        var i = parseInt(p.index, 10);
        if (!(i >= 0 && i < (order.unmatched || []).length)) return { ok: false, error: 'Line not found.' };
        var raw = order.unmatched[i];
        if (!p.dismiss) {
          var r = cleanItems(db, [{ materialId: p.materialId, color: p.color, grams: p.grams }]);
          if (!r.items.length) return { ok: false, error: 'Pick a filament, color and amount.' };
          r.items[0].raw = raw;
          if (order.status === 'received') { addToEntry(db, r.items[0], r.items[0].grams); r.items[0].receivedGrams = r.items[0].grams; }
          order.items.push(r.items[0]);
          stockLog(db, at, source, (order.status === 'received' ? 'Added ' : 'On order: ') + itemLabel(db, r.items[0]) + ' (from "' + raw.slice(0, 60) + '")');
        }
        order.unmatched.splice(i, 1); order.updatedAt = at;
        return { ok: true, order: order };
      }
      case 'scan':
      case 'add': { // add filament to stock now; a scan also clears matching on-order filament
        var list = p.op === 'scan' ? [{ materialId: p.materialId, color: p.color, grams: p.grams || 1000 }] : p.items;
        var c2 = cleanItems(db, list);
        if (!c2.items.length) return { ok: false, error: 'No recognised filament' + (c2.bad.length ? ' (' + c2.bad.join(', ') + ')' : '') + '.' };
        var out = [];
        c2.items.forEach(function (it) {
          var ar = addToEntry(db, it, it.grams), f = { mat: ar.mat, col: ar.col };
          var total = ar.total, cleared = 0, need = it.grams;
          db.stockOrders.slice().reverse().forEach(function (o3) { // oldest open order first
            if (o3.status !== 'ordered' || need <= 0) return;
            o3.items.forEach(function (x) {
              if (need <= 0 || x.materialId !== it.materialId || colorKey(x.color) !== colorKey(it.color)) return;
              var left = Math.max(0, x.grams - (x.receivedGrams || 0)), take = Math.min(left, need);
              x.receivedGrams = (x.receivedGrams || 0) + take; need -= take; cleared += take;
            });
            if (o3.items.length && o3.items.every(function (x) { return (x.receivedGrams || 0) >= x.grams; }) && !(o3.unmatched || []).length) { o3.status = 'received'; o3.updatedAt = at; }
          });
          out.push({ materialId: it.materialId, color: it.color, added: it.grams, total: total, clearedFromOrders: cleared });
          stockLog(db, at, source, (p.op === 'scan' ? 'Scanned in ' : 'Added ') + fmtGrams(it.grams) + ' ' + itemName(db, it) + ' → ' + fmtGrams(total) + ' on hand' + (cleared ? ' (matched ' + fmtGrams(cleared) + ' on order)' : ''));
        });
        return { ok: true, results: out, skipped: c2.bad };
      }
    }
    return { ok: false, error: 'Unknown stock operation.' };
  }
  function adminStockView(db) {
    var open = (db.stockOrders || []).filter(function (o) { return o.status === 'ordered' || (o.unmatched || []).length; });
    var recent = (db.stockOrders || []).filter(function (o) { return open.indexOf(o) === -1; }).slice(0, 15);
    return { stockOrders: open.concat(recent), stockLog: (db.stockLog || []).slice(0, 30) };
  }

  /* ---------- data upgrades ---------- */
  /* ---------- manufacturer catalog (manufacturer-colors.json) ----------
   * Products are merged into db.products so the Product list starts full. Colors are NOT stored in the database:
   * the screens read them from the file, keyed by product.makerKey. */
  var MAKER_PAGE = { 'PLA': 'pla', 'PETG': 'petg', 'ABS': 'abs', 'ASA': 'asa', 'TPU': 'tpu', 'PA-CF': 'pacf' };
  function nkey(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9+]+/g, ' ').trim(); }
  function makerKeyOf(brandName, material, product) { return nkey(brandName) + '|' + nkey(material) + '|' + nkey(product); }
  /* "Bambu PLA Matte" is shown as "PLA Matte" under Bambu Lab, because the label already starts with the brand */
  function stripBrand(brandName, product) {
    var tries = [brandName, String(brandName).split(/\s+/)[0]];
    for (var i = 0; i < tries.length; i++) {
      var pre = tries[i] + ' ';
      if (product.length > pre.length && product.slice(0, pre.length).toLowerCase() === pre.toLowerCase()) return product.slice(pre.length).trim();
    }
    return product;
  }
  function makerIndex(maker) {
    var idx = {};
    ((maker && maker.brands) || []).forEach(function (b) {
      (b.products || []).forEach(function (p) { idx[makerKeyOf(b.brand, p.material, p.product)] = p; });
    });
    return idx;
  }
  /* add the maker's products (and fill makerKey on products you typed yourself). Never changes or removes anything you made. */
  function mergeMakerProducts(db, maker) {
    if (!db || !maker || !Array.isArray(maker.brands)) return false;
    db.brands = db.brands || []; db.products = db.products || [];
    var changed = false, byId = {}, byKey = {}, names = {};
    db.products.forEach(function (p) { byId[p.id] = p; if (p.makerKey) byKey[p.makerKey] = p; names[p.brandId + '|' + p.materialId + '|' + nkey(p.name)] = p; });
    maker.brands.forEach(function (mb) {
      var brand = db.brands.filter(function (b) { return nkey(b.name) === nkey(mb.brand); })[0];
      if (!brand) return;
      // short names must stay unique inside a brand + page, or the full file name is kept
      var counts = {};
      (mb.products || []).forEach(function (p) { var pg = MAKER_PAGE[p.material]; if (pg) { var k = pg + '|' + nkey(stripBrand(mb.brand, p.product)); counts[k] = (counts[k] || 0) + 1; } });
      (mb.products || []).forEach(function (p) {
        var page = MAKER_PAGE[p.material];
        if (!page) return;
        var mk = makerKeyOf(mb.brand, p.material, p.product);
        if (byKey[mk]) return;
        var short = stripBrand(mb.brand, p.product), name = counts[page + '|' + nkey(short)] > 1 ? p.product : short;
        var typed = names[brand.id + '|' + page + '|' + nkey(name)];
        if (typed && !typed.makerKey) { typed.makerKey = mk; byKey[mk] = typed; changed = true; return; }
        var id = ('mc-' + brand.id + '-' + page + '-' + slugify(name)).slice(0, 80), n = 2, base = id;
        while (byId[id]) id = base.slice(0, 76) + '-' + n++;
        var rec = { id: id, brandId: brand.id, name: name, materialId: page, variant: p.variant || 'Basic', makerKey: mk, source: 'maker' };
        if (p.source_url) rec.url = p.source_url;
        db.products.push(rec); byId[id] = rec; byKey[mk] = rec; changed = true;
      });
    });
    if (maker.checked && db.makerChecked !== maker.checked) { db.makerChecked = maker.checked; changed = true; }
    return changed;
  }
  /* ---------- slicer profiles (filament-profiles.csv) ----------
   * The list you export from the slicers. A product links to a profile by NAME only (product.profiles = { bambu, orca });
   * temperatures, density and flow shown on the product page are read from the list row, never stored on the product. */
  var SLICERS = [
    { id: 'bambu', csv: 'bambu studio', label: 'Bambu Studio', printer: 'H2C' },
    { id: 'orca', csv: 'orca-flashforge', label: 'Orca-FlashForge', printer: 'AD5X' }
  ];
  function parseCsv(text) {
    var rows = [], row = [], f = '', q = false, i, c;
    text = String(text || '').replace(/^\uFEFF/, '');
    for (i = 0; i < text.length; i++) {
      c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
      else if (c === '"') q = true;
      else if (c === ',') { row.push(f); f = ''; }
      else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(f); f = ''; if (row.length > 1 || row[0] !== '') rows.push(row); row = []; }
      else f += c;
    }
    if (f !== '' || row.length) { row.push(f); rows.push(row); }
    return rows;
  }
  function numOrNull(x) { var n = parseFloat(x); return isFinite(n) ? n : null; }
  function slicerOf(label) { var k = String(label || '').trim().toLowerCase(); var s = SLICERS.filter(function (x) { return x.csv === k; })[0]; return s ? s.id : ''; }
  function profilesFromCsv(text) {
    var t = parseCsv(text);
    if (t.length < 2) return { error: 'That file has no rows.' };
    var head = t[0].map(function (x) { return String(x).trim().toLowerCase(); }), col = {};
    head.forEach(function (n, i) { col[n] = i; });
    var miss = ['slicer', 'select_in_slicer'].filter(function (k) { return col[k] === undefined; });
    if (miss.length) return { error: 'That does not look like the profile list (missing column: ' + miss.join(', ') + ').' };
    var rows = [], seen = {}, skipped = 0;
    t.slice(1, 5001).forEach(function (r) {
      var g = function (k) { return col[k] === undefined ? '' : String(r[col[k]] === undefined ? '' : r[col[k]]).trim(); };
      var sid = slicerOf(g('slicer')), name = g('select_in_slicer').slice(0, 160);
      var key = sid + '|' + name.toLowerCase();
      if (!sid || !name || seen[key]) { skipped++; return; }
      seen[key] = 1;
      rows.push({ slicer: sid, name: name, preset: g('full_preset_name').slice(0, 200), source: /^built/i.test(g('source')) ? 'Built-in' : 'Custom',
        brand: g('brand').slice(0, 60), type: g('filament_type').slice(0, 40), forOur: g('for_our_printer').toLowerCase() === 'yes',
        nozzles: g('nozzle_sizes').slice(0, 40), printers: g('compatible_printers').slice(0, 200),
        temp: numOrNull(g('nozzle_temp_c')), tempRange: g('nozzle_temp_range_c').slice(0, 20), plate: numOrNull(g('textured_plate_temp_c')),
        density: numOrNull(g('density_g_cm3')), flow: numOrNull(g('max_volumetric_speed_mm3_s')), basedOn: g('based_on').slice(0, 200), note: g('note').slice(0, 80) });
    });
    if (!rows.length) return { error: 'No Bambu Studio or Orca-FlashForge profiles were found in that file.' };
    return { rows: rows, skipped: skipped };
  }
  function profileRow(db, name, slicerId) {
    var k = String(name || '').trim().toLowerCase();
    if (!k || !db.profiles || !db.profiles.rows) return null;
    return db.profiles.rows.filter(function (r) { return r.slicer === slicerId && r.name.toLowerCase() === k; })[0] || null;
  }
  /* { name, row, status: 'linked' | 'missing' | 'none' } */
  function productProfile(db, p, slicerId) {
    var name = p && p.profiles && p.profiles[slicerId] || '';
    if (!name) return { name: '', row: null, status: 'none' };
    var row = profileRow(db, name, slicerId);
    return { name: name, row: row, status: row ? 'linked' : 'missing' };
  }
  /* only links a product when its name is EXACTLY a profile's name. Never replaces a link you set yourself. */
  function autoLinkProfiles(db) {
    if (!db.profiles || !db.profiles.rows || !db.profiles.rows.length) return 0;
    var n = 0, byName = {};
    db.profiles.rows.forEach(function (r) { byName[r.slicer + '|' + nkey(r.name)] = r; });
    (db.products || []).forEach(function (p) {
      var bk = nkey(brandName(db, p.brandId));
      var keys = [];
      if (p.makerKey) keys.push(p.makerKey.split('|')[2]);
      keys.push(nkey(brandName(db, p.brandId) + ' ' + p.name));
      SLICERS.forEach(function (s) {
        if (p.profiles && p.profiles[s.id]) return;
        for (var i = 0; i < keys.length; i++) {
          var r = keys[i] && byName[s.id + '|' + keys[i]];
          if (r) { (p.profiles = p.profiles || {})[s.id] = r.name; n++; break; }
        }
        if (!(p.profiles && p.profiles[s.id])) {   // a bare product name only counts when the profile is the same brand's
          var r2 = byName[s.id + '|' + nkey(p.name)];
          if (r2 && nkey(r2.brand) === bk) { (p.profiles = p.profiles || {})[s.id] = r2.name; n++; }
        }
      });
    });
    return n;
  }
  /* ranked suggestions for the "link a profile" picker (a suggestion, never an automatic link) */
  function profileCandidates(db, p, slicerId) {
    var rows = ((db.profiles && db.profiles.rows) || []).filter(function (r) { return r.slicer === slicerId; });
    var bn = brandName(db, p.brandId), bk = nkey(bn), page = String(p.materialId || '').toUpperCase().replace('PACF', 'PA-CF');
    var want = nkey(p.name).split(' ').filter(function (w) { return w.length > 1 && w !== nkey(bn); });
    return rows.map(function (r) {
      var have = nkey(r.name).split(' '), hit = want.filter(function (w) { return have.indexOf(w) !== -1; }).length;
      var score = (nkey(r.brand) === bk ? 50 : r.brand === 'Generic' ? 5 : 0) + (want.length ? 40 * hit / want.length : 0) + (String(r.type).toUpperCase().indexOf(page.replace(/-.*/, '')) === 0 ? 10 : 0) - (r.note ? 30 : 0);
      return { row: r, score: score };
    }).sort(function (a, b) { return b.score - a.score || (a.row.name < b.row.name ? -1 : 1); }).map(function (x) { return x.row; });
  }
  function profileSummary(db) {
    var P = db.profiles, out = { at: P ? P.at : null, file: P ? P.file || '' : '', count: { bambu: 0, orca: 0 }, missing: [], unlinked: 0 };
    if (!P || !P.rows) return out;
    P.rows.forEach(function (r) { out.count[r.slicer] = (out.count[r.slicer] || 0) + 1; });
    var stocked = {};
    (db.materials || []).forEach(function (m) { (m.colors || []).forEach(function (c) { if (c.productId) stocked[c.productId] = 1; }); });
    (db.products || []).forEach(function (p) {
      var any = false;
      SLICERS.forEach(function (s) {
        var st = productProfile(db, p, s.id);
        if (st.status === 'missing') out.missing.push({ productId: p.id, product: [brandName(db, p.brandId), p.name].join(' '), slicer: s.id, profile: st.name });
        if (st.status !== 'none') any = true;
      });
      if (!any && stocked[p.id]) out.unlinked++;
    });
    return out;
  }
  /* shared by the server and demo mode: only these fields are kept, so a product can never carry slicer settings */
  function cleanProduct(item, db) {
    var name = String(item.name || '').trim().slice(0, 80);
    if (!name) return { error: 'A name is required.' };
    var url = function (u) { u = String(u || '').trim().slice(0, 500); return !u ? '' : /^https?:\/\/[^\s]+$/i.test(u) ? u : null; };
    var ds = url(item.dataSheet), ph = url(item.photoUrl), mu = url(item.url);
    if (ds === null || ph === null) return { error: 'Links must start with http:// or https://.' };
    if (mu === null) mu = '';
    if (!(db.brands || []).some(function (b) { return b.id === item.brandId; })) return { error: 'Unknown brand.' };
    if (!(db.materials || []).some(function (m) { return m.id === item.materialId; })) return { error: 'Unknown filament.' };
    var out = { id: String(item.id || '').slice(0, 80), brandId: String(item.brandId), name: name, materialId: String(item.materialId),
      variant: String(item.variant || 'Basic').trim().slice(0, 40) || 'Basic' };
    if (item.makerKey) out.makerKey = String(item.makerKey).slice(0, 200);
    if (item.source === 'maker') out.source = 'maker';
    if (mu) out.url = mu; if (ds) out.dataSheet = ds; if (ph) out.photoUrl = ph;
    var specs = cleanSpecs(item.specs); if (specs.length) out.specs = specs;
    var at = Number(item.specsAt); if (at > 0 && isFinite(at)) out.specsAt = at;
    var su = url(item.specsUrl); if (su) out.specsUrl = su;
    var pr = {};
    SLICERS.forEach(function (s) { var v = item.profiles && item.profiles[s.id]; if (v) pr[s.id] = String(v).trim().slice(0, 160); });
    if (Object.keys(pr).length) out.profiles = pr;
    return { product: out };
  }
  /* ---------- specifications on a product ----------
   * product.specs = [{ key?, label, value, by: 'maker' | 'me', src? }]. A value is saved only if it has text, so a blank
   * field stays blank. 'me' rows are yours: a refresh from the maker never changes them. */
  var STANDARD_SPECS = [
    { key: 'nozzle', label: 'Nozzle temperature' }, { key: 'bed', label: 'Bed temperature' }, { key: 'speed', label: 'Print speed' },
    { key: 'drying', label: 'Drying' }, { key: 'density', label: 'Density' }, { key: 'strength', label: 'Tensile strength' }, { key: 'heat', label: 'Heat resistance' }
  ];
  var SPEC_LABELS = { nozzle: 'Nozzle temperature', bed: 'Bed temperature', speed: 'Print speed', drying: 'Drying', density: 'Density', strength: 'Tensile strength', heat: 'Heat resistance', flexural: 'Flexural strength', impact: 'Impact strength' };
  function cleanSpecs(rows) {
    var out = [], seen = {};
    (Array.isArray(rows) ? rows : []).slice(0, 40).forEach(function (r) {
      if (!r || typeof r !== 'object') return;
      var value = String(r.value == null ? '' : r.value).trim().slice(0, 160); if (!value) return;
      var key = /^[a-z]{2,20}$/.test(r.key || '') ? r.key : '';
      var label = String(r.label || SPEC_LABELS[key] || '').trim().slice(0, 60); if (!label) return;
      if (key) { if (seen[key]) return; seen[key] = 1; }
      var o = { label: label, value: value, by: r.by === 'maker' ? 'maker' : 'me' };
      if (key) o.key = key;
      var src = String(r.src || '').trim().slice(0, 500);
      if (o.by === 'maker' && /^https?:\/\/[^\s]+$/i.test(src)) o.src = src;
      out.push(o);
    });
    return out;
  }
  /* fetched: [{ key, label, value, src }]. Updates maker rows, adds new ones, never touches rows marked 'me'. */
  function mergeSpecs(existing, fetched) {
    var out = cleanSpecs(existing).map(function (r) { return Object.assign({}, r); });
    (fetched || []).forEach(function (f) {
      if (!f || !f.key || !String(f.value || '').trim()) return;
      var cur = out.filter(function (r) { return r.key === f.key; })[0];
      if (cur) { if (cur.by === 'me') return; cur.value = String(f.value); cur.by = 'maker'; if (f.src) cur.src = f.src; return; }
      out.push({ key: f.key, label: f.label || SPEC_LABELS[f.key] || f.key, value: String(f.value), by: 'maker', src: f.src });
    });
    return cleanSpecs(out);
  }
  /* brand -> filament types -> products, straight from manufacturer-colors.json */
  var MAKER_LABEL = { pla: 'PLA', petg: 'PETG', abs: 'ABS', asa: 'ASA', tpu: 'TPU', pacf: 'PA-CF' };
  function makerBrand(maker, brandName) { return ((maker && maker.brands) || []).filter(function (b) { return nkey(b.brand) === nkey(brandName); })[0] || null; }
  function makerTypes(maker, brandName) {
    var mb = makerBrand(maker, brandName), seen = {}, out = [];
    ((mb && mb.products) || []).forEach(function (p) { var pg = MAKER_PAGE[p.material]; if (pg && !seen[pg]) { seen[pg] = 1; out.push({ page: pg, label: p.material }); } });
    return out;
  }
  function makerProductsFor(maker, brandName, page) {
    var mb = makerBrand(maker, brandName); if (!mb) return [];
    var counts = {};
    mb.products.forEach(function (p) { var pg = MAKER_PAGE[p.material]; if (pg) { var k = pg + '|' + nkey(stripBrand(mb.brand, p.product)); counts[k] = (counts[k] || 0) + 1; } });
    return mb.products.filter(function (p) { return MAKER_PAGE[p.material] === page; }).map(function (p) {
      var short = stripBrand(mb.brand, p.product);
      return { makerKey: makerKeyOf(mb.brand, p.material, p.product), name: counts[page + '|' + nkey(short)] > 1 ? p.product : short, variant: p.variant || 'Basic', url: p.source_url || '', material: p.material };
    }).sort(function (a, b) { return a.variant === b.variant ? (a.name < b.name ? -1 : 1) : a.variant === 'Basic' ? -1 : b.variant === 'Basic' ? 1 : (a.variant.toLowerCase() < b.variant.toLowerCase() ? -1 : 1); });
  }
  var DEFAULT_BRANDS = [
    ['3D-Fuel', 'https://www.3dfuel.com'], ['Amolen', 'https://amolen.com'], ['Bambu Lab', 'https://bambulab.com'],
    ['CookieCad', 'https://cookiecad.com'], ['Creality', 'https://www.creality.com'], ['Elegoo', 'https://www.elegoo.com'],
    ['eSun', 'https://www.esun3d.com'], ['Inland', 'https://www.microcenter.com'], ['Overture', 'https://overture3d.com'],
    ['Polymaker', 'https://polymaker.com'], ['Protopasta', 'https://www.proto-pasta.com'], ['Prusament', 'https://prusament.com'],
    ['Sunlu', 'https://www.sunlu.com'], ['Voxel', '']
  ];
  function migrate(db, seed) {
    var changed = false;
    if (db && !Array.isArray(db.stockOrders)) { db.stockOrders = []; changed = true; }
    if (db && !Array.isArray(db.stockLog)) { db.stockLog = []; changed = true; }
    if (db && !Array.isArray(db.devTickets)) { db.devTickets = []; changed = true; }
    // brands / products / stock entries (filament page redesign)
    if (db && !Array.isArray(db.brands)) {
      db.brands = DEFAULT_BRANDS.map(function (b) { return { id: slugify(b[0]), name: b[0], website: b[1] }; }); changed = true;
    }
    if (db && !Array.isArray(db.products)) { db.products = []; changed = true; }
    if (db) {
      var byId = {};
      (db.materials || []).forEach(function (m) { byId[m.id] = m; });
      // CF filament is a variant of its base material (stock is still kept in its own material so printers and requests are unaffected)
      if (byId.placf && byId.pla && !byId.placf.baseId) { byId.placf.baseId = 'pla'; byId.placf.variantName = 'CF'; changed = true; }
      (db.materials || []).forEach(function (m) {
        (m.colors || []).forEach(function (c) { if (!c.id) { c.id = newEntryId(); changed = true; } });
      });
    }
    if (db && seed && seed.materials) (db.materials || []).forEach(function (m) {
      var sm = seed.materials.filter(function (x) { return x.id === m.id; })[0];
      if (m.aliases === undefined && sm && sm.aliases) { m.aliases = sm.aliases.slice(); changed = true; }
    });
    // swap the old default tagline (only if it was never customized)
    if (db && db.settings && db.settings.tagline === 'Additive Manufacturing // Flight Line Support' && seed && seed.settings) {
      db.settings.tagline = seed.settings.tagline; changed = true;
    }
    if (!db || (db.version || 1) >= 2) return changed;
    var sm = {}; ((seed && seed.materials) || []).forEach(function (m) { sm[m.id] = m; });
    (db.materials || []).forEach(function (m) {
      var s0 = sm[m.id];
      if (m.density == null) m.density = (s0 && s0.density) || 1.24;
      (m.colors || []).forEach(function (c) {
        if (colorGrams(c) !== null) return;
        if (!c.inStock) { c.grams = 0; return; }
        var sc = s0 ? findColor(s0, colorKey(c)) : null;
        if (sc && colorGrams(sc) > 0) c.grams = sc.grams;
      });
    });
    var sl = {}; ((seed && seed.library) || []).forEach(function (i) { sl[i.id] = i; });
    (db.library || []).forEach(function (i) { if (i.filamentGrams == null && sl[i.id]) i.filamentGrams = sl[i.id].filamentGrams; });
    (db.printers || []).forEach(function (p) { if (p.camera === undefined) p.camera = null; });
    db.settings = db.settings || {};
    if (db.settings.lowStockGrams == null) db.settings.lowStockGrams = 250;
    db.version = 2;
    return true;
  }


  /* ---------- developer tickets: admin -> developer change requests ---------- */
  var TICKET_TYPES = { feature: 'New feature', change: 'Change to something existing', bug: 'Bug / something is broken', content: 'Content or data update', other: 'Question / other' };
  var TICKET_PRIORITY = { low: 'Low', normal: 'Normal', high: 'High', urgent: 'Urgent' };
  var TICKET_STATUS = {
    new:      { label: 'New',         tone: 'cyan' },
    progress: { label: 'In progress', tone: 'amber' },
    info:     { label: 'Needs info',  tone: 'orange' },
    done:     { label: 'Done',        tone: 'green' },
    closed:   { label: "Won't do",    tone: 'gray' }
  };
  var TICKET_STATUS_ORDER = ['new', 'progress', 'info', 'done', 'closed'];
  var TICKET_OPEN = ['new', 'progress', 'info'];
  var TICKET_MAX_FILES = 3, TICKET_MAX_FILE_BYTES = 5 * 1024 * 1024;
  var TICKET_AREAS = ['Library', 'Submit Design', 'Track', 'Fleet', 'Admin: Requests', 'Admin: Library', 'Admin: Fleet', 'Admin: Filament', 'Admin: Settings', 'Mobile app / install', 'Look & feel', 'Whole site / other'];

  function clip(v, n) { return String(v == null ? '' : v).replace(/\r\n/g, '\n').trim().slice(0, n); }

  function validateTicket(d) {
    d = d || {};
    var errors = [], out = {};
    out.title = clip(d.title, 120).replace(/\s+/g, ' ');
    if (out.title.length < 3) errors.push('Give the request a short title.');
    out.type = TICKET_TYPES[d.type] ? d.type : 'change';
    out.priority = TICKET_PRIORITY[d.priority] ? d.priority : 'normal';
    out.area = TICKET_AREAS.indexOf(d.area) !== -1 ? d.area : 'Whole site / other';
    out.description = clip(d.description, 4000);
    if (out.description.length < 10) errors.push('Describe what you need (at least a sentence).');
    out.expected = clip(d.expected, 1500);
    out.submittedBy = clip(d.submittedBy, 80);
    out.attachments = (Array.isArray(d.attachments) ? d.attachments : []).map(function (a) {
      a = a || {};
      return { id: clip(a.id, 60), name: clip(a.name, 200) || 'screenshot', size: Math.max(0, +a.size || 0), type: clip(a.type, 100) };
    }).filter(function (a) { return /^f-[a-z0-9]+$/.test(a.id) && IMAGE_EXT.indexOf(ext(a.name)) !== -1; }).slice(0, TICKET_MAX_FILES);
    out.replyEmail = clip(d.replyEmail, 120).toLowerCase();
    if (out.replyEmail && !isEmail(out.replyEmail)) errors.push('That reply email does not look right.');
    return { ok: !errors.length, errors: errors, data: out };
  }

  function nextTicketId(list) {
    var max = 0;
    (list || []).forEach(function (t) { var m = /^DEV-(\d+)$/.exec(t.id || ''); if (m) max = Math.max(max, parseInt(m[1], 10)); });
    return 'DEV-' + String(max + 1).padStart(4, '0');
  }

  /* Mutates db.devTickets. Returns { ok, errors, ticket }. */
  function createTicket(db, body, at) {
    var v = validateTicket(body);
    if (!v.ok) return { ok: false, errors: v.errors };
    db.devTickets = db.devTickets || [];
    var t = JSON.parse(JSON.stringify(v.data));
    t.id = nextTicketId(db.devTickets); t.createdAt = at; t.updatedAt = at; t.status = 'new';
    t.history = [{ at: at, status: 'new', message: 'Request submitted.' }];
    t.notified = [];
    db.devTickets.unshift(t);
    return { ok: true, ticket: t };
  }

  /* patch: { status?, message? }. Mutates db. Returns { ok, error, ticket, entry }. */
  function updateTicket(db, id, patch, at) {
    var t = (db.devTickets || []).filter(function (x) { return x.id === id; })[0];
    if (!t) return { ok: false, error: 'Request not found.' };
    patch = patch || {};
    var msg = clip(patch.message, 2000), status = patch.status;
    if (status && !TICKET_STATUS[status]) return { ok: false, error: 'Unknown status.' };
    var changed = !!status && status !== t.status;
    if (!msg && !changed) return { ok: false, error: 'Nothing to update.' };
    if (changed) t.status = status;
    var entry = { at: at, status: changed ? status : null, message: msg };
    t.history.push(entry);
    t.updatedAt = at;
    return { ok: true, ticket: t, entry: entry };
  }

  /* Plain-text version of a ticket, used for email / chat notifications. */
  function ticketText(t, link) {
    var lines = [
      t.id + ' - ' + t.title,
      TICKET_PRIORITY[t.priority] + ' priority | ' + TICKET_TYPES[t.type] + ' | ' + t.area,
      '', t.description
    ];
    if (t.expected) lines.push('', 'Expected result:', t.expected);
    if (t.attachments && t.attachments.length) lines.push('', 'Screenshots (' + t.attachments.length + '): ' + t.attachments.map(function (a) { return a.name; }).join(', '));
    lines.push('', 'Submitted by: ' + (t.submittedBy || 'Admin') + (t.replyEmail ? ' <' + t.replyEmail + '>' : ''));
    if (link) lines.push('Open in Print Hub: ' + link);
    return lines.join('\n');
  }

  var Core = {
    STATUS: STATUS, STATUS_ORDER: STATUS_ORDER, PRINTER_STATUS: PRINTER_STATUS,
    MODEL_EXT: MODEL_EXT, IMAGE_EXT: IMAGE_EXT, HARD_NOZZLES: HARD_NOZZLES,
    ext: ext, colorKey: colorKey, scaled: scaled, hasDims: hasDims, fmtDims: fmtDims, isEmail: isEmail,
    printerActive: printerActive, runs: runs, fits: fits, inStock: inStock, findColor: findColor, hardwareIssues: hardwareIssues,
    colorGroups: colorGroups, publicMaterial: publicMaterial, hexOf: hexOf, NEUTRAL_HEX: NEUTRAL_HEX,
    STANDARD_SPECS: STANDARD_SPECS, SPEC_LABELS: SPEC_LABELS, cleanSpecs: cleanSpecs, mergeSpecs: mergeSpecs, MAKER_LABEL: MAKER_LABEL,
    makerBrand: makerBrand, makerTypes: makerTypes, makerProductsFor: makerProductsFor,
    SLICERS: SLICERS, parseCsv: parseCsv, profilesFromCsv: profilesFromCsv, profileRow: profileRow, productProfile: productProfile,
    autoLinkProfiles: autoLinkProfiles, profileCandidates: profileCandidates, profileSummary: profileSummary, cleanProduct: cleanProduct,
    mergeMakerProducts: mergeMakerProducts, makerIndex: makerIndex, makerKeyOf: makerKeyOf, itemName: itemName, addToEntry: addToEntry, entriesFor: entriesFor, newEntryId: newEntryId, stockTarget: stockTarget,
    brandName: brandName, productName: productName, entryLabel: entryLabel, DEFAULT_BRANDS: DEFAULT_BRANDS,
    evaluate: evaluate, libraryContext: libraryContext, customContext: customContext,
    validateRequest: validateRequest, trackingId: trackingId, newRequest: newRequest,
    applyAdminAction: applyAdminAction, applyRequesterAction: applyRequesterAction, ACTIONS: ACTIONS,
    publicRequest: publicRequest, publicPrinter: publicPrinter,
    colorGrams: colorGrams, availableGrams: availableGrams, materialAvailable: materialAvailable, computeReserved: computeReserved,
    fmtGrams: fmtGrams, estimateGrams: estimateGrams, stockKey: stockKey, OPEN_STATUSES: OPEN_STATUSES,
    CAMERA_TYPES: CAMERA_TYPES, cleanCamera: cleanCamera, liveInfo: liveInfo, migrate: migrate,
    slugify: slugify, scanCode: scanCode, parseScanCode: parseScanCode, onOrderMap: onOrderMap, parseOrderEmail: parseOrderEmail,
    htmlToText: htmlToText, stockOp: stockOp, adminStockView: adminStockView, materialTerms: materialTerms,
    TICKET_TYPES: TICKET_TYPES, TICKET_PRIORITY: TICKET_PRIORITY, TICKET_STATUS: TICKET_STATUS, TICKET_STATUS_ORDER: TICKET_STATUS_ORDER,
    TICKET_OPEN: TICKET_OPEN, TICKET_AREAS: TICKET_AREAS, TICKET_MAX_FILES: TICKET_MAX_FILES, TICKET_MAX_FILE_BYTES: TICKET_MAX_FILE_BYTES, createTicket: createTicket, updateTicket: updateTicket, ticketText: ticketText
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = Core;
  else root.PrintHubCore = Core;
})(typeof self !== 'undefined' ? self : this);
