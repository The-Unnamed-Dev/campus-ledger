import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Test } from '@nestjs/testing';
import {
  CLEANUP_INTERVAL_MS,
  FAILURE_RETRY_DELAY_MS,
  LedgerCleanupService,
  STARTUP_DELAY_MS,
} from '../../src/ledger/ledger-cleanup.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';

describe('LedgerCleanupService 调度（虚拟时钟）', () => {
  let service: LedgerCleanupService;
  type UpdateArgs = { where: { state: string; result: unknown; createdAt: { lte: Date } }; data: unknown };
  let updateMany: jest.MockedFunction<(args: UpdateArgs) => Promise<{ count: number }>>;

  beforeEach(async () => {
    jest.useFakeTimers();
    updateMany = jest.fn<(args: UpdateArgs) => Promise<{ count: number }>>().mockResolvedValue({ count: 0 });
    const module = await Test.createTestingModule({
      providers: [
        LedgerCleanupService,
        { provide: PrismaService, useValue: { ledgerRequest: { updateMany } } },
      ],
    }).compile();
    service = module.get(LedgerCleanupService);
  });

  afterEach(() => {
    service.onModuleDestroy();
    jest.useRealTimers();
  });

  it('启动 5min 后首次清理，之后每 24h 一次', async () => {
    service.onModuleInit();
    await jest.advanceTimersByTimeAsync(STARTUP_DELAY_MS - 1);
    expect(updateMany).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(updateMany).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(CLEANUP_INTERVAL_MS);
    expect(updateMany).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(CLEANUP_INTERVAL_MS);
    expect(updateMany).toHaveBeenCalledTimes(3);
  });

  it('清理异常后 15min 重试，重试成功后恢复 24h 间隔', async () => {
    updateMany.mockRejectedValueOnce(new Error('db error'));
    service.onModuleInit();
    await jest.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    expect(updateMany).toHaveBeenCalledTimes(1); // fails
    await jest.advanceTimersByTimeAsync(FAILURE_RETRY_DELAY_MS - 1);
    expect(updateMany).toHaveBeenCalledTimes(1); // not yet
    await jest.advanceTimersByTimeAsync(1);
    expect(updateMany).toHaveBeenCalledTimes(2); // retry succeeds
    await jest.advanceTimersByTimeAsync(CLEANUP_INTERVAL_MS);
    expect(updateMany).toHaveBeenCalledTimes(3); // back to normal 24h cadence
  });

  it('连续两次异常各重试 15min，之后恢复', async () => {
    updateMany.mockRejectedValueOnce(new Error('err1'));
    updateMany.mockRejectedValueOnce(new Error('err2'));
    service.onModuleInit();
    await jest.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    expect(updateMany).toHaveBeenCalledTimes(1); // fails
    await jest.advanceTimersByTimeAsync(FAILURE_RETRY_DELAY_MS);
    expect(updateMany).toHaveBeenCalledTimes(2); // retry fails
    await jest.advanceTimersByTimeAsync(FAILURE_RETRY_DELAY_MS);
    expect(updateMany).toHaveBeenCalledTimes(3); // retry succeeds
    await jest.advanceTimersByTimeAsync(CLEANUP_INTERVAL_MS);
    expect(updateMany).toHaveBeenCalledTimes(4);
  });

  it('重试时使用当前时间重算 cutoff（不复用旧 cutoff）', async () => {
    updateMany.mockRejectedValueOnce(new Error('db error'));
    service.onModuleInit();
    await jest.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    const firstCutoff = updateMany.mock.calls[0]![0].where.createdAt.lte;
    await jest.advanceTimersByTimeAsync(FAILURE_RETRY_DELAY_MS);
    const secondCutoff = updateMany.mock.calls[1]![0].where.createdAt.lte;
    expect(secondCutoff.getTime()).toBeGreaterThan(firstCutoff.getTime());
  });

  it('销毁后不再触发任何清理', async () => {
    service.onModuleInit();
    service.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(STARTUP_DELAY_MS + CLEANUP_INTERVAL_MS * 3);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('在途清理期间销毁后 finally 不残留新定时器', async () => {
    let resolveClean!: () => void;
    updateMany.mockImplementationOnce(() => new Promise<{ count: number }>((res) => { resolveClean = () => res({ count: 0 }); }));
    service.onModuleInit();
    await jest.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    expect(updateMany).toHaveBeenCalledTimes(1); // in-flight
    service.onModuleDestroy();
    resolveClean(); // let in-flight resolve
    await Promise.resolve(); // flush microtasks from runCycle
    // Advance far — no new cleanup should fire
    await jest.advanceTimersByTimeAsync(CLEANUP_INTERVAL_MS * 3);
    expect(updateMany).toHaveBeenCalledTimes(1);
  });
});
