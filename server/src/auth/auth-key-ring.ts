import { Injectable } from '@nestjs/common';
import { AuthKeys } from './auth-config.js';
import { unavailable } from './auth-error.js';
import type { AuthTransaction } from './auth-store.js';

@Injectable()
export class AuthKeyRing {
  constructor(private readonly keys: AuthKeys) {}

  async ensure(tx: AuthTransaction, now: Date, retainUntil: Date): Promise<void> {
    const active = this.keys.config.activeKeyId;
    const fingerprint = this.keys.keyFingerprint(active);
    // Registration and validation share the caller's transaction; never depend on another route warming up the ring.
    await tx.$executeRaw`INSERT INTO auth_key_versions (id, fingerprint, retain_until)
      VALUES (${active}, ${fingerprint}, ${retainUntil}) ON DUPLICATE KEY UPDATE id = id`;
    const required = await tx.authKeyVersion.findMany({ where: { retainUntil: { gt: now } } });
    for (const version of required) {
      if (!this.keys.config.keys.has(version.id) || this.keys.keyFingerprint(version.id) !== version.fingerprint) throw unavailable();
    }
    const existing = await tx.authKeyVersion.findUniqueOrThrow({ where: { id: active } });
    if (existing.fingerprint !== fingerprint) throw unavailable();
    // Atomic maximum preserves longer receipts, including concurrent writers with different clocks.
    await tx.$executeRaw`UPDATE auth_key_versions SET retain_until = GREATEST(retain_until, ${retainUntil})
      WHERE id = ${active} AND fingerprint = ${fingerprint}`;
  }
}
