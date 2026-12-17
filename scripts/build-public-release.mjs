// This repository ships Local only. Never publish from the package step.
import { build, Platform, Arch } from "electron-builder";
import { execFileSync } from "node:child_process";
const output = process.argv[2] || "release";
await build({ targets: Platform.WINDOWS.createTarget(["nsis"], Arch.x64), publish: "never", config: { directories: { output } } });
execFileSync(process.execPath, ["scripts/verify-windows-release.mjs", output], { stdio: "inherit", windowsHide: true });
