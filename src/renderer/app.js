import { FaceLandmarker, FilesetResolver, ObjectDetector } from './vendor/vision_bundle.mjs';
import { AttentionModel, baselineFrom, headPose } from './attention.js';

const sds = window.sds;
const $ = (id) => document.getElementById(id);
if (sds.platform === 'darwin') document.body.classList.add('mac');

// ------------------------------------------------------------------ settings
const DEFAULTS = { sensitivity: 6, delay: 700, phone: true };
const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(`sds.${key}`);
      return v == null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`sds.${key}`, JSON.stringify(value));
    } catch {
      /* non-fatal */
    }
  },
};
const settings = { ...DEFAULTS, ...store.get('settings', {}) };
// These are always on in the simple UI.
const detectOpts = () => ({ ...settings, noFace: true, turn: true });
const saveSettings = () => store.set('settings', settings);

// ------------------------------------------------------------------ elements & state
const video = $('camera');
const canvas = $('preview');
const ctx = canvas.getContext('2d');

const model = new AttentionModel();
const savedBaseline = store.get('baseline', null);
if (savedBaseline) model.setBaseline(savedBaseline);

let faceLandmarker = null;
let phoneDetector = null;
let stream = null;
let running = false;
let paused = false;
let loopTimer = 0;
let lastVideoTime = -1;
let frameNo = 0;
let lastPhones = [];
let lastEval = null;
let calibrating = null;

// focus -> away (waiting for the delay) -> alert ; 'test' = manual test alert
let state = 'focus';
let awaySince = 0;
let backSince = 0;
let testUntil = 0;
let snoozeUntil = 0;

const IRIS_CENTERS = [468, 473];

// ------------------------------------------------------------------ boot
async function loadModels() {
  const vision = await FilesetResolver.forVisionTasks('app://local/vendor/wasm');
  const make = async (delegate) => {
    const face = await FaceLandmarker.createFromOptions(vision, {
      baseOptions: { modelAssetPath: 'app://local/models/face_landmarker.task', delegate },
      runningMode: 'VIDEO',
      numFaces: 1,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true,
    });
    const phone = await ObjectDetector.createFromOptions(vision, {
      baseOptions: { modelAssetPath: 'app://local/models/efficientdet_lite0.tflite', delegate },
      runningMode: 'VIDEO',
      scoreThreshold: 0.25,
      maxResults: 3,
      categoryAllowlist: ['cell phone'],
    });
    return { face, phone };
  };
  try {
    ({ face: faceLandmarker, phone: phoneDetector } = await make('GPU'));
    console.log('models ready (GPU)');
  } catch (err) {
    console.warn('GPU delegate failed, falling back to CPU', err);
    ({ face: faceLandmarker, phone: phoneDetector } = await make('CPU'));
    console.log('models ready (CPU)');
  }
}

async function startCamera() {
  setEmpty('Starting camera…');
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 }, facingMode: 'user' },
    });
  } catch (err) {
    const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
    setEmpty(
      denied
        ? 'Camera access is blocked. Allow it in your system privacy settings, then reopen the app.'
        : `Couldn't open a camera (${err?.name || 'unknown error'}). Is another app using it?`,
      { spinner: false, settingsButton: denied },
    );
    setStatus('alert', 'No camera');
    return false;
  }
  video.srcObject = stream;
  await video.play();
  $('stageEmpty').classList.add('hidden');
  return true;
}

function stopCamera() {
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  video.srcObject = null;
}

async function boot() {
  applySettingsToUI();
  bindUI();
  refreshSource();
  try {
    await loadModels();
  } catch (err) {
    console.error(err);
    setEmpty('Could not load the detection models. Run `npm run setup` and restart.', { spinner: false });
    setStatus('alert', 'Model error');
    return;
  }
  if (await startCamera()) {
    running = true;
    $('pauseBtn').disabled = false;
    $('calibrateBtn').disabled = false;
    loop();
  }
}

// ------------------------------------------------------------------ main loop
// setTimeout (not rAF) so detection keeps running when the window is hidden.
function loop() {
  if (!running) return;
  try {
    tick();
  } catch (err) {
    console.error('tick failed', err);
  }
  loopTimer = setTimeout(loop, 8);
}

function tick() {
  if (video.readyState < 2 || video.currentTime === lastVideoTime) return;
  lastVideoTime = video.currentTime;
  const now = performance.now();
  frameNo++;

  const faceRes = faceLandmarker.detectForVideo(video, now);
  // The phone detector is heavier; ~10 runs/sec is plenty.
  if (settings.phone && frameNo % 2 === 0) {
    lastPhones = phoneDetector.detectForVideo(video, now).detections || [];
    model.pushPhone(lastPhones.reduce((m, d) => Math.max(m, d.categories[0]?.score ?? 0), 0), now);
  } else if (!settings.phone && lastPhones.length) {
    lastPhones = [];
    model.pushPhone(0, now);
  }

  const sample = readFace(faceRes);
  if (calibrating && sample.face) {
    calibrating.samples.push({ pitch: sample.pitch, yaw: sample.yaw, eyeDown: sample.eyeDown });
  }
  lastEval = model.evaluate(sample, settings, now);
  if (!calibrating) updateState(lastEval, now);

  if (!document.hidden) {
    draw(sample);
    renderMeter();
    renderSignals(lastEval);
  }
}

function readFace(res) {
  if (!res.faceLandmarks?.length) return { face: false };
  const bs = {};
  for (const c of res.faceBlendshapes?.[0]?.categories ?? []) bs[c.categoryName] = c.score;
  const pose = res.facialTransformationMatrixes?.[0]
    ? headPose(res.facialTransformationMatrixes[0].data)
    : { pitch: 0, yaw: 0 };
  return {
    face: true,
    landmarks: res.faceLandmarks[0],
    pitch: pose.pitch,
    yaw: pose.yaw,
    eyeDown: ((bs.eyeLookDownLeft ?? 0) + (bs.eyeLookDownRight ?? 0)) / 2,
    blink: Math.min(bs.eyeBlinkLeft ?? 0, bs.eyeBlinkRight ?? 0),
  };
}

// ------------------------------------------------------------------ state machine
function updateState(ev, now) {
  if (state === 'test') {
    if (now >= testUntil) {
      sds.hideOverlay();
      state = 'focus';
    }
    return renderState(ev, now);
  }

  const away = ev.away && now >= snoozeUntil;
  if (away) {
    backSince = 0;
    if (state === 'focus') {
      state = 'away';
      awaySince = now;
    } else if (state === 'away' && now - awaySince >= settings.delay) {
      state = 'alert';
      sds.showOverlay();
    }
  } else if (state === 'away') {
    state = 'focus';
  } else if (state === 'alert') {
    // A short, steady look back stops the alert, so it doesn't flicker.
    if (!backSince) backSince = now;
    if (now - backSince >= 600) {
      sds.hideOverlay();
      state = 'focus';
      backSince = 0;
    }
  }
  renderState(ev, now);
}

sds.onOverlayDismissed(() => {
  if (state !== 'test') snoozeUntil = performance.now() + 15000;
  state = 'focus';
});

// ------------------------------------------------------------------ drawing
const COLORS = { focus: '#4ade80', warn: '#fbbf24', alert: '#fb7185', idle: '#94a3b8' };
const stateColor = () =>
  paused ? COLORS.idle : state === 'alert' || state === 'test' ? COLORS.alert : state === 'away' ? COLORS.warn : COLORS.focus;

function draw(sample) {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(canvas.clientWidth * dpr);
  const h = Math.round(canvas.clientHeight * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const s = Math.max(w / vw, h / vh);
  const ox = (w - vw * s) / 2;
  const oy = (h - vh * s) / 2;
  // normalized landmark -> mirrored canvas px
  const X = (nx) => w - (ox + nx * vw * s);
  const Y = (ny) => oy + ny * vh * s;

  ctx.save();
  ctx.setTransform(-1, 0, 0, 1, w, 0);
  ctx.drawImage(video, ox, oy, vw * s, vh * s);
  ctx.restore();
  ctx.fillStyle = 'rgba(8, 10, 14, 0.25)';
  ctx.fillRect(0, 0, w, h);

  const color = stateColor();

  if (sample.face) {
    const lm = sample.landmarks;
    const line = (conns) => {
      ctx.beginPath();
      for (const { start, end } of conns) {
        ctx.moveTo(X(lm[start].x), Y(lm[start].y));
        ctx.lineTo(X(lm[end].x), Y(lm[end].y));
      }
      ctx.stroke();
    };
    ctx.lineWidth = 1.3 * dpr;

    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6 * dpr;
    ctx.shadowColor = color;
    ctx.shadowBlur = 10 * dpr;
    line(FaceLandmarker.FACE_LANDMARKS_LEFT_EYE);
    line(FaceLandmarker.FACE_LANDMARKS_RIGHT_EYE);

    for (const c of IRIS_CENTERS) {
      const cx = X(lm[c].x);
      const cy = Y(lm[c].y);
      const r = Math.hypot(X(lm[c + 1].x) - cx, Y(lm[c + 1].y) - cy);
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy, Math.max(1.5 * dpr, r * 0.3), 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    }
    ctx.shadowBlur = 0;
  }

  for (const d of lastPhones) {
    const score = d.categories[0]?.score ?? 0;
    if (score < 0.3) continue;
    const bb = d.boundingBox;
    const bx = w - (ox + (bb.originX + bb.width) * s);
    const by = oy + bb.originY * s;
    const bw = bb.width * s;
    const bh = bb.height * s;
    const L = Math.min(bw, bh) * 0.22;
    ctx.save();
    ctx.strokeStyle = COLORS.alert;
    ctx.lineWidth = 2.5 * dpr;
    ctx.lineCap = 'round';
    ctx.shadowColor = COLORS.alert;
    ctx.shadowBlur = 12 * dpr;
    ctx.beginPath();
    for (const [cx, cy, sx, sy] of [[bx, by, 1, 1], [bx + bw, by, -1, 1], [bx, by + bh, 1, -1], [bx + bw, by + bh, -1, -1]]) {
      ctx.moveTo(cx + sx * L, cy);
      ctx.lineTo(cx, cy);
      ctx.lineTo(cx, cy + sy * L);
    }
    ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.font = `600 ${11 * dpr}px ui-sans-serif, -apple-system, "Segoe UI", sans-serif`;
    ctx.fillStyle = COLORS.alert;
    ctx.fillText(`Phone ${Math.round(score * 100)}%`, bx, Math.max(12 * dpr, by - 6 * dpr));
    ctx.restore();
  }
}

function renderMeter() {
  const score = lastEval ? (lastEval.phone ? Math.min(1, lastEval.gaze) : Math.min(1, lastEval.gaze) * 0.5) : 0;
  const fill = $('meterFill');
  fill.style.width = `${Math.min(100, score * 100)}%`;
  fill.style.background = score >= 1 ? 'var(--alert)' : score >= 0.7 ? 'var(--warn)' : 'var(--focus)';
}

// Small "Eyes" / "Phone" chips on the camera view.
let lastSignalsKey = '';
function renderSignals(ev) {
  const eyes = paused || !ev || ev.learning ? '' : ev.eyesAway ? 'warn' : 'ok';
  const phone = !settings.phone ? 'off' : ev?.phone ? 'bad' : '';
  const key = eyes + '|' + phone;
  if (key === lastSignalsKey) return;
  lastSignalsKey = key;
  $('sigEyes').className = `signal ${eyes}`;
  $('sigEyes').title = eyes === 'warn' ? 'Eyes off the screen' : eyes === 'ok' ? 'Eyes on the screen' : 'Learning your pose';
  $('sigPhone').className = `signal ${phone}`;
  $('sigPhone').title = phone === 'off' ? 'Phone detection is off' : phone ? 'Phone in view' : 'No phone in view';
}

// ------------------------------------------------------------------ status
let lastStatusKey = '';
function renderState(ev, now) {
  let kind;
  let text;
  if (state === 'alert' || state === 'test') {
    kind = 'alert';
    text = state === 'test' ? 'Test: drag the video where you want it' : 'On your phone';
  } else if (state === 'away') {
    kind = 'warn';
    text = settings.phone ? 'Phone + eyes away' : 'Eyes away';
  } else if (now < snoozeUntil) {
    kind = 'loading';
    text = `Snoozed ${Math.ceil((snoozeUntil - now) / 1000)}s`;
  } else if (ev.learning) {
    kind = 'loading';
    text = 'Learning your pose…';
  } else if (ev.phone) {
    kind = 'warn';
    text = 'Phone spotted';
  } else {
    kind = 'focus';
    text = ev.eyesAway ? (settings.phone ? 'Eyes away (no phone)' : 'Eyes away') : 'Focused';
  }
  if (kind + text !== lastStatusKey) {
    lastStatusKey = kind + text;
    setStatus(kind, text);
    $('stage').className = `view ${kind === 'alert' ? 'state-alert' : kind === 'warn' ? 'state-warn' : ''}`;
  }
}

function setStatus(kind, text) {
  $('statusPill').className = `pill pill-${kind}`;
  $('statusText').textContent = text;
}

function setEmpty(text, { spinner = true, settingsButton = false } = {}) {
  $('stageEmpty').classList.remove('hidden');
  $('stageEmptyText').textContent = text;
  $('stageEmpty').querySelector('.spinner').classList.toggle('hidden', !spinner);
  $('cameraSettingsBtn').classList.toggle('hidden', !settingsButton);
}

// ------------------------------------------------------------------ calibration
async function calibrate() {
  if (!running || calibrating) return;
  closeSheet();
  const veil = $('calibrateVeil');
  const count = $('calibrateCount');
  veil.classList.remove('hidden');
  for (let i = 3; i > 0; i--) {
    count.textContent = i;
    await new Promise((r) => setTimeout(r, 700));
  }
  calibrating = { samples: [] };
  count.textContent = '•';
  await new Promise((r) => setTimeout(r, 1500));
  const { samples } = calibrating;
  calibrating = null;
  veil.classList.add('hidden');
  if (samples.length < 10) {
    setStatus('warn', "Couldn't see your face");
    return;
  }
  const b = baselineFrom(samples);
  model.setBaseline(b);
  store.set('baseline', b);
  state = 'focus';
  lastStatusKey = '';
}

// ------------------------------------------------------------------ alert source
function showSource(info) {
  $('sourceLabel').textContent =
    info.type === 'youtube' ? `YouTube · ${info.label.replace(/^https?:\/\/(www\.)?/, '')}` : info.label;
  $('sourceLabel').title = info.label;
  const st = $('sourceStatus');
  const text = {
    ready: info.type === 'builtin' ? 'Ready · a "put the phone down" screen with a beep' : 'Ready · starts instantly',
    loading: 'Preparing video…',
    error: info.error || 'Could not load this video',
  }[info.status];
  st.textContent = info.invalid || text;
  st.className = `source-status ${info.invalid || info.status === 'error' ? 'err' : info.status === 'ready' ? 'ok' : ''}`;
}

let sourcePoll = 0;
async function refreshSource() {
  const info = await sds.getSource();
  showSource(info);
  clearTimeout(sourcePoll);
  if (info.status === 'loading') sourcePoll = setTimeout(refreshSource, 700);
}

async function withBusy(fn) {
  for (const id of ['ytBtn', 'fileBtn', 'resetBtn', 'testBtn']) $(id).disabled = true;
  try {
    const info = await fn();
    if (info) showSource(info);
  } finally {
    for (const id of ['ytBtn', 'fileBtn', 'resetBtn', 'testBtn']) $(id).disabled = false;
  }
}

// ------------------------------------------------------------------ UI wiring
function openSheet() {
  $('sheet').classList.add('open');
  $('sheet').setAttribute('aria-hidden', 'false');
  $('scrim').classList.remove('hidden');
  refreshSource();
}
function closeSheet() {
  $('sheet').classList.remove('open');
  $('sheet').setAttribute('aria-hidden', 'true');
  $('scrim').classList.add('hidden');
}

function applySettingsToUI() {
  $('sensitivity').value = settings.sensitivity;
  $('sensVal').textContent = settings.sensitivity;
  $('delay').value = settings.delay;
  $('delayVal').textContent = `${(settings.delay / 1000).toFixed(1)}s`;
  $('optPhone').checked = settings.phone;
  $('phoneHint').textContent = settings.phone
    ? 'Alerts only when a phone is visible and your eyes are away'
    : 'Off: looking away alone triggers the alert';
}

const MODE_HINTS = {
  window: 'A small window you can drag and resize. It reopens where you left it.',
  fullscreen: 'Covers the whole screen. Click it to snooze.',
};
function showMode(mode) {
  for (const b of document.querySelectorAll('#modeSeg button')) {
    b.setAttribute('aria-checked', String(b.dataset.mode === mode));
  }
  $('modeHint').textContent = MODE_HINTS[mode];
}

function bindUI() {
  $('settingsBtn').addEventListener('click', openSheet);
  $('closeSheet').addEventListener('click', closeSheet);
  $('scrim').addEventListener('click', closeSheet);
  document.addEventListener('keydown', (e) => e.key === 'Escape' && closeSheet());

  for (const key of ['sensitivity', 'delay']) {
    $(key).addEventListener('input', (e) => {
      settings[key] = Number(e.target.value);
      saveSettings();
      applySettingsToUI();
    });
  }
  $('optPhone').addEventListener('change', (e) => {
    settings.phone = e.target.checked;
    saveSettings();
    applySettingsToUI();
  });

  sds.getOverlayMode().then(showMode);
  for (const b of document.querySelectorAll('#modeSeg button')) {
    b.addEventListener('click', async () => showMode(await sds.setOverlayMode(b.dataset.mode)));
  }

  $('ytForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const link = $('ytInput').value.trim();
    if (!link) return;
    showSource({ type: 'youtube', label: link, status: 'loading' });
    withBusy(async () => {
      const info = await sds.setYouTube(link);
      if (!info.invalid) $('ytInput').value = '';
      return info;
    });
  });
  $('fileBtn').addEventListener('click', () => withBusy(() => sds.chooseFile()));
  $('resetBtn').addEventListener('click', () => withBusy(() => sds.resetSource()));
  $('testBtn').addEventListener('click', () => {
    closeSheet();
    state = 'test';
    testUntil = performance.now() + 60000;
    sds.showOverlay({ test: true });
  });
  $('calibrateBtn').addEventListener('click', calibrate);
  $('cameraSettingsBtn').addEventListener('click', () => sds.openCameraSettings());

  $('pauseBtn').addEventListener('click', async () => {
    const btn = $('pauseBtn');
    if (!paused) {
      paused = true;
      running = false;
      clearTimeout(loopTimer);
      stopCamera();
      if (state === 'alert' || state === 'test') sds.hideOverlay();
      state = 'focus';
      btn.title = 'Resume camera';
      btn.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M7 5v14l12-7z" fill="currentColor"/></svg>';
      $('calibrateBtn').disabled = true;
      setStatus('loading', 'Paused');
      lastStatusKey = '';
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      $('meterFill').style.width = '0%';
      lastEval = null;
      renderSignals(null);
    } else {
      btn.disabled = true;
      if (await startCamera()) {
        paused = false;
        running = true;
        lastVideoTime = -1;
        btn.title = 'Pause camera';
        btn.innerHTML =
          '<svg viewBox="0 0 24 24" width="16" height="16"><rect x="6" y="5" width="4" height="14" rx="1" fill="currentColor"/><rect x="14" y="5" width="4" height="14" rx="1" fill="currentColor"/></svg>';
        $('calibrateBtn').disabled = false;
        loop();
      }
      btn.disabled = false;
    }
  });
}

boot();
