import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { HttpException, Logger } from '@nestjs/common';
import type { Prisma } from '../../src/generated/prisma/client.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import type { SessionService } from '../../src/auth/session.service.js';
import { AuthProblem } from '../../src/auth/auth-error.js';
import type { AuthConfig } from '../../src/auth/auth-config.js';
import { LedgerQueryService } from '../../src/ledger/ledger-query.service.js';

describe('账单查询服务', () => {
  const identity = { userId: 'a'.repeat(32), sessionId: 'b'.repeat(32) };
  const config: AuthConfig = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  const row = { id: 'c'.repeat(32), amountMinor: '1230', direction: 'expense', categoryId: null,
    scene: null, source: 'manual',
    occurredOn: '9999-12-31', merchant: null, note: null, version: 1,
    createdAt: '2026-11-04T12:00:00.123000Z', updatedAt: '2026-11-04T12:00:00.123000Z' };
  const raw = jest.fn<(sql: Prisma.Sql) => Promise<unknown>>();
  const authorize = jest.fn<SessionService['authorizeWrite']>();
  const tx = { $queryRaw: raw };
  const transaction = jest.fn(async <T>(work: (client: Prisma.TransactionClient) => Promise<T>, _options: unknown): Promise<T> =>
    work(tx as unknown as Prisma.TransactionClient));
  const service = new LedgerQueryService({ $transaction: transaction } as unknown as PrismaService,
    { authorizeWrite: authorize } as unknown as SessionService, config);
  beforeEach(() => { jest.clearAllMocks(); raw.mockReset(); authorize.mockReset(); authorize.mockResolvedValue(undefined); });
  beforeAll(() => jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {}));
  afterAll(() => jest.restoreAllMocks());

  it('精确处理超过 JS 安全整数范围的全量合计和负结余', async () => {
    raw.mockResolvedValueOnce([row, { ...row, id: 'b'.repeat(32) }])
      .mockResolvedValueOnce([{ incomeMinor: '1', expenseMinor: '900719925474099301' }])
      .mockResolvedValueOnce([{ total: 2n }]);
    const page = await service.list(identity, { limit: 1 });
    expect(page.items[0]).toEqual({ ...row, amountMinor: undefined, amount: '12.30', version: 1, installment: null,
      createdAt: '2026-11-04T12:00:00.123Z', updatedAt: '2026-11-04T12:00:00.123Z' });
    expect(page.totals).toEqual({ income: '0.01', expense: '9007199254740993.01', balance: '-9007199254740993.00' });
    expect(page.totalCount).toBe(2);
    expect(page.nextCursor).not.toBeNull();
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'RepeatableRead', maxWait: 1500, timeout: 5000 });
    expect(authorize).toHaveBeenCalledWith(tx, identity);
    for (const [sql] of raw.mock.calls) expect(sql.values).toContain(identity.userId);
    expect(raw).toHaveBeenCalledTimes(3);
    for (const [sql] of raw.mock.calls.slice(0, 3)) expect(sql.text).toContain('MAX_EXECUTION_TIME(1500)');
  });
  it('空集返回零和空列表，而不是错误', async () => {
    raw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ incomeMinor: '0', expenseMinor: '0' }])
      .mockResolvedValueOnce([{ total: 0n }]);
    expect(await service.list(identity, { limit: 20 })).toEqual({ items: [], nextCursor: null, totalCount: 0,
      totals: { income: '0.00', expense: '0.00', balance: '0.00' } });
  });
  it('会话撤销在任何账单 SQL 之前拒绝', async () => {
    authorize.mockRejectedValueOnce(new AuthProblem('AUTHENTICATION_FAILED'));
    await expect(service.list(identity, { limit: 20 })).rejects.toMatchObject({ status: 401 });
    expect(raw).not.toHaveBeenCalled();
  });
  it.each(['list', 'aggregate', 'count', 'detail'])('数据库在 %s 阶段失败时返回 503，不返回部分成功', async (phase) => {
    if (phase === 'aggregate') raw.mockResolvedValueOnce([row]);
    if (phase === 'count') raw.mockResolvedValueOnce([row])
      .mockResolvedValueOnce([{ incomeMinor: '0', expenseMinor: '0' }]);
    raw.mockRejectedValueOnce(new Error('SYNTHETIC_PRIVATE_SQL_VALUE'));
    const result = phase === 'detail' ? service.detail(identity, row.id) : service.list(identity, { limit: 20 });
    await expect(result).rejects.toMatchObject({ status: 503 });
    expect(JSON.stringify(jest.mocked(Logger.prototype.warn).mock.calls)).not.toContain('SYNTHETIC_PRIVATE_SQL_VALUE');
  });
  it('他人或不存在详情均返回 404，SQL 同时限定可信 owner 和账单 ID', async () => {
    raw.mockResolvedValue([]);
    try { await service.detail(identity, row.id); throw new Error('Expected missing entry'); }
    catch (error) { expect(error).toBeInstanceOf(HttpException); expect((error as HttpException).getStatus()).toBe(404); }
    expect(raw.mock.calls[0]![0].values).toEqual([identity.userId, row.id]);
  });
});
