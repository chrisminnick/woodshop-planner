/* Woodshop Planner — app logic. Plain JS, no build step; works from file://. */
(function () {
  'use strict';

  const D = window.WOOD_DATA;
  const KEY = 'woodshop-planner-v1';
  const EPS = 1e-6;
  const TABS = [
    ['overview', 'Overview'],
    ['cutlist', 'Cut list'],
    ['layout', 'Cutting diagram'],
    ['cost', 'Cost'],
    ['steps', 'Build steps'],
    ['tools', 'Tools & skills'],
  ];

  /* ---------- state & storage ---------- */

  function defaultState() {
    return { version: 1, projects: [], activeId: null, ownedTools: {}, settings: { kerf: 0.125 } };
  }

  // Fills in fields an older backup, the guest store or the server copy may lack.
  function normalizeProject(p) {
    return Object.assign({ materials: [], parts: [], hardware: [], steps: [], tools: [], skills: [], taxRate: 0, description: '' }, p);
  }

  // Guest mode: everything lives in this browser's localStorage.
  function loadLocal() {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) {
        const s = JSON.parse(raw);
        if (s && Array.isArray(s.projects)) {
          const base = defaultState();
          return Object.assign(base, s, {
            projects: s.projects.map(normalizeProject),
            settings: Object.assign(base.settings, s.settings || {}),
            ownedTools: s.ownedTools || {},
          });
        }
      }
    } catch (e) { /* fall through to default */ }
    return defaultState();
  }

  let state = loadLocal();
  // Account mode is on when `account.user` is set; then the server is the source of truth.
  const account = { serverAvailable: false, user: null };
  const ui = {
    view: 'loading',
    tab: 'overview',
    toolFilter: 'all',
    confirmDelete: false,
    focusAfter: null,
    authMode: 'login',
    migrateCount: 0,
  };

  // Every edit funnels through here. Callers don't need to know where data goes.
  function save() {
    if (account.user) {
      rememberActive();
      if (isDirty()) scheduleSync();
      return;
    }
    try {
      localStorage.setItem(KEY, JSON.stringify(state));
      flashSaved();
    } catch (e) {
      toast('Couldn’t save. Browser storage is unavailable. Use “Export backup” to keep your work.');
    }
  }

  // Strictly increasing, so two edits in the same millisecond still register as a change for sync.
  function bump(p) {
    p.updatedAt = Math.max(Date.now(), (p.updatedAt || 0) + 1);
  }

  /* ---------- server sync (account mode) ---------- */

  async function api(method, url, body) {
    const headers = { 'X-Requested-With': 'fetch' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(url, {
      method, headers, credentials: 'same-origin',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let data = null;
    try { data = await res.json(); } catch (e) { /* empty body */ }
    return { ok: res.ok, status: res.status, data };
  }

  const sync = {
    base: {},        // project id -> updatedAt last confirmed by the server
    prefsJSON: '',   // prefs last confirmed by the server
    timer: null,
    running: false,
    again: false,
    failures: 0,
    authLost: false,
  };

  const prefsJSON = () => JSON.stringify({ ownedTools: state.ownedTools, settings: state.settings });

  function isDirty() {
    if (!account.user) return false;
    const ids = new Set(state.projects.map((p) => p.id));
    return state.projects.some((p) => sync.base[p.id] !== p.updatedAt)
      || Object.keys(sync.base).some((id) => !ids.has(id))
      || prefsJSON() !== sync.prefsJSON;
  }

  function scheduleSync(delay) {
    if (sync.authLost) return;
    clearTimeout(sync.timer);
    setStatus('saving');
    sync.timer = setTimeout(runSync, delay == null ? 600 : delay);
  }

  class AuthLost extends Error {}

  async function call(method, url, body) {
    const r = await api(method, url, body);
    if (r.status === 401) throw new AuthLost();
    return r;
  }

  // Pushes whatever differs from the last server-confirmed state. Safe to call any time.
  async function runSync() {
    clearTimeout(sync.timer);
    if (!account.user) return true;
    if (sync.running) { sync.again = true; return false; }
    sync.running = true;
    let conflicts = 0;
    try {
      const ids = new Set(state.projects.map((p) => p.id));
      for (const id of Object.keys(sync.base)) {
        if (ids.has(id)) continue;
        const r = await call('DELETE', '/api/projects/' + encodeURIComponent(id));
        if (!r.ok) throw new Error('delete ' + r.status);
        delete sync.base[id];
      }
      for (const p of state.projects.slice()) {
        if (sync.base[p.id] === p.updatedAt) continue;
        const snapshot = JSON.parse(JSON.stringify(p));
        const base = sync.base[p.id];
        const r = await call('PUT', '/api/projects/' + encodeURIComponent(p.id), {
          project: snapshot, baseUpdatedAt: base == null ? null : base,
        });
        if (r.status === 409 && r.data && r.data.project) {
          // Changed elsewhere since we last loaded it: the server copy wins.
          const server = normalizeProject(r.data.project);
          const i = state.projects.findIndex((x) => x.id === p.id);
          if (i >= 0) state.projects[i] = server;
          sync.base[p.id] = server.updatedAt;
          conflicts++;
        } else if (r.ok) {
          sync.base[p.id] = snapshot.updatedAt;
        } else if (r.status === 400) {
          // The server refuses this data; retrying won't help. Leave it local-only.
          sync.base[p.id] = snapshot.updatedAt;
          toast(`“${p.name || 'Untitled project'}” couldn’t be saved to your account. Export a backup to keep it.`);
        } else {
          throw new Error('put ' + r.status);
        }
      }
      const pj = prefsJSON();
      if (pj !== sync.prefsJSON) {
        const r = await call('PUT', '/api/prefs', JSON.parse(pj));
        if (!r.ok && r.status !== 400) throw new Error('prefs ' + r.status);
        sync.prefsJSON = pj;
      }
      sync.failures = 0;
      if (conflicts) {
        toast(conflicts === 1 ? 'This project was changed in another tab or device. Showing the latest version.' : `${conflicts} projects were changed elsewhere. Showing the latest versions.`);
        scheduleRender();
      }
      if (sync.again || isDirty()) { sync.again = false; sync.running = false; return runSync(); }
      setStatus('saved');
      return true;
    } catch (e) {
      if (e instanceof AuthLost) {
        sync.authLost = true;
        setStatus('login');
        ui.authMode = 'login';
        ui.view = 'auth';
        toast('Your session ended. Log in again to keep saving.');
        scheduleRender();
      } else {
        sync.failures++;
        setStatus('offline');
        sync.timer = setTimeout(runSync, Math.min(30000, 1000 * 2 ** sync.failures));
      }
      return false;
    } finally {
      sync.running = false;
    }
  }

  const ACTIVE_KEY = () => `${KEY}:active:${account.user.id}`;
  const DECLINED_KEY = (u) => `${KEY}:migrate-declined:${u.id}`;
  function rememberActive() {
    try { localStorage.setItem(ACTIVE_KEY(), state.activeId || ''); } catch (e) { /* optional */ }
  }
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }

  // Switch to account mode and load that user's data from the server.
  async function enterAccount(user) {
    const resume = sync.authLost && account.user && account.user.id === user.id;
    account.user = user;
    if (resume) {
      // Same person logged back in after their session lapsed: keep unsaved edits and push them.
      sync.authLost = false;
      runSync();
      return;
    }
    const [pr, pf] = await Promise.all([api('GET', '/api/projects'), api('GET', '/api/prefs')]);
    if (!pr.ok || !pf.ok) throw new Error('load failed');
    const s = defaultState();
    s.projects = pr.data.projects.map(normalizeProject);
    s.ownedTools = pf.data.ownedTools || {};
    Object.assign(s.settings, pf.data.settings || {});
    const remembered = lsGet(ACTIVE_KEY());
    s.activeId = s.projects.some((p) => p.id === remembered) ? remembered : (s.projects[0] ? s.projects[0].id : null);
    state = s;
    sync.base = {};
    s.projects.forEach((p) => { sync.base[p.id] = p.updatedAt; });
    sync.prefsJSON = prefsJSON();
    sync.authLost = false;
    sync.failures = 0;
    ui.view = state.activeId ? 'project' : 'new';
    ui.tab = 'overview';
    ui.confirmDelete = false;
    ui.verifyDismissed = false;
    const local = loadLocal();
    ui.migrateCount = local.projects.length && !lsGet(DECLINED_KEY(user)) ? local.projects.length : 0;
    setStatus('idle');
  }

  function leaveAccount() {
    clearTimeout(sync.timer);
    account.user = null;
    sync.base = {};
    sync.authLost = false;
    state = loadLocal();
    ui.view = state.activeId ? 'project' : 'new';
    ui.tab = 'overview';
    ui.migrateCount = 0;
    setStatus('idle');
  }

  async function submitAuth(form) {
    const mode = form.dataset.mode;
    const err = form.querySelector('.auth-error');
    const btn = form.querySelector('button[type="submit"]');
    const f = form.elements;
    err.textContent = '';
    if (mode === 'reset' && f.password.value !== f.confirm.value) {
      err.textContent = 'The two passwords don’t match.';
      f.confirm.focus();
      return;
    }
    btn.disabled = true;
    try {
      let body;
      if (mode === 'forgot') body = { email: f.email.value };
      else if (mode === 'reset') body = { token: ui.resetToken, password: f.password.value };
      else body = { email: f.email.value, password: f.password.value };
      const r = await api('POST', `/api/auth/${mode}`, body);
      if (!r.ok) { err.textContent = (r.data && r.data.error) || 'Something went wrong. Try again.'; return; }
      if (mode === 'forgot') {
        ui.forgotSent = f.email.value.trim();
        render();
        return;
      }
      if (mode === 'reset') {
        ui.resetToken = null;
        // A reset logs out every session, so even the same person starts fresh from the server.
        sync.authLost = false;
      }
      await enterAccount(r.data.user);
      render();
      window.scrollTo(0, 0);
      toast(mode === 'signup' ? 'Account created. Check your email for a link to confirm your address.'
        : mode === 'reset' ? 'Password changed. You’re logged in.'
        : `Logged in as ${r.data.user.email}.`);
    } catch (e) {
      err.textContent = 'Couldn’t reach the server. Check your connection and try again.';
    } finally {
      btn.disabled = false;
    }
  }

  async function logout() {
    if (isDirty() && !(await runSync())) {
      toast('Your latest changes haven’t been saved yet. Try again in a moment.');
      return;
    }
    try { await api('POST', '/api/auth/logout'); } catch (e) { /* the session cookie still clears below on next load */ }
    leaveAccount();
    render();
    window.scrollTo(0, 0);
    toast('Logged out.');
  }

  async function migrateLocal() {
    const local = loadLocal();
    try {
      const r = await call('POST', '/api/projects/bulk', { projects: local.projects });
      if (!r.ok) throw new Error('bulk ' + r.status);
      r.data.projects.forEach((p) => {
        state.projects.push(normalizeProject(p));
        sync.base[p.id] = p.updatedAt;
      });
      Object.assign(state.ownedTools, local.ownedTools);
      if (!state.activeId && state.projects[0]) { state.activeId = state.projects[0].id; ui.view = 'project'; }
      try { localStorage.removeItem(KEY); } catch (e) { /* ignore */ }
      ui.migrateCount = 0;
      save();
      render();
      const n = r.data.projects.length;
      toast(`Moved ${n} project${n === 1 ? '' : 's'} into your account.`);
    } catch (e) {
      toast(e instanceof AuthLost ? 'Your session ended. Log in again.' : 'Couldn’t upload your projects. Try again in a moment.');
    }
  }

  // Emailed links look like /#reset=<token> or /#verify=<token>. Take the token
  // and clear it from the address bar so it isn't bookmarked or shared.
  function takeLinkToken() {
    const m = location.hash.match(/^#(reset|verify)=([A-Za-z0-9_-]+)$/);
    if (!m) return null;
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
    return { kind: m[1], token: m[2] };
  }

  function showReset(token) {
    ui.resetToken = token;
    ui.view = 'auth';
    ui.authMode = 'reset';
    ui.focusAfter = '#auth-form input[name="password"]';
  }

  async function confirmEmail(token) {
    try {
      const r = await api('POST', '/api/auth/verify', { token });
      if (!r.ok) { toast((r.data && r.data.error) || 'Couldn’t confirm your email. Try again.'); return; }
      if (account.user && account.user.email === r.data.user.email) account.user.emailVerified = true;
      toast(`Thanks! ${r.data.user.email} is confirmed.`);
      render();
    } catch (e) {
      toast('Couldn’t reach the server to confirm your email. Try the link again.');
    }
  }

  async function resendVerification(btn) {
    btn.disabled = true;
    try {
      const r = await call('POST', '/api/auth/resend-verification');
      if (r.ok && r.data.alreadyVerified) { account.user.emailVerified = true; render(); toast('Your email is already confirmed.'); return; }
      toast(r.ok ? `Sent. Check ${account.user.email} for the link (and your spam folder).` : (r.data && r.data.error) || 'Couldn’t send the email. Try again later.');
    } catch (e) {
      toast(e instanceof AuthLost ? 'Your session ended. Log in again.' : 'Couldn’t reach the server. Try again in a moment.');
    } finally {
      btn.disabled = false;
    }
  }

  // A link can also land in a tab where the app is already open (no page load).
  window.addEventListener('hashchange', () => {
    const link = takeLinkToken();
    if (!link || !account.serverAvailable) return;
    if (link.kind === 'verify') { confirmEmail(link.token); return; }
    showReset(link.token);
    render();
    window.scrollTo(0, 0);
  });

  async function init() {
    const link = takeLinkToken();
    try {
      const r = await api('GET', '/api/me');
      account.serverAvailable = true;
      if (r.ok) await enterAccount(r.data.user);
    } catch (e) {
      // No server (e.g. opened from file://) or it's unreachable: guest mode.
    }
    if (!account.user) ui.view = state.activeId ? 'project' : 'new';
    if (link && account.serverAvailable && link.kind === 'reset') showReset(link.token);
    render();
    document.querySelectorAll('textarea').forEach(autosize);
    if (link && account.serverAvailable && link.kind === 'verify') confirmEmail(link.token);
  }

  /* ---------- helpers ---------- */

  const $ = (sel, root) => (root || document).querySelector(sel);
  const uid = () => Math.random().toString(36).slice(2, 10);
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const money = (n) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n || 0);
  const num1 = (n) => (Math.round(n * 10) / 10).toLocaleString('en-US');

  function active() {
    return state.projects.find((p) => p.id === state.activeId) || null;
  }

  function letter(i) {
    let s = '';
    let n = i + 1;
    while (n > 0) {
      const m = (n - 1) % 26;
      s = String.fromCharCode(65 + m) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  }

  // Parse imperial lengths: 3/4, 11 1/4, 11-1/4, 11.25, 36", 3', 2' 6", 2ft 6in
  function parseLen(input) {
    let s = String(input == null ? '' : input).trim().toLowerCase()
      .replace(/[″”]/g, '"').replace(/[′’]/g, "'")
      .replace(/\s*(inches|inch|in|")\s*$/, '').trim();
    if (!s) return NaN;
    let total = 0;
    const ft = s.match(/^(\d+(?:\.\d+)?)\s*(?:'|ft|feet|foot)\s*(.*)$/);
    if (ft) {
      total += parseFloat(ft[1]) * 12;
      s = ft[2].replace(/^[-,\s]+/, '').replace(/\s*(inches|inch|in|")\s*$/, '').trim();
      if (!s) return total;
    }
    let m = s.match(/^(\d+)(?:\s+|\s*-\s*)(\d+)\s*\/\s*(\d+)$/);
    if (m) return +m[3] ? total + (+m[1]) + (+m[2]) / (+m[3]) : NaN;
    m = s.match(/^(\d+)\s*\/\s*(\d+)$/);
    if (m) return +m[2] ? total + (+m[1]) / (+m[2]) : NaN;
    m = s.match(/^(\d*\.?\d+)$/);
    if (m) return total + parseFloat(m[1]);
    return NaN;
  }

  // Format inches to the nearest 1/16 as a fraction, e.g. 11 1/4"
  function fmtLen(x, withMark) {
    if (!(x >= 0) || !isFinite(x)) return '';
    const mark = withMark === false ? '' : '"';
    const n = Math.round(x * 16);
    const whole = Math.floor(n / 16);
    let rem = n % 16;
    let den = 16;
    while (rem && rem % 2 === 0) { rem /= 2; den /= 2; }
    if (!rem) return whole + mark;
    if (!whole) return rem + '/' + den + mark;
    return whole + ' ' + rem + '/' + den + mark;
  }

  const boardFeet = (t, w, l) => (t * w * l) / 144;

  /* ---------- project creation ---------- */

  function materialFromPreset(key) {
    const p = D.PRESETS[key];
    return {
      id: uid(), name: p.name, kind: p.kind, t: p.t, w: p.w, l: p.l, price: p.price,
      rotate: p.kind === 'sheet',
    };
  }

  function createProject(tplKey) {
    const tpl = D.TEMPLATES.find((t) => t.key === tplKey);
    const now = Date.now();
    let p;
    if (tpl) {
      const map = {};
      const materials = tpl.materials.map((k) => {
        const m = materialFromPreset(k);
        map[k] = m.id;
        return m;
      });
      p = {
        id: uid(), name: tpl.name, description: tpl.description, template: tpl.key,
        createdAt: now, updatedAt: now,
        materials,
        parts: tpl.parts.map((x) => ({
          id: uid(), name: x.name, qty: x.qty, l: x.l, w: x.w, t: x.t,
          materialId: map[x.mat] || '', notes: x.notes || '',
        })),
        hardware: tpl.hardware.map(([name, qty, cost]) => ({ id: uid(), name, qty, cost })),
        steps: tpl.steps.map(([text, tip]) => ({ id: uid(), text, tip: tip || '', done: false })),
        tools: tpl.tools.concat(D.SAFETY),
        skills: tpl.skills.slice(),
        taxRate: 0,
      };
    } else {
      p = {
        id: uid(), name: 'Untitled project', description: '', template: null,
        createdAt: now, updatedAt: now,
        materials: [], parts: [], hardware: [], steps: [],
        tools: ['tape', 'combo-square', 'pencil', 'drill', 'clamps', 'sanding-block'].concat(D.SAFETY),
        skills: ['measure-mark', 'crosscut', 'sanding', 'finishing'],
        taxRate: 0,
      };
    }
    state.projects.unshift(p);
    state.activeId = p.id;
    ui.view = 'project';
    ui.tab = tpl ? 'overview' : 'cutlist';
    ui.confirmDelete = false;
    if (!tpl) ui.focusAfter = '.proj-name';
    save();
  }

  /* ---------- cutting layout (guillotine bin packing) ---------- */

  function placeInBin(bin, it, rotate, kerf) {
    let best = null;
    for (let i = 0; i < bin.free.length; i++) {
      const r = bin.free[i];
      const opts = [[it.w, it.l, false]];
      if (rotate && Math.abs(it.w - it.l) > EPS) opts.push([it.l, it.w, true]);
      for (const [w, l, rot] of opts) {
        if (w <= r.w + EPS && l <= r.h + EPS) {
          const a = Math.min(r.w - w, r.h - l);
          const b = Math.max(r.w - w, r.h - l);
          if (!best || a < best.a - EPS || (Math.abs(a - best.a) <= EPS && b < best.b)) {
            best = { i, w, l, rot, a, b };
          }
        }
      }
    }
    if (!best) return false;
    const r = bin.free[best.i];
    bin.free.splice(best.i, 1);
    bin.placements.push({ part: it.part, idx: it.idx, x: r.x, y: r.y, w: best.w, l: best.l, rot: best.rot });
    // Crosscut first (full width), then rip what's left beside the part.
    const below = { x: r.x, y: r.y + best.l + kerf, w: r.w, h: r.h - best.l - kerf };
    const beside = { x: r.x + best.w + kerf, y: r.y, w: r.w - best.w - kerf, h: best.l };
    [below, beside].forEach((f) => { if (f.w > 0.05 && f.h > 0.05) bin.free.push(f); });
    return true;
  }

  function packMaterial(mat, items, kerf) {
    const bins = [];
    const tooBig = [];
    const sorted = items.slice().sort((a, b) => (b.l - a.l) || (b.w - a.w));
    for (const it of sorted) {
      const fits = it.w <= mat.w + EPS && it.l <= mat.l + EPS;
      const fitsRot = mat.rotate && it.l <= mat.w + EPS && it.w <= mat.l + EPS;
      if (!fits && !fitsRot) { tooBig.push(it); continue; }
      let placed = false;
      for (const bin of bins) {
        if (placeInBin(bin, it, mat.rotate, kerf)) { placed = true; break; }
      }
      if (!placed) {
        const bin = { free: [{ x: 0, y: 0, w: mat.w, h: mat.l }], placements: [] };
        bins.push(bin);
        placeInBin(bin, it, mat.rotate, kerf);
      }
    }
    return { bins, tooBig };
  }

  function computeLayout(p) {
    const kerf = state.settings.kerf || 0;
    const groups = p.materials.map((m) => ({ mat: m, items: [], bins: [], tooBig: [] }));
    const unassigned = [];
    const invalid = [];
    const thickWarn = [];
    p.parts.forEach((part, idx) => {
      const q = Math.max(0, Math.floor(part.qty || 0));
      if (!q) return;
      if (!(part.l > 0 && part.w > 0)) { invalid.push(part); return; }
      const g = groups.find((x) => x.mat.id === part.materialId);
      if (!g) { unassigned.push(part); return; }
      if (part.t > 0 && g.mat.t > 0 && Math.abs(part.t - g.mat.t) > 1 / 32) thickWarn.push({ part, mat: g.mat });
      for (let k = 0; k < q; k++) g.items.push({ part, idx, w: part.w, l: part.l });
    });
    groups.forEach((g) => {
      const valid = g.mat.w > 0 && g.mat.l > 0;
      const r = valid ? packMaterial(g.mat, g.items, kerf) : { bins: [], tooBig: g.items.slice() };
      g.bins = r.bins;
      g.tooBig = r.tooBig;
      g.partArea = r.bins.reduce((s, b) => s + b.placements.reduce((t, pl) => t + pl.w * pl.l, 0), 0);
      g.stockArea = r.bins.length * g.mat.w * g.mat.l;
    });
    return { groups, unassigned, invalid, thickWarn, kerf };
  }

  function computeCost(p, layout) {
    const lumber = layout.groups.filter((g) => g.bins.length).map((g) => ({
      mat: g.mat, count: g.bins.length, subtotal: g.bins.length * (g.mat.price || 0),
    }));
    const lumberTotal = lumber.reduce((s, x) => s + x.subtotal, 0);
    const hwTotal = p.hardware.reduce((s, h) => s + (h.qty || 0) * (h.cost || 0), 0);
    const sub = lumberTotal + hwTotal;
    const tax = sub * ((p.taxRate || 0) / 100);
    return { lumber, lumberTotal, hwTotal, sub, tax, total: sub + tax };
  }

  function partStats(p) {
    let pieces = 0;
    let bf = 0;
    p.parts.forEach((part) => {
      const q = Math.max(0, Math.floor(part.qty || 0));
      pieces += q;
      const mat = p.materials.find((m) => m.id === part.materialId);
      const t = part.t || (mat && mat.t) || 0;
      if (part.l > 0 && part.w > 0) bf += q * boardFeet(t, part.w, part.l);
    });
    return { pieces, bf };
  }

  /* ---------- rendering: shell ---------- */

  function render() {
    renderSidebar();
    renderMain();
    if (ui.focusAfter) {
      const el = $(ui.focusAfter);
      ui.focusAfter = null;
      if (el) { el.focus(); if (el.select) el.select(); }
    }
  }

  function renderSidebar() {
    const list = $('#project-list');
    const sel = $('#project-select');
    if (!state.projects.length) {
      list.innerHTML = '<p class="empty-note">No projects yet.</p>';
    } else {
      list.innerHTML = state.projects.map((p) => {
        const done = p.steps.filter((s) => s.done).length;
        const total = p.steps.length;
        const pct = total ? Math.round((done / total) * 100) : 0;
        const isActive = p.id === state.activeId && ui.view === 'project';
        return `<button class="proj-item${isActive ? ' active' : ''}" data-act="open" data-id="${p.id}" ${isActive ? 'aria-current="page"' : ''}>
          <span class="proj-item-name">${esc(p.name || 'Untitled project')}</span>
          <span class="proj-item-meta">${total ? `${done}/${total} steps` : 'No steps yet'}</span>
          <span class="mini-bar" aria-hidden="true"><span style="width:${pct}%"></span></span>
        </button>`;
      }).join('');
    }
    sel.innerHTML = '<option value="">Choose a project…</option>' + state.projects.map((p) =>
      `<option value="${p.id}" ${p.id === state.activeId && ui.view === 'project' ? 'selected' : ''}>${esc(p.name || 'Untitled project')}</option>`
    ).join('');

    const acct = $('#account');
    if (!account.serverAvailable) acct.innerHTML = '';
    else if (account.user) {
      acct.innerHTML = `<span class="account-email" title="${esc(account.user.email)}">${esc(account.user.email)}</span>
        <button class="btn ghost small" data-act="logout">Log out</button>`;
    } else {
      acct.innerHTML = `<span class="account-email muted">Not logged in</span>
        <button class="btn ghost small" data-act="show-auth" data-mode="login">Log in</button>`;
    }
    $('#storage-note').textContent = account.user
      ? 'Projects are saved to your account. Export a backup now and then.'
      : 'Projects are saved in this browser. Export a backup now and then.';
  }

  // One form, four modes: login, signup, forgot (request a reset email), reset (choose a new password).
  function renderAuth() {
    const mode = ui.authMode;
    const keepWorking = sync.authLost ? ''
      : '<p class="center"><button type="button" class="btn ghost" data-act="cancel-auth">Keep working without an account</button></p>';
    const switchTo = (label, target, text) =>
      `<p class="auth-switch">${label} <button type="button" class="link" data-act="show-auth" data-mode="${target}">${text}</button></p>`;
    const emailField = (value) => `<label class="field">Email
        <input type="email" name="email" autocomplete="email" required value="${esc(value || '')}">
      </label>`;
    const newPassword = `<label class="field">New password
        <input type="password" name="password" autocomplete="new-password" minlength="8" required>
        <span class="muted small">At least 8 characters.</span>
      </label>`;
    let body;

    if (mode === 'forgot' && ui.forgotSent) {
      body = `<h1>Check your email</h1>
        <p class="lead">If <strong>${esc(ui.forgotSent)}</strong> has an account, we’ve sent it a link to choose a new password. The link works for 1 hour.</p>
        <p class="muted small">Nothing arrived after a few minutes? Check your spam folder, or try again.</p>
        <button type="button" class="btn primary block" data-act="show-auth" data-mode="login">Back to log in</button>
        ${switchTo('Wrong address?', 'forgot', 'Try again')}`;
      return `<div class="auth-wrap"><div class="auth-card">${body}</div></div>`;
    }

    if (mode === 'forgot') {
      body = `<h1>Reset your password</h1>
        <p class="lead">Enter your account’s email and we’ll send you a link to choose a new password.</p>
        ${emailField(account.user ? account.user.email : '')}
        <p class="auth-error" role="alert"></p>
        <button class="btn primary block" type="submit">Send reset link</button>
        ${switchTo('Remembered it?', 'login', 'Log in')}`;
    } else if (mode === 'reset') {
      body = `<h1>Choose a new password</h1>
        <p class="lead">After this you’ll be logged in here and logged out everywhere else.</p>
        ${newPassword}
        <label class="field">Type it again
          <input type="password" name="confirm" autocomplete="new-password" minlength="8" required>
        </label>
        <p class="auth-error" role="alert"></p>
        <button class="btn primary block" type="submit">Save new password</button>
        ${switchTo('Link expired?', 'forgot', 'Send a new one')}`;
    } else if (mode === 'signup') {
      body = `<h1>Create your account</h1>
        <p class="lead">Save your projects to an account so they’re on every device and safe if this browser’s data is cleared.</p>
        ${emailField()}
        ${newPassword.replace('New password', 'Password')}
        <p class="auth-error" role="alert"></p>
        <button class="btn primary block" type="submit">Create account</button>
        ${switchTo('Already have an account?', 'login', 'Log in')}`;
    } else {
      body = `<h1>Log in</h1>
        <p class="lead">${sync.authLost ? 'Your session ended. Log in again and your unsaved changes will be saved.' : 'Pick up your projects on any device.'}</p>
        ${emailField(sync.authLost && account.user ? account.user.email : '')}
        <label class="field">Password
          <input type="password" name="password" autocomplete="current-password" required>
        </label>
        <p class="forgot-link"><button type="button" class="link" data-act="show-auth" data-mode="forgot">Forgot your password?</button></p>
        <p class="auth-error" role="alert"></p>
        <button class="btn primary block" type="submit">Log in</button>
        ${switchTo('New here?', 'signup', 'Create an account')}`;
    }
    return `<div class="auth-wrap">
        <form class="auth-card" id="auth-form" data-mode="${mode}" novalidate>${body}${mode === 'reset' ? '' : keepWorking}</form>
      </div>`;
  }

  function renderMigrateBanner() {
    if (!account.user || !ui.migrateCount) return '';
    const n = ui.migrateCount;
    return `<div class="migrate-banner" role="region" aria-label="Local projects">
      <p>You have ${n} project${n === 1 ? '' : 's'} saved in this browser from before you logged in.</p>
      <div class="migrate-btns">
        <button class="btn primary small" data-act="migrate">Add ${n === 1 ? 'it' : 'them'} to my account</button>
        <button class="btn ghost small" data-act="migrate-decline">Not now</button>
      </div>
    </div>`;
  }

  // Shown until the account's email is confirmed. "Not now" hides it until the next page load.
  function renderVerifyBanner() {
    if (!account.user || account.user.emailVerified !== false || ui.verifyDismissed) return '';
    return `<div class="migrate-banner verify-banner" role="region" aria-label="Confirm your email">
      <p>Please confirm your email. We sent a link to <strong>${esc(account.user.email)}</strong>. It lets you reset your password if you forget it.</p>
      <div class="migrate-btns">
        <button class="btn primary small" data-act="resend-verify">Resend email</button>
        <button class="btn ghost small" data-act="verify-dismiss">Not now</button>
      </div>
    </div>`;
  }

  const banners = () => renderVerifyBanner() + renderMigrateBanner();

  function renderMain() {
    const main = $('#main');
    const p = active();
    if (ui.view === 'loading') { main.innerHTML = ''; return; }
    if (ui.view === 'auth') { main.innerHTML = renderAuth(); return; }
    if (ui.view === 'new' || !p) {
      main.innerHTML = banners() + renderTemplates();
      return;
    }
    main.innerHTML = banners() + `
      <header class="proj-head">
        <label class="sr-only" for="proj-name">Project name</label>
        <input id="proj-name" class="proj-name" data-coll="project" data-field="name" value="${esc(p.name)}" placeholder="Project name" autocomplete="off">
        <button class="btn" data-act="print" title="Print a shopping list, cut list, cutting diagrams and checklist">${icon('print')} Print shop sheet</button>
      </header>
      <nav class="tabs" role="tablist" aria-label="Project sections">
        ${TABS.map(([k, label]) => `<button role="tab" class="tab${ui.tab === k ? ' active' : ''}" aria-selected="${ui.tab === k}" data-act="tab" data-tab="${k}">${label}</button>`).join('')}
      </nav>
      <section class="panel" role="tabpanel">${renderPanel(p)}</section>`;
  }

  function renderPanel(p) {
    switch (ui.tab) {
      case 'cutlist': return renderCutList(p);
      case 'layout': return renderLayout(p);
      case 'cost': return renderCost(p);
      case 'steps': return renderSteps(p);
      case 'tools': return renderTools(p);
      default: return renderOverview(p);
    }
  }

  function icon(name) {
    const paths = {
      print: '<path d="M6 9V3h12v6M6 18H4a1 1 0 0 1-1-1v-6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v6a1 1 0 0 1-1 1h-2M7 14h10v7H7z"/>',
      plus: '<path d="M12 5v14M5 12h14"/>',
      trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
      up: '<path d="M6 15l6-6 6 6"/>',
      down: '<path d="M6 9l6 6 6-6"/>',
      copy: '<path d="M8 8h11v11H8zM5 16V5h11"/>',
      warn: '<path d="M12 3l10 18H2zM12 10v5M12 18v.01"/>',
      tip: '<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-4 10.5c.8.8 1 1.5 1 2.5h6c0-1 .2-1.7 1-2.5A6 6 0 0 0 12 3z"/>',
    };
    return `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${paths[name] || ''}</svg>`;
  }

  /* ---------- templates / new project ---------- */

  function renderTemplates() {
    const first = !state.projects.length;
    return `
      <div class="welcome">
        ${first ? `<p class="eyebrow">Welcome to your woodshop planner</p>
        <h1>Plan it here before you cut it in the shop.</h1>
        <p class="lead">Start from a beginner-friendly plan or a blank project. Each project gets a cut list, a cutting diagram showing how many boards to buy, a cost estimate, a build checklist and a guide to the tools and skills you’ll need.</p>`
        : `<h1>Start a new project</h1><p class="lead">Pick a starter plan to customize, or begin with a blank project.</p>`}
      </div>
      <div class="tpl-grid">
        ${D.TEMPLATES.map((t) => {
          const mats = t.materials.map((k) => D.PRESETS[k].name).join(' · ');
          return `<article class="tpl-card">
            <div class="tpl-top">
              <h2>${esc(t.name)}</h2>
              <p class="tpl-size">${esc(t.size)}</p>
            </div>
            <p>${esc(t.blurb)}</p>
            <dl class="tpl-meta">
              <div><dt>Level</dt><dd>${esc(t.level)}</dd></div>
              <div><dt>Time</dt><dd>${esc(t.time)}</dd></div>
              <div><dt>Steps</dt><dd>${t.steps.length}</dd></div>
            </dl>
            <p class="tpl-mats">${esc(mats)}</p>
            <button class="btn primary" data-act="create" data-tpl="${t.key}">Use this plan</button>
          </article>`;
        }).join('')}
        <article class="tpl-card blank">
          <div class="tpl-top"><h2>Blank project</h2><p class="tpl-size">Your own design</p></div>
          <p>Start from scratch: add your stock, list your parts, and the planner works out the cutting diagram and cost.</p>
          <button class="btn" data-act="create" data-tpl="">Start blank</button>
        </article>
      </div>
      ${!first && active() ? '<p class="center"><button class="btn ghost" data-act="cancel-new">Back to current project</button></p>' : ''}`;
  }

  /* ---------- overview ---------- */

  function renderOverview(p) {
    const lay = computeLayout(p);
    const cost = computeCost(p, lay);
    const st = partStats(p);
    const stock = lay.groups.reduce((s, g) => s + g.bins.length, 0);
    const done = p.steps.filter((s) => s.done).length;
    const next = p.steps.find((s) => !s.done);
    const needed = p.tools.map((id) => D.TOOLS.find((t) => t.id === id)).filter(Boolean);
    const missing = needed.filter((t) => !state.ownedTools[t.id]);
    const problems = lay.unassigned.length + lay.invalid.length + lay.groups.reduce((s, g) => s + g.tooBig.length, 0);

    return `
      <div class="stats">
        ${statTile('Parts to cut', st.pieces, `${p.parts.length} different part${p.parts.length === 1 ? '' : 's'}`, 'cutlist')}
        ${statTile('Boards & sheets', stock, `${num1(st.bf)} board feet in parts`, 'layout')}
        ${statTile('Estimated cost', money(cost.total), 'lumber + supplies', 'cost')}
        ${statTile('Build progress', p.steps.length ? `${done}/${p.steps.length}` : '–', p.steps.length ? `${Math.round((done / p.steps.length) * 100)}% done` : 'no steps yet', 'steps')}
        ${statTile('Tools to get', missing.length, `of ${needed.length} needed`, 'tools')}
      </div>

      ${problems ? `<div class="callout warn">${icon('warn')}<div><strong>Some parts need attention.</strong> ${problems} part${problems === 1 ? '' : 's'} couldn’t be placed on your stock. <button class="link" data-act="tab" data-tab="layout">See the cutting diagram</button></div></div>` : ''}

      <div class="two-col">
        <div class="card">
          <h2>Next step</h2>
          ${next ? `<label class="next-step"><input type="checkbox" data-coll="steps" data-id="${next.id}" data-field="done"> <span>${esc(next.text)}</span></label>
            ${next.tip ? `<p class="tip">${icon('tip')}<span>${esc(next.tip)}</span></p>` : ''}
            <button class="link" data-act="tab" data-tab="steps">See all steps</button>`
          : p.steps.length ? '<p class="done-msg">All steps done. Nice work! 🎉</p>'
          : '<p class="muted">No build steps yet. <button class="link" data-act="tab" data-tab="steps">Add some</button></p>'}
        </div>
        <div class="card">
          <h2>Shopping list</h2>
          ${cost.lumber.length || p.hardware.length ? `<ul class="shop-list">
            ${cost.lumber.map((x) => `<li><span class="qty">${x.count}×</span> ${esc(x.mat.name)}</li>`).join('')}
            ${p.hardware.map((h) => `<li><span class="qty">${h.qty || 0}×</span> ${esc(h.name)}</li>`).join('')}
          </ul>
          <p class="tip">${icon('tip')}<span>Buy one extra board of your main lumber. A spare is cheaper than a second trip.</span></p>`
          : '<p class="muted">Add stock and parts on the <button class="link" data-act="tab" data-tab="cutlist">Cut list</button> tab.</p>'}
          ${missing.length ? `<p class="muted small">Tools you don’t have yet: ${missing.map((t) => esc(t.name)).join(', ')}.</p>` : ''}
        </div>
      </div>

      <div class="card">
        <h2><label for="proj-desc">Description & notes</label></h2>
        <textarea id="proj-desc" rows="4" data-coll="project" data-field="description" placeholder="Overall size, wood choice, where it will go, ideas…">${esc(p.description)}</textarea>
      </div>

      <div class="proj-footer">
        <button class="btn ghost" data-act="duplicate-project">${icon('copy')} Duplicate project</button>
        ${ui.confirmDelete
          ? `<span class="confirm">Delete “${esc(p.name)}” for good? <button class="btn danger" data-act="confirm-delete">Delete</button> <button class="btn ghost" data-act="cancel-delete">Cancel</button></span>`
          : `<button class="btn ghost danger-text" data-act="delete-project">${icon('trash')} Delete project</button>`}
      </div>`;
  }

  function statTile(label, value, sub, tab) {
    return `<button class="stat" data-act="tab" data-tab="${tab}">
      <span class="stat-label">${label}</span>
      <span class="stat-value">${esc(value)}</span>
      <span class="stat-sub">${esc(sub)}</span>
    </button>`;
  }

  /* ---------- cut list ---------- */

  function lenInput(coll, id, field, val, label, extra) {
    return `<input class="len" data-coll="${coll}" data-id="${id}" data-field="${field}" data-type="${extra || 'len'}" value="${esc(fmtLen(val, false))}" aria-label="${esc(label)}" autocomplete="off" spellcheck="false">`;
  }

  function renderCutList(p) {
    const presetOpts = Object.entries(D.PRESETS).map(([k, v]) => `<option value="${k}">${esc(v.name)} (~${money(v.price)})</option>`).join('');
    const st = partStats(p);
    const matOpts = (sel) => '<option value="">— choose —</option>' + p.materials.map((m) =>
      `<option value="${m.id}" ${m.id === sel ? 'selected' : ''}>${esc(m.name)}</option>`).join('');

    return `
      <div class="card">
        <div class="card-head">
          <div>
            <h2>Stock to cut from</h2>
            <p class="muted small">The boards and plywood sheets you’ll buy. Use actual sizes: a “1×12” is really ¾″ × 11¼″.</p>
          </div>
          <label class="add-select">
            <span class="sr-only">Add stock</span>
            <select data-role="add-mat">
              <option value="">+ Add stock…</option>
              <optgroup label="Common lumber">${presetOpts}</optgroup>
              <option value="custom">Custom size…</option>
            </select>
          </label>
        </div>
        ${p.materials.length ? `<div class="table-wrap"><table class="grid">
          <thead><tr><th>Name</th><th>Type</th><th>Thick</th><th>Width</th><th>Length</th><th>Price each</th><th title="Allow parts to be turned 90° on this stock">Can turn parts</th><th><span class="sr-only">Remove</span></th></tr></thead>
          <tbody>${p.materials.map((m) => `<tr>
            <td><input class="name" data-coll="materials" data-id="${m.id}" data-field="name" value="${esc(m.name)}" aria-label="Stock name"></td>
            <td><select data-coll="materials" data-id="${m.id}" data-field="kind" aria-label="Stock type">
              <option value="board" ${m.kind === 'board' ? 'selected' : ''}>Board</option>
              <option value="sheet" ${m.kind === 'sheet' ? 'selected' : ''}>Sheet</option></select></td>
            <td>${lenInput('materials', m.id, 't', m.t, 'Thickness')}</td>
            <td>${lenInput('materials', m.id, 'w', m.w, 'Width')}</td>
            <td>${lenInput('materials', m.id, 'l', m.l, 'Length')}</td>
            <td><input class="money" data-coll="materials" data-id="${m.id}" data-field="price" data-type="money" value="${(m.price || 0).toFixed(2)}" aria-label="Price each" inputmode="decimal"></td>
            <td class="center"><input type="checkbox" data-coll="materials" data-id="${m.id}" data-field="rotate" ${m.rotate ? 'checked' : ''} aria-label="Allow parts to be turned 90°"></td>
            <td><button class="icon-btn" data-act="del-mat" data-id="${m.id}" title="Remove stock" aria-label="Remove ${esc(m.name)}">${icon('trash')}</button></td>
          </tr>`).join('')}</tbody></table></div>`
        : '<p class="empty-note">No stock yet. Add the boards or sheets you plan to buy.</p>'}
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2>Parts</h2>
            <p class="muted small">Type sizes like <code>36</code>, <code>11 1/4</code>, <code>3/4</code> or <code>2' 6"</code>. <strong>Length runs with the grain.</strong></p>
          </div>
          <button class="btn primary" data-act="add-part">${icon('plus')} Add part</button>
        </div>
        ${p.parts.length ? `<div class="table-wrap"><table class="grid parts">
          <thead><tr><th>#</th><th>Part</th><th>Qty</th><th>Length</th><th>Width</th><th>Thick</th><th>Cut from</th><th>Notes</th><th><span class="sr-only">Actions</span></th></tr></thead>
          <tbody>${p.parts.map((x, i) => `<tr>
            <td><span class="part-letter">${letter(i)}</span></td>
            <td><input class="name" data-coll="parts" data-id="${x.id}" data-field="name" value="${esc(x.name)}" aria-label="Part name"></td>
            <td><input class="qty" data-coll="parts" data-id="${x.id}" data-field="qty" data-type="int" value="${x.qty}" inputmode="numeric" aria-label="Quantity"></td>
            <td>${lenInput('parts', x.id, 'l', x.l, 'Length')}</td>
            <td>${lenInput('parts', x.id, 'w', x.w, 'Width')}</td>
            <td>${lenInput('parts', x.id, 't', x.t, 'Thickness')}</td>
            <td><select data-coll="parts" data-id="${x.id}" data-field="materialId" aria-label="Cut from" class="${x.materialId && p.materials.some((m) => m.id === x.materialId) ? '' : 'invalid'}">${matOpts(x.materialId)}</select></td>
            <td><input class="notes" data-coll="parts" data-id="${x.id}" data-field="notes" value="${esc(x.notes)}" aria-label="Notes" placeholder="—"></td>
            <td class="row-actions">
              <button class="icon-btn" data-act="dup-part" data-id="${x.id}" title="Duplicate part" aria-label="Duplicate ${esc(x.name)}">${icon('copy')}</button>
              <button class="icon-btn" data-act="del-part" data-id="${x.id}" title="Remove part" aria-label="Remove ${esc(x.name)}">${icon('trash')}</button>
            </td>
          </tr>`).join('')}</tbody></table></div>
          <p class="totals">${st.pieces} piece${st.pieces === 1 ? '' : 's'} · ${num1(st.bf)} board feet <span class="muted">(thickness × width × length ÷ 144)</span></p>`
        : '<p class="empty-note">No parts yet. Add each piece of your project: sides, shelves, legs…</p>'}
      </div>

      <div class="callout">${icon('tip')}<div><strong>Planning tip:</strong> when a part fits <em>between</em> two others, subtract their thickness. A shelf between ¾″ sides in a 30″ case is 30 − ¾ − ¾ = 28½″.</div></div>`;
  }

  /* ---------- cutting diagram ---------- */

  function boardSVG(g, bin, maxL, p, forPrint) {
    const m = g.mat;
    const L = m.l;
    const W = m.w;
    const pct = Math.max(25, Math.min(100, (L / maxL) * 100));
    // Keep labels readable (about 10–15px) whatever the screen width.
    const pxPerUnit = ((forPrint ? 680 : diagramWidth()) * pct / 100) / (L + 0.6);
    const minFs = 10 / pxPerUnit;
    const maxFs = 15 / pxPerUnit;
    const pieces = bin.placements.map((pl) => {
      const x = pl.y;
      const y = pl.x;
      const w = pl.l;
      const h = pl.w;
      const lt = letter(pl.idx);
      const full = `${lt} · ${fmtLen(pl.part.l)} × ${fmtLen(pl.part.w)}`;
      const fs = Math.min(maxFs, Math.max(minFs, Math.min(h * 0.42, w * 0.3)));
      let label = '';
      if (full.length * fs * 0.56 < w * 0.92 && fs * 1.2 < h) label = full;
      else if (lt.length * fs * 0.7 < w && fs < h) label = lt;
      return `<g><title>${esc(pl.part.name)} (${lt}): ${fmtLen(pl.part.l)} × ${fmtLen(pl.part.w)}${pl.rot ? ', turned 90°' : ''}</title>
        <rect class="piece" x="${x}" y="${y}" width="${w}" height="${h}" vector-effect="non-scaling-stroke"/>
        ${label ? `<text class="piece-label" x="${x + w / 2}" y="${y + h / 2}" font-size="${fs}" text-anchor="middle" dominant-baseline="central">${esc(label)}</text>` : ''}</g>`;
    }).join('');
    return `<svg class="board-svg${forPrint ? ' print' : ''}" viewBox="-0.3 -0.3 ${L + 0.6} ${W + 0.6}" style="width:${pct}%" role="img" aria-label="${esc(m.name)} cutting diagram">
      <rect class="stock" x="0" y="0" width="${L}" height="${W}" vector-effect="non-scaling-stroke"/>
      <rect x="0" y="0" width="${L}" height="${W}" fill="url(#waste-hatch)" />
      ${pieces}
    </svg>`;
  }

  // Width available to a diagram inside a card on the current screen.
  function diagramWidth() {
    const main = $('#main');
    if (!main) return 800;
    const cs = getComputedStyle(main);
    const inner = main.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const cardPad = window.innerWidth <= 760 ? 30 : 38;
    return Math.max(200, inner - cardPad);
  }

  function layoutWarnings(p, lay) {
    const out = [];
    if (lay.unassigned.length) {
      out.push(`<div class="callout warn">${icon('warn')}<div><strong>No stock chosen:</strong> ${lay.unassigned.map((x) => esc(x.name)).join(', ')}. Pick what to cut ${lay.unassigned.length === 1 ? 'it' : 'them'} from on the <button class="link" data-act="tab" data-tab="cutlist">Cut list</button> tab.</div></div>`);
    }
    if (lay.invalid.length) {
      out.push(`<div class="callout warn">${icon('warn')}<div><strong>Missing sizes:</strong> ${lay.invalid.map((x) => esc(x.name)).join(', ')} need a length and width.</div></div>`);
    }
    lay.groups.forEach((g) => {
      if (!g.tooBig.length) return;
      const names = [...new Set(g.tooBig.map((it) => it.part.name))];
      out.push(`<div class="callout warn">${icon('warn')}<div><strong>Too big for ${esc(g.mat.name)}:</strong> ${names.map(esc).join(', ')}. Use wider stock or plywood, or edge-glue several boards into a wider panel and treat the panel as its own stock.${g.mat.kind === 'sheet' && !g.mat.rotate ? ' Or tick “Can turn parts” for this sheet.' : ''}</div></div>`);
    });
    if (lay.thickWarn.length) {
      out.push(`<div class="callout">${icon('tip')}<div><strong>Thickness check:</strong> ${lay.thickWarn.map((x) => `${esc(x.part.name)} is ${fmtLen(x.part.t)} but ${esc(x.mat.name)} is ${fmtLen(x.mat.t)}`).join('; ')}. Planing or resawing thickness takes extra tools, so make sure that’s intended.</div></div>`);
    }
    return out.join('');
  }

  function renderLayout(p) {
    const lay = computeLayout(p);
    const maxL = Math.max(1, ...lay.groups.filter((g) => g.bins.length).map((g) => g.mat.l));
    const used = lay.groups.filter((g) => g.bins.length);
    const legend = p.parts.map((x, i) => `<li><span class="part-letter">${letter(i)}</span> ${esc(x.name)} <span class="muted">${x.qty}× ${fmtLen(x.l)} × ${fmtLen(x.w)}</span></li>`).join('');

    return `
      <div class="card">
        <div class="card-head">
          <div>
            <h2>Cutting diagram</h2>
            <p class="muted small">How your parts fit on the stock, so you know how much to buy. Grain runs left ↔ right. Hatched areas are leftover scrap.</p>
          </div>
          <label class="inline-field">Saw kerf
            <input class="len" data-coll="settings" data-field="kerf" data-type="len0" value="${esc(fmtLen(state.settings.kerf, false))}" aria-label="Saw blade kerf in inches">
            <span class="muted small">in.</span>
          </label>
        </div>
        ${layoutWarnings(p, lay)}
        ${used.length ? used.map((g) => {
          const yieldPct = g.stockArea ? Math.round((g.partArea / g.stockArea) * 100) : 0;
          return `<div class="mat-group">
            <h3>${esc(g.mat.name)} <span class="badge">${g.bins.length} needed</span> <span class="muted small">${fmtLen(g.mat.t)} × ${fmtLen(g.mat.w)} × ${fmtLen(g.mat.l)} · ${yieldPct}% used</span></h3>
            ${g.bins.map((b, i) => `<figure class="board">
              <figcaption>${g.mat.kind === 'sheet' ? 'Sheet' : 'Board'} ${i + 1} of ${g.bins.length}</figcaption>
              ${boardSVG(g, b, maxL, p)}
            </figure>`).join('')}
          </div>`;
        }).join('') : '<p class="empty-note">Nothing to lay out yet. Add stock and parts on the <button class="link" data-act="tab" data-tab="cutlist">Cut list</button> tab.</p>'}
      </div>
      ${p.parts.length ? `<div class="card"><h2>Part key</h2><ul class="legend">${legend}</ul></div>` : ''}
      <div class="callout">${icon('tip')}<div><strong>Use this as a guide, not a rule.</strong> Before cutting, look each board over and shift parts to avoid knots and cracks. Cut the longest parts first, and leave the ends of boards (often split or out of square) as scrap. The kerf is the width of wood your blade turns to sawdust, usually 1/8″.</div></div>`;
  }

  /* ---------- cost ---------- */

  function renderCost(p) {
    const lay = computeLayout(p);
    const cost = computeCost(p, lay);
    const quick = D.SUPPLIES.filter(([n]) => !p.hardware.some((h) => h.name === n));
    return `
      <div class="card">
        <h2>Lumber & sheet goods</h2>
        <p class="muted small">Quantities come from the cutting diagram. Prices are rough estimates, so update them with your store’s prices.</p>
        ${cost.lumber.length ? `<div class="table-wrap"><table class="grid cost">
          <thead><tr><th>Item</th><th class="num">Qty</th><th class="num">Price each</th><th class="num">Subtotal</th></tr></thead>
          <tbody>${cost.lumber.map((x) => `<tr>
            <td>${esc(x.mat.name)}</td>
            <td class="num">${x.count}</td>
            <td class="num"><input class="money" data-coll="materials" data-id="${x.mat.id}" data-field="price" data-type="money" value="${(x.mat.price || 0).toFixed(2)}" inputmode="decimal" aria-label="Price each for ${esc(x.mat.name)}"></td>
            <td class="num">${money(x.subtotal)}</td></tr>`).join('')}</tbody>
          <tfoot><tr><td colspan="3">Lumber total</td><td class="num">${money(cost.lumberTotal)}</td></tr></tfoot>
        </table></div>` : '<p class="empty-note">No lumber yet. Add stock and parts on the Cut list tab.</p>'}
      </div>

      <div class="card">
        <div class="card-head">
          <h2>Supplies & hardware</h2>
          <button class="btn" data-act="add-hw">${icon('plus')} Add item</button>
        </div>
        ${p.hardware.length ? `<div class="table-wrap"><table class="grid cost">
          <thead><tr><th>Item</th><th class="num">Qty</th><th class="num">Cost each</th><th class="num">Subtotal</th><th><span class="sr-only">Remove</span></th></tr></thead>
          <tbody>${p.hardware.map((h) => `<tr>
            <td><input class="name wide" data-coll="hardware" data-id="${h.id}" data-field="name" value="${esc(h.name)}" aria-label="Item"></td>
            <td class="num"><input class="qty" data-coll="hardware" data-id="${h.id}" data-field="qty" data-type="num" value="${h.qty}" inputmode="decimal" aria-label="Quantity"></td>
            <td class="num"><input class="money" data-coll="hardware" data-id="${h.id}" data-field="cost" data-type="money" value="${(h.cost || 0).toFixed(2)}" inputmode="decimal" aria-label="Cost each"></td>
            <td class="num">${money((h.qty || 0) * (h.cost || 0))}</td>
            <td><button class="icon-btn" data-act="del-hw" data-id="${h.id}" aria-label="Remove ${esc(h.name)}" title="Remove">${icon('trash')}</button></td>
          </tr>`).join('')}</tbody>
          <tfoot><tr><td colspan="3">Supplies total</td><td class="num">${money(cost.hwTotal)}</td><td></td></tr></tfoot>
        </table></div>` : '<p class="empty-note">No supplies yet.</p>'}
        ${quick.length ? `<div class="chips"><span class="muted small">Quick add:</span>${quick.map(([n, c]) => `<button class="chip" data-act="quick-hw" data-name="${esc(n)}" data-cost="${c}">+ ${esc(n)}</button>`).join('')}</div>` : ''}
      </div>

      <div class="card summary">
        <div class="sum-row"><span>Lumber</span><span>${money(cost.lumberTotal)}</span></div>
        <div class="sum-row"><span>Supplies & hardware</span><span>${money(cost.hwTotal)}</span></div>
        <div class="sum-row"><label for="tax">Sales tax %</label><input id="tax" class="qty" data-coll="project" data-field="taxRate" data-type="num" value="${p.taxRate || 0}" inputmode="decimal"></div>
        <div class="sum-row"><span>Tax</span><span>${money(cost.tax)}</span></div>
        <div class="sum-row total"><span>Estimated total</span><span>${money(cost.total)}</span></div>
        <p class="muted small">Glue, sandpaper and finish usually last for several projects, so the real cost of this one is lower.</p>
      </div>`;
  }

  /* ---------- steps ---------- */

  function renderSteps(p) {
    const done = p.steps.filter((s) => s.done).length;
    const pct = p.steps.length ? Math.round((done / p.steps.length) * 100) : 0;
    return `
      <div class="card">
        <div class="card-head">
          <div>
            <h2>Build steps</h2>
            ${p.steps.length ? `<p class="muted small">${done} of ${p.steps.length} done</p>` : ''}
          </div>
          ${p.steps.length ? `<div class="progress" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="Build progress"><span style="width:${pct}%"></span></div>` : ''}
        </div>
        ${p.steps.length ? `<ol class="steps">${p.steps.map((s, i) => `<li class="step${s.done ? ' done' : ''}">
          <input type="checkbox" class="step-check" data-coll="steps" data-id="${s.id}" data-field="done" ${s.done ? 'checked' : ''} aria-label="Mark step ${i + 1} done">
          <div class="step-body">
            <span class="step-num">Step ${i + 1}</span>
            <textarea class="step-text" rows="1" data-coll="steps" data-id="${s.id}" data-field="text" aria-label="Step ${i + 1}">${esc(s.text)}</textarea>
            <textarea class="step-tip" rows="1" data-coll="steps" data-id="${s.id}" data-field="tip" placeholder="Add a note or tip…" aria-label="Notes for step ${i + 1}">${esc(s.tip)}</textarea>
          </div>
          <div class="step-actions">
            <button class="icon-btn" data-act="step-up" data-id="${s.id}" ${i === 0 ? 'disabled' : ''} aria-label="Move step ${i + 1} up" title="Move up">${icon('up')}</button>
            <button class="icon-btn" data-act="step-down" data-id="${s.id}" ${i === p.steps.length - 1 ? 'disabled' : ''} aria-label="Move step ${i + 1} down" title="Move down">${icon('down')}</button>
            <button class="icon-btn" data-act="del-step" data-id="${s.id}" aria-label="Delete step ${i + 1}" title="Delete">${icon('trash')}</button>
          </div>
        </li>`).join('')}</ol>`
        : `<div class="empty-block"><p>No steps yet. Start with a standard beginner sequence and edit it to fit your project.</p>
            <button class="btn primary" data-act="std-steps">Add standard steps</button></div>`}
        <div class="add-row">
          <label class="sr-only" for="new-step">New step</label>
          <input id="new-step" placeholder="Add a step, e.g. “Drill shelf-pin holes”" autocomplete="off">
          <button class="btn" data-act="add-step">${icon('plus')} Add</button>
        </div>
      </div>`;
  }

  /* ---------- tools & skills ---------- */

  function renderTools(p) {
    const needed = new Set(p.tools);
    const neededTools = D.TOOLS.filter((t) => needed.has(t.id));
    const owned = neededTools.filter((t) => state.ownedTools[t.id]);
    const missing = neededTools.filter((t) => !state.ownedTools[t.id]);
    const showAll = ui.toolFilter === 'all';

    const cats = D.TOOL_CATS.map((cat) => {
      const tools = D.TOOLS.filter((t) => t.cat === cat && (showAll || needed.has(t.id)));
      if (!tools.length) return '';
      return `<h3 class="cat-head">${esc(cat)}</h3>
        <ul class="tool-list">${tools.map((t) => {
          const isNeeded = needed.has(t.id);
          const isOwned = !!state.ownedTools[t.id];
          return `<li class="tool${isNeeded ? ' needed' : ''}">
            <div class="tool-main">
              <div class="tool-title"><strong>${esc(t.name)}</strong>
                ${t.essential ? '<span class="badge">Essential</span>' : ''}
                ${isNeeded && !isOwned ? '<span class="badge warn">Need to get</span>' : ''}
              </div>
              <p>${esc(t.tip)}</p>
              ${t.safety ? `<p class="safety"><strong>Safety:</strong> ${esc(t.safety)}</p>` : ''}
            </div>
            <div class="tool-toggles">
              <label><input type="checkbox" data-toggle="tool-needed" data-tool="${t.id}" ${isNeeded ? 'checked' : ''}> Used in this project</label>
              <label><input type="checkbox" data-toggle="tool-owned" data-tool="${t.id}" ${isOwned ? 'checked' : ''}> I own this</label>
            </div>
          </li>`;
        }).join('')}</ul>`;
    }).join('');

    const skillSet = new Set(p.skills);
    return `
      <div class="card">
        <div class="card-head">
          <div>
            <h2>Tools</h2>
            <p class="muted small">You have <strong>${owned.length} of ${neededTools.length}</strong> tools this project uses. “I own this” is remembered across all your projects.</p>
          </div>
          <div class="seg" role="group" aria-label="Show tools">
            <button class="${showAll ? 'on' : ''}" data-act="tool-filter" data-v="all" aria-pressed="${showAll}">All tools</button>
            <button class="${!showAll ? 'on' : ''}" data-act="tool-filter" data-v="needed" aria-pressed="${!showAll}">This project</button>
          </div>
        </div>
        ${missing.length ? `<div class="callout">${icon('tip')}<div><strong>Still to get:</strong> ${missing.map((t) => esc(t.name)).join(', ')}. You don’t need every saw. One circular saw and a guide can do most cuts. Tool libraries and makerspaces lend or rent tools too.</div></div>` : neededTools.length ? '<div class="callout ok">You have every tool this project uses. 👍</div>' : ''}
        ${cats || '<p class="empty-note">No tools chosen for this project yet.</p>'}
      </div>

      <div class="card">
        <h2>Skills & techniques</h2>
        <p class="muted small">Tick the techniques this project uses. Open one for a quick how-to.</p>
        <div class="skills">${D.SKILLS.map((s) => `<details class="skill${skillSet.has(s.id) ? ' used' : ''}">
          <summary>
            <input type="checkbox" data-toggle="skill" data-skill="${s.id}" ${skillSet.has(s.id) ? 'checked' : ''} aria-label="Used in this project: ${esc(s.name)}">
            <span><strong>${esc(s.name)}</strong><span class="muted small">${esc(s.summary)}</span></span>
          </summary>
          <ol>${s.howto.map((h) => `<li>${esc(h)}</li>`).join('')}</ol>
        </details>`).join('')}</div>
      </div>`;
  }

  /* ---------- print sheet ---------- */

  function buildPrint(p) {
    const lay = computeLayout(p);
    const cost = computeCost(p, lay);
    const used = lay.groups.filter((g) => g.bins.length);
    const maxL = Math.max(1, ...used.map((g) => g.mat.l));
    const tools = D.TOOLS.filter((t) => p.tools.includes(t.id));
    return `
      <h1>${esc(p.name)}</h1>
      ${p.description ? `<p>${esc(p.description)}</p>` : ''}
      <h2>Shopping list</h2>
      <table><thead><tr><th>☐</th><th>Qty</th><th>Item</th><th>Est.</th></tr></thead><tbody>
        ${cost.lumber.map((x) => `<tr><td>☐</td><td>${x.count}</td><td>${esc(x.mat.name)}</td><td>${money(x.subtotal)}</td></tr>`).join('')}
        ${p.hardware.map((h) => `<tr><td>☐</td><td>${h.qty}</td><td>${esc(h.name)}</td><td>${money((h.qty || 0) * (h.cost || 0))}</td></tr>`).join('')}
        <tr><td></td><td></td><td><strong>Estimated total</strong></td><td><strong>${money(cost.total)}</strong></td></tr>
      </tbody></table>
      <h2>Cut list</h2>
      <table><thead><tr><th>☐</th><th>#</th><th>Part</th><th>Qty</th><th>Length</th><th>Width</th><th>Thick</th><th>From</th><th>Notes</th></tr></thead><tbody>
        ${p.parts.map((x, i) => {
          const m = p.materials.find((mm) => mm.id === x.materialId);
          return `<tr><td>☐</td><td>${letter(i)}</td><td>${esc(x.name)}</td><td>${x.qty}</td><td>${fmtLen(x.l)}</td><td>${fmtLen(x.w)}</td><td>${fmtLen(x.t)}</td><td>${esc(m ? m.name : '—')}</td><td>${esc(x.notes)}</td></tr>`;
        }).join('')}
      </tbody></table>
      ${used.length ? `<h2>Cutting diagrams</h2><p class="small">Kerf ${fmtLen(lay.kerf)}. Grain runs left ↔ right.</p>
        ${used.map((g) => g.bins.map((b, i) => `<figure class="board"><figcaption>${esc(g.mat.name)}, ${g.mat.kind === 'sheet' ? 'sheet' : 'board'} ${i + 1} of ${g.bins.length}</figcaption>${boardSVG(g, b, maxL, p, true)}</figure>`).join('')).join('')}` : ''}
      ${p.steps.length ? `<h2>Build steps</h2><ol class="print-steps">${p.steps.map((s) => `<li><span class="box">${s.done ? '☑' : '☐'}</span> ${esc(s.text)}${s.tip ? `<div class="small">${esc(s.tip)}</div>` : ''}</li>`).join('')}</ol>` : ''}
      ${tools.length ? `<h2>Tools</h2><p>${tools.map((t) => esc(t.name)).join(' · ')}</p>` : ''}`;
  }

  /* ---------- events ---------- */

  function focusKey(el) {
    if (!el || el === document.body) return null;
    if (el.dataset && el.dataset.field) {
      let k = `[data-coll="${el.dataset.coll}"][data-field="${el.dataset.field}"]`;
      if (el.dataset.id) k += `[data-id="${el.dataset.id}"]`;
      return k;
    }
    if (el.dataset && el.dataset.toggle) {
      return `[data-toggle="${el.dataset.toggle}"][data-${el.dataset.tool ? 'tool' : 'skill'}="${el.dataset.tool || el.dataset.skill}"]`;
    }
    if (el.id) return '#' + el.id;
    return null;
  }

  let renderPending = false;
  function scheduleRender() {
    if (renderPending) return;
    renderPending = true;
    setTimeout(() => {
      renderPending = false;
      const key = focusKey(document.activeElement);
      const scrollY = window.scrollY;
      render();
      if (key) {
        const el = $(key);
        if (el) el.focus({ preventScroll: true });
      }
      window.scrollTo(0, scrollY);
    }, 0);
  }

  function touch(p) {
    if (p) bump(p);
    save();
    scheduleRender();
  }

  function commitField(t) {
    const p = active();
    const coll = t.dataset.coll;
    const field = t.dataset.field;
    const type = t.dataset.type || 'text';
    let target;
    if (coll === 'settings') target = state.settings;
    else if (!p) return;
    else if (coll === 'project') target = p;
    else target = (p[coll] || []).find((x) => x.id === t.dataset.id);
    if (!target) return;

    let val;
    let ok = true;
    if (t.type === 'checkbox') val = t.checked;
    else if (type === 'len') { val = parseLen(t.value); ok = val > 0; }
    else if (type === 'len0') { val = parseLen(t.value); ok = val >= 0; }
    else if (type === 'int') { val = parseInt(t.value, 10); ok = val >= 0; }
    else if (type === 'num') { val = parseFloat(t.value); ok = val >= 0; }
    else if (type === 'money') { val = parseFloat(String(t.value).replace(/[$,\s]/g, '')); ok = val >= 0; }
    else val = t.value;

    if (!ok) {
      t.classList.add('invalid');
      t.setAttribute('aria-invalid', 'true');
      toast(type.startsWith('len') ? `“${t.value}” isn’t a size I understand. Try 36, 11 1/4, 3/4 or 2' 6".` : 'Please enter a number.');
      return;
    }
    t.classList.remove('invalid');
    t.removeAttribute('aria-invalid');
    target[field] = val;
    if (coll === 'materials' && field === 'kind') target.rotate = val === 'sheet';
    touch(p);
  }

  document.addEventListener('change', (e) => {
    const t = e.target;
    const p = active();
    if (t.id === 'project-select') {
      if (t.value) { state.activeId = t.value; ui.view = 'project'; ui.tab = 'overview'; ui.confirmDelete = false; save(); render(); window.scrollTo(0, 0); }
      return;
    }
    if (t.id === 'import-file') { importFile(t); return; }
    if (t.dataset.role === 'add-mat' && p) {
      const v = t.value;
      if (!v) return;
      let m;
      if (v === 'custom') m = { id: uid(), name: 'Custom board', kind: 'board', t: 0.75, w: 5.5, l: 96, price: 0, rotate: false };
      else m = materialFromPreset(v);
      p.materials.push(m);
      p.parts.forEach((x) => { if (!x.materialId) x.materialId = m.id; });
      ui.focusAfter = `[data-coll="materials"][data-field="name"][data-id="${m.id}"]`;
      bump(p);
      save();
      render();
      return;
    }
    if (t.dataset.toggle && p) {
      const kind = t.dataset.toggle;
      if (kind === 'tool-owned') {
        if (t.checked) state.ownedTools[t.dataset.tool] = true;
        else delete state.ownedTools[t.dataset.tool];
      } else if (kind === 'tool-needed') {
        const id = t.dataset.tool;
        p.tools = t.checked ? [...new Set(p.tools.concat(id))] : p.tools.filter((x) => x !== id);
      } else if (kind === 'skill') {
        const id = t.dataset.skill;
        p.skills = t.checked ? [...new Set(p.skills.concat(id))] : p.skills.filter((x) => x !== id);
      }
      touch(p);
      return;
    }
    if (t.dataset.field) commitField(t);
  });

  // Keep checkbox clicks inside <summary> from toggling the <details>
  document.addEventListener('click', (e) => {
    if (e.target.matches('summary input[type="checkbox"]')) e.stopPropagation();
  }, true);

  document.addEventListener('keydown', (e) => {
    const t = e.target;
    if (e.key === 'Enter' && t.id === 'new-step') { e.preventDefault(); addStep(); return; }
    if (e.key === 'Enter' && t.matches('input[data-field]:not([type="checkbox"]), textarea.step-text')) {
      e.preventDefault();
      t.blur();
    }
    if (e.key === ' ' && t.matches('summary input[type="checkbox"]')) e.stopPropagation();
  });

  document.addEventListener('input', (e) => {
    const t = e.target;
    if (t.classList.contains('invalid')) { t.classList.remove('invalid'); t.removeAttribute('aria-invalid'); }
    if (t.tagName === 'TEXTAREA') autosize(t);
  });

  function autosize(t) {
    t.style.height = 'auto';
    t.style.height = t.scrollHeight + 2 + 'px';
  }

  function addStep() {
    const p = active();
    const input = $('#new-step');
    if (!p || !input) return;
    const text = input.value.trim();
    if (!text) { input.focus(); return; }
    p.steps.push({ id: uid(), text, tip: '', done: false });
    ui.focusAfter = '#new-step';
    bump(p);
    save();
    render();
  }

  function move(arr, id, dir) {
    const i = arr.findIndex((x) => x.id === id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= arr.length) return;
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn || btn.disabled) return;
    const act = btn.dataset.act;
    const id = btn.dataset.id;
    const p = active();

    switch (act) {
      case 'new':
        ui.view = 'new'; ui.confirmDelete = false; render(); window.scrollTo(0, 0); return;
      case 'cancel-new':
        ui.view = 'project'; render(); return;
      case 'create':
        createProject(btn.dataset.tpl); render(); window.scrollTo(0, 0); return;
      case 'open':
        state.activeId = id; ui.view = 'project'; ui.tab = 'overview'; ui.confirmDelete = false;
        save(); render(); window.scrollTo(0, 0); return;
      case 'tab':
        ui.tab = btn.dataset.tab; ui.confirmDelete = false; render();
        $('.tabs .tab.active') && $('.tabs .tab.active').scrollIntoView({ block: 'nearest', inline: 'nearest' });
        return;
      case 'export': exportData(); return;
      case 'import': $('#import-file').click(); return;
      case 'show-auth':
        ui.authMode = ['signup', 'forgot'].includes(btn.dataset.mode) ? btn.dataset.mode : 'login';
        ui.forgotSent = null;
        ui.view = 'auth';
        ui.focusAfter = '#auth-form input[name="email"]';
        render(); window.scrollTo(0, 0); return;
      case 'cancel-auth':
        ui.view = active() ? 'project' : 'new'; render(); return;
      case 'logout': logout(); return;
      case 'migrate': migrateLocal(); return;
      case 'resend-verify': resendVerification(btn); return;
      case 'verify-dismiss': ui.verifyDismissed = true; render(); return;
      case 'migrate-decline':
        try { localStorage.setItem(DECLINED_KEY(account.user), '1'); } catch (err) { /* ignore */ }
        ui.migrateCount = 0;
        render();
        toast('Your browser’s projects are still there. Log out to see them.');
        return;
      case 'print': doPrint(); return;
      default: break;
    }
    if (!p) return;

    switch (act) {
      case 'add-part': {
        const m = p.materials[0];
        const part = { id: uid(), name: 'New part', qty: 1, l: 12, w: m ? Math.min(m.w, 3.5) : 3.5, t: m ? m.t : 0.75, materialId: m ? m.id : '', notes: '' };
        p.parts.push(part);
        ui.focusAfter = `[data-coll="parts"][data-field="name"][data-id="${part.id}"]`;
        break;
      }
      case 'dup-part': {
        const i = p.parts.findIndex((x) => x.id === id);
        if (i < 0) return;
        const copy = Object.assign({}, p.parts[i], { id: uid(), name: p.parts[i].name + ' (copy)' });
        p.parts.splice(i + 1, 0, copy);
        ui.focusAfter = `[data-coll="parts"][data-field="name"][data-id="${copy.id}"]`;
        break;
      }
      case 'del-part': p.parts = p.parts.filter((x) => x.id !== id); break;
      case 'del-mat':
        p.materials = p.materials.filter((x) => x.id !== id);
        p.parts.forEach((x) => { if (x.materialId === id) x.materialId = ''; });
        break;
      case 'add-hw': {
        const h = { id: uid(), name: 'New item', qty: 1, cost: 0 };
        p.hardware.push(h);
        ui.focusAfter = `[data-coll="hardware"][data-field="name"][data-id="${h.id}"]`;
        break;
      }
      case 'quick-hw':
        p.hardware.push({ id: uid(), name: btn.dataset.name, qty: 1, cost: parseFloat(btn.dataset.cost) || 0 });
        break;
      case 'del-hw': p.hardware = p.hardware.filter((x) => x.id !== id); break;
      case 'add-step': addStep(); return;
      case 'std-steps':
        p.steps = p.steps.concat(D.STANDARD_STEPS.map(([text, tip]) => ({ id: uid(), text, tip, done: false })));
        break;
      case 'del-step': p.steps = p.steps.filter((x) => x.id !== id); break;
      case 'step-up': move(p.steps, id, -1); ui.focusAfter = `[data-act="step-up"][data-id="${id}"]:not([disabled]), [data-act="step-down"][data-id="${id}"]`; break;
      case 'step-down': move(p.steps, id, 1); ui.focusAfter = `[data-act="step-down"][data-id="${id}"]:not([disabled]), [data-act="step-up"][data-id="${id}"]`; break;
      case 'tool-filter': ui.toolFilter = btn.dataset.v; render(); return;
      case 'delete-project': ui.confirmDelete = true; render(); return;
      case 'cancel-delete': ui.confirmDelete = false; render(); return;
      case 'confirm-delete':
        state.projects = state.projects.filter((x) => x.id !== p.id);
        state.activeId = state.projects[0] ? state.projects[0].id : null;
        ui.view = state.activeId ? 'project' : 'new';
        ui.tab = 'overview';
        ui.confirmDelete = false;
        save(); render(); toast('Project deleted.');
        return;
      case 'duplicate-project': {
        const copy = JSON.parse(JSON.stringify(p));
        copy.id = uid();
        copy.name = p.name + ' (copy)';
        copy.createdAt = copy.updatedAt = Date.now();
        const idMap = {};
        copy.materials.forEach((m) => { const n = uid(); idMap[m.id] = n; m.id = n; });
        copy.parts.forEach((x) => { x.id = uid(); x.materialId = idMap[x.materialId] || ''; });
        copy.hardware.forEach((x) => { x.id = uid(); });
        copy.steps.forEach((x) => { x.id = uid(); x.done = false; });
        state.projects.unshift(copy);
        state.activeId = copy.id;
        ui.tab = 'overview';
        save(); render(); toast('Project duplicated.');
        return;
      }
      default: return;
    }
    bump(p);
    save();
    render();
  });

  /* ---------- export / import / print ---------- */

  function exportData() {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `woodshop-planner-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
    toast('Backup downloaded.');
  }

  function importFile(input) {
    const file = input.files && input.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(reader.result);
        if (!data || !Array.isArray(data.projects)) throw new Error('bad');
        const existing = new Set(state.projects.map((p) => p.id));
        let added = 0;
        data.projects.forEach((p) => {
          if (!p || typeof p !== 'object') return;
          const proj = normalizeProject(p);
          if (!proj.id || existing.has(proj.id)) proj.id = uid();
          state.projects.push(proj);
          added++;
        });
        Object.assign(state.ownedTools, data.ownedTools || {});
        if (!state.activeId && state.projects[0]) { state.activeId = state.projects[0].id; ui.view = 'project'; }
        save(); render();
        toast(`Imported ${added} project${added === 1 ? '' : 's'}.`);
      } catch (err) {
        toast('That file isn’t a Woodshop Planner backup.');
      }
      input.value = '';
    };
    reader.readAsText(file);
  }

  function doPrint() {
    const p = active();
    if (!p) return;
    $('#print-area').innerHTML = buildPrint(p);
    window.print();
  }

  /* ---------- feedback ---------- */

  let toastTimer;
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
  }

  // Save indicator next to the brand. 'saved' fades out; the others stay until resolved.
  let savedTimer;
  const STATUS_TEXT = { saving: 'Saving…', saved: 'Saved', offline: 'Offline, retrying', login: 'Not saved' };
  function setStatus(kind) {
    const el = $('#saved');
    if (!el) return;
    clearTimeout(savedTimer);
    el.className = 'saved';
    if (kind === 'idle') { el.textContent = ''; return; }
    el.textContent = STATUS_TEXT[kind];
    el.classList.add('show', 'is-' + kind);
    if (kind === 'saved') savedTimer = setTimeout(() => el.classList.remove('show'), 1200);
  }
  const flashSaved = () => setStatus('saved');

  // Expose a few helpers for quick testing in the console.
  window.WoodshopPlanner = { parseLen, fmtLen, packMaterial, computeLayout };

  // Re-draw diagrams when the screen width changes (e.g. rotating a phone).
  let resizeTimer;
  let lastWidth = window.innerWidth;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (window.innerWidth !== lastWidth) {
        lastWidth = window.innerWidth;
        if (ui.view === 'project' && ui.tab === 'layout') render();
        document.querySelectorAll('#main textarea').forEach(autosize);
      }
    }, 150);
  });

  document.addEventListener('submit', (e) => {
    if (e.target.id === 'auth-form') { e.preventDefault(); submitAuth(e.target); }
  });

  // Warn before closing the tab while edits are still on their way to the server.
  window.addEventListener('beforeunload', (e) => {
    if (isDirty()) { e.preventDefault(); e.returnValue = ''; }
  });

  init();
  new MutationObserver(() => document.querySelectorAll('#main textarea').forEach(autosize))
    .observe($('#main'), { childList: true });
})();
