// YIN pitch detector tuned for singing voices (≈60–1200 Hz).
export class PitchDetector {
  // sensitivity 0 = normal, 1 = high (default), 2 = very high: quieter singing still counts.
  constructor(sampleRate, sensitivity = 1) {
    this.factor = sampleRate > 32000 ? 2 : 1; // decimate: 48k -> 24k is plenty for voice
    this.sr = sampleRate / this.factor;
    this.minF = 60;
    this.maxF = 1200;
    this.gate = [0.005, 0.0022, 0.0009][sensitivity] ?? 0.0022;      // RMS below this = silence
    this.threshold = [0.15, 0.2, 0.25][sensitivity] ?? 0.2;  // YIN aperiodicity threshold (higher = accepts breathier voices)
  }

  detect(input) {
    const f = this.factor, n = Math.floor(input.length / f);
    if (!this.x || this.x.length !== n) {
      this.x = new Float32Array(n);
      this.tauMax = Math.min(Math.floor(this.sr / this.minF), n >> 1);
      this.d = new Float32Array(this.tauMax + 2);
    }
    const x = this.x;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      let v = 0;
      for (let j = 0; j < f; j++) v += input[i * f + j];
      v /= f;
      x[i] = v;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / n);
    if (rms < this.gate) return { rms, freq: 0 };

    const tauMin = Math.max(2, Math.floor(this.sr / this.maxF));
    const tauMax = this.tauMax, W = n - tauMax, d = this.d;
    d[0] = 1;
    let running = 0;
    for (let tau = 1; tau <= tauMax; tau++) {
      let s = 0;
      for (let i = 0; i < W; i++) { const df = x[i] - x[i + tau]; s += df * df; }
      running += s;
      d[tau] = running > 0 ? (s * tau) / running : 1;
    }
    let tau = -1;
    for (let k = tauMin; k <= tauMax; k++) {
      if (d[k] < this.threshold) {
        while (k + 1 <= tauMax && d[k + 1] < d[k]) k++;
        tau = k;
        break;
      }
    }
    if (tau < 0) return { rms, freq: 0 };
    let bt = tau;
    if (tau > 1 && tau < tauMax) {
      const a = d[tau - 1], b = d[tau], c = d[tau + 1];
      const den = a - 2 * b + c;
      if (den !== 0) bt = tau + (0.5 * (a - c)) / den;
    }
    return { rms, freq: this.sr / bt, clarity: 1 - d[tau] };
  }
}

export const freqToMidi = f => 69 + 12 * Math.log2(f / 440);

// Mic level 0..1 on a dB scale (-60 dB .. -12 dB), so quiet singing still shows on the meter.
export const levelOf = rms => Math.max(0, Math.min(1, (20 * Math.log10(rms || 1e-9) + 60) / 48));
