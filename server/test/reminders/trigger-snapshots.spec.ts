import { jest } from '@jest/globals';
import { AuthProblem } from '../../src/auth/auth-error.js';
import type { SessionService } from '../../src/auth/session.service.js';
import type { BudgetReadPrismaService } from '../../src/budgets/budget-read-prisma.service.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { DEFAULT_REMINDER_PREFERENCES } from '../../src/reminders/reminder-input.js';
import { RemindersService } from '../../src/reminders/reminders.service.js';

const identity = { userId: 'fixture-owner', sessionId: 'fixture-session' };
const now = new Date('2026-11-29T15:59:59Z');
const preferences = { ...DEFAULT_REMINDER_PREFERENCES, customBudgetPercent: 120 };
const budget = { amountMinor: 100_000n, version: 1 };

function fixture() {
  const reads = {
    ledgerAudit: {
      findFirst: jest.fn<() => Promise<{ createdAt: Date } | null>>().mockResolvedValue({ createdAt: now }),
    },
    reminderPreference: { findUnique: async () => preferences },
    budget: {
      findUnique: jest.fn<() => Promise<typeof budget | null>>().mockResolvedValueOnce(null).mockResolvedValue(budget),
    },
    $queryRaw: jest.fn<() => Promise<unknown>>().mockResolvedValue([{ spentMinor: '120000' }]),
  };
  const writes = {
    reminderEvent: {
      create: jest.fn(async (_request: { data: { budgetPercent: number } }) => ({ id: 'fixture-event' })),
    },
    reminderPreference: { findUnique: jest.fn<() => Promise<typeof preferences>>().mockResolvedValue(preferences) },
    budget: {
      findUnique: jest.fn<() => Promise<{ version: number } | null>>().mockResolvedValue({ version: 1 }),
    },
  };
  const sessions = {
    authorizeRead: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    authorizeWrite: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  };
  const readTransaction = jest.fn(async (work: (tx: typeof reads) => Promise<unknown>) => work(reads));
  const writeTransaction = jest.fn(async (work: (tx: typeof writes) => Promise<unknown>) => work(writes));
  const service = new RemindersService(
    { $transaction: writeTransaction } as unknown as PrismaService,
    sessions as unknown as SessionService,
    () => now,
    { $transaction: readTransaction } as unknown as BudgetReadPrismaService,
  );
  return { service, reads, writes, sessions, readTransaction, writeTransaction };
}

describe('提醒触发的事务边界', () => {
  test('入账查询走隔离读取池，读取失败返回 503', async () => {
    const { service, reads, sessions, readTransaction, writeTransaction } = fixture();
    await expect(service.dailyLedgerStatus(identity)).resolves.toEqual({ lastRecordedAt: now.toISOString() });
    expect(readTransaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: 'RepeatableRead' }));
    expect(sessions.authorizeRead).toHaveBeenCalledWith(reads, identity);
    reads.ledgerAudit.findFirst.mockRejectedValueOnce(new Error('read failed'));
    await expect(service.dailyLedgerStatus(identity)).rejects.toMatchObject({ status: 503 });
    expect(writeTransaction).not.toHaveBeenCalled();
  });

  test('预算聚合失败不会进入写事务', async () => {
    const { service, reads, writeTransaction } = fixture();
    reads.$queryRaw.mockRejectedValueOnce(new Error('aggregate failed'));
    await expect(service.evaluateBudgetAlerts(identity)).rejects.toMatchObject({ status: 503 });
    expect(writeTransaction).not.toHaveBeenCalled();
  });

  test('读取后预算版本被改动，旧快照不生成预警', async () => {
    const { service, writes } = fixture();
    writes.budget.findUnique.mockResolvedValueOnce({ version: 2 });
    await expect(service.evaluateBudgetAlerts(identity)).resolves.toEqual({ evaluated: true });
    expect(writes.budget.findUnique).toHaveBeenCalledTimes(1);
    expect(writes.reminderEvent.create).not.toHaveBeenCalled();
  });

  test('读取后自定义阈值被替换，写入仅保留仍有效的预设阈值', async () => {
    const { service, writes } = fixture();
    writes.reminderPreference.findUnique.mockResolvedValueOnce({ ...preferences, customBudgetPercent: 150 });
    await service.evaluateBudgetAlerts(identity);
    expect(writes.reminderEvent.create.mock.calls.map(([request]) => request.data.budgetPercent)).toEqual([80, 100]);
  });

  test('读取后会话被撤销，写路径重新鉴权并拒绝入队', async () => {
    const { service, writes, sessions } = fixture();
    sessions.authorizeWrite.mockRejectedValueOnce(new AuthProblem('AUTHENTICATION_FAILED'));
    await expect(service.evaluateBudgetAlerts(identity)).rejects.toMatchObject({ status: 401 });
    expect(sessions.authorizeWrite).toHaveBeenCalledWith(writes, identity);
    expect(writes.reminderEvent.create).not.toHaveBeenCalled();
  });
});
