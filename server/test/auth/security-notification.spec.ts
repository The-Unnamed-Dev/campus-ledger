import { jest } from '@jest/globals';
import type { AuthStore, AuthTransaction } from '../../src/auth/auth-store.js';
import type { AuthDelivery, VerificationMessage } from '../../src/auth/delivery.js';
import { SecurityNotification } from '../../src/auth/security-notification.js';

const now = new Date('2026-11-05T00:00:00Z');
function fixture() {
  const row = { id: 'a'.repeat(32), state: 'succeeded', userId: 'b'.repeat(32),
    expiresAt: new Date(now.getTime() + 86400000), result: { changed: true, notification: { status: 'pending', attempts: 0 } },
    user: { contacts: [{ type: 'email', contact: 'u@example.com' }] } };
  const db = {
    $queryRawUnsafe: jest.fn(async () => []),
    authRequest: {
      findUnique: jest.fn(async () => row),
      findMany: jest.fn(async () => ['pending', 'sending'].includes(row.result.notification.status) ? [{ id: row.id }] : []),
      update: jest.fn(async (args: { data: { result: typeof row.result } }) => { row.result = args.data.result; return row; }),
    },
  };
  const store = { transaction: async <T>(f: (tx: AuthTransaction) => Promise<T>) => f(db as unknown as AuthTransaction) } as AuthStore;
  const deliver = jest.fn<(message: VerificationMessage, signal: AbortSignal) => Promise<void>>();
  const service = new SecurityNotification(store, { deliver } as AuthDelivery, () => now);
  return { service, row, deliver };
}
describe('安全通知的持久重试', () => {
  it('失败最多尝试三次，保留失败状态，不改变成功回执', async () => {
    const f = fixture(); f.deliver.mockRejectedValue(new Error('synthetic failure'));
    for (let i = 0; i < 5; i++) await f.service.poll();
    expect(f.deliver).toHaveBeenCalledTimes(3);
    expect(f.row.result).toEqual({ changed: true, notification: { status: 'failed', attempts: 3 } });
  });
  it('成功后不再次发送，通知不含密码或会话令牌', async () => {
    const f = fixture(); f.deliver.mockResolvedValue();
    await f.service.poll(); await f.service.poll();
    expect(f.deliver).toHaveBeenCalledTimes(1);
    expect(f.row.result.notification).toEqual({ status: 'sent', attempts: 1 });
    expect(f.deliver).toHaveBeenCalledWith(expect.objectContaining({ securityNotice: true, code: '' }), expect.any(AbortSignal));
  });
  it('未到期的发送租约不允许第二个执行者重发', async () => {
    const f = fixture();
    f.row.result.notification = { status: 'sending', attempts: 1, leaseUntil: new Date(now.getTime() + 10000).toISOString() } as typeof f.row.result.notification;
    await f.service.poll();
    expect(f.deliver).not.toHaveBeenCalled();
  });
});
