/* game.js — MOTE: screens, controls, HUD, audio and rendering around the
   DOM-free simulation in dive.js. Everything that decides what happens in a
   run lives in DiveSim; this file turns fingers / mouse / keys into turn
   rates, draws the world and the rings, and tells the story with the HUD. */
(function () {
  'use strict';
  const V = window.V;
  const D = window.Dive;
  const Sfx = window.Sfx;
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const DET = params.get('det') === '1';     // deterministic stepping (tests)
  const BOT = params.get('bot') === '1';     // the pilot flies your run (demo/tests)

  /* ---------------- persistence (all optional) ---------------- */
  const store = {
    get(k, d) {
      try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; }
    },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* private mode */ } },
  };
  const settings = Object.assign({ assist: 1, zen: false, mute: false, invert: false },
    store.get('mote.settings', {}));
  const bests = Object.assign({ best: 0, daily: {} }, store.get('mote.bests', {}));
  function sanitize() {
    if (![0, 1, 2].includes(settings.assist)) settings.assist = 1;
    for (const k of ['zen', 'mute', 'invert']) settings[k] = !!settings[k];
    if (!(bests.best >= 0)) bests.best = 0;
    if (!bests.daily || typeof bests.daily !== 'object') bests.daily = {};
  }
  sanitize();

  /* ---------------- host ----------------
     Inside the claude.ai artifact viewer `window.claude` offers capabilities
     (a file-save prompt) and a live-reload snapshot; standalone, neither
     exists and the page does everything itself. */
  const host = (window.claude && typeof window.claude.use === 'function') ? window.claude : null;
  const downloadsP = host ? host.use('downloads').catch(() => null) : null;
  const hot = window.claude && window.claude.hot;
  const EXPLORE = window.MOTE_EXPLORE_URL || 'index.html';

  /* ---------------- seeds ----------------
     Worlds are pre-validated (tools/validate-seeds.js): a bot dives each for
     7 minutes and keeps the ones whose terrain stays rich all the way down
     (a few worlds thin out into sparse dust at some depth). A link may name
     any seed. */
  const SEEDS = (window.MOTE_SEEDS && window.MOTE_SEEDS.length) ? window.MOTE_SEEDS : [1, 2, 4, 5, 6, 8, 9, 10];
  const DAY = Math.floor(Date.now() / 86400000);
  const DAILY_NO = DAY - 20799;                // #1 = launch day (2026-12-13)
  const hashDay = (d) => { let h = Math.imul(d ^ 0x9e3779b9, 0x85ebca6b); h ^= h >>> 13; return (Math.imul(h, 0xc2b2ae35) ^ (h >>> 16)) >>> 0; };
  const DAILY_SEED = SEEDS[hashDay(DAY) % SEEDS.length];
  const LINK_SEED = params.get('seed') !== null ? (parseInt(params.get('seed'), 10) >>> 0) : null;

  /* ---------------- device / renderer ---------------- */
  const canvas = $('view');
  const touchDevice = (window.matchMedia && matchMedia('(pointer: coarse)').matches) || navigator.maxTouchPoints > 0;
  const mobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
    (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform || ''));
  let renderer = null;
  let quality = 1;
  let LOOK0 = null;

  /* ---------------- game state ---------------- */
  let mode = 'boot';           // boot | title | play | paused | dying | over
  let sim = null;              // current DiveSim (the attract dive on the title)
  let run = null;              // { seed, kind, zen }
  const fx = { kick: 0, shake: 0, bank: 0, flash: 0, pulse: 0, beatT: 0, deadT: 0, overT: 0, lastLook: null };
  let tanV = Math.tan(0.6);    // current vertical half-FOV tangent (HUD projection)
  let grazeHint = 0;

  /* ---------------- DOM ---------------- */
  const el = {
    hud: $('hud'), depthVal: $('depthVal'), lightbar: $('lightbar'), lightfill: $('lightfill'),
    rings: $('rings'), arrow: $('arrow'), popup: $('popup'), banner: $('banner'),
    stick: $('stick'), knob: $('knob'), hint: $('hint'), fx: $('fx'), flash: $('flash'),
    title: $('title'), pause: $('pause'), over: $('over'), boot: $('boot'), toast: $('toast'),
  };
  const show = (e, on) => e.classList.toggle('hidden', !on);
  const fmtDepth = (d) => '×10<sup>' + Math.max(0, d).toFixed(1) + '</sup>';
  function restartAnim(e, cls) { e.classList.remove(cls); void e.offsetWidth; e.classList.add(cls); }
  function popup(text, cls) {
    el.popup.textContent = text;
    el.popup.className = cls;
    restartAnim(el.popup, 'show');
  }
  function banner(a, b, c, html) { // html: `a` is our own markup (a depth), never data
    el.banner.querySelector('.b1')[html ? 'innerHTML' : 'textContent'] = a;
    el.banner.querySelector('.b2').textContent = b;
    el.banner.querySelector('.b3').textContent = c || '';
    restartAnim(el.banner, 'show');
  }
  let toastTimer = null;
  function toast(text) {
    el.toast.textContent = text;
    el.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('show'), 1800);
  }
  function haptic(p) {
    try { if (navigator.vibrate && !settings.mute) navigator.vibrate(p); } catch (e) { /* unsupported */ }
  }
  function flash(rgb, a) {
    el.flash.style.background = rgb;
    fx.flash = Math.max(fx.flash, a);
  }

  /* ---------------- input ----------------
     Touch: a floating stick wherever your thumb lands (drag = turn rate).
     Mouse: hold and drag the same way, or just point — the offset from the
     screen center is the turn rate. Keys: WASD / arrows. */
  const ctl = { stick: null, mouse: null, mouseMoved: false, keys: new Set(), kx: 0, ky: 0 };
  const stickR = () => Math.max(42, Math.min(80, Math.min(innerWidth, innerHeight) * 0.13));

  canvas.addEventListener('pointerdown', (e) => {
    Sfx.unlock();
    if (mode === 'paused' || mode === 'over') {
      // tap the view: hide/show the card to admire (or screenshot) the still
      (mode === 'paused' ? el.pause : el.over).classList.toggle('minimal');
      return;
    }
    if (mode !== 'play' || ctl.stick) return;
    ctl.stick = { id: e.pointerId, ox: e.clientX, oy: e.clientY, x: e.clientX, y: e.clientY };
    try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ok */ }
    el.stick.style.left = e.clientX + 'px';
    el.stick.style.top = e.clientY + 'px';
    el.knob.style.transform = 'translate(0px, 0px)';
    show(el.stick, true);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'mouse') { ctl.mouse = { x: e.clientX, y: e.clientY }; ctl.mouseMoved = true; }
    const s = ctl.stick;
    if (s && s.id === e.pointerId) { s.x = e.clientX; s.y = e.clientY; }
  });
  const endStick = (e) => {
    if (ctl.stick && ctl.stick.id === e.pointerId) { ctl.stick = null; show(el.stick, false); }
  };
  canvas.addEventListener('pointerup', endStick);
  canvas.addEventListener('pointercancel', endStick);
  canvas.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') ctl.mouse = null; });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  addEventListener('keydown', (e) => {
    Sfx.unlock();
    const k = e.key.toLowerCase();
    if (k === 'escape' && !$('photo').classList.contains('hidden')) { closePhoto(); return; }
    if (k === 'p' || k === 'escape') {
      if (mode === 'play') pause(); else if (mode === 'paused') resume();
      return;
    }
    // (a focused button handles its own Enter/Space — don't act twice)
    const onButton = e.target && e.target.closest && e.target.closest('button, a');
    if ((k === 'enter' || k === ' ') && !e.repeat && !onButton) {
      if (mode === 'title') { startRun(LINK_SEED !== null ? 'link' : 'random'); e.preventDefault(); return; }
      if (mode === 'over' && fx.overT > 0.8) { again(); e.preventDefault(); return; }
      if (mode === 'paused') { resume(); e.preventDefault(); return; }
    }
    if (k === 'm') { settings.mute = !settings.mute; Sfx.setMuted(settings.mute); store.set('mote.settings', settings); toast(settings.mute ? 'sound off' : 'sound on'); refreshTitle(); }
    ctl.keys.add(k);
    if (k.startsWith('arrow') || k === ' ') e.preventDefault();
  });
  addEventListener('keyup', (e) => ctl.keys.delete(e.key.toLowerCase()));
  addEventListener('blur', () => { ctl.keys.clear(); if (mode === 'play') pause(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden && mode === 'play') pause(); });

  function readInput(dt) {
    let sx = 0, sy = 0, mag = 0;
    const s = ctl.stick;
    if (s) {
      const R = stickR();
      let dx = (s.x - s.ox) / R, dy = -(s.y - s.oy) / R;
      const l = Math.hypot(dx, dy);
      if (l > 1) { dx /= l; dy /= l; }
      sx = dx; sy = dy;
      el.knob.style.transform = `translate(${dx * R * 0.75}px, ${-dy * R * 0.75}px)`;
    } else if (ctl.mouse && ctl.mouseMoved) {
      const m = Math.min(innerWidth, innerHeight) * 0.4;
      sx = (ctl.mouse.x - innerWidth / 2) / m;
      sy = -(ctl.mouse.y - innerHeight / 2) / m;
      const l = Math.hypot(sx, sy);
      if (l > 1) { sx /= l; sy /= l; }
    }
    const has = (a, b) => ctl.keys.has(a) || ctl.keys.has(b);
    const kx = (has('d', 'arrowright') ? 1 : 0) - (has('a', 'arrowleft') ? 1 : 0);
    const ky = (has('w', 'arrowup') ? 1 : 0) - (has('s', 'arrowdown') ? 1 : 0);
    const kr = 1 - Math.exp(-dt * 9);
    ctl.kx += (kx - ctl.kx) * kr;
    ctl.ky += (ky - ctl.ky) * kr;
    sx = Math.max(-1, Math.min(1, sx + ctl.kx));
    sy = Math.max(-1, Math.min(1, sy + ctl.ky));
    mag = Math.min(1, Math.hypot(sx, sy));
    // dead zone + progressive curve: fine aim near the center, full rate at the rim
    const shape = (v) => {
      const a = Math.abs(v);
      if (a < 0.06) return 0;
      const u = (a - 0.06) / 0.94;
      return Math.sign(v) * u * (0.42 + 0.58 * u);
    };
    const RATE = 2.5;
    let yaw = shape(sx) * RATE, pitch = shape(sy) * RATE;
    if (settings.invert) pitch = -pitch;
    if (BOT) return { assist: 1 };
    // assist = the ring magnet (dive.js): a local pull near the target ring
    return { yaw, pitch, magnet: [0, 0.5, 1][settings.assist] || 0, mag };
  }

  /* ---------------- runs ---------------- */
  function newSim(seed, zen) {
    const s = new D.DiveSim(seed, { zen });
    s.invuln = 1.2; // a moment to get your bearings
    return s;
  }

  function startRun(kind, seed) {
    Sfx.unlock();
    Sfx.start();
    if (seed === undefined) {
      seed = kind === 'daily' ? DAILY_SEED : kind === 'link' ? LINK_SEED
        : SEEDS[Math.floor(Math.random() * SEEDS.length)];
    }
    run = { seed, kind, zen: !!settings.zen };
    sim = newSim(seed, run.zen);
    mode = 'play';
    fx.kick = 0; fx.shake = 0; fx.bank = 0; fx.deadT = 0; fx.pulse = 0;
    ctl.stick = null; show(el.stick, false);
    ctl.mouseMoved = false; // the pointer rests on the button you clicked: steer once it moves
    show(el.title, false); show(el.pause, false); show(el.over, false);
    show(el.hud, true);
    el.over.classList.remove('minimal'); el.pause.classList.remove('minimal');
    resetLook();
    el.hint.textContent = touchDevice ? 'drag anywhere to steer' : 'point with the mouse — or WASD / arrows — to steer';
    el.hint.style.opacity = '1';
    const P = sim.world.params(sim.world.K);
    banner(run.kind === 'daily' ? 'daily dive #' + DAILY_NO : run.zen ? 'zen dive' : 'dive',
      P.biome.moodName, window.LevelGen.terrainName(P));
    hudText(true);
  }
  function again() { startRun(run.kind, run.kind === 'random' ? undefined : run.seed); }

  function pause() {
    if (mode !== 'play') return;
    mode = 'paused';
    ctl.stick = null; show(el.stick, false);
    $('bQuit').textContent = run.zen ? 'End dive' : 'Menu'; // zen never ends on its own
    el.pause.classList.remove('minimal');
    show(el.pause, true);
  }
  function resume() {
    if (mode !== 'paused') return;
    mode = 'play';
    show(el.pause, false);
    ctl.mouseMoved = false;
    last = performance.now();
  }
  function toTitle() {
    mode = 'title';
    show(el.hud, false); show(el.pause, false); show(el.over, false);
    show(el.title, true);
    sim = newSim(LINK_SEED !== null ? LINK_SEED : DAILY_SEED, true);
    resetLook();
    refreshTitle();
  }

  function die() {
    mode = 'dying';
    fx.deadT = 0;
    Sfx.dead();
    haptic([60, 50, 140]);
    show(el.stick, false);
    ctl.stick = null;
  }
  function showOver() {
    mode = 'over';
    fx.overT = run.zen ? 0.7 : 0; // a zen dive ends in full light: no fade-in
    const st = sim.stats;
    const d = Math.max(0, st.maxDepth);
    let isBest = false;
    if (!run.zen) {
      if (d > bests.best + 1e-9) { isBest = bests.best > 0; bests.best = d; }
      if (run.kind === 'daily') bests.daily[DAY] = Math.max(bests.daily[DAY] || 0, d);
      // keep the daily table small
      const keys = Object.keys(bests.daily).map(Number).sort((a, b) => b - a);
      for (const k of keys.slice(30)) delete bests.daily[k];
      store.set('mote.bests', bests);
    }
    $('oHead').textContent = run.zen ? 'Zen dive' : 'Your light went out';
    $('oDepth').innerHTML = fmtDepth(d);
    show($('oNew'), isBest);
    const mm = Math.floor(st.time / 60), ss = Math.floor(st.time % 60);
    const perfPct = st.rings ? Math.round(100 * st.perfect / st.rings) : 0;
    $('oStats').innerHTML =
      `<div><b>${st.rings}</b><span>rings</span></div>` +
      `<div><b>${perfPct}%</b><span>perfect</span></div>` +
      `<div><b>${st.bestCombo}</b><span>best chain</span></div>` +
      `<div><b>${mm}:${String(ss).padStart(2, '0')}</b><span>time</span></div>`;
    $('oSeed').textContent = (run.kind === 'daily' ? 'daily #' + DAILY_NO + ' · ' : '') + 'world ' + run.seed +
      ' · tap the view to hide this card';
    el.over.classList.remove('minimal');
    show(el.over, true);
    show(el.hud, false);
  }

  /* ---------------- events from the sim ---------------- */
  function handle(e) {
    if (mode !== 'play') return;
    switch (e.type) {
      case 'pass':
        Sfx.pass(e.combo, e.perfect);
        fx.kick = Math.min(0.25, fx.kick + (e.perfect ? 0.12 : 0.07));
        if (e.grow) popup('the void — pulling back', 'good');
        else if (e.perfect) popup(e.combo > 1 ? 'perfect ×' + e.combo : 'perfect', 'perfect');
        haptic(e.perfect ? 14 : 8);
        if (sim.stats.rings === 1) el.hint.style.opacity = '0';
        break;
      case 'miss':
        Sfx.miss();
        popup(e.skipped ? 'skipped' : 'missed', 'bad');
        haptic(35);
        break;
      case 'crash':
        Sfx.crash();
        fx.shake = 1;
        flash('#ff6a4a', 0.45);
        haptic([45, 30, 45]);
        break;
      case 'bump':
        Sfx.bump();
        fx.shake = 0.45;
        break;
      case 'zone': {
        Sfx.zone();
        banner('depth ×10<sup>' + Math.max(0, sim.depth()).toFixed(0) + '</sup>', e.mood, e.terrain, true);
        break;
      }
      case 'lost':
        popup('rerouting', 'bad');
        break;
      case 'dead':
        die();
        break;
    }
  }

  /* ---------------- look: your light is the light ----------------
     Exposure, headlight and vignette follow your remaining light, so the
     world itself dims as you fade (uniforms only — no recompiles). */
  function resetLook() {
    if (!renderer) return;
    renderer.look = Object.assign({}, LOOK0);
    renderer.lookVersion++;
  }
  function applyLook(k) {
    const L = renderer.look;
    L.exposure = LOOK0.exposure * (0.42 + 0.58 * Math.pow(Math.max(0, k), 0.55));
    L.head = LOOK0.head * (0.3 + 0.7 * k);
    L.vignette = Math.min(0.9, LOOK0.vignette + 0.4 * (1 - k));
  }

  /* ---------------- rendering ---------------- */
  const COL = {
    target: [2.3, 1.6, 0.72],     // gold: the ring you are flying at
    next: [0.85, 1.35, 1.75],     // pale cyan: the line beyond
    approach: [0.9, 1.9, 1.6],    // teal: non-shrinking ring (reaching structure)
    grow: [1.7, 0.9, 2.3],        // violet: pulls you back out of a void
    passed: [2.6, 2.4, 2.0],      // white burst as you shrink through
    missed: [2.2, 0.45, 0.35],
  };
  function gpuGates() {
    const list = sim.course.renderList(sim.world.camPos);
    const tgtScale = mode === 'title' ? 0.6 : 1;
    return list.map((g) => {
      let col = COL[g.kind] || COL.next;
      if (g.kind === 'target' || g.kind === 'next') {
        if (g.grow) col = COL.grow;
        else if (!g.shrink) col = COL.approach;
        else if (g.kind === 'next') col = COL.next;
      }
      return { rel: g.rel, n: g.n, R: g.R, alpha: g.alpha * tgtScale, col, target: g.kind === 'target' };
    });
  }

  const camR = { right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, 1] };
  function draw(nowMs, still, dtMs) {
    const c = sim.cam;
    // visual-only bank into turns + crash shake (the sim's basis is untouched)
    let roll = fx.bank;
    let jx = 0, jy = 0;
    if (fx.shake > 0.01 && !still) {
      roll += (Math.random() - 0.5) * 0.06 * fx.shake;
      jx = (Math.random() - 0.5) * 0.02 * fx.shake;
      jy = (Math.random() - 0.5) * 0.02 * fx.shake;
    }
    const cr = Math.cos(roll), sr = Math.sin(roll);
    const right = V.add(V.scale(c.right, cr), V.scale(c.up, sr));
    const up = V.sub(V.scale(c.up, cr), V.scale(c.right, sr));
    camR.forward = V.norm(V.add(c.forward, V.add(V.scale(right, jx), V.scale(up, jy))));
    camR.right = right;
    camR.up = up;
    // FOV: wider in portrait (compromise between horizontal and vertical),
    // a kick on every ring, a touch wider as the dive speeds up
    const aspect = Math.max(0.2, canvas.clientWidth / Math.max(1, canvas.clientHeight));
    const lvl = sim.course.level;
    let t = Math.tan(0.56) * (1 + 0.07 * (1 - Math.exp(-lvl / 45)) + fx.kick * 0.8);
    if (aspect < 1) t /= Math.pow(aspect, 0.6);
    tanV = t;
    renderer.render(sim.world, camR, {
      time: nowMs / 1000, fov: 2 * Math.atan(t), quality, glow: 1,
      deCam: sim.deEquiv(), still, gates: gpuGates(),
    });
    if (!still) renderer.adaptResolution(dtMs);
    if (renderer.overloadSec > 1.5 && quality > 0) { quality--; renderer.overloadSec = 0; }
  }

  /* ---------------- HUD ---------------- */
  let hudT = 0;
  function hudText(force) {
    hudT = 0;
    el.depthVal.innerHTML = fmtDepth(sim.depth());
    const st = sim.stats;
    el.rings.textContent = st.rings + (st.rings === 1 ? ' ring' : ' rings') +
      (sim.combo > 1 ? ' · chain ×' + sim.combo : '') + (run && run.zen ? ' · zen' : '');
  }
  function hudFrame(dt) {
    hudT += dt;
    if (hudT > 0.1) hudText();
    const lt = Math.max(0, Math.min(1, sim.light));
    el.lightfill.style.transform = `scaleX(${lt.toFixed(3)})`;
    el.lightbar.classList.toggle('low', lt < 0.3 && !run.zen);
    // off-screen pointer to the target ring
    const g = sim.course.target();
    let on = true, ang = 0;
    if (g) {
      const rel = V.sub(g.c, sim.world.camPos);
      const x = V.dot(rel, camR.right), y = V.dot(rel, camR.up), z = V.dot(rel, camR.forward);
      const tanH = tanV * (innerWidth / innerHeight);
      if (z > 0) {
        const sx = x / (z * tanH), sy = y / (z * tanV);
        on = Math.abs(sx) < 0.9 && Math.abs(sy) < 0.86;
        ang = Math.atan2(sy * innerHeight, sx * innerWidth);
      } else {
        on = false;
        ang = Math.atan2(y, x);
        if (Math.abs(x) + Math.abs(y) < 1e-12) ang = -Math.PI / 2;
      }
    }
    show(el.arrow, !on);
    if (!on) {
      const ex = innerWidth / 2 - 36, ey = innerHeight / 2 - 48;
      const px = innerWidth / 2 + Math.cos(ang) * ex, py = innerHeight / 2 - Math.sin(ang) * ey;
      el.arrow.style.transform = `translate(${(px - 12).toFixed(1)}px, ${(py - 11).toFixed(1)}px) rotate(${(90 - ang * 180 / Math.PI).toFixed(1)}deg)`;
    }
    // screen effects: crash flash, low-light heartbeat, graze glow
    fx.flash *= Math.exp(-dt * 5);
    el.flash.style.opacity = fx.flash.toFixed(3);
    if (!run.zen && lt < 0.25 && mode === 'play') {
      fx.beatT -= dt;
      if (fx.beatT <= 0) { fx.beatT = 0.6 + 2.2 * lt; fx.pulse = 1; Sfx.lowLight(); }
    }
    fx.pulse *= Math.exp(-dt * 4);
    const gz = sim.graze || 0;
    grazeHint += (gz - grazeHint) * Math.min(1, dt * 10);
    el.fx.style.backgroundColor = `rgba(120,10,0,${(0.22 * fx.pulse).toFixed(3)})`;
    el.fx.style.boxShadow = grazeHint > 0.02
      ? `inset 0 0 ${(30 + 90 * grazeHint).toFixed(0)}px rgba(255,190,120,${(0.45 * grazeHint).toFixed(3)})` : 'none';
  }

  /* ---------------- photos ---------------- */
  function showPhoto(blob) {
    const r = new FileReader();
    r.onload = () => {
      $('photoImg').src = r.result;
      $('photoHint').textContent = touchDevice ? 'Press and hold the photo to save it.'
        : 'Right-click the photo and choose \u201cSave image as\u2026\u201d.';
      show($('photo'), true);
    };
    r.onerror = () => toast('could not show the photo');
    r.readAsDataURL(blob);
  }
  const closePhoto = () => { show($('photo'), false); $('photoImg').removeAttribute('src'); };

  function savePhoto() {
    Sfx.click();
    const name = 'mote_' + (run ? run.seed : 'title') + '_depth' + Math.max(0, sim.depth()).toFixed(1) + '.png';
    renderer.captureNext((blob) => {
      if (!blob) { toast('could not capture the frame'); return; }
      if (downloadsP) {
        // framed by the claude.ai viewer: plain downloads and Web Share are
        // blocked there, so ask the viewer's save prompt — or, where that
        // isn't offered, show the photo to press-and-hold
        const waitDl = Promise.race([downloadsP, new Promise((r) => setTimeout(() => r(null), 1500))]);
        waitDl.then((dl) => {
          if (!dl) { showPhoto(blob); return; }
          dl.save({ filename: name, data: blob }).then(() => toast('photo saved'), (err) => {
            const code = err && err.code;
            if (code === 'declined') return;
            if (code === 'rate_limited') { toast('a save is already waiting for you'); return; }
            showPhoto(blob);
          });
        });
        return;
      }
      const download = () => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 8000);
        toast('photo saved');
      };
      try {
        const file = new File([blob], name, { type: 'image/png' });
        if (touchDevice && navigator.canShare && navigator.canShare({ files: [file] })) {
          navigator.share({ files: [file], title: 'MOTE' }).catch((err) => {
            if (!err || err.name !== 'AbortError') download();
          });
          return;
        }
      } catch (e) { /* fall through */ }
      download();
    });
  }

  /* ---------------- title ---------------- */
  function refreshTitle() {
    $('oAssist').innerHTML = 'assist <b>' + ['off', 'gentle', 'strong'][settings.assist] + '</b>';
    $('oZen').innerHTML = 'zen <b>' + (settings.zen ? 'on' : 'off') + '</b>';
    $('oSound').innerHTML = 'sound <b>' + (settings.mute ? 'off' : 'on') + '</b>';
    $('oInvert').innerHTML = 'invert y <b>' + (settings.invert ? 'on' : 'off') + '</b>';
    $('dailyNo').textContent = '#' + DAILY_NO;
    const today = bests.daily[DAY];
    const parts = [];
    if (bests.best > 0) parts.push('best ' + fmtDepth(bests.best));
    if (today) parts.push('today ' + fmtDepth(today));
    if (LINK_SEED !== null) parts.push('world ' + LINK_SEED);
    $('bestLine').innerHTML = parts.join(' &nbsp;·&nbsp; '); // numbers only
    $('foot').innerHTML = (touchDevice ? 'drag anywhere to steer · ' : 'mouse, WASD or arrows to steer · P pause · M mute · ') +
      '<a href="' + EXPLORE + '"' + (/^https:/.test(EXPLORE) ? ' target="_blank" rel="noopener"' : '') + '>free explore →</a>';
  }
  const tap = (id, fn) => $(id).addEventListener('click', (e) => { Sfx.unlock(); fn(e); });
  tap('bDive', () => startRun(LINK_SEED !== null ? 'link' : 'random'));
  tap('bDaily', () => startRun('daily'));
  tap('oAssist', () => { settings.assist = (settings.assist + 1) % 3; store.set('mote.settings', settings); Sfx.click(); refreshTitle(); });
  tap('oZen', () => { settings.zen = !settings.zen; store.set('mote.settings', settings); Sfx.click(); refreshTitle(); });
  tap('oSound', () => { settings.mute = !settings.mute; Sfx.setMuted(settings.mute); store.set('mote.settings', settings); Sfx.click(); refreshTitle(); });
  tap('oInvert', () => { settings.invert = !settings.invert; store.set('mote.settings', settings); Sfx.click(); refreshTitle(); });
  tap('pauseBtn', () => pause());
  tap('bResume', () => resume());
  tap('bQuit', () => {
    if (run && run.zen && mode === 'paused') { show(el.pause, false); showOver(); } else toTitle();
  });
  tap('bPhoto2', () => savePhoto());
  tap('bAgain', () => again());
  tap('bMenu', () => toTitle());
  tap('bPhoto', () => savePhoto());
  tap('bPhotoClose', () => closePhoto());

  /* ---------------- main loop ---------------- */
  let last = performance.now();
  function step(dt, inp) {
    const ev = sim.step(dt, inp);
    for (const e of ev) handle(e);
    // feel: bank into the turn, decay kicks
    const yawRate = inp && inp.yaw ? inp.yaw : 0;
    fx.bank += (-yawRate * 0.1 - fx.bank) * (1 - Math.exp(-dt * 5));
    fx.kick *= Math.exp(-dt * 3.2);
    fx.shake *= Math.exp(-dt * 6);
  }

  function frame(now) {
    requestAnimationFrame(frame);
    tick(now);
  }
  function tick(now) {
    const dtMs = Math.min(now - last, 250);
    last = now;
    let dt = Math.min(dtMs / 1000, 1 / 20);
    if (DET) dt = 1 / 60;
    let still = false;
    if (mode === 'title') {
      step(dt, { assist: 1 });
      applyLook(1);
    } else if (mode === 'play') {
      const inp = readInput(dt);
      step(dt, inp);
      applyLook(run.zen ? 1 : Math.min(1, sim.light * 1.6));
      Sfx.update(Math.min(1, sim.course.level / 80), sim.graze || 0, true);
    } else if (mode === 'dying') {
      fx.deadT += dt;
      applyLook(Math.max(0, 0.35 * (1 - fx.deadT / 1.1)));
      Sfx.update(0, 0, false);
      if (fx.deadT > 1.3) showOver();
    } else if (mode === 'over') {
      // the light returns for a last look at where you fell (live fade-in,
      // then the still accumulates into a clean photo)
      fx.overT += dt;
      const k = Math.min(1, fx.overT / 0.7);
      if (k < 1) applyLook(k);
      else if (fx.lastLook !== 'over') { resetLook(); fx.lastLook = 'over'; }
      still = k >= 1;
    } else if (mode === 'paused') {
      still = true;
      Sfx.update(0, 0, false);
    }
    if (mode !== 'over') fx.lastLook = null;
    if (mode !== 'boot') draw(now, still, dtMs);
    if (mode === 'play' || mode === 'dying') hudFrame(dt);
  }

  /* ---------------- boot ---------------- */
  function boot() {
    try {
      renderer = new window.Renderer(canvas);
    } catch (err) {
      el.boot.textContent = 'This device cannot run MOTE: ' + err.message;
      el.boot.style.textTransform = 'none';
      el.boot.style.letterSpacing = '0';
      el.boot.style.padding = '24px';
      return;
    }
    let gpu = '';
    try {
      const gl = renderer.gl;
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      gpu = String(gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
    } catch (e) { /* unknown */ }
    const weak = mobile || /Intel|UHD|Iris|Mali|Adreno|PowerVR|SwiftShader|llvmpipe|Microsoft Basic/i.test(gpu);
    quality = weak ? 0 : 1;
    renderer.resScale = mobile ? 0.42 : weak ? 0.34 : 0.6;
    if (mobile) renderer.maxScale = 0.8; // leave thermal headroom on phones
    if (DET) { renderer.fixedScale = parseFloat(params.get('scale') || '0.5'); renderer.resScale = renderer.fixedScale; }
    LOOK0 = Object.assign({}, renderer.look);
    Sfx.muted = !!settings.mute;
    toTitle();
    show(el.boot, false);
    if (!DET || params.get('raf') === '1') requestAnimationFrame(frame);
    // devices without parallel shader compile would stall mid-dive the first
    // time the precise variant is needed: compile it now, on the title
    if (!renderer._parallel) setTimeout(() => { try { renderer._precise(true); } catch (e) { /* stays on fast */ } }, 400);
    if (params.get('autostart')) startRun(params.get('autostart') === 'daily' ? 'daily' : LINK_SEED !== null ? 'link' : 'random');
  }

  // test / automation handle
  window.__mote = {
    get sim() { return sim; },
    get mode() { return mode; },
    get renderer() { return renderer; },
    start: (kind, seed) => startRun(kind || 'random', seed),
    pause, resume, toTitle, savePhoto,
    advance(sec, bot) { // fixed-step the current run without rendering
      const n = Math.round(sec * 60);
      for (let i = 0; i < n && (mode === 'play' || mode === 'title'); i++) step(1 / 60, bot || mode === 'title' ? { assist: 1 } : readInput(1 / 60));
      if (sim) hudText();
    },
    tick(n) { // run n iterations of the real main loop (DET tests: dt = 1/60)
      for (let i = 0; i < (n || 1); i++) tick(performance.now());
      renderer.gl.finish();
    },
    frame(n, still) { // render n frames synchronously (DET tests)
      for (let i = 0; i < (n || 1); i++) {
        if (mode === 'play') { step(1 / 60, BOT ? { assist: 1 } : readInput(1 / 60)); hudFrame(1 / 60); }
        draw(performance.now(), !!still, 16);
      }
      renderer.gl.finish();
    },
  };

  // claude.ai viewer: keep settings and bests across a live republish of the
  // page (localStorage usually has them too; this covers when it can't)
  try { if (hot && typeof hot.snapshot === 'function') hot.snapshot(() => ({ settings, bests })); } catch (e) { /* optional */ }
  function adopt(data) {
    if (!data || typeof data !== 'object') return;
    if (data.settings && typeof data.settings === 'object') Object.assign(settings, data.settings);
    const b = data.bests;
    if (b && typeof b === 'object') {
      if (typeof b.best === 'number') bests.best = Math.max(bests.best, b.best);
      if (b.daily && typeof b.daily === 'object') {
        for (const k of Object.keys(b.daily)) {
          if (typeof b.daily[k] === 'number') bests.daily[k] = Math.max(bests.daily[k] || 0, b.daily[k]);
        }
      }
    }
    sanitize();
  }
  let started = false;
  const start = (data) => {
    if (started) return;
    started = true;
    try { adopt(data); } catch (e) { /* ignore a bad snapshot */ }
    setTimeout(boot, 30); // let the boot screen paint first
  };
  if (hot && typeof hot.ready === 'function') {
    try { hot.ready(start); } catch (e) { start(null); }
    setTimeout(() => start(null), 3000); // never hang on the host
  } else {
    start(hot && hot.data);
  }
})();
