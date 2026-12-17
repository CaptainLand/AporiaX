import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const version = process.env.RELEASE_VERSION;
assert.match(version, /^\d+\.\d+\.\d+$/);
const names = [`AporiaX-Local-Setup-${version}-x64.exe`, `AporiaX-Local-Setup-${version}-x64.exe.blockmap`, 'latest.yml', `SHA256SUMS-${version}.txt`];
const release = JSON.parse(readFileSync('release.json'));
assert.equal(release.tagName, 'local-v' + version);
assert.equal(release.isDraft, true, 'Never mutate an already-public release');
const seen = new Set();
for (const asset of release.assets) {
  assert(names.includes(asset.name) && !seen.has(asset.name), 'Unexpected or duplicate asset');
  seen.add(asset.name);
  const bytes = readFileSync(asset.name);
  assert.equal(asset.state, 'uploaded'); assert.equal(asset.size, bytes.length);
  assert.equal(asset.digest, 'sha256:' + createHash('sha256').update(bytes).digest('hex'));
}
writeFileSync('missing.txt', names.filter(name => !seen.has(name)).join('\n'));
