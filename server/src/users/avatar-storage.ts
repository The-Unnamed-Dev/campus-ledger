import { Injectable } from '@nestjs/common';
import { lstat, readFile, open, rename, unlink, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { profileUnavailable } from './profile-error.js';

import { AVATAR_RESERVATION, readAvatarVolume, type AvatarVolumeConfig } from './avatar-volume.mjs';
export { AVATAR_RESERVATION, type AvatarVolumeConfig } from './avatar-volume.mjs';

@Injectable()
export class AvatarStorage {
  private checking = 0;
  async config(): Promise<AvatarVolumeConfig> {
    if (this.checking >= 2) throw profileUnavailable();
    this.checking++;
    try {
      return await readAvatarVolume();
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
