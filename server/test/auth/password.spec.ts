import { jest } from '@jest/globals';
import { PasswordHasher, scryptEngine, type PasswordEngine } from '../../src/auth/password-hasher.js';
import { AuthProblem } from '../../src/auth/auth-error.js';

describe('密码派生与有界容量', () => {
  afterEach(() => jest.useRealTimers());
  it('真实 scrypt 使用独立随机盐，保留空格并校验完整原值', async () => {
    const hasher = new PasswordHasher(scryptEngine);
    const first = await hasher.hash(' Z7!kP2 ');
    const second = await hasher.hash(' Z7!kP2 ');
    expect(first).not.toBe(second);
    expect(first.startsWith('scrypt$1$131072$8$1$')).toBe(true);
    expect(first).not.toContain('Z7!kP2');
    expect(await hasher.verify(' Z7!kP2 ', first)).toBe(true);
    expect(await hasher.verify('Z7!kP2', first)).toBe(false);
    expect(await hasher.verify(' Z7!kP2! ', first)).toBe(false);
    const long = '🔐'.repeat(128);
    expect(await hasher.verify(long, await hasher.hash(long))).toBe(true);
  });
  it.each(['plain', 'scrypt$2$131072$8$1$x$x', 'scrypt$1$999999999$8$1$x$x',
    'scrypt$1$131072$8$1$' + 'a'.repeat(32) + '$bad'])('不认识或越界记录拒绝，不降低成本：%s', async (record) => {
    const engine = jest.fn<PasswordEngine>();
    await expect(new PasswordHasher(engine).verify('Z7!kP2', record)).rejects.toBeInstanceOf(AuthProblem);
    expect(engine).not.toHaveBeenCalled();
  });
  it('底层失败或派生长度不正确只返回可公开的不可用错误', async () => {
    const failed: PasswordEngine = () => { throw new Error('private-engine-diagnostic'); };
    await expect(new PasswordHasher(failed).hash('Z7!kP2')).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    await expect(new PasswordHasher(async () => Buffer.alloc(1)).hash('Z7!kP2')).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });
  it('两项执行、十六项等待；第十九项直接拒绝，已接受项可继续完成', async () => {
    let released = false;
    const pending: ((result: Buffer) => void)[] = [];
    const engine: PasswordEngine = () => released ? Promise.resolve(Buffer.alloc(64)) : new Promise((resolve) => pending.push(resolve));
    const hasher = new PasswordHasher(engine);
    const accepted = Array.from({ length: 18 }, () => hasher.hash('Z7!kP2'));
    await expect(hasher.hash('Z7!kP2')).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(pending).toHaveLength(2);
    released = true;
    pending.forEach((resolve) => resolve(Buffer.alloc(64)));
    expect(await Promise.all(accepted)).toHaveLength(18);
  });
  it('排队超过五秒拒绝且不执行已超时任务', async () => {
    jest.useFakeTimers();
    const pending: ((result: Buffer) => void)[] = [];
    const engine = jest.fn<PasswordEngine>(() => new Promise((resolve) => pending.push(resolve)));
    const hasher = new PasswordHasher(engine);
    const active = [hasher.hash('Z7!kP2'), hasher.hash('Z7!kP2')];
    const queued = hasher.hash('Z7!kP2').catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(5001);
    expect(await queued).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(engine).toHaveBeenCalledTimes(2);
    pending.forEach((resolve) => resolve(Buffer.alloc(64)));
    await Promise.all(active);
  });
  it('执行等待超时不释放底层占用的并发槽', async () => {
    jest.useFakeTimers();
    const pending: ((result: Buffer) => void)[] = [];
    const engine = jest.fn<PasswordEngine>(() => new Promise((resolve) => pending.push(resolve)));
    const hasher = new PasswordHasher(engine);
    const active = [hasher.hash('Z7!kP2').catch((e: unknown) => e), hasher.hash('Z7!kP2').catch((e: unknown) => e)];
    await jest.advanceTimersByTimeAsync(10001);
    for (const result of await Promise.all(active)) expect(result).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    const waiting = hasher.hash('Z7!kP2').catch((e: unknown) => e);
    await jest.advanceTimersByTimeAsync(5001);
    expect(await waiting).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(engine).toHaveBeenCalledTimes(2);
    pending.forEach((resolve) => resolve(Buffer.alloc(64)));
    await Promise.resolve();
  });
});
