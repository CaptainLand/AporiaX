import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { localEdition, desktopAppId, isAccountProvider } from "../shared/desktop-edition.js";
import { userGuideUrl } from "../src/help/guide-url.js";
import { normalizeProviderInput } from "../electron/provider-config.js";

const pkg = JSON.parse(await readFile("package.json","utf8"));
assert.equal(localEdition,true);
assert.equal(pkg.name, "aporiax-local");
assert.equal(pkg.build.appId,desktopAppId);
assert.equal(pkg.homepage, "https://captainland.github.io/AporiaX_web/");
assert.equal(pkg.build.publish,undefined);
for (const section of ["download","guide","api-key"]) assert.equal(userGuideUrl(section),pkg.homepage+"#"+section);
for (const id of ["chatgpt-personal","aporia-cloud"]) assert(isAccountProvider({id}));
const model = normalizeProviderInput({name:"local-test",baseUrl:"http://127.0.0.1:11434/v1",models:["demo"]});
assert.equal(model.source,"local");
const entries = await readdir("electron", {recursive: true, withFileTypes: true});
for (const entry of entries.filter(e => !e.isDirectory())) {
  const path = (entry.parentPath + "/" + entry.name).replaceAll("\\", "/");
  assert.doesNotMatch(path, /^electron\/(?:(?:account|personal-chatgpt|community)\/|app-update\.js$)/);
}
const preload = await readFile("electron/preload.cjs","utf8");
assert.doesNotMatch(preload, /account:sign-in|personal-chatgpt:startLogin|community:market-|update:download/);
assert.match(preload,/providers:save/);
console.log("PASS Local edition isolated settings, model selection, links, services and IPC");
