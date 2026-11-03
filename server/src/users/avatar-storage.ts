import { Injectable } from '@nestjs/common';
import { lstat, realpath, readFile, open, rename, unlink, statfs } from 'node:fs/promises';
import { join, resolve, isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { profileUnavailable } from './profile-error.js';

export const AVATAR_RESERVATION = 2097152;
export interface AvatarVolumeConfig { root: string; id: string; capacity: bigint }
const within = (parent: string, child: string) => {
  const name = relative(parent, child);
  return name === '' || (name !== '..' && !name.startsWith(`..${sep}`) && !isAbsolute(name));
};

@Injectable()
export class AvatarStorage {
  private checking = 0;
  async config(): Promise<AvatarVolumeConfig> {
    if (this.checking >= 2) throw profileUnavailable();
    this.checking++;
    try {
      const input = process.env['AVATAR_STORAGE_ROOT'];
      const capacity = process.env['AVATAR_STORAGE_CAPACITY_BYTES'] ?? '';
      if (!input || !isAbsolute(input) || !/^\d+$/.test(capacity) ||
        BigInt(capacity) < BigInt(AVATAR_RESERVATION) || BigInt(capacity) > 1099511627776n ||
        process.env['AVATAR_STORAGE_PERSISTENT'] !== 'confirmed') throw new Error();
      const root = await realpath(input);
      if ((process.platform === 'win32' ? resolve(input).toLowerCase() !== root.toLowerCase() : resolve(input) !== root) ||
        within(resolve(fileURLToPath(new URL('../../../', import.meta.url))), root) || within(tmpdir(), root)) throw new Error();
      const folder = await lstat(root);
      if (!folder.isDirectory() || folder.isSymbolicLink() || (process.platform !== 'win32' &&
        ((folder.mode & 0o077) || folder.uid !== process.getuid?.()))) throw new Error();
      if (process.platform === 'win32') {
        const script = "$ErrorActionPreference='Stop'; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $acl=Get-Acl -LiteralPath $env:AVATAR_ACL_PATH; foreach($r in $acl.Access) { if($r.AccessControlType -eq 'Allow' -and $r.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -ne $sid) { exit 1 } }; if($acl.Access.Count -eq 0) { exit 1 }";
        await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
          timeout: 3000, windowsHide: true, env: { SystemRoot: process.env['SystemRoot'], PATH: process.env['PATH'], AVATAR_ACL_PATH: root },
        });
      }
      const marker = join(root, '.avatar-volume.json');
      if (!(await lstat(marker)).isFile() || (await lstat(marker)).isSymbolicLink()) throw new Error();
      const meta = JSON.parse(await readFile(marker, 'utf8')) as { id?: unknown; environment?: unknown };
      if (typeof meta.id !== 'string' || !/^[a-f0-9]{32}$/.test(meta.id) || meta.environment !== process.env['NODE_ENV']) throw new Error();
      return { root, id: meta.id, capacity: BigInt(capacity) };
    } catch { throw profileUnavailable(); }
    finally { this.checking--; }
  }

  private path(config: AvatarVolumeConfig, id: string, staging = false): string {
    if (!/^[a-f0-9]{32}$/.test(id)) throw profileUnavailable();
    return join(config.root, `${id}${staging ? '.pending' : '.png'}`);
  }

  async publish(config: AvatarVolumeConfig, id: string, bytes: Buffer): Promise<void> {
    const target = this.path(config, id), staging = this.path(config, id, true);
    try {
      if (bytes.length < 8 || bytes.length > AVATAR_RESERVATION) throw new Error();
      const space = await statfs(config.root);
      if (BigInt(space.bavail) * BigInt(space.bsize) < BigInt(AVATAR_RESERVATION * 2)) throw new Error();
      const file = await open(staging, 'wx', 0o600);
      try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
      // A resource id is reserved by exactly one executor; retries only inspect the immutable final file.
      await rename(staging, target);
    } catch { throw profileUnavailable(); }
  }

  async read(config: AvatarVolumeConfig, id: string, expected: string): Promise<Buffer> {
    try {
      const path = this.path(config, id), info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > AVATAR_RESERVATION || info.size < 8) throw new Error();
      const bytes = await readFile(path);
      if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) throw new Error();
      if (!/^[a-f0-9]{64}$/.test(expected) || createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error();
      return bytes;
    } catch { throw profileUnavailable(); }
  }

  async remove(config: AvatarVolumeConfig, id: string): Promise<void> {
    for (const staging of [false, true]) {
      const path = this.path(config, id, staging);
      try {
        const info = await lstat(path);
        if (!info.isFile() || info.isSymbolicLink()) throw profileUnavailable();
        await unlink(path);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw profileUnavailable(); }
    }
  }
}
