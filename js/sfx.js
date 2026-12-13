/* sfx.js — tiny WebAudio synth for MOTE (no assets).
   Everything is generated: ring chimes on a pentatonic ladder that climbs
   with the combo, crash/miss thuds, a filtered-noise graze hiss and a soft
   two-oscillator drone that opens up with speed. The context is created on
   the first user gesture (autoplay rules); every call is a no-op before. */
(function (global) {
  'use strict';

  const PENTA = [0, 2, 4, 7, 9, 12, 14, 16, 19, 21, 24];

  const Sfx = {
    ctx: null,
    muted: false,
    _vol: 0.8,

    /* Call from a user gesture (pointerdown / keydown). Idempotent. */
    unlock() {
      if (this.ctx) {
        if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
        return;
      }
      const AC = global.AudioContext || global.webkitAudioContext;
      if (!AC) return;
      let ctx;
      try { ctx = new AC(); } catch (e) { return; }
      this.ctx = ctx;
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -14;
      comp.ratio.value = 4;
      comp.connect(ctx.destination);
      this.master = ctx.createGain();
      this.master.gain.value = this.muted ? 0 : this._vol;
      this.master.connect(comp);

      // shared noise buffer (2 s, white)
      const nb = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
      const ch = nb.getChannelData(0);
      for (let i = 0; i < ch.length; i++) ch[i] = Math.random() * 2 - 1;
      this.noiseBuf = nb;

      // drone: two detuned saws through a lowpass that opens with speed
      this.droneF = ctx.createBiquadFilter();
      this.droneF.type = 'lowpass';
      this.droneF.frequency.value = 240;
      this.droneF.Q.value = 0.7;
      this.droneG = ctx.createGain();
      this.droneG.gain.value = 0;
      this.droneF.connect(this.droneG);
      this.droneG.connect(this.master);
      this.droneO = [55, 55 * 1.5025, 110.4].map((f, i) => {
        const o = ctx.createOscillator();
        o.type = i === 2 ? 'sine' : 'sawtooth';
        o.frequency.value = f;
        const g = ctx.createGain();
        g.gain.value = i === 2 ? 0.5 : 0.22;
        o.connect(g);
        g.connect(this.droneF);
        o.start();
        return o;
      });

      // graze: looping band-passed noise, gain driven per frame
      const gs = ctx.createBufferSource();
      gs.buffer = nb;
      gs.loop = true;
      this.grazeF = ctx.createBiquadFilter();
      this.grazeF.type = 'bandpass';
      this.grazeF.frequency.value = 2400;
      this.grazeF.Q.value = 0.9;
      this.grazeG = ctx.createGain();
      this.grazeG.gain.value = 0;
      gs.connect(this.grazeF);
      this.grazeF.connect(this.grazeG);
      this.grazeG.connect(this.master);
      gs.start();
    },

    setMuted(m) {
      this.muted = !!m;
      if (this.master) this.master.gain.setTargetAtTime(this.muted ? 0 : this._vol, this.ctx.currentTime, 0.05);
    },

    _now() { return this.ctx.currentTime; },

    _tone(freq, type, t0, dur, gain, dest, glideTo) {
      const ctx = this.ctx;
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.setValueAtTime(freq, t0);
      if (glideTo) o.frequency.exponentialRampToValueAtTime(glideTo, t0 + dur);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(gain, t0 + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g);
      g.connect(dest || this.master);
      o.start(t0);
      o.stop(t0 + dur + 0.05);
    },

    _noise(t0, dur, gain, type, freq, q) {
      const ctx = this.ctx;
      const s = ctx.createBufferSource();
      s.buffer = this.noiseBuf;
      const f = ctx.createBiquadFilter();
      f.type = type;
      f.frequency.setValueAtTime(freq, t0);
      f.frequency.exponentialRampToValueAtTime(Math.max(40, freq * 0.2), t0 + dur);
      f.Q.value = q || 0.7;
      const g = ctx.createGain();
      g.gain.setValueAtTime(gain, t0);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      s.connect(f);
      f.connect(g);
      g.connect(this.master);
      s.start(t0, Math.random() * 1.5);
      s.stop(t0 + dur + 0.05);
    },

    /* Ring passed: pentatonic step climbs with the combo. */
    pass(combo, perfect) {
      if (!this.ctx) return;
      const t = this._now();
      const step = PENTA[Math.min(combo, PENTA.length - 1)];
      const f = 392 * Math.pow(2, step / 12); // from G4 up
      this._tone(f, 'triangle', t, 0.55, 0.16);
      this._tone(f * 2.003, 'sine', t, 0.35, 0.05);
      if (perfect) {
        this._tone(f * 3, 'sine', t + 0.045, 0.5, 0.045);
        this._tone(f * 4.01, 'sine', t + 0.09, 0.4, 0.03);
      }
    },
    miss() {
      if (!this.ctx) return;
      const t = this._now();
      this._tone(220, 'sawtooth', t, 0.32, 0.07, null, 90);
      this._noise(t, 0.2, 0.08, 'lowpass', 500);
    },
    crash() {
      if (!this.ctx) return;
      const t = this._now();
      this._noise(t, 0.45, 0.5, 'lowpass', 1400);
      this._tone(90, 'sine', t, 0.5, 0.5, null, 38);
    },
    bump() {
      if (!this.ctx) return;
      const t = this._now();
      this._noise(t, 0.2, 0.18, 'lowpass', 900);
    },
    zone() {
      if (!this.ctx) return;
      const t = this._now();
      [196, 293.7, 392, 587.3].forEach((f, i) => this._tone(f, 'sine', t + i * 0.07, 1.8, 0.05));
    },
    lowLight() {
      if (!this.ctx) return;
      const t = this._now();
      this._tone(62, 'sine', t, 0.16, 0.35, null, 48);
      this._tone(62, 'sine', t + 0.2, 0.18, 0.25, null, 46);
    },
    dead() {
      if (!this.ctx) return;
      const t = this._now();
      this._tone(330, 'triangle', t, 2.2, 0.12, null, 55);
      this._tone(247, 'sine', t + 0.1, 2.4, 0.08, null, 41);
    },
    start() {
      if (!this.ctx) return;
      const t = this._now();
      [0, 4, 7, 12].forEach((s, i) => this._tone(392 * Math.pow(2, s / 12), 'triangle', t + i * 0.06, 0.6, 0.07));
    },
    click() {
      if (!this.ctx) return;
      this._tone(880, 'sine', this._now(), 0.08, 0.05);
    },

    /* Per-frame continuous layers. speed01/graze01/on in 0..1. */
    update(speed01, graze01, on) {
      if (!this.ctx) return;
      const t = this._now();
      const k = 0.08;
      this.droneG.gain.setTargetAtTime(on ? 0.06 + 0.04 * speed01 : 0.035, t, 0.4);
      this.droneF.frequency.setTargetAtTime(220 + 900 * speed01 + 1400 * graze01, t, k);
      this.grazeG.gain.setTargetAtTime(on ? graze01 * 0.22 : 0, t, 0.05);
      this.grazeF.frequency.setTargetAtTime(1800 + 2600 * graze01, t, k);
    },
  };

  global.Sfx = Sfx;
})(typeof window !== 'undefined' ? window : globalThis);
