import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { UsersService } from '../../src/users/users.service.js';
import { AuthKeys } from '../../src/auth/auth-config.js';
import { AuthKeyRing } from '../../src/auth/auth-key-ring.js';
import { AuthProblem } from '../../src/auth/auth-error.js';
import type { SessionService } from '../../src/auth/session.service.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import type { AvatarStorage } from '../../src/users/avatar-storage.js';
import type { AvatarDecoder } from '../../src/users/avatar-decoder.js';
import { profileInvalid, profileUnavailable } from '../../src/users/profile-error.js';

const identity = { userId: 'a'.repeat(32), sessionId: 's'.repeat(32) };
const operation = 'k'.repeat(32);
type Row = Record<string, unknown>;

function harness() {
  const keys = new AuthKeys({ mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) });
  const profile = { userId: identity.userId, version: 0, nickname: null as string | null,
    school: null as string | null, grade: null as string | null, avatarId: null as string | null };
  let request: Row | null = null;
  const asset = { id: 'b'.repeat(32), requestId: 'c'.repeat(32), userId: identity.userId,
    volumeId: 'd'.repeat(32), state: 'reserved', bytes: 2097152, checksum: '0'.repeat(64), retainUntil: new Date(Date.now() - 1) };
  const tx = {
    $executeRaw: jest.fn(async () => 1), $queryRaw: jest.fn(async () => []),
    user: { findUniqueOrThrow: jest.fn(async () => ({ account: 'fixture_account' })) },
    userProfile: {
      upsert: jest.fn(async () => ({ ...profile })), findUnique: jest.fn(async () => ({ ...profile }) as typeof profile | null),
      findFirst: jest.fn(async () => null as Row | null),
      update: jest.fn(async ({ data }: { data: Row }) => {
        if ('nickname' in data) profile.nickname = data.nickname as string;
        if ('school' in data) profile.school = data.school as string | null;
        if ('grade' in data) profile.grade = data.grade as string | null;
        if ('avatarId' in data) profile.avatarId = data.avatarId as string;
        if (data.version) profile.version++;
        return profile;
      }),
    },
    profileRequest: {
      findUnique: jest.fn(async () => request), findUniqueOrThrow: jest.fn(async () => request),
      create: jest.fn(async ({ data }: { data: Row }) => { request = data; return data; }),
      update: jest.fn(async ({ data }: { data: Row }) => { request = { ...request, ...data }; return request; }),
    },
    authKeyVersion: {
      findMany: jest.fn(async () => [{ id: 'v1', fingerprint: keys.keyFingerprint('v1'), retainUntil: new Date(Date.now() + 2 * 86400000) }]),
      findUniqueOrThrow: jest.fn(async () => ({ id: 'v1', fingerprint: keys.keyFingerprint('v1'), retainUntil: new Date(Date.now() + 2 * 86400000) })),
    },
    avatarResource: {
      findUnique: jest.fn(async () => asset as typeof asset | null), findUniqueOrThrow: jest.fn(async () => asset),
      create: jest.fn(async () => asset), update: jest.fn(async () => asset),
    },
    avatarVolume: {
      upsert: jest.fn(async () => ({})), findUniqueOrThrow: jest.fn(async () => ({ reserved: 0n })),
      update: jest.fn(async () => ({})),
    },
  };
  const database = {
    $transaction: jest.fn(async (work: (value: unknown) => Promise<unknown>) => work(tx)),
    avatarResource: { findMany: jest.fn(async () => [asset]) },
  };
  const sessions = { authorizeWrite: jest.fn(async () => {}) };
  const config = { id: asset.volumeId, root: 'unused-private-volume', capacity: 4194304n };
  const storage = { config: jest.fn(async () => config), publish: jest.fn(async () => {}),
    read: jest.fn(async () => Buffer.from('PNG fixture')), remove: jest.fn(async () => {}) };
  const decoder = { decode: jest.fn(async () => Buffer.from('normalized PNG fixture')) };
  const service = new UsersService(database as unknown as PrismaService, sessions as unknown as SessionService,
    keys, storage as unknown as AvatarStorage, decoder as unknown as AvatarDecoder, new AuthKeyRing(keys));
  return { service, tx, profile, asset, database, sessions, storage, config, decoder, request: () => request,
    setRequest: (value: Row | null) => { request = value; } };
}

describe('资料服务的授权、回执和资源失败边界', () => {
  it('读取仅投影公开资料，无资料行时返回空字段', async () => {
    const h = harness(); h.tx.userProfile.findUnique.mockResolvedValueOnce(null);
    expect(await h.service.get(identity)).toEqual({ userId: identity.userId, account: 'fixture_account',
      nickname: null, school: null, grade: null, version: 0, avatarUrl: null });
    h.profile.avatarId = h.asset.id;
    expect((await h.service.get(identity)).avatarUrl).toBe(`/users/me/avatar/${h.asset.id}`);
  });
  it('省略不清空、显式 null 清空；相同请求只返回历史成功事实', async () => {
    const h = harness(); h.profile.school = '保留学校';
    const body = { version: 0, grade: null };
    expect(await h.service.patch(identity, operation, body)).toEqual({ saved: true, version: 1 });
    expect(h.profile.school).toBe('保留学校'); expect(h.profile.grade).toBeNull();
    expect(await h.service.patch(identity, operation, body)).toEqual({ saved: true, version: 1 });
    expect(h.tx.userProfile.update).toHaveBeenCalledTimes(1);
    await expect(h.service.patch(identity, operation, { version: 0, grade: '改变' })).rejects.toMatchObject({ status: 409 });
    await expect(h.service.upload(identity, operation, 1, Buffer.from('image'), 'image/png')).rejects.toMatchObject({ status: 409 });
    await expect(h.service.patch({ ...identity, userId: 'other' }, operation, body)).rejects.toMatchObject({ status: 409 });
  });
  it('空编辑、过期回执、版本冲突及认证失败不会修改资料', async () => {
    const h = harness();
    await expect(h.service.patch(identity, operation, { version: 0 })).rejects.toMatchObject({ status: 400 });
    h.profile.version = 1;
    await expect(h.service.patch(identity, operation, { version: 0, school: null })).rejects.toMatchObject({ status: 409 });
    h.setRequest({ ...h.request(), expiresAt: new Date(0) });
    await expect(h.service.patch(identity, operation, { version: 0, school: null })).rejects.toMatchObject({ status: 404 });
    h.sessions.authorizeWrite.mockRejectedValueOnce(new AuthProblem('AUTHENTICATION_FAILED'));
    await expect(h.service.get(identity)).rejects.toMatchObject({ status: 401 });
    expect(h.tx.userProfile.update).not.toHaveBeenCalled();
  });
  it('仅修改昵称时保留其他字段；旧版本请求和同键修改均不覆盖昵称', async () => {
    const h = harness();
    h.profile.school = '保留学校';
    const body = { version: 0, nickname: '青禾' };
    const saved = await h.service.patch(identity, operation, body);
    expect(saved).toEqual({ saved: true, version: 1 });
    await expect(h.service.get(identity)).resolves.toMatchObject({ nickname: '青禾', school: '保留学校', version: 1 });
    await expect(h.service.patch(identity, operation, body)).resolves.toEqual(saved);
    await expect(h.service.patch(identity, operation, { ...body, nickname: '别名' })).rejects
      .toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    h.setRequest(null);
    await expect(h.service.patch(identity, 'z'.repeat(32), { ...body, nickname: '迟到' })).rejects
      .toMatchObject({ status: 409 });
    expect(h.tx.userProfile.update).toHaveBeenCalledTimes(1);
  });
  it('新文件写完后才替换引用；替换旧图仅延长保留期，不删除旧文件', async () => {
    const h = harness(); h.profile.avatarId = 'e'.repeat(32);
    await expect(h.service.upload(identity, operation, 0, Buffer.from('image'), 'image/png')).resolves.toEqual({ saved: true, version: 1 });
    expect(h.storage.publish).toHaveBeenCalledTimes(1); expect(h.storage.remove).not.toHaveBeenCalled();
    expect(h.tx.avatarResource.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'e'.repeat(32) } }));
    const before = h.tx.userProfile.update.mock.invocationCallOrder[0]!;
    expect(h.storage.publish.mock.invocationCallOrder[0]).toBeLessThan(before);
    await h.service.upload(identity, operation, 0, Buffer.from('image'), 'image/png');
    expect(h.storage.publish).toHaveBeenCalledTimes(1);
  });
  it('容量不足不启动解码；非法图片在写文件之前释放预留', async () => {
    const full = harness(); full.config.capacity = 0n;
    await expect(full.service.upload(identity, operation, 0, Buffer.from('image'), 'image/png')).rejects.toMatchObject({ status: 503 });
    expect(full.decoder.decode).not.toHaveBeenCalled();
    const h = harness(); h.decoder.decode.mockRejectedValueOnce(profileInvalid());
    await expect(h.service.upload(identity, operation, 0, Buffer.from('image'), 'image/png')).rejects.toMatchObject({ status: 400 });
    expect(h.storage.publish).not.toHaveBeenCalled(); expect(h.request()?.state).toBe('invalid');
    expect(h.tx.avatarVolume.update).toHaveBeenLastCalledWith(expect.objectContaining({ data: { reserved: { decrement: 2097152n } } }));
    await expect(h.service.upload(identity, operation, 0, Buffer.from('image'), 'image/png')).rejects.toMatchObject({ status: 400 });
  });
  it('解码依赖失败与写盘未知不会切换旧引用或直接删文件', async () => {
    const failed = harness(); failed.decoder.decode.mockRejectedValueOnce(profileUnavailable());
    await expect(failed.service.upload(identity, operation, 0, Buffer.from('image'), 'image/png')).rejects.toMatchObject({ status: 503 });
    await expect(failed.service.upload(identity, operation, 0, Buffer.from('image'), 'image/png')).rejects.toMatchObject({ status: 503 });
    const h = harness(); h.storage.publish.mockRejectedValueOnce(profileUnavailable());
    await expect(h.service.upload(identity, operation, 0, Buffer.from('image'), 'image/png')).rejects.toMatchObject({ status: 503 });
    expect(h.profile.avatarId).toBeNull(); expect(h.storage.remove).not.toHaveBeenCalled();
    await expect(h.service.upload(identity, operation, 0, Buffer.from('image'), 'image/png')).rejects.toMatchObject({ status: 409 });
    h.setRequest({ ...h.request(), createdAt: new Date(Date.now() - 31000) });
    await expect(h.service.upload(identity, operation, 0, Buffer.from('image'), 'image/png')).resolves.toEqual({ saved: true, version: 1 });
    expect(h.storage.read).toHaveBeenCalledTimes(1);
  });
  it('恢复旧请求时拒绝缺失资源或卷不符，不创建第二个文件', async () => {
    const h = harness(); h.storage.publish.mockRejectedValueOnce(profileUnavailable());
    await expect(h.service.upload(identity, operation, 0, Buffer.from('image'), 'image/png')).rejects.toMatchObject({ status: 503 });
    h.setRequest({ ...h.request(), createdAt: new Date(Date.now() - 31000) });
    h.tx.avatarResource.findUnique.mockResolvedValueOnce(null);
    await expect(h.service.upload(identity, operation, 0, Buffer.from('image'), 'image/png')).rejects.toMatchObject({ status: 503 });
    h.asset.volumeId = 'f'.repeat(32);
    await expect(h.service.upload(identity, operation, 0, Buffer.from('image'), 'image/png')).rejects.toMatchObject({ status: 503 });
    expect(h.storage.publish).toHaveBeenCalledTimes(1);
  });
  it('最终提交前资料改变则拒绝覆盖；数据库异常不暴露原文', async () => {
    const h = harness(); h.storage.publish.mockImplementationOnce(async () => { h.profile.version = 1; });
    await expect(h.service.upload(identity, operation, 0, Buffer.from('image'), 'image/png')).rejects.toMatchObject({ status: 409 });
    expect(h.tx.userProfile.update).not.toHaveBeenCalled();
    h.database.$transaction.mockRejectedValueOnce(new Error('SYNTHETIC_PRIVATE_SQL_VALUE'));
    await expect(h.service.get(identity)).rejects.not.toHaveProperty('message', expect.stringContaining('SYNTHETIC_PRIVATE'));
  });
  it('读取头像核对本人当前引用、资源状态及卷身份', async () => {
    const h = harness();
    await expect(h.service.avatar(identity)).rejects.toMatchObject({ status: 404 });
    h.profile.avatarId = h.asset.id;
    await expect(h.service.avatar(identity, 'other')).rejects.toMatchObject({ status: 404 });
    await expect(h.service.avatar(identity)).rejects.toMatchObject({ status: 503 });
    h.asset.state = 'published';
    h.asset.userId = 'other'; await expect(h.service.avatar(identity)).rejects.toMatchObject({ status: 503 });
    h.asset.userId = identity.userId; h.asset.volumeId = 'other';
    await expect(h.service.avatar(identity)).rejects.toMatchObject({ status: 503 });
    h.asset.volumeId = h.config.id; await expect(h.service.avatar(identity)).resolves.toEqual(Buffer.from('PNG fixture'));
  });
  it('清理跳过当前引用、保留期及已删除资源，只回收归属已知且回执到期的文件', async () => {
    const h = harness(); h.setRequest({ expiresAt: new Date(0) });
    h.tx.userProfile.findFirst.mockResolvedValueOnce({ userId: identity.userId });
    expect(await h.service.collect(h.config)).toBe(0); expect(h.storage.remove).not.toHaveBeenCalled();
    h.asset.retainUntil = new Date(Date.now() + 10000); expect(await h.service.collect(h.config)).toBe(0);
    h.asset.retainUntil = new Date(0); h.setRequest({ expiresAt: new Date(Date.now() + 10000) });
    expect(await h.service.collect(h.config)).toBe(0);
    h.setRequest({ expiresAt: new Date(0) }); expect(await h.service.collect(h.config)).toBe(1);
    expect(h.storage.remove).toHaveBeenCalledWith(h.config, h.asset.id);
    h.asset.state = 'deleted'; expect(await h.service.collect(h.config)).toBe(0);
  });
  it('请求签名密钥未按保留期准备时失败关闭', async () => {
    const h = harness(); h.tx.authKeyVersion.findUniqueOrThrow.mockResolvedValueOnce({ id: 'v1', fingerprint: 'wrong', retainUntil: new Date() });
    await expect(h.service.patch(identity, operation, { version: 0, school: '学校' })).rejects.toMatchObject({ status: 503 });
    expect(h.tx.userProfile.update).not.toHaveBeenCalled();
  });
});
