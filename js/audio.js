// Audio engine: a small synth for the voice parts, a metronome click and microphone inputs.
export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.tones = new Set();
    this.inputs = new Map();   // "deviceId|channel" -> AnalyserNode
    this.streams = new Map();  // deviceId -> {stream, source, splitter}
    this.echoCancellation = localStorage.getItem('cp-aec') === '1';
    const sens = localStorage.getItem('cp-sens');
    this.sensitivity = sens == null ? 1 : +sens; // 0 normal, 1 high, 2 very high
  }

  ensure() {
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: 'interactive' });
      const comp = this.ctx.createDynamicsCompressor();
      comp.threshold.value = -12;
      comp.ratio.value = 4;
      comp.connect(this.ctx.destination);
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.9;
      this.master.connect(comp);
      this.clickGain = this.ctx.createGain();
      this.clickGain.gain.value = 0.6;
      this.clickGain.connect(this.master);
    }
    if (this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx;
  }

  // Soft organ/"oo" tone for a voice part.
  playTone(midi, when, dur, dest, velocity = 0.22) {
    const ctx = this.ctx;
    const f = 440 * 2 ** ((midi - 69) / 12);
    const o1 = ctx.createOscillator(); o1.type = 'triangle'; o1.frequency.value = f;
    const o2 = ctx.createOscillator(); o2.type = 'sawtooth'; o2.frequency.value = f; o2.detune.value = 5;
    const g2 = ctx.createGain(); g2.gain.value = 0.18;
    const lfo = ctx.createOscillator(); lfo.frequency.value = 5.2;
    const lfoG = ctx.createGain(); lfoG.gain.setValueAtTime(0, when); lfoG.gain.linearRampToValueAtTime(8, when + 0.5);
    lfo.connect(lfoG); lfoG.connect(o1.detune); lfoG.connect(o2.detune);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = Math.min(f * 5, 5000); lp.Q.value = 0.4;
    const env = ctx.createGain();
    const rel = Math.max(when + 0.06, when + dur - 0.03);
    env.gain.setValueAtTime(0, when);
    env.gain.linearRampToValueAtTime(velocity, when + 0.04);
    env.gain.setTargetAtTime(velocity * 0.75, when + 0.04, 0.25);
    env.gain.setTargetAtTime(0, rel, 0.035);
    o1.connect(lp); o2.connect(g2); g2.connect(lp); lp.connect(env); env.connect(dest);
    const oscs = [o1, o2, lfo];
    oscs.forEach(o => { o.start(when); o.stop(rel + 0.3); });
    const tone = { env, oscs };
    this.tones.add(tone);
    o1.onended = () => { this.tones.delete(tone); env.disconnect(); };
    return tone;
  }

  stopAllTones() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    for (const t of this.tones) {
      try {
        t.env.gain.cancelScheduledValues(now);
        t.env.gain.setValueAtTime(t.env.gain.value, now);
        t.env.gain.linearRampToValueAtTime(0, now + 0.04);
      } catch { /* ignore */ }
      const env = t.env;
      setTimeout(() => { try { env.disconnect(); } catch { /* ignore */ } }, 80);
    }
    this.tones.clear();
  }

  click(when, accent) {
    const ctx = this.ctx;
    const o = ctx.createOscillator();
    o.type = 'square';
    o.frequency.value = accent ? 1600 : 1100;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, when);
    g.gain.exponentialRampToValueAtTime(accent ? 0.3 : 0.18, when + 0.002);
    g.gain.exponentialRampToValueAtTime(0.0001, when + 0.06);
    o.connect(g); g.connect(this.clickGain);
    o.start(when); o.stop(when + 0.08);
  }

  async requestPermission() {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    s.getTracks().forEach(t => t.stop());
  }

  // Returns an AnalyserNode for a microphone (optionally one channel of a stereo interface).
  async getInput(deviceId = '', channel = 'mono') {
    this.ensure();
    const key = deviceId + '|' + channel;
    if (this.inputs.has(key)) return this.inputs.get(key);
    let s = this.streams.get(deviceId);
    if (!s) {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: deviceId ? { exact: deviceId } : undefined,
          echoCancellation: this.echoCancellation,
          noiseSuppression: false,
          autoGainControl: this.sensitivity >= 2, // the browser turns quiet mics up
          channelCount: { ideal: 2 },
        },
      });
      const source = this.ctx.createMediaStreamSource(stream);
      s = { stream, source, splitter: null };
      this.streams.set(deviceId, s);
    }
    const an = this.ctx.createAnalyser();
    an.fftSize = 2048;
    if (channel === 'left' || channel === 'right') {
      if (!s.splitter) { s.splitter = this.ctx.createChannelSplitter(2); s.source.connect(s.splitter); }
      s.splitter.connect(an, channel === 'left' ? 0 : 1);
    } else {
      s.source.connect(an);
    }
    this.inputs.set(key, an);
    return an;
  }

  releaseInputs() {
    for (const s of this.streams.values()) s.stream.getTracks().forEach(t => t.stop());
    this.streams.clear();
    this.inputs.clear();
  }

  setSensitivity(v) {
    this.sensitivity = v;
    localStorage.setItem('cp-sens', String(v));
    this.releaseInputs();
  }

  setEchoCancellation(on) {
    this.echoCancellation = on;
    localStorage.setItem('cp-aec', on ? '1' : '0');
    this.releaseInputs();
  }
}
