import { createCanvas, loadImage } from '@napi-rs/canvas';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// Windows desktop shortcut / taskbar / tray assets only.
// Keep public/aporiax-icon*.png and the in-app branding unchanged.
const buildDirectory = new URL('../build/', import.meta.url);
const sourcePath = new URL('../electron/desktop-pet/aporia-idle.png', import.meta.url);
const source = await loadImage(await readFile(sourcePath));
const original = createCanvas(source.width, source.height).getContext('2d');
original.drawImage(source, 0, 0);
const rgba = original.getImageData(0, 0, source.width, source.height).data;
let left = source.width, top = source.height, right = -1, bottom = -1;
for (let y = 0; y < source.height; y++) for (let x = 0; x < source.width; x++) {
  if (rgba[(y * source.width + x) * 4 + 3] < 8) continue;
  left = Math.min(left, x); right = Math.max(right, x);
  top = Math.min(top, y); bottom = Math.max(bottom, y);
}
if (right < left || bottom < top || left === 0 || top === 0 ||
    right === source.width - 1 || bottom === source.height - 1) {
  throw new Error('Expected the idle companion sprite with transparent margins');
}
// Ignore faint, stray alpha when framing the existing art. Leave one source
// pixel around the silhouette so downsampling preserves the soft edge.
left--; right++; top--; bottom++;
const width = right - left + 1, height = bottom - top + 1;
const sizes = [16, 24, 32, 48, 64, 128, 256];
const frames = sizes.map(size => {
  const canvas = createCanvas(size, size);
  const context = canvas.getContext('2d');
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  // Keep the same framing at every DPI, including subpixel margins at 16px.
  const scale = (size * .98) / Math.max(width, height);
  const w = width * scale, h = height * scale;
  context.drawImage(source, left, top, width, height, (size - w) / 2, (size - h) / 2, w, h);
  return canvas.toBuffer('image/png');
});

const directory = Buffer.alloc(6 + sizes.length * 16);
directory.writeUInt16LE(1, 2);
directory.writeUInt16LE(sizes.length, 4);
let offset = directory.length;
sizes.forEach((size, index) => {
  const entry = 6 + index * 16;
  directory[entry] = size === 256 ? 0 : size;
  directory[entry + 1] = size === 256 ? 0 : size;
  directory.writeUInt16LE(1, entry + 4);
  directory.writeUInt16LE(32, entry + 6);
  directory.writeUInt32LE(frames[index].length, entry + 8);
  directory.writeUInt32LE(offset, entry + 12);
  offset += frames[index].length;
});
const icon = Buffer.concat([directory, ...frames]);
for (const name of ['icon.ico', 'icon-dark.ico']) {
  const destination = new URL(name, buildDirectory);
  if (process.argv.includes('--check')) {
    if (!(await readFile(destination)).equals(icon)) {
      throw new Error(`${name} does not match the selected shell icon source`);
    }
  } else {
    await writeFile(destination, icon);
  }
  console.log(`${process.argv.includes('--check') ? 'Verified' : 'Generated'} ${fileURLToPath(destination)}`);
}
if (process.argv.includes('--preview')) {
  await writeFile(new URL('../output/screenshots/aporiax-windows-idle-icon.png', import.meta.url), frames.at(-1));
}
console.log(`Windows icon resolutions: ${sizes.join(', ')}px; in-app assets untouched.`);
