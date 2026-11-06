import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  CLEANUP_BATCH_SIZE,
  CLEANUP_FAILED_ALERT,
  CLEANUP_INTERVAL_MS,
  CLEANUP_MAX_BATCHES,
  CLEANUP_OVERDUE_ALERT,
  LedgerCleanupService,
  OVERDUE_AFTER_MS,
  RECEIPT_TTL_MS,
  STARTUP_DELAY_MS,
} from '../../src/ledger/ledger-cleanup.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const UPPER_BOUND_MS = 48 * HOUR;

/**
 * Simulates ledger_requests rows with a complete receipt. The mocked statement applies the same
 * predicate as the real SQL (createdAt <= cutoff, ORDER BY created_at, LIMIT n) and records the
 * clock time at which each receipt was cleared, so tests assert the actual retention age.
 */
class ReceiptTable {
  readonly createdAt: number[] = [];
  readonly clearedAt: Array<number | undefined> = [];
  private next = 0;
  outage: (now: number) => boolean = () => false;
  calls: Array<{ sql: string; cutoff: Date; limit: number }> = [];

  add(at: number): void { this.createdAt.push(at); this.clearedAt.push(undefined); }

  execute = (strings: TemplateStringsArray, cutoff: Date, limit: number): Promise<number> => {
    const sql = strings.join('?');
    this.calls.push({ sql, cutoff, limit });
    if (this.outage(Date.now())) return Promise.reject(new Error('simulated database outage'));
    let count = 0;
    while (count < limit && this.next < this.createdAt.length && this.createdAt[this.next]! <= cutoff.getTime()) {
      this.clearedAt[this.next] = Date.now();
      this.next += 1; count += 1;
    }
    return Promise.resolve(count);
  };

  /** Largest retention age observed; receipts still present are measured up to `now`. */
  maxAge(now: number): number {
    return Math.max(...this.createdAt.map((c, i) => (this.clearedAt[i] ?? now) - c));
  }
}

describe('LedgerCleanupService 回执保留与故障恢复（虚拟时钟）', () => {
  let service: LedgerCleanupService;
  let table: ReceiptTable;
  let errors: string[];
  let t0: number;

  beforeEach(async () => {
    jest.useFakeTimers({ now: new Date('2026-11-01T00:00:00.000Z') });
    t0 = Date.now();
    table = new ReceiptTable();
    errors = [];
    jest.spyOn(Logger.prototype, 'error').mockImplementation((message: unknown) => { errors.push(String(message)); });
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const module = await Test.createTestingModule({
      providers: [LedgerCleanupService, { provide: PrismaService, useValue: { $executeRaw: table.execute } }],
    }).compile();
    service = module.get(LedgerCleanupService);
  });

  afterEach(() => {
    service.onModuleDestroy();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  /** One receipt every 7 minutes for `hours`, starting at `from` (relative to t0). */
  const seed = (from: number, hours: number): void => {
    for (let at = from; at < from + hours * HOUR; at += 7 * MINUTE) table.add(t0 + at);
  };

  it('只清除 result 列，且 SQL 按 created_at 有界分批', async () => {
    seed(0, 1);
    service.onModuleInit();
    await jest.advanceTimersByTimeAsync(26 * HOUR);
    const { sql, limit } = table.calls[0]!;
    expect(sql).toMatch(/^UPDATE ledger_requests SET result = NULL\s/);
    expect(sql).toMatch(/state = 'succeeded' AND result IS NOT NULL AND created_at <= \?/);
    expect(sql).toMatch(/ORDER BY created_at LIMIT \?$/);
    expect(sql).not.toMatch(/DELETE|key_hash|fingerprint|state =\s*'pending'|tombstone_id|entry_id|result_version/);
    expect(limit).toBe(CLEANUP_BATCH_SIZE);
  });

  it('首轮在启动 5min 后执行，之后每小时一次；回执不早于 24h 被清除', async () => {
    seed(0, 3);
    service.onModuleInit();
    await jest.advanceTimersByTimeAsync(STARTUP_DELAY_MS - 1);
    expect(table.calls).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(table.calls).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(CLEANUP_INTERVAL_MS);
    expect(table.calls).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(30 * HOUR);
    const ages = table.createdAt.map((c, i) => table.clearedAt[i]! - c);
    expect(Math.min(...ages)).toBeGreaterThanOrEqual(RECEIPT_TTL_MS);
    expect(Math.max(...ages)).toBeLessThanOrEqual(RECEIPT_TTL_MS + CLEANUP_INTERVAL_MS);
  });

  it('评审场景：回执 00:06 产生，48:05 一次暂时错误后恢复，实际保留仍 < 48h', async () => {
    table.add(t0 + 6 * MINUTE);
    seed(0, 60);
    // Every attempt between 48:00 and 48:10 fails (the reviewer's single transient error).
    table.outage = (now) => now >= t0 + 48 * HOUR && now < t0 + 48 * HOUR + 10 * MINUTE;
    service.onModuleInit();
    await jest.advanceTimersByTimeAsync(90 * HOUR);
    expect(table.clearedAt[0]).toBeDefined();
    expect(table.clearedAt[0]! - table.createdAt[0]!).toBeLessThanOrEqual(RECEIPT_TTL_MS + CLEANUP_INTERVAL_MS);
    expect(table.maxAge(Date.now())).toBeLessThan(UPPER_BOUND_MS);
    expect(errors.some((e) => e.startsWith(CLEANUP_FAILED_ALERT))).toBe(true);
  });

  it('数据库连续不可用 22h 后恢复：退避重试有界，所有回执实际保留仍 < 48h', async () => {
    seed(0, 80);
    const down = t0 + 30 * HOUR + 10 * MINUTE;
    table.outage = (now) => now >= down && now < down + 22 * HOUR;
    service.onModuleInit();
    await jest.advanceTimersByTimeAsync(100 * HOUR);
    expect(table.maxAge(Date.now())).toBeLessThan(UPPER_BOUND_MS);
    // Backoff never exceeds the normal interval, so retries during the outage stay frequent.
    const attempts = table.calls.filter((c) => c.cutoff.getTime() + RECEIPT_TTL_MS >= down && c.cutoff.getTime() + RECEIPT_TTL_MS < down + 22 * HOUR);
    expect(attempts.length).toBeGreaterThanOrEqual(22);
  });

  it('数据库故障导致回执超过 48h 时持续告警，恢复后清除到期回执', async () => {
    seed(0, 80);
    const down = t0 + 30 * HOUR;
    const delayedIndex = table.createdAt.findIndex((createdAt) => createdAt > down - RECEIPT_TTL_MS);
    expect(delayedIndex).toBeGreaterThanOrEqual(0);
    table.outage = (now) => now >= down; // never recovers
    const alertAt: number[] = [];
    (Logger.prototype.error as jest.Mock).mockImplementation((message: unknown) => {
      errors.push(String(message));
      if (String(message).startsWith(CLEANUP_OVERDUE_ALERT)) alertAt.push(Date.now());
    });
    service.onModuleInit();
    await jest.advanceTimersByTimeAsync(down - t0 + OVERDUE_AFTER_MS - HOUR);
    expect(alertAt).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(2 * HOUR);
    expect(alertAt.length).toBeGreaterThan(0);
    await jest.advanceTimersByTimeAsync(4 * HOUR);
    expect(table.clearedAt[delayedIndex]).toBeUndefined();
    expect(table.maxAge(Date.now())).toBeGreaterThan(UPPER_BOUND_MS);
    expect(errors.filter((e) => e.startsWith(CLEANUP_FAILED_ALERT)).length).toBeGreaterThan(1);
    // Alert text carries no driver message (may contain SQL or connection details).
    expect(errors.join('\n')).not.toContain('simulated database outage');

    table.outage = () => false;
    await jest.advanceTimersByTimeAsync(CLEANUP_INTERVAL_MS);
    expect(table.clearedAt[delayedIndex]).toBeDefined();
    expect(table.clearedAt[delayedIndex]! - table.createdAt[delayedIndex]!).toBeGreaterThan(UPPER_BOUND_MS);
  });

  it('每次尝试按当前时间重算 cutoff，失败重试不复用旧 cutoff', async () => {
    table.outage = (now) => now < t0 + STARTUP_DELAY_MS + MINUTE;
    service.onModuleInit();
    await jest.advanceTimersByTimeAsync(STARTUP_DELAY_MS + 10 * MINUTE);
    expect(table.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of table.calls.slice(0, 2)) {
      expect(call.cutoff.getTime()).toBe(t0 + STARTUP_DELAY_MS + (call === table.calls[0] ? 0 : 5 * MINUTE) - RECEIPT_TTL_MS);
    }
  });

  it('积压超过单轮上限时分批续跑，单轮语句数有界', async () => {
    const backlog = CLEANUP_BATCH_SIZE * CLEANUP_MAX_BATCHES + 10;
    for (let i = 0; i < backlog; i++) table.add(t0 - 30 * HOUR);
    const first = await service.cleanExpiredReceipts();
    expect(first).toEqual({ cleared: CLEANUP_BATCH_SIZE * CLEANUP_MAX_BATCHES, complete: false });
    expect(table.calls).toHaveLength(CLEANUP_MAX_BATCHES);
    const second = await service.cleanExpiredReceipts();
    expect(second).toEqual({ cleared: 10, complete: true });
    expect(table.clearedAt.every((v) => v !== undefined)).toBe(true);
  });

  it('手工重复执行安全：已清除的回执不再计数', async () => {
    seed(-40 * HOUR, 2);
    const first = await service.cleanExpiredReceipts();
    const second = await service.cleanExpiredReceipts();
    expect(first.cleared).toBe(table.createdAt.length);
    expect(second).toEqual({ cleared: 0, complete: true });
  });

  it('销毁后不再触发任何清理', async () => {
    service.onModuleInit();
    service.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(STARTUP_DELAY_MS + CLEANUP_INTERVAL_MS * 30);
    expect(table.calls).toHaveLength(0);
  });

  it('在途清理期间销毁，成功或失败返回后都不残留新定时器', async () => {
    for (const fails of [false, true]) {
      let release!: () => void;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      const execute = jest.fn(async () => { await pending; if (fails) throw new Error('late failure'); return 0; });
      const module = await Test.createTestingModule({
        providers: [LedgerCleanupService, { provide: PrismaService, useValue: { $executeRaw: execute } }],
      }).compile();
      const local = module.get(LedgerCleanupService);
      local.onModuleInit();
      await jest.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
      expect(execute).toHaveBeenCalledTimes(1);
      local.onModuleDestroy();
      release();
      await jest.advanceTimersByTimeAsync(0);
      expect(jest.getTimerCount()).toBe(0);
      await jest.advanceTimersByTimeAsync(CLEANUP_INTERVAL_MS * 30);
      expect(execute).toHaveBeenCalledTimes(1);
    }
  });
});
