// ROOM RTA — Frequency-Accurate Acoustic DSP & Measurement Engine
// Pure math + Web Audio measurement primitives (zero DOM dependencies)

export const SPEED_OF_SOUND = 343.0; // m/s at ~20 C

// Standard ISO 1/3-octave center frequencies (20 Hz - 20 kHz, 31 bands)
export const ISO_THIRD_OCTAVE = [
  20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160,
  200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600,
  2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000
];

export const MAJOR_FREQ_TICKS = [
  20, 30, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500,
  630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000,
  10000, 12500, 16000, 20000
];

export const LABELED_FREQ_TICKS = [
  20, 31.5, 50, 63, 100, 160, 250, 500, 1000, 2000, 4000, 8000, 16000, 20000
];

export const BASS_LABELED_TICKS = [
  20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500
];

export const ROOM_BANDS = [
  { id: 'sub', label: 'SUB', lo: 20, hi: 60 },
  { id: 'bass', label: 'BASS', lo: 60, hi: 200 },
  { id: 'lowmid', label: 'LOW-MID', lo: 200, hi: 500 },
  { id: 'mid', label: 'MID', lo: 500, hi: 2000 },
  { id: 'presence', label: 'PRESENCE', lo: 2000, hi: 6000 },
  { id: 'air', label: 'AIR', lo: 6000, hi: 20000 }
];

// ---------------------------------------------------------------------------
// IEC 61672-1 Exact Frequency Weighting (Z, A, C) normalized to 0 dB @ 1 kHz
// ---------------------------------------------------------------------------
function raRaw(f) {
  const f2 = f * f;
  const c1 = 20.598997;
  const c2 = 107.65265;
  const c3 = 737.86223;
  const c4 = 12194.217;
  const num = c4 * c4 * f2 * f2;
  const den =
    (f2 + c1 * c1) *
    Math.sqrt((f2 + c2 * c2) * (f2 + c3 * c3)) *
    (f2 + c4 * c4);
  return num / den;
}

function rcRaw(f) {
  const f2 = f * f;
  const c1 = 20.598997;
  const c4 = 12194.217;
  return (c4 * c4 * f2) / ((f2 + c1 * c1) * (f2 + c4 * c4));
}

const RA_1000 = raRaw(1000);
const RC_1000 = rcRaw(1000);

export function weightingDb(freqHz, mode = 'Z') {
  if (mode === 'Z' || !mode) return 0;
  const f = Math.max(1, freqHz);
  if (mode === 'A') {
    return 20 * Math.log10(raRaw(f) / RA_1000);
  }
  if (mode === 'C') {
    return 20 * Math.log10(rcRaw(f) / RC_1000);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Logarithmic frequency axis mapping
// ---------------------------------------------------------------------------
export function freqToNorm(freq, fMin = 20, fMax = 20000) {
  const clamped = Math.max(fMin, Math.min(fMax, freq));
  return Math.log10(clamped / fMin) / Math.log10(fMax / fMin);
}

export function normToFreq(t, fMin = 20, fMax = 20000) {
  const u = Math.max(0, Math.min(1, t));
  return fMin * Math.pow(fMax / fMin, u);
}

export function formatFreq(hz) {
  if (!Number.isFinite(hz) || hz <= 0) return '--';
  if (hz >= 1000) {
    const k = hz / 1000;
    return k >= 10 ? `${k.toFixed(1)} kHz` : `${k.toFixed(2)} kHz`;
  }
  return hz >= 100 ? `${hz.toFixed(1)} Hz` : `${hz.toFixed(1)} Hz`;
}

export function formatFreqShort(hz) {
  if (hz >= 1000) {
    const k = hz / 1000;
    return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`;
  }
  return Number.isInteger(hz) ? `${hz}` : `${hz.toFixed(1)}`;
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export function freqToNote(hz) {
  if (!Number.isFinite(hz) || hz < 15 || hz > 22000) {
    return { name: '--', cents: 0, text: '--' };
  }
  const midi = 69 + 12 * Math.log2(hz / 440);
  const nearest = Math.round(midi);
  const cents = Math.round((midi - nearest) * 100);
  const noteIdx = ((nearest % 12) + 12) % 12;
  const octave = Math.floor(nearest / 12) - 1;
  const name = `${NOTE_NAMES[noteIdx]}${octave}`;
  const sign = cents > 0 ? '+' : '';
  return { name, cents, text: `${name} (${sign}${cents}c)` };
}

// Wavelength & first axial room-mode distance (lambda / 2)
export function acousticWavelength(hz) {
  if (!Number.isFinite(hz) || hz <= 0) return { lambdaM: 0, halfM: 0, halfFt: 0 };
  const lambdaM = SPEED_OF_SOUND / hz;
  const halfM = lambdaM / 2;
  const halfFt = halfM * 3.28084;
  return { lambdaM, halfM, halfFt };
}

// ---------------------------------------------------------------------------
// Microphone calibration file parser (.cal / .txt / .frd)
// Supports standard UMIK-1, Dayton EMM-6, REW, and FRD formats
// ---------------------------------------------------------------------------
export function parseCalibrationFile(text, filename = 'mic.cal') {
  const points = [];
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('*') || line.startsWith('#') || line.startsWith(';')) continue;
    const parts = line.split(/[\s,;\t]+/);
    if (parts.length < 2) continue;
    const freq = parseFloat(parts[0]);
    const db = parseFloat(parts[1]);
    if (Number.isFinite(freq) && Number.isFinite(db) && freq > 0 && freq <= 100000 && Math.abs(db) < 60) {
      points.push({ freq, db });
    }
  }
  points.sort((a, b) => a.freq - b.freq);
  // Deduplicate identical frequencies
  const dedup = [];
  for (const pt of points) {
    if (dedup.length === 0 || pt.freq !== dedup[dedup.length - 1].freq) {
      dedup.push(pt);
    }
  }
  if (dedup.length < 2) {
    throw new Error('Could not find at least 2 valid (frequency, dB) pairs in calibration file.');
  }
  return { name: filename, points: dedup };
}

export function sampleCalibrationDb(cal, freqHz) {
  if (!cal || !cal.points || cal.points.length < 2) return 0;
  const pts = cal.points;
  if (freqHz <= pts[0].freq) return pts[0].db;
  if (freqHz >= pts[pts.length - 1].freq) return pts[pts.length - 1].db;
  // Binary search
  let lo = 0;
  let hi = pts.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].freq <= freqHz) lo = mid;
    else hi = mid;
  }
  const p0 = pts[lo];
  const p1 = pts[hi];
  const t = Math.log(freqHz / p0.freq) / Math.log(p1.freq / p0.freq);
  return p0.db + (p1.db - p0.db) * t;
}

// ---------------------------------------------------------------------------
// Target Curves (Flat or Harman Room Target anchored to 0 dB @ 1 kHz)
// ---------------------------------------------------------------------------
export function targetCurveOffsetDb(freqHz, targetMode = 'none') {
  if (targetMode === 'flat') return 0;
  if (targetMode === 'harman') {
    // Classic in-room preferred downward slope (~0.8 dB/oct + gentle sub shelf)
    // +4 dB at 30 Hz, 0 dB at 1 kHz, -3.5 dB at 20 kHz
    const octFrom1k = Math.log2(Math.max(10, freqHz) / 1000);
    if (freqHz < 120) {
      const lowOct = Math.log2(Math.max(20, freqHz) / 120);
      return 2.4 - lowOct * 0.9;
    }
    return -octFrom1k * 0.8;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Core Spectrum Analyzer Engine (Log-Mapped, Power-Domain Accurate)
// ---------------------------------------------------------------------------
export class SpectrumProcessor {
  constructor(numPoints = 512) {
    this.numPoints = numPoints;
    this.fMin = 20;
    this.fMax = 20000;
    this.freqs = new Float32Array(numPoints);
    this.edgeLo = new Float32Array(numPoints);
    this.edgeHi = new Float32Array(numPoints);

    this.liveDb = new Float32Array(numPoints).fill(-110);
    this.smoothDb = new Float32Array(numPoints).fill(-110);
    this.peakDb = new Float32Array(numPoints).fill(-110);
    this.avgDb = new Float32Array(numPoints).fill(-110);

    // Linear power buffers for acoustically accurate time averaging
    this.expPower = new Float64Array(numPoints).fill(1e-12);
    this.infPowerSum = new Float64Array(numPoints).fill(0);
    this.infCount = 0;
    this.infActive = false;

    // 1/3-octave ISO band levels
    this.isoLevelsDb = new Float32Array(ISO_THIRD_OCTAVE.length).fill(-110);
    this.isoAvgDb = new Float32Array(ISO_THIRD_OCTAVE.length).fill(-110);
    this.isoPowerAvg = new Float64Array(ISO_THIRD_OCTAVE.length).fill(1e-12);

    // Scratch prefix sum buffer (resized dynamically when fftSize changes)
    this._prefix = new Float64Array(16385);

    // Configuration
    this.rtaMode = 'pink';       // 'pink' (+3dB/oct constant-Q room mode) | 'fft' (flat for sines/white)
    this.smoothOct = 12;         // 0 (raw), 24, 12, 6, 3  (meaning 1/N octave)
    this.weighting = 'Z';        // 'Z' | 'A' | 'C'
    this.avgTimeMs = 350;        // Exponential time constant in ms (0 = instant)
    this.splOffsetDb = 0;        // Calibration offset (0 = dBFS, +94 etc = dB SPL)
    this.calibration = null;     // Parsed mic calibration object

    this._hasExpInit = false;
    this.setFrequencyRange(20, 20000);
  }

  setFrequencyRange(fMin, fMax) {
    this.fMin = fMin;
    this.fMax = fMax;
    const ratio = fMax / fMin;
    const n = this.numPoints;
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      const tLo = Math.max(0, (i - 0.5) / (n - 1));
      const tHi = Math.min(1, (i + 0.5) / (n - 1));
      this.freqs[i] = fMin * Math.pow(ratio, t);
      this.edgeLo[i] = fMin * Math.pow(ratio, tLo);
      this.edgeHi[i] = fMin * Math.pow(ratio, tHi);
    }
    this.resetAverages();
  }

  resetPeaks() {
    this.peakDb.fill(-120);
  }

  resetInfiniteAverage() {
    this.infPowerSum.fill(0);
    this.infCount = 0;
    this.avgDb.fill(-120);
  }

  resetAverages() {
    this._hasExpInit = false;
    this.expPower.fill(1e-12);
    this.isoPowerAvg.fill(1e-12);
    this.resetPeaks();
    this.resetInfiniteAverage();
  }

  // Integrate average linear power over fractional bin range [kLo, kHi] using prefix sum
  _meanPowerInRange(prefix, binCount, kLo, kHi) {
    const maxK = binCount - 1;
    const a = Math.max(0, Math.min(maxK, kLo));
    const b = Math.max(0, Math.min(maxK, kHi));
    if (b - a < 1e-6) {
      const idx = Math.floor(a);
      const frac = a - idx;
      const p0 = prefix[idx + 1] - prefix[idx];
      const p1 = idx + 1 < binCount ? (prefix[idx + 2] - prefix[idx + 1]) : p0;
      return p0 + (p1 - p0) * frac;
    }
    // Piecewise-constant integral over [a, b]
    const iA = Math.floor(a);
    const iB = Math.floor(b);
    const pA = prefix[iA + 1] - prefix[iA];
    const pB = iB < binCount ? (prefix[iB + 1] - prefix[iB]) : 0;
    const sum = (prefix[iB] - prefix[iA]) - (a - iA) * pA + (b - iB) * pB;
    return Math.max(1e-14, sum / (b - a));
  }

  // Process one Float32Array frame from AnalyserNode.getFloatFrequencyData()
  processFrame(floatBins, sampleRate, fftSize, dtSec = 1 / 60) {
    const binCount = floatBins.length;
    const binHz = sampleRate / fftSize;

    if (this._prefix.length < binCount + 1) {
      this._prefix = new Float64Array(binCount + 1);
    }
    const prefix = this._prefix;
    prefix[0] = 0;
    for (let k = 0; k < binCount; k++) {
      const db = floatBins[k];
      const p = Number.isFinite(db) && db > -140 ? Math.pow(10, db / 10) : 1e-14;
      prefix[k + 1] = prefix[k] + p;
    }

    const n = this.numPoints;
    const smoothHalfFactor = this.smoothOct > 0 ? Math.pow(2, 1 / (2 * this.smoothOct)) : 1;
    const isPink = this.rtaMode === 'pink';
    const dtMs = Math.max(1, dtSec * 1000);
    const alpha = this.avgTimeMs <= 0 ? 1 : 1 - Math.exp(-dtMs / this.avgTimeMs);

    for (let i = 0; i < n; i++) {
      const f = this.freqs[i];
      let rawDb;

      if (this.smoothOct === 0) {
        // Raw FFT mode: preserve sharp peaks when multiple bins map to 1 point,
        // interpolate smoothly at low frequencies where bins are wider than points
        const kLo = this.edgeLo[i] / binHz;
        const kHi = this.edgeHi[i] / binHz;
        if (kHi - kLo > 1.0) {
          const start = Math.max(1, Math.floor(kLo));
          const end = Math.min(binCount - 1, Math.ceil(kHi));
          let maxVal = -140;
          for (let k = start; k <= end; k++) {
            if (floatBins[k] > maxVal) maxVal = floatBins[k];
          }
          rawDb = maxVal;
        } else {
          const kExact = Math.max(1, Math.min(binCount - 1, f / binHz));
          const idx = Math.floor(kExact);
          const frac = kExact - idx;
          const d0 = Number.isFinite(floatBins[idx]) ? floatBins[idx] : -140;
          const d1 = idx + 1 < binCount && Number.isFinite(floatBins[idx + 1]) ? floatBins[idx + 1] : d0;
          rawDb = d0 + (d1 - d0) * frac;
        }
      } else {
        // Exact power-domain fractional-octave integration
        const fLo = f / smoothHalfFactor;
        const fHi = f * smoothHalfFactor;
        const kLo = Math.max(1, fLo / binHz);
        const kHi = Math.min(binCount - 1, fHi / binHz);
        const meanP = this._meanPowerInRange(prefix, binCount, kLo, kHi);
        rawDb = 10 * Math.log10(meanP);
      }

      // Pink RTA compensation (+3.0103 dB/octave anchored at 1 kHz)
      if (isPink) {
        rawDb += 10 * Math.log10(f / 1000);
      }

      // IEC weighting (Z/A/C)
      rawDb += weightingDb(f, this.weighting);

      // Mic calibration subtraction (cal file reports mic sensitivity offset)
      if (this.calibration) {
        rawDb -= sampleCalibrationDb(this.calibration, f);
      }

      // SPL / display reference offset
      rawDb += this.splOffsetDb;

      const clampedDb = Math.max(-120, Math.min(140, rawDb));
      this.liveDb[i] = clampedDb;

      // Exponential power-domain time averaging
      const linP = Math.pow(10, clampedDb / 10);
      if (!this._hasExpInit) {
        this.expPower[i] = linP;
      } else {
        this.expPower[i] += alpha * (linP - this.expPower[i]);
      }
      const smoothed = 10 * Math.log10(Math.max(1e-14, this.expPower[i]));
      this.smoothDb[i] = smoothed;

      // Peak Hold tracks smoothed or live (tracks live for true transient peaks)
      if (clampedDb > this.peakDb[i]) {
        this.peakDb[i] = clampedDb;
      }

      // Infinite linear power average (room response accumulation)
      if (this.infActive) {
        this.infPowerSum[i] += linP;
      }
    }

    if (this.infActive) {
      this.infCount += 1;
      for (let i = 0; i < n; i++) {
        this.avgDb[i] = 10 * Math.log10(Math.max(1e-14, this.infPowerSum[i] / this.infCount));
      }
    }

    // Compute exact 31-band ISO 1/3-octave RTA bars
    const thirdHalf = Math.pow(2, 1 / 6);
    for (let b = 0; b < ISO_THIRD_OCTAVE.length; b++) {
      const fc = ISO_THIRD_OCTAVE[b];
      const kLo = Math.max(1, (fc / thirdHalf) / binHz);
      const kHi = Math.min(binCount - 1, (fc * thirdHalf) / binHz);
      const meanP = this._meanPowerInRange(prefix, binCount, kLo, kHi);
      let bandDb = 10 * Math.log10(meanP);
      if (isPink) bandDb += 10 * Math.log10(fc / 1000);
      bandDb += weightingDb(fc, this.weighting);
      if (this.calibration) bandDb -= sampleCalibrationDb(this.calibration, fc);
      bandDb += this.splOffsetDb;
      const cDb = Math.max(-120, Math.min(140, bandDb));
      this.isoLevelsDb[b] = cDb;
      const bp = Math.pow(10, cDb / 10);
      if (!this._hasExpInit) {
        this.isoPowerAvg[b] = bp;
      } else {
        this.isoPowerAvg[b] += alpha * (bp - this.isoPowerAvg[b]);
      }
      this.isoAvgDb[b] = 10 * Math.log10(Math.max(1e-14, this.isoPowerAvg[b]));
    }

    this._hasExpInit = true;
  }

  // Exact dominant peak frequency using parabolic interpolation on raw FFT bins
  findDominantPeak(floatBins, sampleRate, fftSize) {
    const binHz = sampleRate / fftSize;
    const minBin = Math.max(1, Math.floor(this.fMin / binHz));
    const maxBin = Math.min(floatBins.length - 2, Math.ceil(this.fMax / binHz));
    let bestBin = minBin;
    let bestDb = -140;
    for (let k = minBin; k <= maxBin; k++) {
      if (floatBins[k] > bestDb) {
        bestDb = floatBins[k];
        bestBin = k;
      }
    }
    // Parabolic (quadratic) interpolation in dB domain for sub-Hz frequency accuracy
    let exactBin = bestBin;
    if (bestBin > minBin && bestBin < maxBin) {
      const y0 = floatBins[bestBin - 1];
      const y1 = floatBins[bestBin];
      const y2 = floatBins[bestBin + 1];
      const denom = y0 - 2 * y1 + y2;
      if (Math.abs(denom) > 1e-6) {
        const delta = 0.5 * (y0 - y2) / denom;
        if (Math.abs(delta) <= 1.0) {
          exactBin = bestBin + delta;
        }
      }
    }
    const freq = exactBin * binHz;
    let db = bestDb + weightingDb(freq, this.weighting) + this.splOffsetDb;
    if (this.rtaMode === 'pink') db += 10 * Math.log10(Math.max(1, freq) / 1000);
    if (this.calibration) db -= sampleCalibrationDb(this.calibration, freq);
    return { freq, db, note: freqToNote(freq) };
  }

  // Compute 6-band room balance relative to midrange (500-2000 Hz)
  computeRoomBalance(curve = null) {
    const src = curve || (this.infCount > 5 ? this.avgDb : this.smoothDb);
    const bandMeans = {};
    for (const band of ROOM_BANDS) {
      let sumP = 0;
      let count = 0;
      for (let i = 0; i < this.numPoints; i++) {
        const f = this.freqs[i];
        if (f >= band.lo && f <= band.hi) {
          sumP += Math.pow(10, src[i] / 10);
          count++;
        }
      }
      bandMeans[band.id] = count > 0 ? 10 * Math.log10(Math.max(1e-14, sumP / count)) : -110;
    }
    const midRef = bandMeans.mid;
    return ROOM_BANDS.map((band) => ({
      ...band,
      absDb: bandMeans[band.id],
      relDb: bandMeans[band.id] - midRef
    }));
  }

  // Identify strongest bass room mode peak & deepest null (25 Hz - 280 Hz)
  findRoomModes(curve = null) {
    const src = curve || (this.infCount > 5 ? this.avgDb : this.smoothDb);
    let sumDb = 0;
    let count = 0;
    let peakIdx = -1;
    let peakVal = -140;
    let nullIdx = -1;
    let nullVal = 140;
    for (let i = 0; i < this.numPoints; i++) {
      const f = this.freqs[i];
      if (f >= 25 && f <= 280) {
        const v = src[i];
        sumDb += v;
        count++;
        if (v > peakVal) { peakVal = v; peakIdx = i; }
        if (v < nullVal) { nullVal = v; nullIdx = i; }
      }
    }
    if (count === 0) return null;
    const meanBass = sumDb / count;
    return {
      meanBass,
      peak: peakIdx >= 0 ? { freq: this.freqs[peakIdx], db: peakVal, delta: peakVal - meanBass } : null,
      nullDip: nullIdx >= 0 ? { freq: this.freqs[nullIdx], db: nullVal, delta: nullVal - meanBass } : null
    };
  }
}

// ---------------------------------------------------------------------------
// Reference Signal Generators (Paul Kellet Pink Noise, White, Sine, Log Sweep)
// ---------------------------------------------------------------------------
export function createPinkNoiseBuffer(audioCtx, durationSec = 10) {
  const sampleRate = audioCtx.sampleRate;
  const length = Math.floor(sampleRate * durationSec);
  const buffer = audioCtx.createBuffer(1, length, sampleRate);
  const data = buffer.getChannelData(0);

  // Paul Kellet's refined 7-stage pink noise filter (±0.05 dB, 20 Hz - 20 kHz)
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  // Warm up filter so loop boundary has steady-state bass energy
  for (let i = 0; i < 4096; i++) {
    const w = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.96900 * b2 + w * 0.1538520;
    b3 = 0.86650 * b3 + w * 0.3104856;
    b4 = 0.55000 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.0168980;
    b6 = w * 0.115926;
  }
  let rmsSum = 0;
  for (let i = 0; i < length; i++) {
    const w = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.96900 * b2 + w * 0.1538520;
    b3 = 0.86650 * b3 + w * 0.3104856;
    b4 = 0.55000 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.0168980;
    const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
    b6 = w * 0.115926;
    data[i] = pink;
    rmsSum += pink * pink;
  }
  // Normalize to -12 dBFS RMS with short crossfade at loop seam
  const rms = Math.sqrt(rmsSum / length) || 1;
  const targetRms = Math.pow(10, -12 / 20);
  const scale = targetRms / rms;
  for (let i = 0; i < length; i++) {
    data[i] = Math.max(-0.98, Math.min(0.98, data[i] * scale));
  }
  const fade = Math.min(1024, Math.floor(length / 20));
  for (let i = 0; i < fade; i++) {
    const g = i / fade;
    data[i] = data[i] * g + data[length - fade + i] * (1 - g);
  }
  return buffer;
}

export function createWhiteNoiseBuffer(audioCtx, durationSec = 8) {
  const sampleRate = audioCtx.sampleRate;
  const length = Math.floor(sampleRate * durationSec);
  const buffer = audioCtx.createBuffer(1, length, sampleRate);
  const data = buffer.getChannelData(0);
  const amp = Math.pow(10, -12 / 20) * Math.sqrt(3); // -12 dBFS RMS
  for (let i = 0; i < length; i++) {
    data[i] = (Math.random() * 2 - 1) * amp;
  }
  return buffer;
}

export function createLogSweepBuffer(audioCtx, fStart = 20, fEnd = 20000, durationSec = 10) {
  const sampleRate = audioCtx.sampleRate;
  const length = Math.floor(sampleRate * durationSec);
  const buffer = audioCtx.createBuffer(1, length, sampleRate);
  const data = buffer.getChannelData(0);
  const k = Math.log(fEnd / fStart);
  const amp = Math.pow(10, -10 / 20);
  const fadeSamples = Math.floor(sampleRate * 0.05);
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    const phase = (2 * Math.PI * fStart * durationSec / k) * (Math.exp((k * t) / durationSec) - 1);
    let env = 1;
    if (i < fadeSamples) env = 0.5 * (1 - Math.cos(Math.PI * i / fadeSamples));
    else if (i > length - fadeSamples) env = 0.5 * (1 - Math.cos(Math.PI * (length - i) / fadeSamples));
    data[i] = Math.sin(phase) * amp * env;
  }
  return buffer;
}
