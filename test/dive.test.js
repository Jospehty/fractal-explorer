/* dive.test.js — the MOTE game core (js/dive.js), headless.
   Run: node test/dive.test.js

   1. anchors: world-anchored game objects ride every chart change exactly
      (descend / ascend round trip returns them to the same place)
   2. determinism: same seed + same inputs -> bit-identical runs
   3. bot dives on validated worlds: alive, deep, almost every ring perfect,
      the frame chain never fails, the course never needs a void rescue
   4. course invariants: every ring is born in open space, near real walls
   5. a player who never steers: misses, reroutes, fades out and dies once
   6. zen: no light, no death
   7. cost: per-step and per-ring CPU budgets (mobile headroom) */
'use strict';
const V = require('../js/vec.js');
const D = require('../js/dive.js');
const WM = require('../js/world.js');
require('../js/seeds.js'); // sets globalThis.MOTE_SEEDS (window === globalThis here)

let failures = 0;
function check(cond, msg) {
  if (!cond) { failures++; console.error('  FAIL:', msg); }
}
const dt = 1 / 60;
const SEEDS = (globalThis.MOTE_SEEDS || []).slice(0, 4);
check(SEEDS.length >= 4, 'seeds.js lists validated worlds');

/* 1. anchors ---------------------------------------------------------- */
{
  console.log('anchors ride rebases');
  const w = new WM.World(1234);
  for (let i = 0; i < 80; i++) { // settle near structure (like DiveSim)
    const d = w.de(w.camPos);
    if (d > 0.5 && d < 0.8) break;
    w.camPos = V.add(w.camPos, V.scale(V.norm(w.camPos), d > 0.8 ? -(d - 0.65) * 0.6 : 0.1));
  }
  w.updateChain();
  const a = {
    p: V.add(w.camPos, [0.01, -0.004, 0.007]), dir: V.norm([1, 2, 3]), len: 0.003,
    carry(M, b, k) { this.p = V.add(V.mMulV(M, this.p), b); this.dir = V.norm(V.mMulV(M, this.dir)); this.len *= k; },
  };
  w.anchors.push(a);
  const deBefore = w.de(a.p) / a.len;
  const p0 = a.p.slice(), d0 = a.dir.slice(), l0 = a.len, e0 = w.chartEpoch;
  for (let i = 0; i < 6; i++) w.descend();
  check(w.chartEpoch > e0, 'chartEpoch advances on descend');
  const deDeep = w.de(a.p) / a.len;
  check(Math.abs(deDeep - deBefore) < 1e-6 * Math.max(1, Math.abs(deBefore)),
    `anchored point keeps its distance (in its own units) across descends: ${deBefore} vs ${deDeep}`);
  for (let i = 0; i < 6; i++) w.ascend();
  check(V.dist(a.p, p0) < 1e-9 && V.dist(a.dir, d0) < 1e-9 && Math.abs(a.len / l0 - 1) < 1e-9,
    'descend x6 then ascend x6 returns the anchor exactly');
}

/* 2. determinism ------------------------------------------------------ */
{
  console.log('determinism');
  const run = () => {
    const s = new D.DiveSim(SEEDS[0]);
    for (let i = 0; i < 900; i++) s.step(dt, { yaw: Math.sin(i * 0.01) * 0.5, assist: 1, assistMix: 0.6 });
    return [s.world.K, ...s.world.camPos, s.r, s.light, s.stats.rings, s.course.nextId];
  };
  const r1 = run(), r2 = run();
  check(r1.every((v, i) => v === r2[i]), 'two identical runs match bit for bit');
}

/* 3 + 4. bot dives ---------------------------------------------------- */
let stepMs = 0, steps = 0, ringEvals = 0, ringsMade = 0;
for (const seed of SEEDS) {
  const s = new D.DiveSim(seed);
  const C = s.course;
  const gen = C._generate.bind(C);
  let bornBad = 0, born = 0;
  C._generate = function (prev) {
    const g = gen(prev);
    if (g) {
      born++;
      const dc = s.world.de(g.c);
      if (!(dc > g.R * 1.0)) bornBad++; // the ring itself must be clear of walls
    }
    return g;
  };
  let crashes = 0, deadEv = 0;
  const t0 = process.hrtime.bigint();
  while (s.time < 75 && !s.dead) {
    for (const e of s.step(dt, { assist: 1 })) {
      if (e.type === 'crash') crashes++;
      if (e.type === 'dead') deadEv++;
    }
    steps++;
  }
  stepMs += Number(process.hrtime.bigint() - t0) / 1e6;
  ringEvals += C.evals; ringsMade += C.nextId;
  const st = s.stats;
  console.log(`bot dive, world ${seed}: depth ${s.depth().toFixed(1)}, rings ${st.rings} (${st.perfect} perfect), ` +
    `crashes ${crashes}, approach ${C.approaches}, grow ${C.grows}`);
  check(!s.dead && deadEv === 0, `world ${seed}: bot alive`);
  check(s.depth() > 5.5, `world ${seed}: depth > 5.5 after 75 s (got ${s.depth().toFixed(2)})`);
  check(st.rings >= 35, `world ${seed}: >= 35 rings (got ${st.rings})`);
  check(st.perfect >= st.rings * 0.9, `world ${seed}: >= 90% perfect`);
  check(crashes <= 3, `world ${seed}: <= 3 crashes (got ${crashes})`);
  check(C.grows === 0 && C.approaches <= 2, `world ${seed}: no void rescues`);
  check(s.world.chainFailures === 0, `world ${seed}: frame chain never failed`);
  check(bornBad === 0 && born > 40, `world ${seed}: every ring born in open space (${bornBad}/${born} not)`);
  // the ship's size stays locked to the frame band
  const band = s.r * s.world.params(s.world.K).scale;
  check(band >= D.R_HI * 0.999 || s.world.K === 0, `world ${seed}: ship size in frame band`);
}

/* 5. no steering at all ------------------------------------------------ */
{
  console.log('a player who never steers');
  const s = new D.DiveSim(SEEDS[1]);
  let miss = 0, lost = 0, crash = 0, dead = 0, pass = 0;
  while (s.time < 240 && !s.dead) {
    for (const e of s.step(dt, {})) {
      if (e.type === 'miss') miss++;
      if (e.type === 'lost') lost++;
      if (e.type === 'crash') crash++;
      if (e.type === 'pass') pass++;
      if (e.type === 'dead') dead++;
    }
  }
  console.log(`  t=${s.time.toFixed(0)}s miss ${miss} lost ${lost} crash ${crash} pass ${pass}`);
  check(s.dead && dead === 1, 'light runs out and the run ends exactly once');
  check(miss + lost + crash > 0, 'misses / reroutes / crashes register');
  check(s.time > 6, 'light lasts a while without rings');
  check(s.course.gates.length > 0, 'the course always offers a ring');
}

/* 5b. the ring magnet helps but does not fly for you --------------------- */
{
  console.log('ring magnet');
  const idle = (magnet) => {
    const s = new D.DiveSim(SEEDS[3]);
    while (s.time < 240 && !s.dead) s.step(dt, { magnet });
    return s;
  };
  const off = idle(0), on = idle(0.5);
  console.log(`  idle survival: ${off.time.toFixed(0)} s without, ${on.time.toFixed(0)} s with the gentle magnet`);
  check(off.dead && on.dead, 'an idle player still fades out with the gentle magnet');
  check(on.stats.rings >= off.stats.rings, 'the magnet threads rings you are already aimed at');
}

/* 6. zen ---------------------------------------------------------------- */
{
  console.log('zen');
  const s = new D.DiveSim(SEEDS[2], { zen: true });
  for (let i = 0; i < 60 * 60; i++) s.step(dt, { yaw: 0.7 });
  check(!s.dead && s.light === 1, 'zen never dims or dies');
}

/* 7. cost ---------------------------------------------------------------- */
{
  const perStep = stepMs / steps, perRing = ringEvals / ringsMade;
  console.log(`cost: ${perStep.toFixed(3)} ms/step, ${perRing.toFixed(0)} DE evals per ring`);
  check(perStep < 0.6, `mean step < 0.6 ms (got ${perStep.toFixed(3)})`);
  check(perRing < 2500, `ring generation < 2500 DE evals (got ${perRing.toFixed(0)})`);
}

if (failures) { console.error(`\n${failures} FAILURES`); process.exit(1); }
console.log('\nALL TESTS PASSED');
