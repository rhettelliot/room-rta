# ROOM RTA

Full-screen, frequency-accurate real-time acoustic spectrum analyzer built with Web Audio DSP and Three.js. Designed to drop on any laptop at your listening position and measure room frequency response, bass modes/nulls, and speaker-room balance.

## Highlights

- **Raw microphone capture**: Requests `echoCancellation: false`, `noiseSuppression: false`, and `autoGainControl: false`, displaying applied audio-track settings and supporting input device switching (built-in laptop mic or USB measurement mic such as UMIK-1).
- **Linear-power-domain DSP (`dsp.js`)**:
  - Selectable FFT sizes (`4096` to `32768`, default `16384` = `2.93 Hz/bin` @ 48 kHz; `1.46 Hz/bin` at `32768`).
  - Web Audio smoothing disabled (`smoothingTimeConstant = 0.0`) so fractional-octave smoothing (`Raw`, `1/24`, `1/12`, `1/6`, `1/3` oct) and exponential/infinite room averaging operate accurately in linear power domain.
  - IEC 61672-1 `Z`, `A`, and `C` frequency weighting.
  - `Pink RTA` (`+3.0103 dB/oct` anchored at 1 kHz so pink noise measures flat) and `Flat FFT` modes.
  - Parabolic sub-Hz peak frequency interpolation with musical note/cents readout and acoustic wavelength.
  - Measurement microphone calibration file loader (`.cal`, `.txt`, `.frd`).
  - Automatic bass room-mode/null detection and 6-band tonal balance telemetry.
- **Three.js WebGL + HiDPI 2D hybrid renderer (`renderer.js`)**:
  - `1` — **2D RTA**: pixel-locked logarithmic frequency grid, WebGL shader curtain, live/peak/average/target/snapshot traces, and Delta (`±24 dB`) comparison mode.
  - `2` — **3D Spectral Waterfall**: `256 × 96` interactive Three.js surface with `OrbitControls`.
  - `3` — **3D Ribbon + ISO 1/3-Octave Bars**: 31-band ISO third-octave bars alongside live/average/peak ribbons.
- **Built-in test signals & self-test**: Pink noise (Paul Kellet filter), white noise, logarithmic sine sweep, and pure sine tone generator — plus an internal zero-feedback self-test loopback mode.
- **Snapshots & export**: Save multiple reference curves, run Delta A/B comparisons (e.g., before/after speaker positioning or acoustic treatment), and export measurements to CSV.
- **Zero-dependency local server (`server.py`)**: Serves on `http://127.0.0.1:7760` (a browser secure context for `getUserMedia` without HTTPS setup) and optionally exposes `/api/theme` to sync with the active Omarchy desktop theme.

## Quick Start

Requires only Python 3 and a modern browser (Chromium/Chrome, Brave, Firefox, Edge):

```bash
git clone https://github.com/rhettelliot/room-rta.git
cd room-rta
python3 server.py
```

Open `http://127.0.0.1:7760/` (or `http://127.0.0.1:7760/room-rta`) and click **Start Microphone** or **Self-Test Loopback**.

Optional host/port flags:

```bash
python3 server.py --host 127.0.0.1 --port 7760
```

## Measuring Your Room

1. Place your laptop (or calibrated USB mic) at the listening position at ear height.
2. Select **Pink RTA** mode and `1/6` or `1/12` octave smoothing.
3. Play pink noise through your speakers (either from ROOM RTA's built-in generator or an external source).
4. Press **`A`** to engage infinite room averaging for 15–30 seconds (moving the mic slowly in a small circle around ear height for a spatial average).
5. Press **`S`** to save a reference snapshot, reposition speakers or adjust EQ/treatment, and enable **Delta** mode to see exact dB changes.

## Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `1` | 2D RTA view |
| `2` | 3D Spectral Waterfall view |
| `3` | 3D Ribbon + ISO 1/3-Octave view |
| `A` | Toggle infinite room averaging |
| `S` | Save reference snapshot |
| `Space` | Freeze / unfreeze live trace |
| `R` | Reset peak hold, room average, and waterfall |
| `Tab` | Toggle settings drawer |
| `H` | Hide / show all UI chrome |
| `F` | Toggle browser fullscreen |

## Verification

Run the Node.js DSP accuracy suite (verifies IEC weighting, sub-Hz sine peak accuracy, Pink RTA flatness ripple, bass mode/null detection, and `.cal` interpolation):

```bash
node test_dsp.mjs
```

## Project Layout

- `index.html` — Full-screen Three.js + telemetry HUD layout
- `style.css` — Instrumentation styling and live theme CSS custom properties
- `dsp.js` — Pure-math acoustic DSP engine and test signal generators
- `renderer.js` — Hybrid Three.js WebGL + HiDPI 2D canvas renderer
- `app.js` — Audio capture, UI wiring, snapshots, Delta mode, CSV export, theme sync
- `server.py` — Zero-dependency Python HTTP server with optional Omarchy `/api/theme` endpoint
- `icon.svg` — Application icon
- `test_dsp.mjs` — Automated DSP accuracy test suite

## License

MIT — see [LICENSE](LICENSE).
