const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  protocol,
  screen,
  session,
  shell,
  systemPreferences,
} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');

// Keep detection running at full speed even when the window is hidden,
// minimised or covered by other apps — that's exactly when you need it.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

const RENDERER_DIR = path.join(__dirname, '..', 'renderer');
const SETTINGS_FILE = () => path.join(app.getPath('userData'), 'settings.json');
// YouTube refuses to play embeds that don't send a Referer (error 153).
const YT_REFERRER = 'http://localhost/';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.task': 'application/octet-stream',
  '.tflite': 'application/octet-stream',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/mp4', // most .mov files are H.264 and play fine when labelled mp4
  '.webm': 'video/webm',
  '.ogg': 'video/ogg',
  '.ogv': 'video/ogg',
  '.mkv': 'video/webm',
};

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
]);

/** @type {BrowserWindow | null} */ let mainWin = null;

// ---------------------------------------------------------------- settings
function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE(), 'utf8'));
  } catch {
    return {};
  }
}
function writeSettings(patch) {
  const next = { ...readSettings(), ...patch };
  fs.mkdirSync(path.dirname(SETTINGS_FILE()), { recursive: true });
  fs.writeFileSync(SETTINGS_FILE(), JSON.stringify(next, null, 2));
  return next;
}

/** @returns {{type:'builtin'} | {type:'file', path:string} | {type:'youtube', id:string, start:number, url:string}} */
function currentSource() {
  const s = readSettings();
  if (s.source?.type === 'youtube' && s.source.id) return s.source;
  if (s.source?.type === 'file' && s.source.path && fs.existsSync(s.source.path)) return s.source;
  // settings from v0.1
  if (s.videoPath && fs.existsSync(s.videoPath)) return { type: 'file', path: s.videoPath };
  return { type: 'builtin' };
}

/** Accepts watch, youtu.be, shorts, embed and live links. */
function parseYouTube(input) {
  let url;
  try {
    url = new URL(String(input).trim());
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^www\.|^m\.|^music\./, '');
  let id = null;
  if (host === 'youtu.be') id = url.pathname.slice(1).split('/')[0];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (url.pathname === '/watch') id = url.searchParams.get('v');
    else {
      const m = url.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/?#]+)/);
      if (m) id = m[1];
    }
  }
  if (!id || !/^[\w-]{11}$/.test(id)) return null;
  const t = url.searchParams.get('t') || url.searchParams.get('start') || '0';
  const hms = t.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
  const start = hms ? (+hms[1] || 0) * 3600 + (+hms[2] || 0) * 60 + (+hms[3] || 0) : 0;
  return { type: 'youtube', id, start, url: String(input).trim() };
}

// ---------------------------------------------------------------- protocol
// app://local/<file>  -> files inside src/renderer (no path traversal)
// app://media/current -> the chosen alert video file, with Range support
function fileResponse(filePath, request) {
  const stat = fs.statSync(filePath);
  const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  const range = request.headers.get('range');
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    const start = m && m[1] ? parseInt(m[1], 10) : 0;
    const end = m && m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : stat.size - 1;
    if (start >= stat.size || start > end) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${stat.size}` } });
    }
    return new Response(Readable.toWeb(fs.createReadStream(filePath, { start, end })), {
      status: 206,
      headers: {
        'Content-Type': type,
        'Content-Length': String(end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
      },
    });
  }
  return new Response(Readable.toWeb(fs.createReadStream(filePath)), {
    status: 200,
    headers: { 'Content-Type': type, 'Content-Length': String(stat.size), 'Accept-Ranges': 'bytes' },
  });
}

function registerProtocol() {
  protocol.handle('app', (request) => {
    const url = new URL(request.url);
    try {
      if (url.host === 'media') {
        const src = currentSource();
        if (src.type !== 'file') return new Response('No video selected', { status: 404 });
        return fileResponse(src.path, request);
      }
      if (url.host === 'local') {
        const target = path.normalize(path.join(RENDERER_DIR, decodeURIComponent(url.pathname)));
        if (!target.startsWith(RENDERER_DIR + path.sep)) return new Response('Forbidden', { status: 403 });
        if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
          return new Response('Not found', { status: 404 });
        }
        return fileResponse(target, request);
      }
    } catch (err) {
      return new Response(String(err), { status: 500 });
    }
    return new Response('Not found', { status: 404 });
  });
}

// ---------------------------------------------------------------- main window
const appWebPrefs = () => ({
  preload: path.join(__dirname, 'preload.js'),
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  backgroundThrottling: false,
  autoplayPolicy: 'no-user-gesture-required',
});

function createMainWindow() {
  mainWin = new BrowserWindow({
    width: 560,
    height: 420,
    minWidth: 360,
    minHeight: 280,
    title: 'Stop Doomscrolling',
    backgroundColor: '#0b0d12',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 14, y: 14 },
    autoHideMenuBar: true,
    show: false,
    webPreferences: appWebPrefs(),
  });
  mainWin.once('ready-to-show', () => mainWin.show());
  mainWin.loadURL('app://local/index.html');
  mainWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWin.on('closed', () => {
    mainWin = null;
    app.quit();
  });
  if (process.env.SDS_DEBUG) {
    mainWin.webContents.on('console-message', (e) => console.log(`[renderer] ${e.message}`));
  }
  // Dev aid: SDS_SCREENSHOT=/path/out.png saves a capture of the window after 8s.
  if (process.env.SDS_SCREENSHOT) {
    setTimeout(async () => {
      const img = await mainWin.webContents.capturePage();
      fs.writeFileSync(process.env.SDS_SCREENSHOT, img.toPNG());
      console.log(`[debug] screenshot saved to ${process.env.SDS_SCREENSHOT}`);
    }, 8000);
  }
}

// ---------------------------------------------------------------- overlays
// Two hidden, pre-loaded windows so an alert starts instantly:
//  - fileWin: our own page, plays a local video or the built-in alert
//  - ytWin:   the YouTube embed itself (no preload/IPC — it's a remote page)
let fileWin = null;
let fileReady = false;
const fileQueue = [];
let ytWin = null;
let ytState = 'idle'; // idle | loading | ready | error
let ytError = '';
let ytPrepareToken = 0;
let active = null; // 'file' | 'youtube' | null
let pollTimer = 0;

const overlayMode = () => (readSettings().overlayMode === 'fullscreen' ? 'fullscreen' : 'window');
let placing = false;

/** Saved window-mode bounds, pulled back on screen if a display was removed. */
function windowModeBounds() {
  const saved = readSettings().overlayBounds;
  const fallback = () => {
    const wa = screen.getPrimaryDisplay().workArea;
    const w = Math.round(Math.min(480, wa.width * 0.4));
    const h = Math.round((w * 9) / 16);
    return { x: wa.x + wa.width - w - 24, y: wa.y + wa.height - h - 24, width: w, height: h };
  };
  if (!saved || !saved.width || !saved.height) return fallback();
  const wa = screen.getDisplayMatching(saved).workArea;
  const width = Math.min(saved.width, wa.width);
  const height = Math.min(saved.height, wa.height);
  return {
    width,
    height,
    x: Math.min(Math.max(saved.x, wa.x), wa.x + wa.width - width),
    y: Math.min(Math.max(saved.y, wa.y), wa.y + wa.height - height),
  };
}

function placeOverlay(win) {
  placing = true;
  if (overlayMode() === 'fullscreen') {
    win.setResizable(false);
    win.setMovable(false);
    win.setBounds(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).bounds);
  } else {
    win.setResizable(true);
    win.setMovable(true);
    win.setBounds(windowModeBounds());
  }
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  setTimeout(() => (placing = false), 300);
}

// Remember where you dragged / resized the video window.
let saveBoundsTimer = 0;
function trackBounds(win) {
  const save = () => {
    if (placing || !win.isVisible() || overlayMode() !== 'window') return;
    clearTimeout(saveBoundsTimer);
    saveBoundsTimer = setTimeout(() => {
      if (!win.isDestroyed()) writeSettings({ overlayBounds: win.getBounds() });
    }, 250);
  };
  for (const ev of ['move', 'moved', 'resize', 'resized']) win.on(ev, save);
}

function overlayWindow(extraPrefs) {
  const win = new BrowserWindow({
    show: false,
    frame: false,
    resizable: true,
    movable: true,
    minWidth: 240,
    minHeight: 140,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: true,
    roundedCorners: true,
    backgroundColor: '#000000',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
      ...extraPrefs,
    },
  });
  trackBounds(win);
  return win;
}

function ensureFileWin() {
  if (fileWin && !fileWin.isDestroyed()) return fileWin;
  fileReady = false;
  fileWin = overlayWindow({ preload: path.join(__dirname, 'preload.js') });
  fileWin.loadURL('app://local/overlay.html');
  if (process.env.SDS_DEBUG) {
    fileWin.webContents.on('console-message', (e) => console.log(`[overlay] ${e.message}`));
  }
  fileWin.on('closed', () => {
    fileWin = null;
    fileReady = false;
  });
  return fileWin;
}

// Messages wait until the overlay page says it's ready (this was the
// "video never plays the first time" bug).
function sendToFileWin(channel, payload) {
  ensureFileWin();
  if (fileReady) fileWin.webContents.send(channel, payload);
  else fileQueue.push([channel, payload]);
}

function prepareFile() {
  const src = currentSource();
  sendToFileWin('overlay:load', {
    src: src.type === 'file' ? `app://media/current?v=${Date.now()}` : null,
  });
}

const ytEmbedUrl = ({ id, start }) =>
  `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&mute=1&controls=0&playsinline=1&rel=0` +
  `&iv_load_policy=3&disablekb=1&fs=0${start ? `&start=${start}` : ''}`;

const ytExec = (code) =>
  ytWin && !ytWin.isDestroyed() ? ytWin.webContents.executeJavaScript(code, true).catch(() => null) : null;

// Load the embed muted, wait until it actually plays, then pause it at the
// start. Showing an alert later is just "unmute + play" — no network wait.
async function prepareYouTube(src) {
  const token = ++ytPrepareToken;
  ytState = 'loading';
  ytError = '';
  if (!ytWin || ytWin.isDestroyed()) {
    ytWin = overlayWindow({});
    ytWin.on('closed', () => {
      ytWin = null;
      ytState = 'idle';
    });
    ytWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    ytWin.webContents.on('will-navigate', (e) => e.preventDefault());
  }
  ytWin.loadURL(ytEmbedUrl(src), { httpReferrer: YT_REFERRER }).catch(() => {});

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    if (token !== ytPrepareToken) return ytState;
    const r = await ytExec(`(() => {
      const v = document.querySelector('video');
      const err = document.querySelector('.ytp-error');
      if (err && err.offsetParent !== null) return 'error:' + (err.innerText || '').replace(/\\s+/g, ' ').slice(0, 120);
      if (v && !v.paused && v.currentTime > 0) {
        v.pause();
        v.currentTime = ${src.start || 0};
        if (!window.__sds) {
          window.__sds = { dismissed: false };
          v.addEventListener('ended', () => { v.currentTime = ${src.start || 0}; v.play(); });
          const style = document.createElement('style');
          style.textContent =
            // the shield stops clicks from pausing YouTube; in window mode you drag the video by it
            '#sds-shield{position:fixed;inset:0;z-index:2147483646}' +
            'html[data-sds-mode=window] #sds-shield{-webkit-app-region:drag}' +
            'html[data-sds-mode=fullscreen] #sds-shield{cursor:pointer}' +
            '#sds-bar{position:fixed;left:0;right:0;top:0;height:40px;z-index:2147483647;display:flex;align-items:center;' +
            'justify-content:space-between;gap:8px;padding:0 8px 0 14px;font:600 13px -apple-system,Segoe UI,sans-serif;color:#fff;' +
            'background:linear-gradient(#000d,#0000);-webkit-app-region:drag;white-space:nowrap;overflow:hidden}' +
            '#sds-btn{-webkit-app-region:no-drag;border:0;border-radius:8px;padding:5px 10px;background:#ffffff26;color:#fff;' +
            'font:600 12px -apple-system,Segoe UI,sans-serif;cursor:pointer}#sds-btn:hover{background:#ffffff40}' +
            '.ytp-pause-overlay,.ytp-chrome-top,.ytp-watermark,.ytp-gradient-top{display:none!important}';
          document.head.appendChild(style);
          // YouTube enforces Trusted Types, so build DOM nodes instead of innerHTML.
          const shield = document.createElement('div');
          shield.id = 'sds-shield';
          shield.addEventListener('click', () => {
            if (document.documentElement.dataset.sdsMode === 'fullscreen') window.__sds.dismissed = true;
          });
          const bar = document.createElement('div');
          bar.id = 'sds-bar';
          const label = document.createElement('span');
          label.textContent = '● Put the phone down';
          const btn = document.createElement('button');
          btn.id = 'sds-btn';
          btn.addEventListener('click', () => { window.__sds.dismissed = true; });
          bar.append(label, btn);
          document.body.append(shield, bar);
        }
        return 'ready';
      }
      return 'wait';
    })()`);
    if (r === 'ready') {
      ytState = 'ready';
      return ytState;
    }
    if (typeof r === 'string' && r.startsWith('error:')) {
      ytState = 'error';
      ytError = /150|101|disabled|owner/i.test(r)
        ? "The owner doesn't allow this video to play outside YouTube. Try another one."
        : 'YouTube refused to play this video. Try another one.';
      return ytState;
    }
  }
  ytState = 'error';
  ytError = "Couldn't load the video in time. Are you online?";
  return ytState;
}

function prepareSource() {
  prepareFile();
  const src = currentSource();
  if (src.type === 'youtube') return prepareYouTube(src);
  ytPrepareToken++;
  if (ytWin && !ytWin.isDestroyed()) ytWin.destroy();
  ytState = 'idle';
  return Promise.resolve('ready');
}

function sourceInfo() {
  const src = currentSource();
  if (src.type === 'file') return { type: 'file', label: path.basename(src.path), status: 'ready' };
  if (src.type === 'youtube') {
    return { type: 'youtube', label: src.url, status: ytState === 'idle' ? 'loading' : ytState, error: ytError };
  }
  return { type: 'builtin', label: 'Built-in alert', status: 'ready' };
}

function showOverlay({ test = false } = {}) {
  const src = currentSource();
  const mode = overlayMode();
  if (active) hideOverlay();
  if (src.type === 'youtube' && ytState === 'ready' && ytWin && !ytWin.isDestroyed()) {
    active = 'youtube';
    ytExec(`(() => {
      const v = document.querySelector('video');
      window.__sds.dismissed = false;
      document.documentElement.dataset.sdsMode = ${JSON.stringify(mode)};
      document.getElementById('sds-btn').textContent = ${JSON.stringify(test ? 'Done' : 'Snooze 15s')};
      v.currentTime = ${src.start || 0};
      v.muted = false;
      v.volume = 1;
      v.play();
    })()`);
    placeOverlay(ytWin);
    ytWin.showInactive();
    ytWin.moveTop();
    clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      const dismissed = await ytExec('window.__sds && window.__sds.dismissed');
      if (dismissed) {
        hideOverlay();
        mainWin?.webContents.send('overlay:dismissed');
      }
    }, 250);
    return;
  }
  // Local file, built-in alert, or YouTube not ready yet (falls back instantly).
  active = 'file';
  const win = ensureFileWin();
  sendToFileWin('overlay:play', { builtinOnly: src.type !== 'file', mode, test });
  placeOverlay(win);
  win.showInactive(); // don't steal keyboard focus from whatever you were doing
  win.moveTop();
}

function hideOverlay() {
  clearInterval(pollTimer);
  if (active === 'youtube' && ytWin && !ytWin.isDestroyed()) {
    ytExec(`(() => { const v = document.querySelector('video'); if (v) { v.pause(); v.muted = true; } })()`);
    ytWin.hide();
  }
  if (active === 'file' && fileWin && !fileWin.isDestroyed()) {
    sendToFileWin('overlay:stop');
    fileWin.hide();
  }
  active = null;
}

// ---------------------------------------------------------------- ipc
function registerIpc() {
  ipcMain.handle('source:get', () => sourceInfo());

  ipcMain.handle('source:chooseFile', async () => {
    const res = await dialog.showOpenDialog(mainWin, {
      title: 'Choose the video to play when you look at your phone',
      properties: ['openFile'],
      filters: [{ name: 'Videos', extensions: ['mp4', 'm4v', 'mov', 'webm', 'ogg', 'ogv', 'mkv'] }],
    });
    if (res.canceled || !res.filePaths[0]) return sourceInfo();
    writeSettings({ source: { type: 'file', path: res.filePaths[0] }, videoPath: null });
    await prepareSource();
    return sourceInfo();
  });

  ipcMain.handle('source:setYouTube', async (_e, link) => {
    const src = parseYouTube(link);
    if (!src) return { ...sourceInfo(), invalid: "That doesn't look like a YouTube video link." };
    writeSettings({ source: src, videoPath: null });
    await prepareSource();
    return sourceInfo();
  });

  ipcMain.handle('source:reset', async () => {
    writeSettings({ source: { type: 'builtin' }, videoPath: null });
    await prepareSource();
    return sourceInfo();
  });

  ipcMain.on('overlay:show', (_e, opts) => showOverlay(opts || {}));
  ipcMain.handle('overlay:getMode', () => overlayMode());
  ipcMain.handle('overlay:setMode', (_e, mode) => {
    writeSettings({ overlayMode: mode === 'fullscreen' ? 'fullscreen' : 'window' });
    return overlayMode();
  });
  ipcMain.on('overlay:hide', () => hideOverlay());

  // From the file overlay page
  ipcMain.on('overlay:ready', (e) => {
    if (!fileWin || e.sender !== fileWin.webContents) return;
    fileReady = true;
    while (fileQueue.length) fileWin.webContents.send(...fileQueue.shift());
  });
  ipcMain.on('overlay:dismissed', () => {
    hideOverlay();
    mainWin?.webContents.send('overlay:dismissed');
  });

  ipcMain.handle('camera:openSettings', () => {
    if (process.platform === 'darwin') {
      shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Camera');
    } else if (process.platform === 'win32') {
      shell.openExternal('ms-settings:privacy-webcam');
    }
  });
}

// ---------------------------------------------------------------- boot
app.whenReady().then(async () => {
  // Only ever grant camera (media) access, and only to our own pages.
  const isOurs = (url) => typeof url === 'string' && url.startsWith('app://local/');
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb, details) => {
    cb(permission === 'media' && isOurs(details.requestingUrl || wc.getURL()));
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission, origin) => {
    return permission === 'media' && (origin === 'app://local' || isOurs(wc?.getURL()));
  });

  if (process.platform === 'darwin') {
    try {
      await systemPreferences.askForMediaAccess('camera');
    } catch {
      /* user can still grant later in System Settings */
    }
  }

  registerProtocol();
  registerIpc();
  createMainWindow();
  prepareSource();
});

app.on('window-all-closed', () => app.quit());
