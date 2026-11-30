# Stop Doomscrolling

A small desktop app for **macOS and Windows** that watches your webcam and plays a video
the moment your eyes leave the screen to check your phone.

Everything runs **on your device**. Camera frames are never saved or sent anywhere.

## What it does

- A small window that shows **only your camera**, with your eyes and irises traced live, and
  phones boxed in red when they show up on camera.
- **Detects distraction** when your head tilts down or turns away, your eyes look down, your face
  leaves the frame, or a phone appears on camera.
- **Plays an alert video** over everything:
  - a **YouTube link**. It is loaded muted in the background ahead of time, so it starts in about 0.2 s.
  - a **local video file** (mp4 / mov / webm). It starts in under 0.1 s.
  - or a built-in "put the phone down" screen with a beep.
- The alert stops as soon as you look back at the screen. Click it to snooze for 15 s.

## Quick start

Requires **Node.js 22.12+**.

```bash
git clone <your-repo-url> stop-doomscrolling
cd stop-doomscrolling
npm install      # also downloads the two on-device models (~11 MB)
npm start
```

On first launch, allow camera access. Then open **⚙ Settings** (top right):

1. Paste a YouTube link and press **Use**, or click **Choose file…**.
2. Click **Test** to preview the alert.
3. Optionally, sit the way you normally work and click **Calibrate to my screen**. Otherwise the
   app learns your pose automatically during the first couple of seconds.

| Setting | What it does |
| --- | --- |
| Sensitivity | Lower = you can move more before it triggers. Higher = catches small glances. |
| Trigger after | How long you must look away before the video plays (0.2–3 s). |
| Detect phone in view | Fires as soon as a phone is visible to the camera. |

If you get false alarms, recalibrate first. Then lower the sensitivity.

> **YouTube notes:** it needs an internet connection. Some videos are blocked from playing outside
> YouTube by their owner. The app tells you when that happens; just pick another one. Only the
> video is fetched from YouTube. Camera frames never leave your machine.

## Build an installer

```bash
npm run dist:mac   # .dmg   (run on macOS)
npm run dist:win   # .exe   (run on Windows)
```

The output goes to `dist/`. For a signed macOS build, set up your Apple Developer ID as described
in the [electron-builder docs](https://www.electron.build/code-signing). The camera entitlement
is already in `build/entitlements.mac.plist`.

## How it works

```
webcam ──► MediaPipe FaceLandmarker (478 landmarks, iris, blendshapes, head pose)  ~30 fps
      └──► MediaPipe ObjectDetector (EfficientDet-Lite0, "cell phone" only)          ~10 fps
                         │
                 attention.js  — compares head pitch / yaw and eye-look-down against
                                 your calibrated baseline, plus phone presence
                         │
                 app.js state machine: focused → away (debounce) → alert
                         │
                 main.js overlay — pre-loaded, always on top, plays your file / YouTube video
```

- `src/main/main.js`: Electron main process. Handles windows, camera permission, the sandboxed
  `app://` protocol (it also streams your video with range requests), and the overlay window.
- `src/main/preload.js`: a minimal, context-isolated bridge.
- `src/renderer/attention.js`: the detection logic. It is pure functions, so it's easy to tweak.
- `src/renderer/app.js`: camera, inference loop, drawing, UI.
- `src/renderer/overlay.*`: the alert window for local files and the built-in alert. YouTube plays
  in its own sandboxed window with no access to the app.
- `scripts/setup-vendor.mjs`: copies the MediaPipe WASM runtime and downloads the models.

## Privacy

- Camera frames are processed in memory and immediately discarded.
- No network requests at runtime unless you choose a YouTube video. Models are downloaded once, during `npm install`.
- **Pause** turns the camera off completely.

## Known limitations

- The camera has to see you. A phone held completely out of view is caught by your head and eye
  pose, not by phone detection.
- Very dim rooms and strong backlight reduce accuracy.
- Detection keeps running while the window is minimised, but the app quits when you close the window.

## Contributing

PRs welcome! Ideas: tray / menu-bar mode, launch at login, schedules, focus history.

## License

[MIT](LICENSE). Models: [MediaPipe](https://github.com/google-ai-edge/mediapipe) (Apache 2.0).
