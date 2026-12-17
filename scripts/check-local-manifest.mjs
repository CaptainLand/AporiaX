import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const version = process.env.RELEASE_VERSION;
assert.match(version, /^\d+\.\d+\.\d+$/);
const expected = [`AporiaX-Local-Setup-${version}-x64.exe`, `AporiaX-Local-Setup-${version}-x64.exe.blockmap`, 'latest.yml'];
const rows = readFileSync(`SHA256SUMS-${version}.txt`, 'utf8').trim().split('\n');
const names = rows.map(row => {
  const match = row.match(/^[a-f0-9]{64}  (.+)$/);
  assert(match, 'Malformed release checksum row'); return match[1];
});
assert.deepEqual(names.sort(), expected.sort(), 'Expected exactly the installer, blockmap and update metadata');
