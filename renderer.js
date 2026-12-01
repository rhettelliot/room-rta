// ROOM RTA — Hybrid Three.js WebGL + Precision HiDPI Acoustic Renderer
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import {
  ISO_THIRD_OCTAVE,
  MAJOR_FREQ_TICKS,
  LABELED_FREQ_TICKS,
  BASS_LABELED_TICKS,
  freqToNorm,
  normToFreq,
  formatFreq,
  formatFreqShort,
  freqToNote,
  acousticWavelength,
  targetCurveOffsetDb
} from './dsp.js';

const WATERFALL_COLS = 256;
const WATERFALL_ROWS = 96;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export class SpectrumRenderer {
  constructor(webglCanvas, hudCanvas, numPoints = 512) {
    this.webglCanvas = webglCanvas;
    this.hudCanvas = hudCanvas;
    this.ctx = hudCanvas.getContext('2d');
    this.numPoints = numPoints;

    this.viewMode = 'rta'; // 'rta' | 'waterfall' | 'ribbon'
    this.width = window.innerWidth;
    this.height = window.innerHeight;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);

    // Display configuration
    this.dbMin = -100;
    this.dbMax = 0;
    this.fMin = 20;
    this.fMax = 20000;
    this.showBars = false;
    this.showPeak = true;
    this.showModes = true;
    this.targetMode = 'none';
    this.hudHidden = false;
    this.drawerOpen = true;
    this.deltaRef = null; // If set, plots (curve - deltaRef.curve) centered at 0 dB

    // Pointer crosshair state
    this.pointer = { active: false, x: 0, y: 0 };

    // Live Omarchy theme palette (defaults to Manteis dark; updated via /api/theme)
    this.palette = {
      bg: '#0D0F12',
      bgDark: '#090A0C',
      accent: '#FF5500',
      accentRgb: '255, 85, 0',
      green: '#00D455',
      amber: '#FFE566',
      blue: '#007AFF',
      violet: '#B33600',
      text: '#F4F3EE'
    };

    // WebGL setup
    this.webglReady = false;
    try {
      this._initThree();
      this.webglReady = true;
    } catch (err) {
      console.warn('WebGL unavailable, falling back to 2D HUD renderer:', err);
    }

    this.resize(window.innerWidth, window.innerHeight);
  }

  _initThree() {
    this.renderer = new THREE.WebGLRenderer({
      canvas: this.webglCanvas,
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance'
    });
    this.renderer.setPixelRatio(this.dpr);
    this.renderer.setClearColor(0x05080e, 1);

    // -----------------------------------------------------------------------
    // Scene 1: 2D Orthographic RTA Shader Curtain (pixel-locked to plotRect)
    // -----------------------------------------------------------------------
    this.rtaScene = new THREE.Scene();
    this.rtaCam = new THREE.OrthographicCamera(0, 1, 1, 0, -10, 10);

    const n = this.numPoints;
    this.rtaPositions = new Float32Array(n * 2 * 3);
    this.rtaNormY = new Float32Array(n * 2);
    this.rtaNormX = new Float32Array(n * 2);
    const indices = [];
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      // bottom vertex (2*i) and top vertex (2*i+1)
      this.rtaNormX[2 * i] = t;
      this.rtaNormX[2 * i + 1] = t;
      this.rtaNormY[2 * i] = 0;
      this.rtaNormY[2 * i + 1] = 0;
      if (i < n - 1) {
        const a = 2 * i;
        const b = a + 1;
        const c = a + 2;
        const d = a + 3;
        indices.push(a, c, b, b, c, d);
      }
    }
    const rtaGeom = new THREE.BufferGeometry();
    rtaGeom.setAttribute('position', new THREE.BufferAttribute(this.rtaPositions, 3));
    rtaGeom.setAttribute('aNormY', new THREE.BufferAttribute(this.rtaNormY, 1));
    rtaGeom.setAttribute('aNormX', new THREE.BufferAttribute(this.rtaNormX, 1));
    rtaGeom.setIndex(indices);

    this.rtaUniforms = {
      uTime: { value: 0 },
      uDeltaMode: { value: 0 },
      uAccent: { value: new THREE.Color(this.palette.accent) },
      uAmber: { value: new THREE.Color(this.palette.amber) },
      uDeep: { value: new THREE.Color(this.palette.bgDark) }
    };

    const rtaMat = new THREE.ShaderMaterial({
      uniforms: this.rtaUniforms,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      vertexShader: `
        attribute float aNormY;
        attribute float aNormX;
        varying float vNormY;
        varying float vNormX;
        varying float vTopFrac;
        void main() {
          vNormY = aNormY;
          vNormX = aNormX;
          vTopFrac = position.z; // 0.0 bottom, 1.0 top edge
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position.xy, 0.0, 1.0);
        }
      `,
      fragmentShader: `
        uniform float uTime;
        uniform float uDeltaMode;
        uniform vec3 uAccent;
        uniform vec3 uAmber;
        uniform vec3 uDeep;
        varying float vNormY;
        varying float vNormX;
        varying float vTopFrac;

        vec3 spectrumColor(float y, float x) {
          vec3 lowCol = mix(uDeep, uAccent, 0.35);
          vec3 c = mix(lowCol, uAccent, smoothstep(0.08, 0.62, y));
          c = mix(c, uAmber, smoothstep(0.68, 0.96, y));
          c += vec3(0.04 * (1.0 - x), 0.015, 0.04 * x) * y;
          return c;
        }

        void main() {
          if (uDeltaMode > 0.5) {
            float dist = abs(vTopFrac);
            vec3 posCol = uAmber;
            vec3 negCol = vec3(0.24, 0.68, 1.0);
            vec3 col = vTopFrac >= 0.0 ? posCol : negCol;
            float alpha = 0.08 + 0.34 * smoothstep(0.0, 1.0, dist);
            gl_FragColor = vec4(col, alpha);
            return;
          }
          vec3 col = spectrumColor(vNormY, vNormX);
          float verticalFade = pow(clamp(vTopFrac, 0.0, 1.0), 1.65);
          float scan = 0.96 + 0.04 * sin(vNormX * 140.0 + uTime * 1.2);
          float alpha = (0.04 + 0.44 * verticalFade) * smoothstep(0.01, 0.12, vNormY);
          gl_FragColor = vec4(col * scan, alpha);
        }
      `
    });
    this.rtaCurtain = new THREE.Mesh(rtaGeom, rtaMat);
    this.rtaScene.add(this.rtaCurtain);

    // Subtle ambient glow band along bottom of plot
    this.bgUniforms = {
      uBgBot: { value: new THREE.Color(this.palette.bgDark) },
      uBgTop: { value: new THREE.Color(this.palette.bg) },
      uAccent: { value: new THREE.Color(this.palette.accent) }
    };
    const bgGeom = new THREE.PlaneGeometry(1, 1);
    const bgMat = new THREE.ShaderMaterial({
      uniforms: this.bgUniforms,
      depthWrite: false,
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 uBgBot;
        uniform vec3 uBgTop;
        uniform vec3 uAccent;
        varying vec2 vUv;
        void main() {
          float radial = exp(-pow((vUv.x - 0.5) * 1.4, 2.0) - pow((vUv.y - 0.15) * 2.1, 2.0));
          vec3 col = mix(uBgBot, uBgTop, vUv.y) + uAccent * (0.055 * radial);
          gl_FragColor = vec4(col, 1.0);
        }
      `
    });
    this.rtaBg = new THREE.Mesh(bgGeom, bgMat);
    this.rtaBg.position.set(0.5, 0.5, -5);
    this.rtaScene.add(this.rtaBg);

    // -----------------------------------------------------------------------
    // Scene 2: 3D Spectral Waterfall (Acoustic Decay Terrain)
    // -----------------------------------------------------------------------
    this.wfScene = new THREE.Scene();
    this.wfScene.fog = new THREE.FogExp2(0x05080e, 0.032);
    this.wfCam = new THREE.PerspectiveCamera(42, 16 / 9, 0.1, 120);
    this.wfCam.position.set(0, 6.4, 11.8);
    this.wfControls = new OrbitControls(this.wfCam, this.webglCanvas);
    this.wfControls.enableDamping = true;
    this.wfControls.dampingFactor = 0.07;
    this.wfControls.target.set(0, 1.4, -1.2);
    this.wfControls.maxPolarAngle = Math.PI * 0.485;
    this.wfControls.minDistance = 5;
    this.wfControls.maxDistance = 28;

    const wfW = 14.0;
    const wfD = 12.0;
    this.wfWidth = wfW;
    this.wfDepth = wfD;
    this.wfHistory = new Float32Array(WATERFALL_ROWS * WATERFALL_COLS);

    const wfGeom = new THREE.PlaneGeometry(wfW, wfD, WATERFALL_COLS - 1, WATERFALL_ROWS - 1);
    wfGeom.rotateX(-Math.PI / 2);
    this.wfGeom = wfGeom;
    this.wfHeights = new Float32Array(WATERFALL_ROWS * WATERFALL_COLS);
    wfGeom.setAttribute('aHeight', new THREE.BufferAttribute(this.wfHeights, 1));

    const wfMat = new THREE.ShaderMaterial({
      side: THREE.DoubleSide,
      transparent: true,
      vertexShader: `
        attribute float aHeight;
        varying float vH;
        varying vec2 vUv;
        void main() {
          vH = aHeight;
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        varying float vH;
        varying vec2 vUv;
        void main() {
          vec3 c0 = vec3(0.03, 0.07, 0.16);
          vec3 c1 = vec3(0.08, 0.44, 0.72);
          vec3 c2 = vec3(0.22, 0.90, 1.00);
          vec3 c3 = vec3(1.00, 0.72, 0.25);
          vec3 c4 = vec3(1.00, 0.30, 0.46);
          vec3 col = mix(c0, c1, smoothstep(0.02, 0.28, vH));
          col = mix(col, c2, smoothstep(0.26, 0.58, vH));
          col = mix(col, c3, smoothstep(0.56, 0.80, vH));
          col = mix(col, c4, smoothstep(0.78, 0.98, vH));

          // Crisp frequency & time contour lines
          float gx = abs(fract(vUv.x * 24.0) - 0.5);
          float gy = abs(fract(vUv.y * 24.0) - 0.5);
          float line = (1.0 - smoothstep(0.0, 0.035, gx)) * 0.22 +
                       (1.0 - smoothstep(0.0, 0.03, gy)) * 0.28;
          col += vec3(0.18, 0.48, 0.65) * line * (0.25 + vH * 0.9);

          // Bright leading live edge (vUv.y near 0 = front)
          float front = 1.0 - smoothstep(0.0, 0.035, vUv.y);
          col += vec3(0.35, 0.88, 1.0) * front * (0.2 + vH * 0.8);

          // Fade back edge smoothly into floor
          float fadeBack = 1.0 - smoothstep(0.78, 1.0, vUv.y);
          gl_FragColor = vec4(col, (0.35 + 0.65 * smoothstep(0.01, 0.2, vH)) * fadeBack);
        }
      `
    });
    this.wfMesh = new THREE.Mesh(wfGeom, wfMat);
    this.wfScene.add(this.wfMesh);

    // Live front edge line on waterfall
    const frontPts = new Float32Array(WATERFALL_COLS * 3);
    this.wfFrontGeom = new THREE.BufferGeometry();
    this.wfFrontGeom.setAttribute('position', new THREE.BufferAttribute(frontPts, 3));
    const frontLine = new THREE.Line(
      this.wfFrontGeom,
      new THREE.LineBasicMaterial({ color: 0x62f2ff, transparent: true, opacity: 0.95 })
    );
    this.wfScene.add(frontLine);

    // Acoustic reference floor grid in waterfall
    const wfGrid = new THREE.GridHelper(16, 16, 0x26547c, 0x102034);
    wfGrid.position.set(0, -0.02, 0);
    this.wfScene.add(wfGrid);

    // -----------------------------------------------------------------------
    // Scene 3: 3D Ribbon + ISO 1/3-Octave Acoustic Sculpted Bars
    // -----------------------------------------------------------------------
    this.ribScene = new THREE.Scene();
    this.ribScene.fog = new THREE.FogExp2(0x05080e, 0.028);
    this.ribCam = new THREE.PerspectiveCamera(40, 16 / 9, 0.1, 100);
    this.ribCam.position.set(0, 3.6, 11.4);
    this.ribControls = new OrbitControls(this.ribCam, this.webglCanvas);
    this.ribControls.enableDamping = true;
    this.ribControls.dampingFactor = 0.07;
    this.ribControls.target.set(0, 1.5, 0);
    this.ribControls.maxPolarAngle = Math.PI * 0.49;
    this.ribControls.minDistance = 5;
    this.ribControls.maxDistance = 26;

    const amb = new THREE.AmbientLight(0x88b8ff, 0.75);
    const dir = new THREE.DirectionalLight(0x9be8ff, 1.6);
    dir.position.set(4, 10, 8);
    const rim = new THREE.PointLight(0xff9a44, 1.8, 25);
    rim.position.set(-7, 4, -4);
    this.ribScene.add(amb, dir, rim);

    // 31 ISO 1/3-Octave 3D translucent bars
    const barCount = ISO_THIRD_OCTAVE.length;
    const barGeom = new THREE.BoxGeometry(0.32, 1.0, 0.42);
    barGeom.translate(0, 0.5, 0);
    const barMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.25,
      metalness: 0.4,
      transparent: true,
      opacity: 0.82
    });
    this.isoBars = new THREE.InstancedMesh(barGeom, barMat, barCount);
    this.ribScene.add(this.isoBars);
    this._dummy = new THREE.Object3D();
    this._tmpColor = new THREE.Color();

    // High-res 3D Live Curve Line + Room Avg Curve Line
    this.ribLivePos = new Float32Array(n * 3);
    this.ribAvgPos = new Float32Array(n * 3);
    this.ribPeakPos = new Float32Array(n * 3);

    const makeLine = (arr, color, opacity = 1) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(arr, 3));
      return new THREE.Line(g, new THREE.LineBasicMaterial({ color, transparent: opacity < 1, opacity }));
    };
    this.ribLiveLine = makeLine(this.ribLivePos, 0x38e8ff, 1.0);
    this.ribAvgLine = makeLine(this.ribAvgPos, 0x3ee89c, 0.95);
    this.ribPeakLine = makeLine(this.ribPeakPos, 0xffb84d, 0.7);
    this.ribScene.add(this.ribLiveLine, this.ribAvgLine, this.ribPeakLine);

    const ribGrid = new THREE.GridHelper(18, 18, 0x26547c, 0x0e1c30);
    ribGrid.position.set(0, -0.02, 0);
    this.ribScene.add(ribGrid);

    this._wfSliceTimer = 0;
  }

  setViewMode(mode) {
    this.viewMode = mode;
    if (this.webglReady) {
      this.wfControls.enabled = mode === 'waterfall';
      this.ribControls.enabled = mode === 'ribbon';
    }
  }

  setThemePalette(colors) {
    if (!colors) return;
    const bg = colors.background || this.palette.bg;
    const bgDark = colors.darker_background || colors.dark_background || bg;
    const accent = colors.accent || this.palette.accent;
    const green = colors.green || this.palette.green;
    const amber = colors.yellow || colors.orange || this.palette.amber;
    const blue = colors.blue || this.palette.blue;
    const violet = colors.magenta || colors.blue || this.palette.violet;
    const text = colors.foreground || this.palette.text;
    this.palette = { ...this.palette, bg, bgDark, accent, green, amber, blue, violet, text };
    if (this.webglReady) {
      this.renderer.setClearColor(new THREE.Color(bgDark), 1);
      this.rtaUniforms.uAccent.value.set(accent);
      this.rtaUniforms.uAmber.value.set(amber);
      this.rtaUniforms.uDeep.value.set(bgDark);
      this.bgUniforms.uBgBot.value.set(bgDark);
      this.bgUniforms.uBgTop.value.set(bg);
      this.bgUniforms.uAccent.value.set(accent);
      this.wfScene.fog.color.set(bgDark);
      this.ribScene.fog.color.set(bgDark);
      this.ribLiveLine.material.color.set(accent);
      this.ribAvgLine.material.color.set(green);
      this.ribPeakLine.material.color.set(amber);
    }
  }

  resetWaterfall() {
    if (this.wfHistory) {
      this.wfHistory.fill(0);
    }
  }

  getPlotRect() {
    const topPad = this.hudHidden ? 24 : 64;
    const botPad = this.hudHidden ? 38 : 78;
    const leftPad = 64;
    const rightPad = (!this.hudHidden && this.drawerOpen && this.width > 980) ? 350 : 28;
    const w = Math.max(200, this.width - leftPad - rightPad);
    const h = Math.max(140, this.height - topPad - botPad);
    return { left: leftPad, top: topPad, width: w, height: h, right: leftPad + w, bottom: topPad + h };
  }

  resize(w, h) {
    this.width = Math.max(320, w);
    this.height = Math.max(240, h);
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);

    this.hudCanvas.width = Math.round(this.width * this.dpr);
    this.hudCanvas.height = Math.round(this.height * this.dpr);
    this.hudCanvas.style.width = `${this.width}px`;
    this.hudCanvas.style.height = `${this.height}px`;

    if (this.webglReady) {
      this.renderer.setPixelRatio(this.dpr);
      this.renderer.setSize(this.width, this.height, false);
      this.wfCam.aspect = this.width / this.height;
      this.wfCam.updateProjectionMatrix();
      this.ribCam.aspect = this.width / this.height;
      this.ribCam.updateProjectionMatrix();
    }
  }

  _dbRange() {
    if (this.deltaRef) {
      return { min: -24, max: 24, step: 6 };
    }
    const span = Math.max(20, this.dbMax - this.dbMin);
    const step = span <= 40 ? 5 : span <= 90 ? 10 : 15;
    return { min: this.dbMin, max: this.dbMax, step };
  }

  _dbToNorm(db) {
    const r = this._dbRange();
    return clamp((db - r.min) / (r.max - r.min), 0, 1);
  }

  _dbToY(db, rect) {
    const r = this._dbRange();
    const norm = (db - r.min) / (r.max - r.min);
    return rect.bottom - clamp(norm, -0.05, 1.05) * rect.height;
  }

  _freqToX(freq, rect) {
    return rect.left + freqToNorm(freq, this.fMin, this.fMax) * rect.width;
  }

  render(processor, state, dtSec, elapsedSec) {
    const rect = this.getPlotRect();
    const isDelta = Boolean(this.deltaRef);

    // Prepare primary active display curve (delta-subtracted if comparing)
    const n = processor.numPoints;
    const primaryCurve = new Float32Array(n);
    const avgCurve = processor.infCount > 0 ? new Float32Array(n) : null;
    const peakCurve = new Float32Array(n);
    const refVals = this.deltaRef ? this.deltaRef.values : null;

    for (let i = 0; i < n; i++) {
      const baseRef = refVals ? refVals[i] : 0;
      primaryCurve[i] = processor.smoothDb[i] - baseRef;
      peakCurve[i] = processor.peakDb[i] - baseRef;
      if (avgCurve) avgCurve[i] = processor.avgDb[i] - baseRef;
    }

    // -----------------------------------------------------------------------
    // 1. Render WebGL Layer
    // -----------------------------------------------------------------------
    if (this.webglReady) {
      if (this.viewMode === 'rta') {
        this._updateRtaWebGL(rect, primaryCurve, isDelta, elapsedSec);
        this.renderer.render(this.rtaScene, this.rtaCam);
      } else if (this.viewMode === 'waterfall') {
        if (!state.frozen) {
          this._pushWaterfallSlice(primaryCurve, dtSec);
        }
        this.wfControls.update();
        this.renderer.render(this.wfScene, this.wfCam);
      } else if (this.viewMode === 'ribbon') {
        this._updateRibbonWebGL(processor, primaryCurve, avgCurve, peakCurve);
        this.ribControls.update();
        this.renderer.render(this.ribScene, this.ribCam);
      }
    }

    // -----------------------------------------------------------------------
    // 2. Render Crisp HiDPI 2D Acoustic HUD / Grid / Traces
    // -----------------------------------------------------------------------
    const ctx = this.ctx;
    ctx.save();
    ctx.scale(this.dpr, this.dpr);
    ctx.clearRect(0, 0, this.width, this.height);

    if (!this.webglReady) {
      ctx.fillStyle = '#05080e';
      ctx.fillRect(0, 0, this.width, this.height);
    }

    if (this.viewMode === 'rta') {
      this._drawRtaHud(ctx, rect, processor, state, primaryCurve, avgCurve, peakCurve);
    } else {
      this._draw3DHudOverlay(ctx, state);
    }

    ctx.restore();
  }

  _updateRtaWebGL(rect, curve, isDelta, elapsedSec) {
    this.rtaUniforms.uTime.value = elapsedSec;
    this.rtaUniforms.uDeltaMode.value = isDelta ? 1 : 0;

    const leftN = rect.left / this.width;
    const widthN = rect.width / this.width;
    const botN = (this.height - rect.bottom) / this.height;
    const heightN = rect.height / this.height;
    const zeroN = isDelta ? botN + heightN * 0.5 : botN;

    const pos = this.rtaPositions;
    const normYAttr = this.rtaNormY;
    const n = this.numPoints;

    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      const x = leftN + t * widthN;
      const yn = this._dbToNorm(curve[i]);
      const yTop = botN + yn * heightN;

      const idx0 = (2 * i) * 3;
      const idx1 = (2 * i + 1) * 3;

      pos[idx0] = x;
      pos[idx0 + 1] = zeroN;
      pos[idx0 + 2] = 0.0;

      pos[idx1] = x;
      pos[idx1 + 1] = yTop;
      pos[idx1 + 2] = isDelta ? (yn - 0.5) * 2.0 : 1.0;

      normYAttr[2 * i] = yn * 0.25;
      normYAttr[2 * i + 1] = yn;
    }
    this.rtaCurtain.geometry.attributes.position.needsUpdate = true;
    this.rtaCurtain.geometry.attributes.aNormY.needsUpdate = true;
  }

  _pushWaterfallSlice(curve, dtSec) {
    this._wfSliceTimer += dtSec;
    if (this._wfSliceTimer < 1 / 45) return;
    this._wfSliceTimer = 0;

    const cols = WATERFALL_COLS;
    const rows = WATERFALL_ROWS;
    // Shift history back by 1 row
    this.wfHistory.copyWithin(cols, 0, (rows - 1) * cols);

    // Resample curve onto WATERFALL_COLS
    const n = curve.length;
    for (let c = 0; c < cols; c++) {
      const fIdx = (c / (cols - 1)) * (n - 1);
      const i0 = Math.floor(fIdx);
      const i1 = Math.min(n - 1, i0 + 1);
      const frac = fIdx - i0;
      const db = curve[i0] + (curve[i1] - curve[i0]) * frac;
      this.wfHistory[c] = this._dbToNorm(db);
    }

    const posAttr = this.wfGeom.attributes.position;
    const hAttr = this.wfGeom.attributes.aHeight;
    const frontAttr = this.wfFrontGeom.attributes.position;
    const maxH = 4.6;

    for (let r = 0; r < rows; r++) {
      // PlaneGeometry rows go from -D/2 (back) to +D/2 (front); map r=0 to front row (rows-1)
      const geomRow = rows - 1 - r;
      for (let c = 0; c < cols; c++) {
        const hNorm = this.wfHistory[r * cols + c];
        const vIdx = geomRow * cols + c;
        const y = hNorm * maxH;
        posAttr.setY(vIdx, y);
        hAttr.setX(vIdx, hNorm);
        if (r === 0) {
          frontAttr.setXYZ(c, posAttr.getX(vIdx), y + 0.03, posAttr.getZ(vIdx));
        }
      }
    }
    posAttr.needsUpdate = true;
    hAttr.needsUpdate = true;
    frontAttr.needsUpdate = true;
  }

  _updateRibbonWebGL(processor, primaryCurve, avgCurve, peakCurve) {
    const spanX = 14.0;
    const maxH = 5.2;
    const n = this.numPoints;

    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      const x = (t - 0.5) * spanX;
      this.ribLivePos[3 * i] = x;
      this.ribLivePos[3 * i + 1] = this._dbToNorm(primaryCurve[i]) * maxH;
      this.ribLivePos[3 * i + 2] = 0.85;

      const aDb = avgCurve ? avgCurve[i] : primaryCurve[i];
      this.ribAvgPos[3 * i] = x;
      this.ribAvgPos[3 * i + 1] = this._dbToNorm(aDb) * maxH;
      this.ribAvgPos[3 * i + 2] = 0.0;

      this.ribPeakPos[3 * i] = x;
      this.ribPeakPos[3 * i + 1] = this._dbToNorm(peakCurve[i]) * maxH;
      this.ribPeakPos[3 * i + 2] = -0.85;
    }
    this.ribLiveLine.geometry.attributes.position.needsUpdate = true;
    this.ribAvgLine.geometry.attributes.position.needsUpdate = true;
    this.ribAvgLine.visible = Boolean(avgCurve);
    this.ribPeakLine.geometry.attributes.position.needsUpdate = true;
    this.ribPeakLine.visible = this.showPeak;

    // Update 31 ISO 1/3-octave bars
    for (let b = 0; b < ISO_THIRD_OCTAVE.length; b++) {
      const fc = ISO_THIRD_OCTAVE[b];
      const normX = freqToNorm(fc, this.fMin, this.fMax);
      const inRange = fc >= this.fMin * 0.95 && fc <= this.fMax * 1.05;
      const hNorm = inRange ? this._dbToNorm(processor.isoAvgDb[b]) : 0.001;
      const x = (normX - 0.5) * spanX;
      this._dummy.position.set(x, 0, -0.35);
      this._dummy.scale.set(inRange ? 1 : 0.001, Math.max(0.04, hNorm * maxH), 1);
      this._dummy.updateMatrix();
      this.isoBars.setMatrixAt(b, this._dummy.matrix);

      // Color gradient by height
      const hue = 0.56 - hNorm * 0.42; // cyan -> amber -> rose
      this._tmpColor.setHSL(clamp(hue, 0.0, 0.6), 0.88, 0.48 + hNorm * 0.18);
      this.isoBars.setColorAt(b, this._tmpColor);
    }
    this.isoBars.instanceMatrix.needsUpdate = true;
    if (this.isoBars.instanceColor) this.isoBars.instanceColor.needsUpdate = true;
  }

  _drawRtaHud(ctx, rect, processor, state, primaryCurve, avgCurve, peakCurve) {
    const r = this._dbRange();
    const isDelta = Boolean(this.deltaRef);

    // Plot frame border
    ctx.strokeStyle = 'rgba(130, 180, 245, 0.2)';
    ctx.lineWidth = 1;
    ctx.strokeRect(rect.left + 0.5, rect.top + 0.5, rect.width - 1, rect.height - 1);

    // Horizontal dB gridlines & labels
    ctx.font = '11px JetBrains Mono, Fira Code, ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let db = Math.ceil(r.min / r.step) * r.step; db <= r.max; db += r.step) {
      const y = Math.round(this._dbToY(db, rect)) + 0.5;
      if (y < rect.top - 1 || y > rect.bottom + 1) continue;
      const isZero = db === 0;
      ctx.beginPath();
      ctx.moveTo(rect.left, y);
      ctx.lineTo(rect.right, y);
      ctx.strokeStyle = isZero
        ? (isDelta ? 'rgba(255, 184, 77, 0.55)' : 'rgba(56, 232, 255, 0.25)')
        : 'rgba(130, 180, 245, 0.09)';
      ctx.lineWidth = isZero ? 1.2 : 1;
      ctx.stroke();

      ctx.fillStyle = isZero ? '#d8ebff' : 'rgba(180, 202, 232, 0.62)';
      const label = isDelta ? (db > 0 ? `+${db}` : `${db}`) : `${db}`;
      ctx.fillText(label, rect.left - 8, y);
    }

    // Y-axis unit tag
    ctx.save();
    ctx.translate(16, rect.top + rect.height / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(160, 185, 220, 0.48)';
    ctx.font = '10px JetBrains Mono, monospace';
    const unit = isDelta
      ? `DELTA dB vs ${this.deltaRef.name}`
      : (processor.splOffsetDb !== 0 ? `dB SPL (${processor.weighting})` : `dBFS (${processor.weighting})`);
    ctx.fillText(unit, 0, 0);
    ctx.restore();

    // Vertical logarithmic frequency gridlines
    const labelSet = new Set(this.fMax <= 600 ? BASS_LABELED_TICKS : LABELED_FREQ_TICKS);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (const f of MAJOR_FREQ_TICKS) {
      if (f < this.fMin * 0.999 || f > this.fMax * 1.001) continue;
      const x = Math.round(this._freqToX(f, rect)) + 0.5;
      const isDecade = f === 100 || f === 1000 || f === 10000;
      ctx.beginPath();
      ctx.moveTo(x, rect.top);
      ctx.lineTo(x, rect.bottom);
      ctx.strokeStyle = isDecade
        ? 'rgba(130, 185, 255, 0.22)'
        : 'rgba(130, 180, 245, 0.08)';
      ctx.lineWidth = 1;
      ctx.stroke();

      if (labelSet.has(f)) {
        ctx.fillStyle = isDecade ? '#d8ebff' : 'rgba(180, 202, 232, 0.62)';
        ctx.fillText(formatFreqShort(f), x, rect.bottom + 7);
      }
    }

    // Clip interior plot area for traces & bars
    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.left, rect.top, rect.width, rect.height);
    ctx.clip();

    // Optional 1/3-Octave ISO RTA Bars
    if (this.showBars && !isDelta) {
      const thirdHalf = Math.pow(2, 1 / 6);
      for (let b = 0; b < ISO_THIRD_OCTAVE.length; b++) {
        const fc = ISO_THIRD_OCTAVE[b];
        if (fc * thirdHalf < this.fMin || fc / thirdHalf > this.fMax) continue;
        const x0 = this._freqToX(Math.max(this.fMin, fc / thirdHalf), rect) + 1.5;
        const x1 = this._freqToX(Math.min(this.fMax, fc * thirdHalf), rect) - 1.5;
        const w = Math.max(2, x1 - x0);
        const y = this._dbToY(processor.isoAvgDb[b], rect);
        const h = Math.max(0, rect.bottom - y);
        ctx.fillStyle = 'rgba(56, 232, 255, 0.14)';
        ctx.fillRect(x0, y, w, h);
        ctx.fillStyle = 'rgba(56, 232, 255, 0.68)';
        ctx.fillRect(x0, y, w, 2);
      }
    }

    // Optional Target Curve Overlay (Flat or Harman anchored to midrange mean)
    if (this.targetMode !== 'none') {
      let anchorDb = 0;
      if (!isDelta) {
        const bal = processor.computeRoomBalance();
        const mid = bal.find((b) => b.id === 'mid');
        anchorDb = mid && mid.absDb > -105 ? mid.absDb : (r.min + r.max) * 0.5;
      }
      ctx.beginPath();
      for (let i = 0; i < processor.numPoints; i++) {
        const f = processor.freqs[i];
        const x = rect.left + (i / (processor.numPoints - 1)) * rect.width;
        const y = this._dbToY(anchorDb + targetCurveOffsetDb(f, this.targetMode), rect);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.setLineDash([6, 5]);
      ctx.strokeStyle = 'rgba(182, 138, 255, 0.78)';
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Saved Reference Snapshots (when not in Delta mode)
    if (!isDelta && state.snapshots && state.snapshots.length > 0) {
      for (const snap of state.snapshots) {
        if (!snap.visible) continue;
        this._strokeCurve(ctx, rect, snap.values, snap.color, 1.6, [5, 4]);
      }
    }

    // Peak Hold Trace
    if (this.showPeak) {
      this._strokeCurve(ctx, rect, peakCurve, this.palette.amber, 1.25);
    }

    // Live Smoothed Spectrum Trace
    this._strokeCurve(ctx, rect, primaryCurve, isDelta ? this.palette.amber : this.palette.accent, 2.1);

    // Infinite Room Average Curve (bright green bold curve — the hero measurement trace)
    if (avgCurve) {
      this._strokeCurve(ctx, rect, avgCurve, this.palette.green, 2.5);
    }

    // Room Mode Peak / Null Callout Markers (25-280 Hz)
    if (this.showModes && !isDelta && this.fMin <= 200) {
      const modes = processor.findRoomModes();
      if (modes && modes.peak && modes.peak.db > this.dbMin + 12) {
        this._drawModeMarker(ctx, rect, modes.peak.freq, modes.peak.db, `MODE +${modes.peak.delta.toFixed(1)} dB`, '#ffb84d', -1);
      }
      if (modes && modes.nullDip && modes.nullDip.delta < -3.5 && modes.peak && modes.peak.db > this.dbMin + 15) {
        this._drawModeMarker(ctx, rect, modes.nullDip.freq, modes.nullDip.db, `NULL ${modes.nullDip.delta.toFixed(1)} dB`, '#7cb7ff', 1);
      }
    }

    ctx.restore();

    // Top-left Plot Legend Badge
    const legendY = rect.top + 12;
    let lx = rect.left + 12;
    ctx.font = '10.5px JetBrains Mono, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const items = [
      { color: isDelta ? this.palette.amber : this.palette.accent, text: isDelta ? `DELTA (${this.deltaRef.name})` : `LIVE (${processor.rtaMode === 'pink' ? 'PINK RTA' : 'FLAT FFT'})` }
    ];
    if (avgCurve) items.push({ color: this.palette.green, text: `ROOM AVG (${processor.infCount}f)` });
    if (this.showPeak) items.push({ color: this.palette.amber, text: 'PEAK' });
    if (this.targetMode !== 'none') items.push({ color: this.palette.blue, text: this.targetMode === 'harman' ? 'HARMAN TARGET' : 'FLAT TARGET' });
    if (processor.calibration) items.push({ color: '#ff9ab0', text: `CAL: ${processor.calibration.name}` });

    for (const item of items) {
      ctx.fillStyle = item.color;
      ctx.fillRect(lx, legendY - 3, 10, 3);
      lx += 14;
      ctx.fillStyle = 'rgba(225, 238, 255, 0.85)';
      ctx.fillText(item.text, lx, legendY - 1);
      lx += ctx.measureText(item.text).width + 16;
    }

    // Interactive Crosshair & Acoustic Inspector Tooltip
    if (
      this.pointer.active &&
      this.pointer.x >= rect.left &&
      this.pointer.x <= rect.right &&
      this.pointer.y >= rect.top &&
      this.pointer.y <= rect.bottom
    ) {
      this._drawCrosshair(ctx, rect, processor, primaryCurve, avgCurve, peakCurve, isDelta);
    }
  }

  _strokeCurve(ctx, rect, values, color, lineWidth = 1.8, dash = null) {
    const n = values.length;
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = rect.left + (i / (n - 1)) * rect.width;
      const y = this._dbToY(values[i], rect);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    if (dash) ctx.setLineDash(dash);
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.lineJoin = 'round';
    ctx.stroke();
    if (dash) ctx.setLineDash([]);
  }

  _drawModeMarker(ctx, rect, freq, db, label, color, dir) {
    if (freq < this.fMin || freq > this.fMax) return;
    const x = this._freqToX(freq, rect);
    const y = this._dbToY(db, rect);
    ctx.save();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fill();

    const wl = acousticWavelength(freq);
    const text = `${formatFreq(freq)} · ${label} (λ/2=${wl.halfFt.toFixed(1)}ft)`;
    ctx.font = '10px JetBrains Mono, monospace';
    const tw = ctx.measureText(text).width + 12;
    const bx = clamp(x - tw / 2, rect.left + 6, rect.right - tw - 6);
    const by = clamp(dir < 0 ? y - 28 : y + 10, rect.top + 24, rect.bottom - 22);

    ctx.fillStyle = 'rgba(8, 13, 22, 0.88)';
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(bx, by, tw, 18, 4);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = color;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, bx + 6, by + 9.5);
    ctx.restore();
  }

  _drawCrosshair(ctx, rect, processor, primaryCurve, avgCurve, peakCurve, isDelta) {
    const px = this.pointer.x;
    const py = this.pointer.y;
    const normX = clamp((px - rect.left) / rect.width, 0, 1);
    const freq = normToFreq(normX, this.fMin, this.fMax);
    const idx = Math.round(normX * (processor.numPoints - 1));
    const r = this._dbRange();
    const cursorDb = r.min + ((rect.bottom - py) / rect.height) * (r.max - r.min);

    const liveVal = primaryCurve[idx];
    const avgVal = avgCurve ? avgCurve[idx] : null;
    const peakVal = peakCurve[idx];
    const note = freqToNote(freq);
    const wl = acousticWavelength(freq);

    // Crosshair lines
    ctx.save();
    ctx.strokeStyle = 'rgba(220, 240, 255, 0.35)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(px + 0.5, rect.top);
    ctx.lineTo(px + 0.5, rect.bottom);
    ctx.moveTo(rect.left, py + 0.5);
    ctx.lineTo(rect.right, py + 0.5);
    ctx.stroke();
    ctx.setLineDash([]);

    // Dot on live curve
    const liveY = this._dbToY(liveVal, rect);
    ctx.fillStyle = isDelta ? '#ffb84d' : '#38e8ff';
    ctx.beginPath();
    ctx.arc(px, liveY, 4.5, 0, Math.PI * 2);
    ctx.fill();

    // Tooltip card
    const lines = [
      `${formatFreq(freq)}   ${note.text}`,
      `${isDelta ? 'DELTA' : 'LIVE'}:  ${liveVal >= 0 && isDelta ? '+' : ''}${liveVal.toFixed(1)} dB`,
      ...(avgVal !== null ? [`AVG:    ${avgVal >= 0 && isDelta ? '+' : ''}${avgVal.toFixed(1)} dB`] : []),
      `PEAK:   ${peakVal.toFixed(1)} dB`,
      `CURSOR: ${cursorDb.toFixed(1)} dB`,
      `λ/2:    ${wl.halfM.toFixed(2)} m (${wl.halfFt.toFixed(1)} ft)`
    ];
    ctx.font = '11px JetBrains Mono, monospace';
    let boxW = 0;
    for (const l of lines) boxW = Math.max(boxW, ctx.measureText(l).width);
    boxW += 20;
    const boxH = lines.length * 16 + 12;
    const bx = px + 14 + boxW < rect.right ? px + 14 : px - boxW - 14;
    const by = clamp(py - boxH / 2, rect.top + 8, rect.bottom - boxH - 8);

    ctx.fillStyle = 'rgba(7, 12, 22, 0.92)';
    ctx.strokeStyle = 'rgba(56, 232, 255, 0.45)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(bx, by, boxW, boxH, 7);
    ctx.fill();
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    lines.forEach((line, i) => {
      ctx.fillStyle = i === 0 ? '#38e8ff' : i === 2 && avgVal !== null ? '#3ee89c' : '#e6eefc';
      ctx.fillText(line, bx + 10, by + 7 + i * 16);
    });
    ctx.restore();
  }

  _draw3DHudOverlay(ctx, state) {
    if (this.hudHidden) return;
    ctx.save();
    ctx.font = '11px JetBrains Mono, monospace';
    ctx.fillStyle = 'rgba(180, 210, 245, 0.72)';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    const title = this.viewMode === 'waterfall'
      ? '3D SPECTRAL WATERFALL · DRAG TO ORBIT · SCROLL TO ZOOM · X: LOG 20 Hz→20 kHz · Z: TIME DECAY'
      : '3D ACOUSTIC RIBBON + ISO 1/3-OCTAVE BARS · DRAG TO ORBIT · SCROLL TO ZOOM';
    ctx.fillText(title, 18, 62);
    if (state.frozen) {
      ctx.fillStyle = '#ff5c7c';
      ctx.fillText('FROZEN', 18, 80);
    }
    ctx.restore();
  }
}
