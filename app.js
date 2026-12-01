// ROOM RTA — Main Application Controller (Audio Capture, Generator, Snapshots, UI)
import {
  SpectrumProcessor,
  parseCalibrationFile,
  createPinkNoiseBuffer,
  createWhiteNoiseBuffer,
  createLogSweepBuffer,
  formatFreq,
  acousticWavelength
} from './dsp.js';
import { SpectrumRenderer } from './renderer.js';

const SNAPSHOT_COLORS = ['#ff6b9d', '#b68aff', '#ffd166', '#4dd0e1', '#ff8a65', '#9ccc65'];

const $ = (id) => document.getElementById(id);

const state = {
  audioCtx: null,
  analyser: null,
  mediaStream: null,
  micSource: null,
  fftSize: 16384,
  floatBins: null,
  timeBuf: null,
  sourceMode: 'idle', // 'idle' | 'mic' | 'self-test'
  selectedDeviceId: 'default',
  frozen: false,
  // Test signal generator
  genPlaying: false,
  genType: 'pink', // 'pink' | 'sweep' | 'sine' | 'white'
  genGainDb: -18,
  sineFreq: 1000,
  genNode: null,
  genGainNode: null,
  // Snapshots
  snapshots: [],
  snapshotSeq: 1,
  // Timing
  lastFrameTime: performance.now(),
  lastUiUpdate: 0
};

const processor = new SpectrumProcessor(512);
const renderer = new SpectrumRenderer($('webgl-canvas'), $('hud-canvas'), 512);

// ---------------------------------------------------------------------------
// Toast helper
// ---------------------------------------------------------------------------
let toastTimer = null;
function showToast(msg, durationMs = 2400) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), durationMs);
}

function showStartError(msg) {
  const el = $('start-error');
  el.textContent = msg;
  el.style.display = 'block';
}

// ---------------------------------------------------------------------------
// AudioContext & AnalyserNode Setup
// ---------------------------------------------------------------------------
function ensureAudioEngine() {
  if (!state.audioCtx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    state.audioCtx = new AudioCtx({ latencyHint: 'interactive' });
  }
  if (state.audioCtx.state === 'suspended') {
    state.audioCtx.resume();
  }
  if (!state.analyser) {
    state.analyser = state.audioCtx.createAnalyser();
    // CRITICAL: disable Web Audio's built-in exponential bin smoothing so our
    // DSP processor performs exact linear-power-domain time averaging instead.
    state.analyser.smoothingTimeConstant = 0.0;
    // Connect analyser through a zero-gain sink to destination so Chromium/WebKit
    // always pulls samples through the graph without outputting audio/feedback.
    state.silentSink = state.audioCtx.createGain();
    state.silentSink.gain.value = 0.0;
    state.analyser.connect(state.silentSink);
    state.silentSink.connect(state.audioCtx.destination);
    applyFftSize(state.fftSize);
  }
  if (!state.genGainNode) {
    state.genGainNode = state.audioCtx.createGain();
    state.genGainNode.gain.value = Math.pow(10, state.genGainDb / 20);
  }
}

function applyFftSize(size) {
  state.fftSize = size;
  if (state.analyser) {
    state.analyser.fftSize = size;
    state.floatBins = new Float32Array(state.analyser.frequencyBinCount);
    state.timeBuf = new Float32Array(size);
  }
  updateHeaderMeta();
}

function updateHeaderMeta() {
  const sr = state.audioCtx ? state.audioCtx.sampleRate : 48000;
  const binHz = (sr / state.fftSize).toFixed(2);
  const modeTag = state.sourceMode === 'mic'
    ? 'MIC LIVE'
    : state.sourceMode === 'self-test'
      ? 'SELF-TEST'
      : 'IDLE';
  $('sample-meta').textContent = `${modeTag} · ${(sr / 1000).toFixed(1)} kHz · FFT ${state.fftSize} (${binHz} Hz/bin)`;
}

// ---------------------------------------------------------------------------
// Microphone Capture (Raw / Measurement Constraints)
// ---------------------------------------------------------------------------
async function enumerateAudioInputs() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const inputs = devices.filter((d) => d.kind === 'audioinput');
    const sel = $('sel-device');
    const prev = sel.value;
    sel.innerHTML = '';
    if (inputs.length === 0) {
      const opt = document.createElement('option');
      opt.value = 'default';
      opt.textContent = 'Default Microphone / Audio Input';
      sel.appendChild(opt);
      return;
    }
    inputs.forEach((dev, i) => {
      const opt = document.createElement('option');
      opt.value = dev.deviceId;
      opt.textContent = dev.label || `Audio Input ${i + 1}`;
      sel.appendChild(opt);
    });
    if ([...sel.options].some((o) => o.value === prev)) {
      sel.value = prev;
    }
    state.selectedDeviceId = sel.value;
  } catch (err) {
    console.warn('Device enumeration failed:', err);
  }
}

function stopMicStream() {
  if (state.micSource) {
    try { state.micSource.disconnect(); } catch (_) {}
    state.micSource = null;
  }
  if (state.mediaStream) {
    state.mediaStream.getTracks().forEach((t) => t.stop());
    state.mediaStream = null;
  }
}

async function startMicrophone(deviceId = state.selectedDeviceId) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    const msg = 'Microphone API unavailable. Open via http://localhost or https:// (secure context required).';
    showStartError(msg);
    showToast(msg, 4000);
    return false;
  }
  try {
    ensureAudioEngine();
    stopMicStream();

    // Disconnect self-test loopback from analyser if active
    if (state.sourceMode === 'self-test') {
      reconnectGeneratorRouting('speakers');
    }

    const audioConstraints = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      // Legacy Chromium flags to ensure raw uncolored mic capture
      googEchoCancellation: false,
      googAutoGainControl: false,
      googNoiseSuppression: false,
      googHighpassFilter: false
    };
    if (deviceId && deviceId !== 'default') {
      audioConstraints.deviceId = { exact: deviceId };
    }

    const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
    state.mediaStream = stream;
    state.micSource = state.audioCtx.createMediaStreamSource(stream);
    state.micSource.connect(state.analyser);
    state.sourceMode = 'mic';

    // Inspect applied track settings for transparency
    const track = stream.getAudioTracks()[0];
    const settings = track.getSettings ? track.getSettings() : {};
    const aec = settings.echoCancellation === false ? 'OFF' : String(settings.echoCancellation ?? 'n/a');
    const ns = settings.noiseSuppression === false ? 'OFF' : String(settings.noiseSuppression ?? 'n/a');
    const agc = settings.autoGainControl === false ? 'OFF' : String(settings.autoGainControl ?? 'n/a');
    const rawOk = settings.echoCancellation === false && settings.noiseSuppression === false && settings.autoGainControl === false;

    $('audio-diag').innerHTML =
      `<div><strong>${track.label || 'Active Input'}</strong></div>` +
      `<div>SR: ${state.audioCtx.sampleRate} Hz · Ch: ${settings.channelCount || 1}</div>` +
      `<div class="${rawOk ? 'ok' : 'warn'}">RAW DSP: AEC=${aec} · NS=${ns} · AGC=${agc}</div>`;

    $('status-dot').classList.add('live');
    $('btn-mic-toggle').textContent = 'STOP MIC';
    $('btn-mic-toggle').classList.remove('green');
    $('btn-mic-toggle').classList.add('rose', 'active');
    $('btn-loopback').classList.remove('active');
    $('start-overlay').classList.add('hidden');

    processor.resetAverages();
    renderer.resetWaterfall();
    await enumerateAudioInputs();
    if (settings.deviceId) {
      $('sel-device').value = settings.deviceId;
      state.selectedDeviceId = settings.deviceId;
    }
    updateHeaderMeta();
    showToast('Raw microphone capture active');
    return true;
  } catch (err) {
    const msg = `Mic error (${err.name || 'Error'}): ${err.message || err}`;
    showStartError(msg);
    $('audio-diag').innerHTML = `<span class="warn">${msg}</span>`;
    showToast(msg, 4000);
    return false;
  }
}

function stopAllSources() {
  stopMicStream();
  stopGenerator();
  state.sourceMode = 'idle';
  $('status-dot').classList.remove('live', 'clip');
  $('btn-mic-toggle').textContent = 'START MIC';
  $('btn-mic-toggle').classList.remove('rose', 'active');
  $('btn-mic-toggle').classList.add('green');
  $('btn-loopback').classList.remove('active');
  updateHeaderMeta();
}

// ---------------------------------------------------------------------------
// Built-In Reference Signal Generator (Speakers or Internal Self-Test Loopback)
// ---------------------------------------------------------------------------
function reconnectGeneratorRouting(target) {
  if (!state.genGainNode || !state.audioCtx) return;
  try { state.genGainNode.disconnect(); } catch (_) {}
  if (target === 'loopback') {
    state.genGainNode.connect(state.analyser);
  } else {
    state.genGainNode.connect(state.audioCtx.destination);
  }
}

function startGenerator(loopback = false) {
  ensureAudioEngine();
  stopGenerator(true);

  const ctx = state.audioCtx;
  state.genGainNode.gain.setValueAtTime(Math.pow(10, state.genGainDb / 20), ctx.currentTime);
  reconnectGeneratorRouting(loopback ? 'loopback' : 'speakers');

  let node;
  if (state.genType === 'sine') {
    node = ctx.createOscillator();
    node.type = 'sine';
    node.frequency.setValueAtTime(state.sineFreq, ctx.currentTime);
    node.connect(state.genGainNode);
    node.start();
  } else {
    node = ctx.createBufferSource();
    if (state.genType === 'pink') {
      node.buffer = createPinkNoiseBuffer(ctx, 10);
    } else if (state.genType === 'white') {
      node.buffer = createWhiteNoiseBuffer(ctx, 8);
    } else {
      node.buffer = createLogSweepBuffer(ctx, 20, 20000, 10);
    }
    node.loop = true;
    node.connect(state.genGainNode);
    node.start();
  }

  state.genNode = node;
  state.genPlaying = true;
  $('btn-gen-toggle').textContent = 'STOP SIGNAL';
  $('btn-gen-toggle').classList.add('active');
  $('gen-state').textContent = loopback ? 'LOOPBACK' : 'SPEAKERS';
  $('gen-state').style.color = loopback ? '#38e8ff' : '#3ee89c';
}

function stopGenerator(silent = false) {
  if (state.genNode) {
    try { state.genNode.stop(); } catch (_) {}
    try { state.genNode.disconnect(); } catch (_) {}
    state.genNode = null;
  }
  state.genPlaying = false;
  if (!silent) {
    $('btn-gen-toggle').textContent = 'PLAY SIGNAL';
    $('btn-gen-toggle').classList.remove('active');
    $('gen-state').textContent = 'OFF';
    $('gen-state').style.color = 'var(--text-muted)';
  }
}

function startSelfTestLoopback() {
  ensureAudioEngine();
  stopMicStream();
  state.sourceMode = 'self-test';
  startGenerator(true);

  $('status-dot').classList.add('live');
  $('btn-mic-toggle').textContent = 'START MIC';
  $('btn-mic-toggle').classList.remove('rose', 'active');
  $('btn-mic-toggle').classList.add('green');
  $('btn-loopback').classList.add('active');
  $('start-overlay').classList.add('hidden');
  $('audio-diag').innerHTML =
    `<div class="ok">INTERNAL LOOPBACK ACTIVE</div>` +
    `<div>Signal routed directly into FFT (silent on speakers). Use Pink Noise or Sine to verify frequency accuracy.</div>`;

  processor.resetAverages();
  renderer.resetWaterfall();
  updateHeaderMeta();
  showToast(`Self-test loopback (${state.genType.toUpperCase()})`);
}

// ---------------------------------------------------------------------------
// Reference Snapshots & CSV Export
// ---------------------------------------------------------------------------
function captureSnapshot() {
  const src = processor.infCount > 3 ? processor.avgDb : processor.smoothDb;
  const id = `ref-${Date.now()}`;
  const color = SNAPSHOT_COLORS[(state.snapshotSeq - 1) % SNAPSHOT_COLORS.length];
  const tag = processor.infCount > 3 ? `Pos ${state.snapshotSeq} (Avg)` : `Pos ${state.snapshotSeq}`;
  state.snapshotSeq += 1;
  state.snapshots.push({
    id,
    name: tag,
    color,
    visible: true,
    values: new Float32Array(src)
  });
  renderSnapshotList();
  showToast(`Saved reference: ${tag}`);
}

function renderSnapshotList() {
  const list = $('ref-list');
  if (state.snapshots.length === 0) {
    list.innerHTML = '<div class="status-box">Click <strong>+ REF</strong> to save this room position for A/B overlay or Delta view.</div>';
    return;
  }
  list.innerHTML = '';
  for (const snap of state.snapshots) {
    const isDelta = renderer.deltaRef && renderer.deltaRef.id === snap.id;
    const row = document.createElement('div');
    row.className = `ref-item${isDelta ? ' active-delta' : ''}`;
    row.innerHTML = `
      <span class="ref-swatch" style="background:${snap.color};"></span>
      <span class="ref-name" title="${snap.name}">${snap.name}</span>
      <div class="ref-actions">
        <button type="button" data-act="vis">${snap.visible ? 'ON' : 'OFF'}</button>
        <button type="button" data-act="delta" title="Show Live minus this Ref around 0 dB">${isDelta ? 'Δ ON' : 'Δ'}</button>
        <button type="button" data-act="del">×</button>
      </div>
    `;
    row.querySelector('[data-act="vis"]').addEventListener('click', () => {
      snap.visible = !snap.visible;
      renderSnapshotList();
    });
    row.querySelector('[data-act="delta"]').addEventListener('click', () => {
      renderer.deltaRef = isDelta ? null : snap;
      renderSnapshotList();
      showToast(renderer.deltaRef ? `Delta comparison vs ${snap.name}` : 'Delta comparison OFF');
    });
    row.querySelector('[data-act="del"]').addEventListener('click', () => {
      if (renderer.deltaRef && renderer.deltaRef.id === snap.id) renderer.deltaRef = null;
      state.snapshots = state.snapshots.filter((s) => s.id !== snap.id);
      renderSnapshotList();
    });
    list.appendChild(row);
  }
}

function exportCsv() {
  const cols = ['Freq_Hz', 'Live_dB', 'Smoothed_dB', 'Peak_dB'];
  if (processor.infCount > 0) cols.push('RoomAvg_dB');
  for (const s of state.snapshots) cols.push(s.name.replace(/[^a-zA-Z0-9_-]/g, '_'));
  const lines = [cols.join(',')];
  for (let i = 0; i < processor.numPoints; i++) {
    const row = [
      processor.freqs[i].toFixed(2),
      processor.liveDb[i].toFixed(2),
      processor.smoothDb[i].toFixed(2),
      processor.peakDb[i].toFixed(2)
    ];
    if (processor.infCount > 0) row.push(processor.avgDb[i].toFixed(2));
    for (const s of state.snapshots) row.push(s.values[i].toFixed(2));
    lines.push(row.join(','));
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `room-rta-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast('Exported frequency response CSV');
}

// ---------------------------------------------------------------------------
// UI Event Wiring
// ---------------------------------------------------------------------------
function setView(view) {
  renderer.setViewMode(view);
  document.querySelectorAll('#view-seg button').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === view);
  });
}

function toggleRoomAvg() {
  processor.infActive = !processor.infActive;
  if (processor.infActive) {
    processor.resetInfiniteAverage();
    showToast('Accumulating infinite room average — hold steady for 5–10s');
  } else {
    showToast(`Room average locked (${processor.infCount} frames)`);
  }
  $('btn-avg').classList.toggle('active', processor.infActive);
  $('btn-avg').textContent = processor.infActive ? 'LOCK AVG' : 'AVG ROOM';
}

function toggleFreeze() {
  state.frozen = !state.frozen;
  $('btn-freeze').classList.toggle('active', state.frozen);
  $('btn-freeze').textContent = state.frozen ? 'UNFREEZE' : 'FREEZE';
  showToast(state.frozen ? 'Display frozen' : 'Display live');
}

function toggleFullscreen() {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.().catch(() => {});
  } else {
    document.exitFullscreen?.().catch(() => {});
  }
}

function wireUI() {
  // Startup overlay
  $('btn-start-mic').addEventListener('click', () => startMicrophone());
  $('btn-start-selftest').addEventListener('click', () => startSelfTestLoopback());

  // Topbar
  document.querySelectorAll('#view-seg button').forEach((btn) => {
    btn.addEventListener('click', () => setView(btn.dataset.view));
  });
  $('btn-avg').addEventListener('click', toggleRoomAvg);
  $('btn-snap').addEventListener('click', captureSnapshot);
  $('btn-freeze').addEventListener('click', toggleFreeze);
  $('btn-reset').addEventListener('click', () => {
    processor.resetPeaks();
    processor.resetInfiniteAverage();
    renderer.resetWaterfall();
    showToast('Peaks & room average cleared');
  });
  $('btn-drawer').addEventListener('click', () => {
    const drawer = $('drawer');
    const collapsed = drawer.classList.toggle('collapsed');
    renderer.drawerOpen = !collapsed;
    $('btn-drawer').classList.toggle('active', !collapsed);
  });
  $('btn-fullscreen').addEventListener('click', toggleFullscreen);
  document.addEventListener('fullscreenchange', () => {
    $('btn-fullscreen').classList.toggle('active', Boolean(document.fullscreenElement));
  });

  // Audio input drawer controls
  $('btn-refresh-dev').addEventListener('click', async () => {
    await enumerateAudioInputs();
    showToast('Audio inputs rescanned');
  });
  $('sel-device').addEventListener('change', (e) => {
    state.selectedDeviceId = e.target.value;
    if (state.sourceMode === 'mic') startMicrophone(state.selectedDeviceId);
  });
  $('btn-mic-toggle').addEventListener('click', () => {
    if (state.sourceMode === 'mic') stopAllSources();
    else startMicrophone(state.selectedDeviceId);
  });
  $('btn-loopback').addEventListener('click', () => {
    if (state.sourceMode === 'self-test') stopAllSources();
    else startSelfTestLoopback();
  });

  // Analyzer settings
  document.querySelectorAll('#rta-mode-seg button').forEach((btn) => {
    btn.addEventListener('click', () => {
      processor.rtaMode = btn.dataset.mode;
      processor.resetAverages();
      document.querySelectorAll('#rta-mode-seg button').forEach((b) => b.classList.toggle('active', b === btn));
      showToast(processor.rtaMode === 'pink' ? 'Pink RTA (+3 dB/oct room mode)' : 'Flat FFT mode (sine / white noise)');
    });
  });

  $('sel-fft').addEventListener('change', (e) => {
    applyFftSize(parseInt(e.target.value, 10));
    processor.resetAverages();
  });

  $('sel-smooth').addEventListener('change', (e) => {
    processor.smoothOct = parseInt(e.target.value, 10);
    processor.resetAverages();
  });

  document.querySelectorAll('#weight-seg button').forEach((btn) => {
    btn.addEventListener('click', () => {
      processor.weighting = btn.dataset.w;
      processor.resetAverages();
      document.querySelectorAll('#weight-seg button').forEach((b) => b.classList.toggle('active', b === btn));
    });
  });

  $('sel-range').addEventListener('change', (e) => {
    const [lo, hi] = e.target.value.split('-').map(Number);
    renderer.fMin = lo;
    renderer.fMax = hi;
    processor.setFrequencyRange(lo, hi);
    // Clear incompatible snapshots when axis range changes
    if (state.snapshots.length > 0) {
      state.snapshots = [];
      renderer.deltaRef = null;
      renderSnapshotList();
    }
  });

  $('rng-avgtime').addEventListener('input', (e) => {
    processor.avgTimeMs = Number(e.target.value);
    $('val-avgtime').textContent = processor.avgTimeMs === 0 ? 'Instant' : `${processor.avgTimeMs} ms`;
  });

  $('rng-dbmax').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    renderer.dbMax = Math.max(renderer.dbMin + 20, v);
    $('rng-dbmax').value = renderer.dbMax;
    $('val-dbmax').textContent = `${renderer.dbMax}`;
  });

  $('rng-dbmin').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    renderer.dbMin = Math.min(renderer.dbMax - 20, v);
    $('rng-dbmin').value = renderer.dbMin;
    $('val-dbmin').textContent = `${renderer.dbMin}`;
  });

  $('rng-sploff').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    const prev = processor.splOffsetDb;
    processor.splOffsetDb = v;
    $('val-sploff').textContent = v === 0 ? '0 dB' : `${v > 0 ? '+' : ''}${v} dB`;
    // Automatically shift viewport window when user applies SPL calibration offset
    const delta = v - prev;
    renderer.dbMax = Math.min(130, Math.max(-40, renderer.dbMax + delta));
    renderer.dbMin = Math.min(70, Math.max(-120, renderer.dbMin + delta));
    $('rng-dbmax').value = renderer.dbMax;
    $('val-dbmax').textContent = `${renderer.dbMax}`;
    $('rng-dbmin').value = renderer.dbMin;
    $('val-dbmin').textContent = `${renderer.dbMin}`;
    processor.resetAverages();
  });

  // Overlays & Calibration
  $('chk-bars').addEventListener('change', (e) => { renderer.showBars = e.target.checked; });
  $('chk-peak').addEventListener('change', (e) => { renderer.showPeak = e.target.checked; });
  $('chk-modes').addEventListener('change', (e) => { renderer.showModes = e.target.checked; });
  $('sel-target').addEventListener('change', (e) => { renderer.targetMode = e.target.value; });

  $('btn-load-cal').addEventListener('click', () => $('file-cal').click());
  $('file-cal').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      processor.calibration = parseCalibrationFile(text, file.name);
      processor.resetAverages();
      $('cal-status').textContent = `${file.name} (${processor.calibration.points.length} pts)`;
      showToast(`Loaded mic calibration: ${file.name}`);
    } catch (err) {
      showToast(err.message, 4000);
    }
    e.target.value = '';
  });
  $('btn-clear-cal').addEventListener('click', () => {
    processor.calibration = null;
    processor.resetAverages();
    $('cal-status').textContent = 'None';
    showToast('Mic calibration cleared');
  });

  // Signal Generator
  $('sel-gen-type').addEventListener('change', (e) => {
    state.genType = e.target.value;
    $('sine-controls').style.display = state.genType === 'sine' ? 'flex' : 'none';
    if (state.genPlaying) {
      startGenerator(state.sourceMode === 'self-test');
    }
  });
  $('btn-gen-toggle').addEventListener('click', () => {
    if (state.genPlaying) {
      stopGenerator();
    } else {
      startGenerator(state.sourceMode === 'self-test');
    }
  });
  $('rng-gengain').addEventListener('input', (e) => {
    state.genGainDb = Number(e.target.value);
    $('val-gengain').textContent = `${state.genGainDb} dBFS`;
    if (state.genGainNode && state.audioCtx) {
      state.genGainNode.gain.setTargetAtTime(Math.pow(10, state.genGainDb / 20), state.audioCtx.currentTime, 0.02);
    }
  });
  $('rng-sinefreq').addEventListener('input', (e) => {
    state.sineFreq = Number(e.target.value);
    $('val-sinefreq').textContent = formatFreq(state.sineFreq);
    if (state.genPlaying && state.genType === 'sine' && state.genNode?.frequency) {
      state.genNode.frequency.setTargetAtTime(state.sineFreq, state.audioCtx.currentTime, 0.015);
    }
  });
  document.querySelectorAll('.sine-preset').forEach((btn) => {
    btn.addEventListener('click', () => {
      const hz = Number(btn.dataset.hz);
      state.sineFreq = hz;
      $('rng-sinefreq').value = hz;
      $('val-sinefreq').textContent = formatFreq(hz);
      if (state.genPlaying && state.genType === 'sine' && state.genNode?.frequency) {
        state.genNode.frequency.setTargetAtTime(hz, state.audioCtx.currentTime, 0.015);
      }
    });
  });

  $('btn-export-csv').addEventListener('click', exportCsv);

  // Pointer / touch crosshair on stage
  const stage = $('stage');
  stage.addEventListener('pointermove', (e) => {
    renderer.pointer.active = true;
    renderer.pointer.x = e.clientX;
    renderer.pointer.y = e.clientY;
  });
  stage.addEventListener('pointerdown', (e) => {
    renderer.pointer.active = true;
    renderer.pointer.x = e.clientX;
    renderer.pointer.y = e.clientY;
  });
  stage.addEventListener('pointerleave', () => {
    renderer.pointer.active = false;
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (e.target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
    if (e.key === '1') setView('rta');
    else if (e.key === '2') setView('waterfall');
    else if (e.key === '3') setView('ribbon');
    else if (e.key === ' ') { e.preventDefault(); toggleFreeze(); }
    else if (e.key.toLowerCase() === 'a') toggleRoomAvg();
    else if (e.key.toLowerCase() === 's') captureSnapshot();
    else if (e.key.toLowerCase() === 'r') {
      processor.resetPeaks();
      processor.resetInfiniteAverage();
      renderer.resetWaterfall();
      showToast('Peaks & room average cleared');
    } else if (e.key.toLowerCase() === 'f') {
      toggleFullscreen();
    } else if (e.key.toLowerCase() === 'h') {
      renderer.hudHidden = !renderer.hudHidden;
      document.body.classList.toggle('hud-hidden', renderer.hudHidden);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      $('btn-drawer').click();
    }
  });

  window.addEventListener('resize', () => {
    renderer.resize(window.innerWidth, window.innerHeight);
  });
}

// ---------------------------------------------------------------------------
// Telemetry & Animation Loop (60 fps)
// ---------------------------------------------------------------------------
function updateTelemetry(peakInfo, rmsDb, clipped) {
  // VU meter
  const pct = Math.max(0, Math.min(100, ((rmsDb + 72) / 72) * 100));
  $('vu-fill').style.width = `${pct.toFixed(1)}%`;
  $('vu-val').textContent = rmsDb <= -95 ? '-∞ dB' : `${rmsDb.toFixed(1)} dB`;
  $('status-dot').classList.toggle('clip', clipped);

  // Dominant peak
  if (peakInfo && peakInfo.db > processor.splOffsetDb - 95) {
    $('m-peak').textContent = `${formatFreq(peakInfo.freq)} (${peakInfo.note.name})`;
  } else {
    $('m-peak').textContent = '-- Hz';
  }

  // Room modes (25-280 Hz)
  const modes = processor.findRoomModes();
  if (modes && modes.peak && modes.peak.db > renderer.dbMin + 10) {
    const wl = acousticWavelength(modes.peak.freq);
    $('m-mode-peak').textContent = `${formatFreq(modes.peak.freq)} (+${modes.peak.delta.toFixed(1)} dB · ${wl.halfFt.toFixed(1)}ft)`;
  } else {
    $('m-mode-peak').textContent = '--';
  }
  if (modes && modes.nullDip && modes.peak && modes.peak.db > renderer.dbMin + 12) {
    $('m-mode-null').textContent = `${formatFreq(modes.nullDip.freq)} (${modes.nullDip.delta.toFixed(1)} dB)`;
  } else {
    $('m-mode-null').textContent = '--';
  }

  // Room avg frame counter
  if (processor.infActive) {
    $('m-avg-info').textContent = `ACCUM ${processor.infCount}f`;
  } else if (processor.infCount > 0) {
    $('m-avg-info').textContent = `LOCKED ${processor.infCount}f`;
  } else {
    $('m-avg-info').textContent = 'OFF';
  }

  // 6-band room balance relative to midrange
  const balance = processor.computeRoomBalance();
  for (const b of balance) {
    const pill = document.querySelector(`.band-pill[data-band="${b.id}"]`);
    if (!pill) continue;
    const valEl = pill.querySelector('.b-val');
    pill.classList.remove('hot', 'peak', 'dip', 'flat');
    if (b.absDb <= -102) {
      valEl.textContent = '--';
      continue;
    }
    const rel = b.relDb;
    valEl.textContent = `${rel >= 0 ? '+' : ''}${rel.toFixed(1)}`;
    if (Math.abs(rel) <= 2.5) pill.classList.add('flat');
    else if (rel > 6) pill.classList.add('peak');
    else if (rel > 2.5) pill.classList.add('hot');
    else pill.classList.add('dip');
  }
}

function tick(now) {
  const dtSec = Math.min(0.1, Math.max(0.001, (now - state.lastFrameTime) / 1000));
  state.lastFrameTime = now;

  let peakInfo = null;
  let rmsDb = -100;
  let clipped = false;

  if (state.analyser && state.sourceMode !== 'idle' && !state.frozen) {
    state.analyser.getFloatFrequencyData(state.floatBins);
    state.analyser.getFloatTimeDomainData(state.timeBuf);

    // True RMS & peak clip detection
    let sumSq = 0;
    let maxAbs = 0;
    const tb = state.timeBuf;
    for (let i = 0; i < tb.length; i++) {
      const s = tb[i];
      sumSq += s * s;
      const a = Math.abs(s);
      if (a > maxAbs) maxAbs = a;
    }
    const rms = Math.sqrt(sumSq / tb.length);
    rmsDb = rms > 1e-6 ? 20 * Math.log10(rms) : -120;
    clipped = maxAbs >= 0.985;

    processor.processFrame(state.floatBins, state.audioCtx.sampleRate, state.fftSize, dtSec);
    peakInfo = processor.findDominantPeak(state.floatBins, state.audioCtx.sampleRate, state.fftSize);
  }

  renderer.render(processor, state, dtSec, now / 1000);

  if (now - state.lastUiUpdate > 85 && state.sourceMode !== 'idle' && !state.frozen) {
    state.lastUiUpdate = now;
    updateTelemetry(peakInfo, rmsDb, clipped);
  }

  requestAnimationFrame(tick);
}

// ---------------------------------------------------------------------------
// Live Omarchy Theme Synchronization (/api/theme)
// ---------------------------------------------------------------------------
let lastThemeSig = '';
function hexToRgbTriplet(hex) {
  const h = (hex || '').replace('#', '').trim();
  if (h.length !== 6) return '255, 85, 0';
  const n = parseInt(h, 16);
  return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
}

async function syncOmarchyTheme() {
  try {
    const res = await fetch('/api/theme', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    const sig = `${data.name}|${data.mtime}|${data.rounding}|${data.font}`;
    if (sig === lastThemeSig) return;
    lastThemeSig = sig;

    const c = data.colors || {};
    const root = document.documentElement.style;
    const bg = c.background || '#0D0F12';
    const bgDark = c.darker_background || c.dark_background || bg;
    const bgLight = c.lighter_background || bg;
    const fg = c.foreground || '#F4F3EE';
    const accent = c.accent || '#FF5500';
    const accentRgb = hexToRgbTriplet(accent);
    const bgRgb = hexToRgbTriplet(bg);
    const bgDarkRgb = hexToRgbTriplet(bgDark);
    const fgRgb = hexToRgbTriplet(fg);
    const r = Number.isFinite(data.rounding) ? Math.max(0, data.rounding) : 0;

    root.setProperty('--bg', bg);
    root.setProperty('--bg-dark', bgDark);
    root.setProperty('--bg-light', bgLight);
    root.setProperty('--panel', `rgba(${bgRgb}, 0.88)`);
    root.setProperty('--panel-strong', `rgba(${bgDarkRgb}, 0.95)`);
    root.setProperty('--border', `rgba(${fgRgb}, 0.14)`);
    root.setProperty('--border-hi', `rgba(${accentRgb}, 0.55)`);
    root.setProperty('--text', fg);
    root.setProperty('--text-dim', `rgba(${fgRgb}, 0.72)`);
    root.setProperty('--text-muted', `rgba(${fgRgb}, 0.48)`);
    root.setProperty('--cyan', accent);
    root.setProperty('--accent-rgb', accentRgb);
    if (c.green) root.setProperty('--green', c.green);
    if (c.yellow) root.setProperty('--amber', c.yellow);
    if (c.red) root.setProperty('--rose', c.red);
    if (c.blue) root.setProperty('--violet', c.blue);
    root.setProperty('--radius', `${r}px`);
    root.setProperty('--radius-lg', `${r > 0 ? r + 4 : 0}px`);
    if (data.font) {
      root.setProperty('--mono', `'${data.font}', 'JetBrains Mono', ui-monospace, monospace`);
    }
    renderer.setThemePalette(c);
  } catch (_) {
    // Offline or standalone file mode — keep defaults
  }
}

// Boot
wireUI();
enumerateAudioInputs();
updateHeaderMeta();
syncOmarchyTheme();
setInterval(syncOmarchyTheme, 4000);
requestAnimationFrame(tick);

// Expose handle for diagnostics / automated verification
window.__ROOM_RTA__ = { state, processor, renderer, startSelfTestLoopback, startMicrophone, setView, captureSnapshot };
