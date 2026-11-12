import { HttpException, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service.js';
import type { Prisma, ProfileRequest } from '../generated/prisma/client.js';
import { AuthKeys, equalDigest, sha256 } from '../auth/auth-config.js';
import { AuthProblem } from '../auth/auth-error.js';
import { AuthKeyRing } from '../auth/auth-key-ring.js';
import { SessionService, type Identity } from '../auth/session.service.js';
import { AvatarDecoder } from './avatar-decoder.js';
import { AVATAR_RESERVATION, AvatarStorage, type AvatarVolumeConfig } from './avatar-storage.js';
import { profileConflict, profileInvalid, profileMissing, profileUnavailable } from './profile-error.js';
import type { ProfilePatchDto } from './profile.dto.js';

type Tx = Prisma.TransactionClient;
const id = () => randomBytes(16).toString('hex');
const receipt = (request: ProfileRequest) => ({ saved: true, version: request.version });
const DAY = 86400000;

@Injectable()
export class UsersService {
  constructor(private readonly prisma: PrismaService, private readonly sessions: SessionService,
    private readonly keys: AuthKeys, private readonly storage: AvatarStorage, private readonly decoder: AvatarDecoder,
    private readonly keyRing: AuthKeyRing) {}

  private async transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    try { return await this.prisma.$transaction(work, { isolationLevel: 'ReadCommitted', maxWait: 1500, timeout: 5000 }); }
    catch (error) { if (error instanceof HttpException) throw error; throw profileUnavailable(); }
  }

  private async profile(tx: Tx, identity: Identity) {
    await this.sessions.authorizeWrite(tx, identity);
    return tx.userProfile.upsert({ where: { userId: identity.userId }, create: { userId: identity.userId }, update: {} });
  }

  private async claim(tx: Tx, identity: Identity, key: string, operation: string, semantic: unknown[]) {
    const now = new Date(), expiresAt = new Date(now.getTime() + DAY);
    await this.keyRing.ensure(tx, now, expiresAt);
    const keyHash = sha256(key);
    const existing = await tx.profileRequest.findUnique({ where: { keyHash } });
    if (existing) {
      if (existing.expiresAt.getTime() <= now.getTime()) throw profileMissing();
      if (existing.userId !== identity.userId || existing.operation !== operation) throw new AuthProblem('IDEMPOTENCY_CONFLICT');
      if (!equalDigest(existing.fingerprint, this.keys.digest(existing.keyId, 'request', [identity.userId, operation, ...semantic])))
        throw new AuthProblem('IDEMPOTENCY_CONFLICT');
      const version = await tx.authKeyVersion.findUniqueOrThrow({ where: { id: existing.keyId } });
      if (version.fingerprint !== this.keys.keyFingerprint(existing.keyId) || version.retainUntil < existing.expiresAt) throw profileUnavailable();
      return { row: existing, fresh: false };
    }
    const keyId = this.keys.config.activeKeyId;
    const fingerprint = this.keys.digest(keyId, 'request', [identity.userId, operation, ...semantic]);
    const row = await tx.profileRequest.create({ data: { id: id(), userId: identity.userId, keyHash, keyId,
      fingerprint, operation, state: 'pending', expiresAt, createdAt: new Date() } });
    return { row, fresh: true };
  }

  async get(identity: Identity) {
    return this.transaction(async (tx) => {
      // A locking read also excludes a concurrently disabled account before returning private data.
      await this.sessions.authorizeWrite(tx, identity);
      const user = await tx.user.findUniqueOrThrow({ where: { id: identity.userId }, select: { account: true } });
      const profile = await tx.userProfile.findUnique({ where: { userId: identity.userId } });
      return { userId: identity.userId, account: user.account, nickname: profile?.nickname ?? null, school: profile?.school ?? null,
        grade: profile?.grade ?? null, version: profile?.version ?? 0,
        avatarUrl: profile?.avatarId ? `/users/me/avatar/${profile.avatarId}` : null };
    });
  }

  async patch(identity: Identity, key: string, input: ProfilePatchDto) {
    const { version, school, grade, nickname } = input;
    if (school === undefined && grade === undefined && nickname === undefined) throw profileInvalid();
    return this.transaction(async (tx) => {
      const profile = await this.profile(tx, identity);
      const semantic: unknown[] = [version,
        school === undefined ? { omitted: true } : school, grade === undefined ? { omitted: true } : grade];
      // Keep the original fingerprint for requests from clients that omit nickname.
      if (nickname !== undefined) semantic.push(nickname);
      const { row } = await this.claim(tx, identity, key, 'profile', semantic);
      if (row.state === 'succeeded') return receipt(row);
      if (profile.version !== version || profile.version >= 2147483646) throw profileConflict();
      await tx.userProfile.update({ where: { userId: identity.userId }, data: {
        ...(nickname === undefined ? {} : { nickname }),
        ...(school === undefined ? {} : { school }),
        ...(grade === undefined ? {} : { grade }),
        version: { increment: 1 },
      } });
      const completed = await tx.profileRequest.update({ where: { id: row.id }, data: { state: 'succeeded', version: profile.version + 1 } });
      return receipt(completed);
    });
  }

  async upload(identity: Identity, key: string, version: number, input: Buffer, mime: string) {
    const config = await this.storage.config();
    const prepared = await this.transaction(async (tx) => {
      const profile = await this.profile(tx, identity);
      const claim = await this.claim(tx, identity, key, 'avatar', [version, sha256(input), mime]);
      if (claim.row.state === 'succeeded') return { row: claim.row, resource: null, fresh: false };
      if (claim.row.state === 'invalid') throw profileInvalid();
      if (claim.row.state === 'failed') throw profileUnavailable();
      if (profile.version !== version || version >= 2147483646) throw profileConflict();
      if (!claim.fresh) {
        if (Date.now() - claim.row.createdAt.getTime() < 30000) throw new AuthProblem('REQUEST_IN_PROGRESS', 1);
        const resource = await tx.avatarResource.findUnique({ where: { requestId: claim.row.id } });
        if (!resource || resource.volumeId !== config.id) throw profileUnavailable();
        return { row: claim.row, resource, fresh: false };
      }
      await tx.avatarVolume.upsert({ where: { id: config.id }, create: { id: config.id }, update: {} });
      await tx.$queryRaw`SELECT id FROM avatar_volumes WHERE id = ${config.id} FOR UPDATE`;
      const volume = await tx.avatarVolume.findUniqueOrThrow({ where: { id: config.id } });
      if (volume.reserved + BigInt(AVATAR_RESERVATION) > config.capacity) throw profileUnavailable();
      const resource = await tx.avatarResource.create({ data: { id: id(), userId: identity.userId,
        requestId: claim.row.id, volumeId: config.id, bytes: AVATAR_RESERVATION, state: 'reserved',
        retainUntil: new Date(Date.now() + DAY), createdAt: new Date() } });
      await tx.avatarVolume.update({ where: { id: config.id }, data: { reserved: { increment: BigInt(AVATAR_RESERVATION) } } });
      return { row: claim.row, resource, fresh: true };
    });
    if (!prepared.resource) return receipt(prepared.row);
    if (prepared.fresh) {
      // Failures leave an owned reservation for conservative maintenance; never delete on an unknown commit.
      let bytes: Buffer;
      try { bytes = await this.decoder.decode(input, mime); }
      catch (error) {
        // No file operation has started: this reservation can be safely released.
        await this.transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM users WHERE id = ${identity.userId} FOR UPDATE`;
          await tx.profileRequest.update({ where: { id: prepared.row.id }, data: {
            state: error instanceof HttpException && error.getStatus() === 400 ? 'invalid' : 'failed',
          } });
          await tx.avatarResource.update({ where: { id: prepared.resource.id }, data: { state: 'deleted' } });
          await tx.avatarVolume.update({ where: { id: config.id }, data: { reserved: { decrement: BigInt(AVATAR_RESERVATION) } } });
        });
        throw error;
      }
      await this.transaction(async (tx) => {
        await this.sessions.authorizeWrite(tx, identity);
        await tx.avatarResource.update({ where: { id: prepared.resource.id }, data: { checksum: sha256(bytes) } });
      });
      await this.storage.publish(config, prepared.resource.id, bytes);
    } else {
      if (!prepared.resource.checksum) throw profileUnavailable();
      await this.storage.read(config, prepared.resource.id, prepared.resource.checksum);
    }
    return this.transaction(async (tx) => {
      const profile = await this.profile(tx, identity);
      const row = await tx.profileRequest.findUniqueOrThrow({ where: { id: prepared.row.id } });
      if (row.state === 'succeeded') return receipt(row);
      if (row.state !== 'pending' || row.expiresAt.getTime() <= Date.now()) throw profileMissing();
      if (profile.version !== version) throw profileConflict();
      const resource = await tx.avatarResource.findUniqueOrThrow({ where: { id: prepared.resource.id } });
      if (resource.state !== 'reserved' || !resource.checksum) throw profileUnavailable();
      if (profile.avatarId) await tx.avatarResource.update({ where: { id: profile.avatarId },
        data: { retainUntil: new Date(Date.now() + DAY) } });
      await tx.avatarResource.update({ where: { id: resource.id }, data: { state: 'published' } });
      await tx.userProfile.update({ where: { userId: identity.userId }, data: { avatarId: resource.id, version: { increment: 1 } } });
      return receipt(await tx.profileRequest.update({ where: { id: row.id }, data: { state: 'succeeded', version: version + 1 } }));
    });
  }

  async avatar(identity: Identity, requested?: string): Promise<Buffer> {
    const owned = await this.transaction(async (tx) => {
      await this.sessions.authorizeWrite(tx, identity);
      const profile = await tx.userProfile.findUnique({ where: { userId: identity.userId } });
      if (!profile?.avatarId || (requested !== undefined && requested !== profile.avatarId)) throw profileMissing();
      const resource = await tx.avatarResource.findUnique({ where: { id: profile.avatarId } });
      if (!resource || resource.userId !== identity.userId || resource.state !== 'published') throw profileUnavailable();
      return resource;
    });
    const config = await this.storage.config();
    if (owned.volumeId !== config.id) throw profileUnavailable();
    if (!owned.checksum) throw profileUnavailable();
    return this.storage.read(config, owned.id, owned.checksum);
  }

  async collect(config: AvatarVolumeConfig): Promise<number> {
    const candidates = await this.prisma.avatarResource.findMany({ where: { volumeId: config.id,
      retainUntil: { lt: new Date() }, state: { not: 'deleted' }, profile: null,
      request: { expiresAt: { lt: new Date() } } }, take: 100, orderBy: { createdAt: 'asc' } });
    let count = 0;
    for (const candidate of candidates) {
      await this.transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${candidate.userId} FOR UPDATE`;
        const current = await tx.avatarResource.findUniqueOrThrow({ where: { id: candidate.id } });
        if (current.state === 'deleted' || current.retainUntil.getTime() >= Date.now() ||
          await tx.userProfile.findFirst({ where: { avatarId: current.id } })) return;
        const operation = await tx.profileRequest.findUniqueOrThrow({ where: { id: current.requestId } });
        if (operation.expiresAt.getTime() >= Date.now()) return;
        // Marking and unlinking are recoverable: an unknown commit leaves the row eligible for re-check.
        await this.storage.remove(config, current.id);
        await tx.avatarVolume.update({ where: { id: config.id }, data: { reserved: { decrement: BigInt(current.bytes) } } });
        await tx.avatarResource.update({ where: { id: current.id }, data: { state: 'deleted' } });
        count++;
      });
    }
    return count;
  }
}
