// Copies the MediaPipe runtime into the renderer and downloads the two
// on-device models. Runs automatically after `npm install`.
import { cpSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = join(root, 'node_modules', '@mediapipe', 'tasks-vision');
const vendor = join(root, 'src', 'renderer', 'vendor');
const models = join(root, 'src', 'renderer', 'models');

const MODELS = {
  'face_landmarker.task':
    'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
  'efficientdet_lite0.tflite':
    'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite',
};

if (!existsSync(pkg)) {
  console.error('[setup] @mediapipe/tasks-vision is not installed. Run `npm install` first.');
  process.exit(1);
}

mkdirSync(join(vendor, 'wasm'), { recursive: true });
cpSync(join(pkg, 'vision_bundle.mjs'), join(vendor, 'vision_bundle.mjs'));
cpSync(join(pkg, 'wasm'), join(vendor, 'wasm'), { recursive: true });
console.log('[setup] MediaPipe runtime copied to src/renderer/vendor');

mkdirSync(models, { recursive: true });
for (const [name, url] of Object.entries(MODELS)) {
  const dest = join(models, name);
  if (existsSync(dest) && statSync(dest).size > 0) {
    console.log(`[setup] ${name} already present`);
    continue;
  }
  process.stdout.write(`[setup] downloading ${name} ... `);
  const res = await fetch(url);
  if (!res.ok) {
    console.error(`failed (${res.status})`);
    process.exit(1);
  }
  writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  console.log(`${(statSync(dest).size / 1e6).toFixed(1)} MB`);
}
console.log('[setup] done');
