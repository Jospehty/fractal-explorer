/* dive.js — the game core of MOTE (DOM-free, shared by play.html and the
   node simulations in test/dive.test.js).

   You are a mote of light the size of SHIP r (frame-K units). Gates (glowing
   rings) are threaded through the fractal by a path generator that sphere-
   traces the world's float64 distance field: every segment between gates is
   a capsule guaranteed clear of geometry, and every ring sits in open space
   close to a wall. Passing a ring SHRINKS the ship by SHRINK, so the next
   rings are smaller and lead deeper into finer structure — the infinite
   zoom is the game. The world rebases to keep the ship's size O(1) in frame
   units (descend/ascend), and the course and ship ride those chart changes
   as world anchors (world.js), so nothing ever jumps.

   Coordinates: everything here is frame K, like world.camPos. Lengths that
   matter for gameplay are expressed in ship radii, so all tuning constants
   are scale-free. */
(function (global) {
  'use strict';
  const V = global.V || require('./vec.js');
  const WM = global.WorldMod || require('./world.js');
  const LG = global.LevelGen || require('./levelgen.js');

  const GOLDEN = Math.PI * (3 - Math.sqrt(5));
  const R_HI = WM.DESCEND_DE;   // ship radius band: descend once r*s_K < R_HI
  const START_R = 0.045;        // ship radius at the start (frame 0)
  const SHRINK = 0.7;           // ship size factor per ring
  const AHEAD = 4;              // gates generated ahead (the last one hidden:
                                // its successor bends its ring into the racing line)
  const SHOWN = 3;
  /* Weight of enclosure (probe coverage) in ring placement. Measured: any
     positive weight pulled the course into tight organic pockets (crashes,
     then a stall in BRANCH worlds); proximity verification alone keeps every
     dense world flowing. Kept as a knob for tuning. */
  const W_COV = 0;
  /* Weight of the VIEW: how much real structure the player sees ahead while
     flying a segment. Proximity alone let the course skim the outside of
     structures facing the void (walls behind you, nothing on screen). */
  const W_VIEW = 1.2; // measured: on-screen structure 38% -> 55%, empty views 12% -> 6%
  // icosahedron vertices (unit), a well-spread fixed probe pattern
  const ICO = (() => {
    const t = (1 + Math.sqrt(5)) / 2, out = [];
    for (const a of [-1, 1]) for (const b of [-t, t]) {
      out.push([0, a, b], [a, b, 0], [b, 0, a]);
    }
    return out.map((v) => { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; });
  })();              // upcoming rings drawn

  function mulberry(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // orthonormal (u, v) around unit n, continuous with a previous u if given
  function basisAround(n, uHint) {
    let u = uHint ? V.sub(uHint, V.scale(n, V.dot(uHint, n))) : null;
    if (!u || V.len(u) < 1e-6) {
      const h = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
      u = V.cross(n, h);
    }
    u = V.norm(u);
    return { u, v: V.norm(V.cross(n, u)) };
  }

  /* ---- difficulty curve (level = rings passed this run) ---------------- */
  const Tuning = {
    ringRatio: (L) => 2.05 + 1.0 * Math.exp(-L / 40),      // ring radius / ship radius
    clearMul: (L) => 1.3 + 0.25 * Math.exp(-L / 50),       // path capsule / ship radius
    thetaMax: (L) => 0.8 + 0.3 * (1 - Math.exp(-L / 60)),  // max turn per segment (rad)
    segPref: (L) => 11 + 4 * Math.exp(-L / 50),            // preferred segment length (ship radii)
    speed: (L) => 6.5 + 6.0 * (1 - Math.exp(-L / 45)),     // ship radii per second
    drain: (L) => 0.055 + 0.035 * (1 - Math.exp(-L / 60)), // light per second
  };

  /* ======================================================================
     Course: the ring path. Gates are world anchors (carried by every chart
     change). A gate: c (center), n (ring normal = flight direction through
     it), u/v (ring basis), dIn (arrival direction), R (ring radius), rs
     (ship radius while approaching), rsNext (after passing).
     ====================================================================== */
  class Course {
    constructor(world, seed) {
      this.world = world;
      this.rng = mulberry(seed ^ 0x9e3779b9);
      this.gates = [];        // upcoming (state 'ahead'), oldest first
      this.fading = [];       // passed / missed, for the fade-out animation
      this.origin = null;     // pseudo-gate the next generation starts from
      this.level = 0;         // rings passed (difficulty)
      this.nextId = 1;
      this.evals = 0;         // DE evaluations spent generating (diagnostic)
      this.fallbacks = 0;     // generations that needed the relaxed search
      this.approaches = 0;    // ... that found nothing near (approach rings)
      this.grows = 0;         // ... adrift in a void (growth rings)
      world.anchors.push(this);
    }

    detach() {
      const i = this.world.anchors.indexOf(this);
      if (i >= 0) this.world.anchors.splice(i, 1);
    }

    carry(M, b, k) {
      const tp = (p) => V.add(V.mMulV(M, p), b);
      const td = (d) => V.norm(V.mMulV(M, d));
      const all = this.gates.concat(this.fading);
      if (this.origin) all.push(this.origin);
      for (const g of all) {
        g.c = tp(g.c);
        g.n = td(g.n); g.u = td(g.u); g.v = td(g.v);
        if (g.dIn) g.dIn = td(g.dIn);
        g.R *= k; g.rs *= k; g.rsNext *= k;
        // (sPrev is stored in ring radii: invariant under similarities)
      }
    }

    target() { return this.gates[0] || null; }

    /* Restart the course from the ship (start of a run, or after a miss). */
    seedFrom(pos, dir, r) {
      for (const g of this.gates) { g.state = 'gone'; g.age = 0; this.fading.push(g); }
      this.gates = [];
      const b = basisAround(dir);
      this.origin = { c: pos.slice(), n: dir.slice(), u: b.u, v: b.v, dIn: null,
        R: r * 2, rs: r, rsNext: r, isOrigin: true };
      this.fill(1);
    }

    /* Generate until `count` gates are ahead (at most `budget` per call). */
    fill(budget) {
      let made = 0;
      while (this.gates.length < AHEAD && made < (budget || AHEAD)) {
        const prev = this.gates.length ? this.gates[this.gates.length - 1] : this.origin;
        const g = this._generate(prev);
        if (!g) break;
        this.gates.push(g);
        made++;
      }
      return made;
    }

    _generate(prev) {
      const w = this.world;
      const L = this.level + this.gates.length; // difficulty of the ring being made
      const rs = prev.rsNext;                  // ship radius along this segment
      const ringR = Tuning.ringRatio(L) * rs;
      let rc = Tuning.clearMul(L) * rs;        // required clearance along the segment
      const o = prev.c;
      if (prev.isOrigin) {
        // starting from the ship, which may be close to a wall
        const d0 = w.de(o); this.evals++;
        rc = Math.min(rc, Math.max(d0 * 0.9, rs * 1.02));
      }
      const pref = Tuning.segPref(L) * rs * (0.8 + 0.5 * this.rng());
      const thPref = 0.15 + 0.35 * this.rng();
      /* Rings must sit NEAR structure (ring-center distance <= nearMax ring
         radii). Unconstrained, the course drifted into open space, and far
         from walls (> ~40 ship radii) every shrink makes the walls recede
         faster than you fly toward them: a runaway into the void. */
      let g = this._search(prev, o, rs, ringR, rc, {
        thetaMax: Tuning.thetaMax(L), Lmin: 6 * rs, Lmax: 26 * rs, pref, thPref, ndir: 22, nearMax: 4.5, minHits: 0,
      });
      if (!g) {
        // relaxed: wide fan, short hops (tight pockets, odd sparse regions)
        this.fallbacks++;
        g = this._search(prev, o, rs, Math.max(ringR * 0.8, rs * 1.6), Math.min(rc, rs * 1.15), {
          thetaMax: 2.6, Lmin: 2.5 * rs, Lmax: 30 * rs, pref, thPref: 0.6, ndir: 40, nearMax: 6, minHits: 0,
        });
      }
      // nothing near: an APPROACH ring (no shrink) toward the nearest real surface
      if (!g) { this.approaches++; g = this._approach(prev, o, rs, ringR, rc); }
      if (!g) return null;
      // bend the previous ring into the racing line (only while it is still
      // hidden — the newest visible ring never rotates in front of you)
      if (!prev.isOrigin && prev.dIn && this.gates.indexOf(prev) >= SHOWN - 1) {
        prev.n = V.norm(V.add(prev.dIn, g.dIn));
        const b = basisAround(prev.n, prev.u);
        prev.u = b.u; prev.v = b.v;
      }
      return g;
    }

    /* Fan of directions around prev.n; capsule sphere trace along each;
       candidate ring centers scored on segment length, turn, free space
       beyond and wall proximity. Proximity is VERIFIED with real ray hits
       for the best few: the distance bound alone can be ~30x too loose
       around pruned regions (zone transitions), and rings that trusted it
       led the course into phantom "walls" with nothing there. */
    _search(prev, o, rs, ringR, rc, P) {
      const w = this.world;
      const rot0 = this.rng() * Math.PI * 2;
      const cands = [];
      for (let i = 0; i < P.ndir; i++) {
        const th = P.thetaMax * Math.sqrt((i + 0.5) / P.ndir);
        const ph = rot0 + i * GOLDEN;
        const dir = V.norm(V.add(V.scale(prev.n, Math.cos(th)),
          V.scale(V.add(V.scale(prev.u, Math.cos(ph)), V.scale(prev.v, Math.sin(ph))), Math.sin(th))));
        // sphere trace the clearance-inflated surface
        const tEnd = P.Lmax + ringR * 1.5 + 10 * rs;
        let t = 0, free = tEnd, n = 0;
        while (t < tEnd && n < 48) {
          const d = w.de(V.add(o, V.scale(dir, t))); n++;
          const step = d - rc;
          if (step < rs * 0.04) { free = t; break; }
          t += step;
        }
        this.evals += n;
        const reach = Math.min(free - ringR * 0.5, P.Lmax);
        if (reach < P.Lmin) continue;
        // candidate ring centers along the clear segment
        const Ls = [P.Lmin, P.pref, 0.5 * (P.Lmin + reach), reach];
        for (const Lc of Ls) {
          if (Lc < P.Lmin || Lc > reach) continue;
          const c = V.add(o, V.scale(dir, Lc));
          const dc = w.de(c); this.evals++;
          if (dc < ringR * 1.05) continue;           // ring must sit in open space
          if (dc > ringR * P.nearMax) continue;      // the bound says far: really is
          const sLen = -0.6 * Math.abs(Math.log(Lc / P.pref));
          const sTurn = -0.9 * Math.abs(th - P.thPref);
          const ahead = Math.min(free - Lc, 10 * rs) / (10 * rs); // room to continue
          const base = sLen + sTurn + 0.4 * ahead + 0.25 * this.rng();
          cands.push({ c, dir, di: i, base, s0: base - Math.abs(Math.log(dc / (ringR * 1.9))) });
        }
      }
      cands.sort((a, b) => b.s0 - a.s0);
      let best = null, bestScore = -Infinity;
      const views = new Map();
      for (let k = 0; k < Math.min(cands.length, 6); k++) {
        const cd = cands[k];
        if (cd.base + W_COV + W_VIEW <= bestScore) continue; // can't win even at best
        const pr = this._probe(cd.c, ringR, rs);
        if (!(pr.wall <= ringR * P.nearMax) || pr.hits < P.minHits) continue;
        let view = 0;
        if (W_VIEW) {
          if (!views.has(cd.di)) views.set(cd.di, this._view(o, cd.dir, rs));
          view = views.get(cd.di);
        }
        const score = cd.base + W_COV * pr.cov + W_VIEW * view
          - Math.abs(Math.log(Math.max(pr.wall, ringR) / (ringR * 1.9)));
        if (score > bestScore) { bestScore = score; best = cd; }
      }
      if (!best) return null;
      return this._make(best.c, best.dir, prev, ringR, rs, true);
    }

    /* How much structure the player SEES flying from o along dir: the
       fraction of a 9-ray cone (to ~29 degrees) that meets a real surface
       within 60 ship radii. */
    _view(o, dir, rs) {
      const w = this.world;
      const b = basisAround(dir);
      const maxT = 60 * rs, eps = rs * 0.15;
      let hits = 0, n = 0;
      for (let k = 0; k < 9; k++) {
        let d = dir;
        if (k > 0) {
          const ph = k * Math.PI / 4, a = k % 2 ? 0.5 : 0.28;
          d = V.norm(V.add(V.scale(dir, Math.cos(a)),
            V.scale(V.add(V.scale(b.u, Math.cos(ph)), V.scale(b.v, Math.sin(ph))), Math.sin(a))));
        }
        let t = 0;
        for (let i = 0; i < 40; i++) {
          const dd = w.de(V.add(o, V.scale(d, t))); n++;
          if (dd < eps) { hits++; break; }
          t += dd * 0.9;
          if (t > maxT) break;
        }
      }
      this.evals += n;
      return hits / 9;
    }

    /* What is REALLY around point c (ray hits, not the bound): the nearest
       wall (down the bound's gradient, plus every probe) and COVERAGE — the
       fraction of 12 icosahedral directions that hit something within
       6 ring radii. Coverage is what keeps the course in rich structure:
       with proximity alone it happily followed single filaments and dust
       grains (one wall "near", nothing else for thousands of ship radii),
       which at the next shrink leaves you in a void. Rays are capped at a
       few dozen steps — a bound too loose to reach a wall in that budget
       means sparse space, which is exactly what we are scoring against. */
    _probe(c, R, rs) {
      const w = this.world;
      const maxT = R * 6, eps = rs * 0.15;
      const g = w.grad(c);
      let n = 6;
      const cast = (dir) => {
        let t = 0;
        for (let i = 0; i < 36; i++) {
          const d = w.de(V.add(c, V.scale(dir, t))); n++;
          if (d < eps) return t;
          t += d * 0.9;
          if (t > maxT) break;
        }
        return Infinity;
      };
      const down = V.scale(g, -1);
      let wall = cast(down);
      const b = basisAround(down);
      let hits = 0;
      for (const q of ICO) {
        const dir = V.add(V.add(V.scale(b.u, q[0]), V.scale(b.v, q[1])), V.scale(down, q[2]));
        const t = cast(dir);
        if (t < Infinity) { hits++; if (t < wall) wall = t; }
      }
      this.evals += n;
      return { wall, hits, cov: hits / ICO.length };
    }

    _make(c, dir, prev, R, rs, shrink) {
      const b = basisAround(dir, prev.u);
      return {
        id: this.nextId++, c, n: dir.slice(), u: b.u, v: b.v, dIn: dir.slice(),
        R, rs, rsNext: shrink ? rs * SHRINK : rs, shrink,
        state: 'ahead', age: 0, sPrev: null,
      };
    }

    /* Sparse surroundings. Cast a wide fan of capped rays (<= 80 ship radii);
       probe the ENCLOSURE just short of the best few hits and lead a
       non-shrinking APPROACH ring toward the richest structure in reach.
       With nothing rich in reach, a GROWTH ring zooms you back out (the ship
       grows by 1/SHRINK): shrinking in a void only makes the void bigger. */
    _approach(prev, o, rs, ringR, rc) {
      const w = this.world;
      const rot0 = this.rng() * Math.PI * 2;
      const N = 24, hits = [];
      let n = 0;
      for (let i = 0; i < N; i++) {
        const th = Math.PI * Math.sqrt((i + 0.5) / N);
        const ph = rot0 + i * GOLDEN;
        const dir = V.norm(V.add(V.scale(prev.n, Math.cos(th)),
          V.scale(V.add(V.scale(prev.u, Math.cos(ph)), V.scale(prev.v, Math.sin(ph))), Math.sin(th))));
        let t = 0;
        for (let k = 0; k < 90; k++) {
          const d = w.de(V.add(o, V.scale(dir, t))); n++;
          if (d < rs * 0.2) { hits.push({ dir, t, th }); break; }
          t += d * 0.9;
          if (t > 80 * rs) break;
        }
      }
      this.evals += n;
      hits.sort((a, b) => (a.t / rs + 6 * a.th) - (b.t / rs + 6 * b.th));
      let best = null, bestScore = -Infinity;
      for (let k = 0; k < Math.min(hits.length, 6); k++) {
        const h = hits[k];
        const stand = Math.max(0, h.t - ringR * 1.9);
        const pr = this._probe(V.add(o, V.scale(h.dir, stand)), ringR, rs);
        if (pr.hits < 1) continue;
        const score = W_COV * pr.cov - 0.5 * Math.log(1 + h.t / (10 * rs)) - 0.3 * h.th;
        if (score > bestScore) { bestScore = score; best = h; }
      }
      const grow = !best;
      const dir = best ? best.dir : prev.n;
      // ring partway there, on a clear segment
      let L = grow ? 14 * rs : Math.min(30 * rs, Math.max(4 * rs, best.t - ringR * 2.5));
      let t = 0;
      n = 0;
      while (t < L && n < 64) {
        const d = w.de(V.add(o, V.scale(dir, t))); n++;
        if (d - rc < rs * 0.04) { L = Math.max(rs * 1.5, t - ringR); break; }
        t += d - rc;
      }
      this.evals += n;
      const c = V.add(o, V.scale(dir, L));
      const dc = w.de(c); this.evals++;
      const R = Math.max(rs * 1.4, Math.min(ringR, dc / 1.05));
      const g = this._make(c, dir, prev, R, rs, false);
      if (grow) { g.grow = true; g.rsNext = rs / SHRINK; this.grows++; }
      return g;
    }

    /* Per-frame bookkeeping. Returns events: pass / miss / lost. */
    update(pos, dt) {
      const ev = [];
      for (let i = 0; i < this.gates.length; i++) {
        const g = this.gates[i];
        g.age += dt;
        if (i < SHOWN) g.visAge = (g.visAge || 0) + dt; // fade in once on show
      }
      for (const g of this.fading) g.age += dt;
      this.fading = this.fading.filter((g) => g.age < 1.2);
      // crossing tests (any upcoming ring: flying through a later one skips
      // the earlier ones)
      for (let i = 0; i < this.gates.length; i++) {
        const g = this.gates[i];
        const q = V.sub(pos, g.c);
        const sN = V.dot(q, g.n) / g.R;
        const prevS = g.sPrev;
        g.sPrev = sN;
        if (prevS === null || !(prevS < 0 && sN >= 0)) continue;
        const radial = V.len(V.sub(q, V.scale(g.n, V.dot(q, g.n)))) / g.R;
        if (radial > 1.0) {
          if (i === 0) { // flew past the target's plane outside the ring
            ev.push({ type: 'miss', gate: g });
            this._retire(1, 'missed');
            return ev;
          }
          continue;
        }
        for (let k = 0; k < i; k++) ev.push({ type: 'miss', gate: this.gates[k], skipped: true });
        ev.push({ type: 'pass', gate: g, radial, perfect: radial < 0.38 });
        this._retire(i, 'missed');
        this.gates[0].state = 'passed';
        this._retire(1, 'passed');
        this.level++;
        return ev;
      }
      // lost: wandered far from the target ring
      const tg = this.gates[0];
      if (tg) {
        const dist = V.dist(pos, tg.c);
        const seg = tg.rs * 40;
        if (dist > seg + tg.R * 6) ev.push({ type: 'lost', gate: tg });
      }
      return ev;
    }

    _retire(n, state) {
      const out = this.gates.splice(0, n);
      for (const g of out) { if (g.state === 'ahead') g.state = state; g.age = 0; this.fading.push(g); }
    }

    /* Rings to draw: up to SHOWN upcoming + fading ones, camera-relative. */
    renderList(camPos) {
      const list = [];
      for (let i = 0; i < Math.min(SHOWN, this.gates.length); i++) {
        const g = this.gates[i];
        const fadeIn = Math.min(1, (g.visAge || 0) / 0.45);
        list.push({ g, kind: i === 0 ? 'target' : 'next', rank: i, alpha: fadeIn * (i === 0 ? 1 : i === 1 ? 0.6 : 0.35) });
      }
      for (const g of this.fading) {
        const a = Math.max(0, 1 - g.age / (g.state === 'passed' ? 0.7 : 1.0));
        if (a > 0) list.push({ g, kind: g.state, rank: -1, alpha: a });
      }
      return list.slice(0, 4).map((e) => ({
        rel: V.sub(e.g.c, camPos), n: e.g.n, R: e.g.R * (e.kind === 'passed' ? 1 + 0.8 * (1 - e.alpha) : 1),
        kind: e.kind, alpha: e.alpha, id: e.g.id, shrink: e.g.shrink, grow: !!e.g.grow,
      }));
    }
  }

  /* ======================================================================
     Pilot: steering toward the target ring (bot, attract mode, aim assist).
     Pure pursuit of a point on the ring's axis in front of it, so the ship
     comes in along the ring normal and passes near the center.
     ====================================================================== */
  function pilotDir(course, pos) {
    const g = course.target();
    if (!g) return null;
    const toC = V.sub(g.c, pos);
    const ax = V.dot(toC, g.n);                    // distance before the plane
    const aim = V.sub(g.c, V.scale(g.n, Math.max(0, ax) * 0.45));
    const d = V.sub(aim, pos);
    const L = V.len(d);
    return L > 1e-12 ? V.scale(d, 1 / L) : g.n.slice();
  }

  /* ======================================================================
     DiveSim: one run. step(dt, input) advances physics, rebasing, course,
     light; returns events for the UI / audio.
     ====================================================================== */
  class DiveSim {
    constructor(seed, opts) {
      opts = opts || {};
      this.seed = seed >>> 0;
      this.zen = !!opts.zen;
      const w = this.world = new WM.World(this.seed);
      // start a comfortable distance from the root structure
      for (let i = 0; i < 80; i++) {
        const d = w.de(w.camPos);
        if (d > 0.5 && d < 0.8) break;
        const dir = V.norm(w.camPos);
        w.camPos = V.add(w.camPos, V.scale(dir, d > 0.8 ? -(d - 0.65) * 0.6 : 0.1));
      }
      w.updateChain();
      w.takeFrameRotation();
      const f = V.norm(V.scale(w.camPos, -1));
      const right = V.norm(V.cross(f, [0, 1, 0]));
      this.cam = { forward: f, right, up: V.norm(V.cross(right, f)) };
      this.r = START_R;
      this.rTarget = START_R;
      this.light = 1;
      this.speedMul = 1;
      this.invuln = 0;
      this.time = 0;
      this.dead = false;
      this.graze = 0;              // 0..1 current graze intensity
      this.wallDir = null;         // direction to the nearest wall while grazing
      this.combo = 0;
      this.sinceRing = 0;          // seconds since the last pass / reroute
      this.orbitT = 0;             // seconds spent circling the target ring
      this.stats = { rings: 0, perfect: 0, bestCombo: 0, crashes: 0, misses: 0, maxDepth: 0, time: 0 };
      this.zone = w.params(0).zone;
      // salt: an alternative course through the same world (seed validation)
      this.course = new Course(w, (this.seed ^ (opts.salt ? Math.imul(opts.salt, 0x5bd1e995) : 0)) >>> 0);
      this.course.seedFrom(w.camPos, this.cam.forward, this.r);
      this.course.fill(AHEAD);
      w.anchors.push(this);
    }

    carry(M, b, k) { this.r *= k; this.rTarget *= k; }

    /* Depth in decades: total shrink since the start (continuous). */
    depth() {
      return this.world.log10Zoom + Math.log10(START_R / this.r);
    }
    /* Scale-equivalent camera DE for the world's fog/mood/light fades: makes
       their "progress through the level" follow the ship's size. */
    deEquiv() {
      return this.world.params(this.world.K).scale * this.r;
    }

    _turn(a, b, ang) { // rotate basis vector pair (a toward b) by ang
      const c = Math.cos(ang), s = Math.sin(ang);
      const na = V.add(V.scale(a, c), V.scale(b, s));
      const nb = V.sub(V.scale(b, c), V.scale(a, s));
      return [na, nb];
    }
    steer(yaw, pitch) {
      const cam = this.cam;
      if (yaw) { [cam.forward, cam.right] = this._turn(cam.forward, cam.right, yaw); }
      if (pitch) { [cam.forward, cam.up] = this._turn(cam.forward, cam.up, pitch); }
      cam.forward = V.norm(cam.forward);
      cam.up = V.norm(V.sub(cam.up, V.scale(cam.forward, V.dot(cam.up, cam.forward))));
      cam.right = V.norm(V.sub(V.sub(cam.right, V.scale(cam.forward, V.dot(cam.right, cam.forward))),
        V.scale(cam.up, V.dot(cam.right, cam.up))));
    }
    /* yaw/pitch (rad) that would turn the view toward unit dir */
    anglesTo(dir) {
      const c = this.cam;
      const z = V.dot(dir, c.forward);
      return [Math.atan2(V.dot(dir, c.right), z), Math.atan2(V.dot(dir, c.up), z)];
    }

    /* input: { yaw, pitch } turn RATES in rad/s (positive = right / up);
       assist: 0..1 full pursuit of the target ring (the bot / attract mode),
       scaled by assistMix; magnet: 0..1 the player's local aim assist. */
    step(dt, input) {
      const w = this.world, ev = [];
      if (this.dead) return ev;
      input = input || {};
      this.time += dt;
      this.stats.time = this.time;
      const L = this.course.level;
      const MAXRATE = 2.6;
      let yawR = input.yaw || 0, pitchR = input.pitch || 0;
      if (input.assist) {
        const pd = pilotDir(this.course, w.camPos);
        if (pd) {
          const [ay, ap] = this.anglesTo(pd);
          const gain = 3.2 * input.assist;
          yawR += Math.max(-MAXRATE, Math.min(MAXRATE, ay * gain)) * (input.assistMix === undefined ? 1 : input.assistMix);
          pitchR += Math.max(-MAXRATE, Math.min(MAXRATE, ap * gain)) * (input.assistMix === undefined ? 1 : input.assistMix);
        }
      }
      /* Ring MAGNET (the player's aim assist): a pull toward the target that
         only acts close to it (full within ~2.5 ring radii, gone by ~10)
         and only when you are already roughly aimed at it (< ~40 degrees).
         You still fly the course; the ring helps you thread it. (A global
         pull flew whole runs with no input at all.) */
      if (input.magnet) {
        const g = this.course.target();
        const pd = g && pilotDir(this.course, w.camPos);
        if (pd) {
          const dist = V.dist(g.c, w.camPos);
          const prox = Math.max(0, Math.min(1, 1 - (dist / g.R - 2.5) / 7.5));
          const ang = Math.acos(Math.max(-1, Math.min(1, V.dot(pd, this.cam.forward))));
          const align = Math.max(0, Math.min(1, 1 - (ang - 0.2) / 0.5));
          const k = input.magnet * prox * align;
          if (k > 0) {
            const [ay, ap] = this.anglesTo(pd);
            yawR += Math.max(-MAXRATE, Math.min(MAXRATE, ay * 4)) * k;
            pitchR += Math.max(-MAXRATE, Math.min(MAXRATE, ap * 4)) * k;
          }
        }
      }
      yawR = Math.max(-MAXRATE, Math.min(MAXRATE, yawR));
      pitchR = Math.max(-MAXRATE, Math.min(MAXRATE, pitchR));
      this.steer(yawR * dt, pitchR * dt);

      // shrink toward the target size (the rings' payoff)
      this.r = this.rTarget + (this.r - this.rTarget) * Math.exp(-dt * 5);

      // move: sub-steps never longer than the free distance (can't tunnel)
      this.speedMul += (1 - this.speedMul) * (1 - Math.exp(-dt * 1.2));
      const v = Tuning.speed(L) * this.r * this.speedMul * (input.boost ? 1.6 : 1);
      let rem = v * dt, dir = this.cam.forward;
      for (let it = 0; it < 6 && rem > 0; it++) {
        const d = w.de(w.camPos);
        const st = Math.min(rem, Math.max(d - this.r * 0.2, 0) * 0.8);
        if (st <= this.r * 1e-4) break;
        dir = w.moveCamera(V.scale(dir, st)) || dir;
        rem -= st;
      }
      this._applyFrameRotation();

      // walls: crash / graze
      this.invuln = Math.max(0, this.invuln - dt);
      let d = w.de(w.camPos);
      this.graze = 0; this.wallDir = null;
      if (d < this.r) {
        const nrm = w.grad(w.camPos);
        w.moveCamera(V.scale(nrm, this.r * 1.25 - d));
        this._applyFrameRotation();
        const nn = w.grad(w.camPos);
        const f = this.cam.forward;
        const fd = V.dot(f, nn);
        if (fd < 0) { // bounce: reflect most of the into-wall component
          const nf = V.norm(V.sub(f, V.scale(nn, 1.6 * fd)));
          const [ay, ap] = this.anglesTo(nf);
          this.steer(ay, ap);
        }
        if (this.invuln <= 0 && !this.zen) {
          this.light -= 0.2;
          this.speedMul = 0.35;
          this.invuln = 0.7;
          this.combo = 0;
          this.stats.crashes++;
          ev.push({ type: 'crash', normal: nn });
        } else if (this.invuln <= 0) {
          this.invuln = 0.4;
          ev.push({ type: 'bump', normal: nn });
        }
        d = w.de(w.camPos);
      } else if (d < this.r * 2.4) {
        this.graze = Math.min(1, (this.r * 2.4 - d) / (this.r * 1.4));
        this.wallDir = V.scale(w.grad(w.camPos), -1);
        if (!this.zen) this.light += this.graze * 0.07 * dt;
      }

      // rebase: keep the ship's size in a fixed band of frame units
      let guard = 0;
      const K0 = w.K;
      while (this.r * w.params(w.K).scale < R_HI && guard++ < 4) w.descend();
      while (w.K > 0 && this.r > R_HI * 1.05 && guard++ < 8) { if (!w.ascend()) break; }
      if (w.K !== K0) this._applyFrameRotation();
      const zone = w.params(w.K).zone;
      if (zone !== this.zone) {
        this.zone = zone;
        const P = w.params(w.K);
        ev.push({ type: 'zone', zone, mood: P.biome.moodName, terrain: LG.terrainName(P) });
      }

      // rings
      const cev = this.course.update(w.camPos, dt);
      /* Reroute when the target can't be reached any more: circling next to
         it (inside your turning circle) or no ring for a long while. */
      this.sinceRing += dt;
      const tg = this.course.target();
      if (tg && !cev.length) {
        const to = V.sub(tg.c, w.camPos);
        const dist = V.len(to);
        const behind = V.dot(this.cam.forward, to) < -0.2 * dist;
        this.orbitT = (dist < tg.R * 5 && behind) ? this.orbitT + dt : 0;
        if (this.orbitT > 2.0 || this.sinceRing > 9) cev.push({ type: 'lost', gate: tg });
      }
      for (const e of cev) {
        if (e.type === 'pass') {
          this.sinceRing = 0;
          this.rTarget = e.gate.rsNext;
          this.stats.rings++;
          this.combo = e.perfect ? this.combo + 1 : 0;
          if (e.perfect) this.stats.perfect++;
          this.stats.bestCombo = Math.max(this.stats.bestCombo, this.combo);
          if (!this.zen) this.light += e.perfect ? 0.2 + 0.03 * Math.min(this.combo, 5) : 0.14;
          ev.push({ type: 'pass', perfect: e.perfect, combo: this.combo, radial: e.radial, id: e.gate.id,
            shrink: e.gate.shrink, grow: !!e.gate.grow });
        } else if (e.type === 'miss') {
          this.combo = 0;
          this.stats.misses++;
          if (!this.zen) this.light -= e.skipped ? 0.04 : 0.08;
          ev.push({ type: 'miss', skipped: !!e.skipped });
          if (!e.skipped) { this.course.seedFrom(w.camPos, this.cam.forward, this.rTarget); this.sinceRing = 0; }
        } else if (e.type === 'lost') {
          ev.push({ type: 'lost' });
          if (!this.zen) this.light -= 0.05;
          this.course.seedFrom(w.camPos, this.cam.forward, this.rTarget);
          this.sinceRing = 0; this.orbitT = 0;
          break;
        }
      }
      this.course.fill(1);
      if (!this.course.gates.length) {
        // nowhere to go from here (should be rare): new course from the ship
        this.course.seedFrom(w.camPos, this.cam.forward, this.rTarget);
      }

      // light
      if (!this.zen) this.light -= Tuning.drain(L) * dt;
      this.light = Math.min(1, this.light);
      this.stats.maxDepth = Math.max(this.stats.maxDepth, this.depth());
      if (this.light <= 0 && !this.zen) {
        this.light = 0;
        this.dead = true;
        ev.push({ type: 'dead' });
      }
      w.tick(dt);
      w.updateFog(this.deEquiv(), dt);
      return ev;
    }

    _applyFrameRotation() {
      const R = this.world.takeFrameRotation();
      const c = this.cam;
      c.right = V.norm(V.mMulV(R, c.right));
      c.up = V.norm(V.mMulV(R, c.up));
      c.forward = V.norm(V.mMulV(R, c.forward));
    }
  }

  const Dive = { Course, DiveSim, pilotDir, Tuning, START_R, SHRINK, R_HI, AHEAD, SHOWN, mulberry };
  global.Dive = Dive;
  if (typeof module !== 'undefined' && module.exports) module.exports = Dive;
})(typeof window !== 'undefined' ? window : globalThis);
