const api = window.sds;
const v = document.getElementById('v');
let hasVideo = false;
let audio = null;
let beepTimer = 0;

function beep() {
  try {
    audio = audio || new AudioContext();
    const t0 = audio.currentTime;
    for (let i = 0; i < 3; i++) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.frequency.value = 880;
      const t = t0 + i * 0.22;
      gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(0.25, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
      osc.connect(gain).connect(audio.destination);
      osc.start(t);
      osc.stop(t + 0.2);
    }
  } catch {
    /* audio is a nice-to-have */
  }
}

function showBuiltin() {
  document.body.classList.add('no-video');
  beep();
  clearInterval(beepTimer);
  beepTimer = setInterval(beep, 3000);
}

// Pre-load the video while hidden so it starts instantly on alert.
api.onLoad(({ src }) => {
  hasVideo = Boolean(src);
  if (src) {
    v.src = src;
    v.load();
  } else {
    v.removeAttribute('src');
    v.load();
  }
});

api.onPlay(({ builtinOnly, mode, test }) => {
  document.body.classList.toggle('mode-window', mode !== 'fullscreen');
  document.getElementById('snooze').textContent = test ? 'Done' : 'Snooze 15s';
  if (builtinOnly || !hasVideo) return showBuiltin();
  document.body.classList.remove('no-video');
  v.currentTime = 0;
  v.muted = false;
  v.play().catch((err) => {
    console.warn('video failed to play', err);
    showBuiltin();
  });
});

api.onStop(() => {
  v.pause();
  clearInterval(beepTimer);
});

v.addEventListener('error', () => {
  console.warn('video error', v.error?.code, v.error?.message);
  if (hasVideo && !v.paused) showBuiltin();
});

function dismiss() {
  v.pause();
  clearInterval(beepTimer);
  api.dismiss();
}
document.getElementById('snooze').addEventListener('click', dismiss);
document.addEventListener('click', (e) => {
  if (!document.body.classList.contains('mode-window') && e.target.id !== 'snooze') dismiss();
});

api.ready();
