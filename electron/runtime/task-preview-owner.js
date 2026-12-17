import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const system = join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const options = { windowsHide: true, timeout: 4000, maxBuffer: 4 * 1024 * 1024 };

// Port numbers, command text and stdout are not proof of ownership. Query the
// local OS, never probe the endpoint, and refuse ambiguous / shared listeners.
async function listener(port) {
  const { stdout } = await run(join(system, 'netstat.exe'), ['-ano'], options);
  const owners = new Set();
  for (const line of stdout.split(/\r?\n/)) {
    const [proto, address, peer, , pid] = line.trim().split(/\s+/);
    if (proto !== 'TCP' || !address?.endsWith(':' + port) || !/^(?:0\.0\.0\.0|\[::\]):0$/.test(peer)) continue;
    if (['0.0.0.0', '127.0.0.1', '[::]', '[::1]'].includes(address.slice(0, -(port.length + 1)))) owners.add(Number(pid));
  }
  return owners.size === 1 ? [...owners][0] : null;
}

async function parentsOf(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return [];
  // Only integers from the OS enter this fixed query, never a URL or command.
  const script = '$p=' + pid + '; for($i=0; $i -lt 16 -and $p -gt 0; $i++) {' +
    '$r=Get-CimInstance Win32_Process -Filter ("ProcessId="+$p); if(!$r){break}; $p=$r.ParentProcessId; $p }';
  const { stdout } = await run(join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], options);
  return stdout.trim().split(/\s+/).map(Number);
}

export async function taskPreviewOwner(value, processes) {
  if (process.platform !== 'win32' || !processes.size) return null;
  try {
    const url = new URL(value);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.protocol !== 'http:' ||
        url.username || url.password || !url.port) return null;
    const live = record => record.status === 'running' && record.child.exitCode === null &&
      record.child.signalCode === null && !record.child.killed && processes.get(record.id) === record;
    const candidates = [...processes.values()].filter(live);
    if (!candidates.length) return null;
    const pid = await listener(url.port);
    if (!pid) return null;
    const tree = [pid, ...await parentsOf(pid)];
    const owner = candidates.find(record => tree.includes(record.child.pid));
    if (!owner || !live(owner)) return null;
    const current = async () => live(owner) && await listener(url.port).catch(() => null) === pid && live(owner);
    return await current() ? { origin: url.origin, current, active: () => live(owner) } : null;
  } catch { return null; }
}
