import { lstat, realpath, readFile } from 'node:fs/promises';
import { join, resolve, isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const AVATAR_RESERVATION = 2097152;
const within = (parent, child) => {
  const name = relative(parent, child);
  return name === '' || (name !== '..' && !name.startsWith(`..${sep}`) && !isAbsolute(name));
};

// Native ESM is shared by the source CLI and the built service; neither needs the other's build artifacts.
export async function readAvatarVolume() {
  const input = process.env.AVATAR_STORAGE_ROOT;
  const capacity = process.env.AVATAR_STORAGE_CAPACITY_BYTES ?? '';
  if (!input || !isAbsolute(input) || !/^\d+$/.test(capacity) ||
    BigInt(capacity) < BigInt(AVATAR_RESERVATION) || BigInt(capacity) > 1099511627776n ||
    process.env.AVATAR_STORAGE_PERSISTENT !== 'confirmed') throw new Error();
  const root = await realpath(input);
  if ((process.platform === 'win32' ? resolve(input).toLowerCase() !== root.toLowerCase() : resolve(input) !== root) ||
    within(resolve(fileURLToPath(new URL('../../../', import.meta.url))), root) || within(tmpdir(), root)) throw new Error();
  const folder = await lstat(root);
  if (!folder.isDirectory() || folder.isSymbolicLink() || (process.platform !== 'win32' &&
    ((folder.mode & 0o077) || folder.uid !== process.getuid?.()))) throw new Error();
  if (process.platform === 'win32') {
    const script = "$ErrorActionPreference='Stop'; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $acl=Get-Acl -LiteralPath $env:AVATAR_ACL_PATH; foreach($r in $acl.Access) { if($r.AccessControlType -eq 'Allow' -and $r.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -ne $sid) { exit 1 } }; if($acl.Access.Count -eq 0) { exit 1 }";
    await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout: 3000, windowsHide: true, env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, AVATAR_ACL_PATH: root },
    });
  }
  const marker = join(root, '.avatar-volume.json');
  const info = await lstat(marker);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error();
  const meta = JSON.parse(await readFile(marker, 'utf8'));
  if (typeof meta.id !== 'string' || !/^[a-f0-9]{32}$/.test(meta.id) || meta.environment !== process.env.NODE_ENV) throw new Error();
  return { root, id: meta.id, capacity: BigInt(capacity) };
}
