const { app, nativeImage } = require("electron");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
app.whenReady().then(() => {
  const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
  assert.equal(pkg.build.win.icon, "icon-dark.ico", "EXE icon must match the window/tray");
  assert.ok(pkg.build.files.includes("build/" + pkg.build.win.icon));
  const source = readFileSync(resolve("electron/main.js"), "utf8");
  assert.match(source, /const candidates = \[\s*join\(projectRoot, "build", "icon-dark.ico"\)/);
  const taskbarIds = source.match(/app\.setAppUserModelId\(app\.isPackaged\s*\?\s*"([^"]+)"\s*:\s*"([^"]+)"\)/);
  assert.ok(taskbarIds, "Taskbar identity must distinguish source launches from packaged launches");
  assert.equal(taskbarIds[1], pkg.build.appId, "Installed AUMID must match the Windows shortcut");
  assert.equal(taskbarIds[2], pkg.build.appId + ".dev", "npm start must not inherit the installed shortcut icon");
  assert.ok(source.indexOf("createMainWindow();", taskbarIds.index) > taskbarIds.index,
    "Set taskbar identity before opening the main window");
  const bytes = readFileSync(resolve("build", pkg.build.win.icon));
  const widths = [], coverage = [];
  for (let i = 0; i < bytes.readUInt16LE(4); i++) {
    const entry = 6 + 16 * i, size = bytes[entry] || 256;
    const offset = bytes.readUInt32LE(entry + 12), length = bytes.readUInt32LE(entry + 8);
    const icon = nativeImage.createFromBuffer(bytes.subarray(offset, offset + length));
    assert.equal(icon.isEmpty(), false); assert.equal(icon.getSize().width, size);
    widths.push(size);
    const rgba = icon.toBitmap(); let left = size, right = -1, transparent = 0, totalAlpha = 0;
    let leftEye = false, rightEye = false;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const p = (y * size + x) * 4, b = rgba[p], g = rgba[p + 1], r = rgba[p + 2];
      totalAlpha += rgba[p + 3];
      if (rgba[p + 3] === 0) transparent++;
      if (rgba[p + 3] > 128 && b > 120 && g > r * 1.3 && b > r * 1.5) { left = Math.min(left, x); right = Math.max(right, x); }
      if (rgba[p + 3] > 220 && r > 165 && g > 200 && b > 210) {
        if (x / size > .25 && x / size < .42) leftEye = true;
        if (x / size >= .42 && x / size < .58) rightEye = true;
      }
    }
    assert.ok(transparent > size * size * .45, `Opaque background at ${size}px`);
    assert.ok(totalAlpha / (255 * size * size) >= .355, `Idle companion too small at ${size}px`);
    if (size >= 32) assert.ok(leftEye && rightEye, `Idle companion eyes are missing at ${size}px`);
    const ratio = (right - left + 1) / size;
    assert.ok(ratio >= (size < 32 ? .875 : .93), `AX mark too small at ${size}px: ${ratio}`);
    coverage.push(`${size}px:${Math.round(ratio * 100)}%`);
  }
  for (const size of [16, 24, 32, 48, 64, 128, 256]) assert.ok(widths.includes(size));
  assert.ok(bytes.equals(readFileSync(resolve("build/icon.ico"))), "The fallback icon must match");
  assert.equal(nativeImage.createFromPath(resolve("build", pkg.build.win.icon)).isEmpty(), false);
  console.log("PASS: package/runtime icon aligned, all Windows ICO resolutions readable, visible AX width " + coverage.join(", "));
  app.exit(0);
}).catch((error) => { console.error(error); app.exit(1); });
