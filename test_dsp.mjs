// Automated frequency & acoustic accuracy verification for ROOM RTA DSP engine
import assert from 'node:assert/strict';
import {
  SpectrumProcessor,
  weightingDb,
  parseCalibrationFile,
  sampleCalibrationDb,
  freqToNote,
  acousticWavelength
} from './dsp.js';

const SAMPLE_RATE = 48000;
const FFT_SIZE = 16384;
const BIN_COUNT = FFT_SIZE / 2;
const BIN_HZ = SAMPLE_RATE / FFT_SIZE;

// 1. Test IEC 61672-1 A & C Weighting standard checkpoints
assert.ok(Math.abs(weightingDb(1000, 'A')) < 0.01, 'A-weight @ 1 kHz must be 0 dB');
assert.ok(Math.abs(weightingDb(1000, 'C')) < 0.01, 'C-weight @ 1 kHz must be 0 dB');
assert.ok(Math.abs(weightingDb(100, 'A') - (-19.14)) < 0.15, 'A-weight @ 100 Hz ~ -19.14 dB');
assert.ok(Math.abs(weightingDb(20, 'A') - (-50.5)) < 0.25, 'A-weight @ 20 Hz ~ -50.5 dB');
assert.ok(Math.abs(weightingDb(100, 'C') - (-0.3)) < 0.15, 'C-weight @ 100 Hz ~ -0.3 dB');
assert.equal(weightingDb(50, 'Z'), 0, 'Z-weight must be 0 dB');

// 2. Test sub-Hz dominant frequency accuracy with synthetic Hann-windowed sine lobes
function synthSineBins(targetHz, peakDb = -12) {
  const bins = new Float32Array(BIN_COUNT).fill(-120);
  const kExact = targetHz / BIN_HZ;
  const k0 = Math.round(kExact);
  // Hann window main lobe shape approximated accurately near peak
  for (let dk = -3; dk <= 3; dk++) {
    const k = k0 + dk;
    if (k < 1 || k >= BIN_COUNT) continue;
    const d = k - kExact;
    // Hann DTFT magnitude: sinc(d) / (1 - d^2)
    let mag;
    if (Math.abs(d) < 1e-6) mag = 1;
    else if (Math.abs(Math.abs(d) - 1) < 1e-6) mag = 0.5;
    else mag = Math.abs(Math.sin(Math.PI * d) / (Math.PI * d * (1 - d * d)));
    bins[k] = peakDb + 20 * Math.log10(Math.max(1e-6, mag));
  }
  return bins;
}

const proc = new SpectrumProcessor(512);
proc.rtaMode = 'fft';
proc.smoothOct = 0;
for (const testHz of [63.5, 440.0, 1000.0, 3150.2, 12345.6]) {
  const bins = synthSineBins(testHz, -10);
  const pk = proc.findDominantPeak(bins, SAMPLE_RATE, FFT_SIZE);
  const errHz = Math.abs(pk.freq - testHz);
  assert.ok(errHz < 0.35, `Frequency error too large at ${testHz} Hz: got ${pk.freq.toFixed(3)} Hz (err ${errHz.toFixed(3)} Hz)`);
}

// 3. Test Pink Noise flatness in Pink RTA (+3 dB/oct) mode
const pinkProc = new SpectrumProcessor(512);
pinkProc.rtaMode = 'pink';
pinkProc.smoothOct = 12;
pinkProc.avgTimeMs = 0;
const pinkBins = new Float32Array(BIN_COUNT);
for (let k = 1; k < BIN_COUNT; k++) {
  const f = k * BIN_HZ;
  // Ideal pink noise power spectral density is proportional to 1/f (-3.0103 dB/octave)
  pinkBins[k] = -40 - 10 * Math.log10(f / 1000);
}
pinkProc.processFrame(pinkBins, SAMPLE_RATE, FFT_SIZE, 1 / 60);
let minPink = 999, maxPink = -999;
for (let i = 0; i < pinkProc.numPoints; i++) {
  const f = pinkProc.freqs[i];
  if (f >= 40 && f <= 16000) {
    minPink = Math.min(minPink, pinkProc.smoothDb[i]);
    maxPink = Math.max(maxPink, pinkProc.smoothDb[i]);
  }
}
const pinkRipple = maxPink - minPink;
assert.ok(pinkRipple < 0.25, `Pink RTA flatness failed: ripple = ${pinkRipple.toFixed(3)} dB`);

// 4. Test Room Mode Peak & Null detection (simulate +9 dB axial mode at 63 Hz and -8 dB null at 126 Hz)
const roomBins = new Float32Array(pinkBins);
for (let k = 1; k < BIN_COUNT; k++) {
  const f = k * BIN_HZ;
  const peakBoost = 9.0 * Math.exp(-Math.pow((f - 63) / 4.5, 2));
  const nullCut = -8.5 * Math.exp(-Math.pow((f - 126) / 7.0, 2));
  roomBins[k] += peakBoost + nullCut;
}
pinkProc.resetAverages();
pinkProc.processFrame(roomBins, SAMPLE_RATE, FFT_SIZE, 1 / 60);
const modes = pinkProc.findRoomModes();
assert.ok(Math.abs(modes.peak.freq - 63) < 2.5, `Expected bass mode peak near 63 Hz, got ${modes.peak.freq.toFixed(1)} Hz`);
assert.ok(Math.abs(modes.nullDip.freq - 126) < 4.0, `Expected bass null near 126 Hz, got ${modes.nullDip.freq.toFixed(1)} Hz`);

// 5. Test Mic Calibration (.cal) parsing & subtraction
const calText = `* UMIK-1 Calibration Example
20.0  -3.0
100.0  0.0
1000.0 0.0
10000.0 +4.0
20000.0 +2.0
`;
const cal = parseCalibrationFile(calText, 'umik1.cal');
assert.equal(cal.points.length, 5);
assert.ok(Math.abs(sampleCalibrationDb(cal, 1000)) < 0.01);
assert.ok(Math.abs(sampleCalibrationDb(cal, 3162.28) - 2.0) < 0.15, 'Log interpolation midpoint between 1k and 10k should be ~+2.0 dB');

// 6. Musical note & acoustic wavelength sanity
assert.equal(freqToNote(440).name, 'A4');
const wl = acousticWavelength(68.6);
assert.ok(Math.abs(wl.halfM - 2.5) < 0.05);

console.log('ALL DSP ACCURACY TESTS PASSED:', {
  binHz: Number(BIN_HZ.toFixed(3)),
  pinkFlatnessRippleDb: Number(pinkRipple.toFixed(4)),
  detectedBassModeHz: Number(modes.peak.freq.toFixed(1)),
  detectedBassNullHz: Number(modes.nullDip.freq.toFixed(1))
});
