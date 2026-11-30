// Turns raw face / phone signals into one decision:
//   ALERT = a phone is visible  AND  your eyes are off the screen.
// Looking at the keyboard (no phone) or a phone lying in view while you keep
// working (eyes on screen) does not trigger. With phone detection turned off
// (opts.phone === false) your eyes alone decide, using a stricter gaze bar.
// Pure logic, no DOM.

const RAD2DEG = 180 / Math.PI;

/** Head pitch / yaw / roll (degrees) from MediaPipe's 4x4 column-major face matrix. */
export function headPose(m) {
  const r = (row, col) => m[col * 4 + row];
  return {
    pitch: Math.atan2(r(2, 1), r(2, 2)) * RAD2DEG,
    yaw: Math.atan2(-r(2, 0), Math.hypot(r(2, 1), r(2, 2))) * RAD2DEG,
    roll: Math.atan2(r(1, 0), r(0, 0)) * RAD2DEG,
  };
}

/** Smallest signed difference between two angles in degrees. */
export function angleDelta(a, b) {
  let d = a - b;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

/** Sensitivity 1..10 -> multiplier on thresholds (higher sensitivity = smaller thresholds). */
export const sensitivityFactor = (s) => 1.6 - (s - 1) * 0.12;

// How long a phone sighting "counts" — detections flicker as the phone moves.
const PHONE_MEMORY_MS = 1500;

export class AttentionModel {
  constructor() {
    /** @type {{pitch:number,yaw:number,eyeDown:number,source:'auto'|'manual'}|null} */
    this.baseline = null;
    this.autoSamples = [];
    this.smooth = null;
    /** @type {{t:number, score:number}[]} */
    this.phoneHits = [];
    this.phoneScore = 0;
  }

  setBaseline(b) {
    this.baseline = b;
    this.autoSamples = [];
  }

  /** Records one phone-detector run (it runs less often than face tracking). */
  pushPhone(score, now) {
    this.phoneScore = score;
    this.phoneHits.push({ t: now, score });
    while (this.phoneHits.length && now - this.phoneHits[0].t > PHONE_MEMORY_MS) this.phoneHits.shift();
  }

  /**
   * @param {{face:boolean,pitch?:number,yaw?:number,eyeDown?:number,blink?:number}} s
   * @param {{sensitivity:number, phone?:boolean}} opts
   * @param {number} now
   */
  evaluate(s, opts, now) {
    const k = sensitivityFactor(opts.sensitivity);
    const needPhone = opts.phone !== false;

    // --- phone: at least 2 confident sightings within the last 1.5 s
    const phoneThr = 0.5 - (opts.sensitivity - 1) * 0.025; // 0.50 .. 0.28
    const hits = this.phoneHits.filter((h) => h.score >= phoneThr && now - h.t <= PHONE_MEMORY_MS).length;
    const phone = hits >= 2;

    // --- eyes
    if (!s.face) {
      this.smooth = null;
      // Can't see your eyes at all -> they're not on the screen.
      const eyesAway = Boolean(this.baseline);
      return { away: eyesAway && (phone || !needPhone), eyesAway, phone, face: false, gaze: eyesAway ? 1 : 0, phoneScore: this.phoneScore };
    }

    // Light smoothing to kill jitter without adding noticeable latency.
    const a = 0.55;
    const blinking = (s.blink ?? 0) > 0.55;
    if (!this.smooth) this.smooth = { pitch: s.pitch, yaw: s.yaw, eyeDown: s.eyeDown };
    else {
      this.smooth.pitch += a * angleDelta(s.pitch, this.smooth.pitch);
      this.smooth.yaw += a * angleDelta(s.yaw, this.smooth.yaw);
      // Blinks fake an "eyes down" spike, so hold the last value while blinking.
      if (!blinking) this.smooth.eyeDown += a * (s.eyeDown - this.smooth.eyeDown);
    }
    const cur = this.smooth;

    // Auto-baseline: assume the first ~1.5 s with a face is you looking at the screen.
    if (!this.baseline) {
      this.autoSamples.push({ ...cur });
      if (this.autoSamples.length >= 45) {
        this.baseline = {
          pitch: median(this.autoSamples.map((x) => x.pitch)),
          yaw: median(this.autoSamples.map((x) => x.yaw)),
          eyeDown: median(this.autoSamples.map((x) => x.eyeDown)),
          source: 'auto',
        };
      }
      return { away: false, eyesAway: false, phone, face: true, gaze: 0, learning: true, phoneScore: this.phoneScore };
    }

    const b = this.baseline;
    const pitchN = Math.abs(angleDelta(cur.pitch, b.pitch)) / (16 * k);
    const eyeN = Math.max(0, cur.eyeDown - b.eyeDown) / (0.32 * k);
    const yawN = Math.abs(angleDelta(cur.yaw, b.yaw)) / (28 * k);
    // Most phone glances are part head tilt, part eye movement, so give credit for the mix.
    const downN = Math.max(pitchN, eyeN, 0.6 * pitchN + 0.6 * eyeN);
    // A visible phone already confirms intent, so the gaze bar can be lower.
    const gaze = Math.max(downN, yawN) / 0.6;
    const eyesAway = gaze >= 1;
    // Without a phone to confirm it, require the full head / eye movement.
    const away = needPhone ? phone && eyesAway : gaze >= 1 / 0.6;

    return { away, eyesAway, phone, face: true, gaze, phoneScore: this.phoneScore };
  }
}

export function baselineFrom(samples) {
  return {
    pitch: median(samples.map((x) => x.pitch)),
    yaw: median(samples.map((x) => x.yaw)),
    eyeDown: median(samples.map((x) => x.eyeDown)),
    source: 'manual',
  };
}
