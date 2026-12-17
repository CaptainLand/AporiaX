import assert from "node:assert/strict";
import { access, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { extractFile, listPackage } from "@electron/asar";

const removedFiles = [
  "electron/account/remote-file-broker.js", "electron/account/remote-command-inbox.js",
  "src/account/remote-sync.js",
];
const forbidden = /\/remote\/(?:desktop|mobile)|account:(?:sync-tasks|remote-commands|set-remote-enabled|set-remote-file-access|claim-remote-command|ack-remote-command|execute-remote-file-command)|buildRemoteTaskSyncPayload|uploadRemoteCommandFile|createRemoteCommandInbox|MOBILE_COMPANION_ENABLED|remoteServiceSupported/;
async function scan(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) await scan(file);
    else if (/\.(?:cjs|mjs|js|jsx)$/.test(entry.name)) assert.doesNotMatch(await readFile(file, "utf8"), forbidden, file);
  }
}
for (const file of removedFiles) await assert.rejects(access(file), { code: "ENOENT" });
for (const directory of ["electron", "src", "shared"]) await scan(directory);
const preload = await readFile("electron/preload.cjs", "utf8");
assert.doesNotMatch(preload, /account:|community:market-|personal-chatgpt:/);
console.log("PASS: no workspace sync or account bridge");
