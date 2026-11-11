import {
  ConflictException, HttpException, Injectable, InternalServerErrorException, Logger, ServiceUnavailableException,
} from '@nestjs/common';
import { SessionService, type Identity } from '../auth/session.service.js';
import { ErrorCode } from '../common/errors/error-codes.js';
import { Prisma } from '../generated/prisma/client.js';
import { digestIdempotencyKey } from '../ledger/ledger-idempotency.js';
import { formatMinorAmount } from '../ledger/money.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MAX_BUDGET_VERSION, type BudgetCycle, type BudgetSetting } from './budget-input.js';
import { presentProgress } from './budget-progress.js';
import { BudgetReadPrismaService } from './budget-read-prisma.service.js';

const TRANSACTION_TIMEOUT_MS = 5000;
const RECEIPT_RETAIN_MS = 24 * 60 * 60 * 1000;

const versionConflict = () => new ConflictException({
  code: ErrorCode.BUDGET_VERSION_CONFLICT, message: '预算版本已变更，请重新读取后再设置',
});

const invalidAggregate = () => new ServiceUnavailableException('预算聚合结果格式异常');

/**
 * 聚合结果必须是恰好一行、且为非负十进制整数文本。
 * 缺行、null、小数、负数、前导零、多行都说明驱动或数据库没有给出预期结果，
 * 一律按失败处理；把它们当成 0 会向用户伪报"本周期没有支出"。
 */
function spentMinorOf(rows: unknown): bigint {
  if (!Array.isArray(rows) || rows.length !== 1) throw invalidAggregate();
  const value = (rows[0] as { spentMinor?: unknown } | null | undefined)?.spentMinor;
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(value)) throw invalidAggregate();
  return BigInt(value);
}

function periodKey(userId: string, cycle: BudgetCycle) {
  return { userId, period: cycle.period, startOn: new Date(`${cycle.start}T00:00:00.000Z`) };
}

function present(cycle: BudgetCycle, value: { amountMinor: bigint; version: number } | null,
  spentMinor?: bigint) {
  const base = { ...cycle, budget: value === null ? null : { amount: formatMinorAmount(value.amountMinor), version: value.version } };
  // 只有读取才附带进度；保存响应仍按 Spec 04 §3.3 只回预算本身。
  return spentMinor === undefined ? base : { ...base, progress: presentProgress(value?.amountMinor ?? null, spentMinor) };
}

@Injectable()
export class BudgetsService {
  private readonly logger = new Logger(BudgetsService.name);
  private readonly pending = new Set<string>();

  constructor(private readonly prisma: PrismaService, private readonly sessions: SessionService,
    private readonly budgetReads: BudgetReadPrismaService) {}

  private async authorized<T>(identity: Identity, work: (tx: Prisma.TransactionClient) => Promise<T>,
    isolationLevel: 'ReadCommitted' | 'RepeatableRead' = 'ReadCommitted',
    mode: 'read' | 'write' = 'write'): Promise<T> {
    let workCompleted = false;
    try {
      const client = mode === 'read' ? this.budgetReads : this.prisma;
      return await client.$transaction(async (tx) => {
        // 写入路径锁住账号与会话，使同一所有者的预算写入串行化（含跨实例）。
        // 读取路径只做快照校验：聚合可能长时间等待数据库，持排他锁等待会把同账号的
        // 鉴权、登出与写入一起拖住，因此读取不取锁。
        if (mode === 'read') await this.sessions.authorizeRead(tx, identity);
        else await this.sessions.authorizeWrite(tx, identity);
        const result = await work(tx);
        workCompleted = true;
        return result;
      }, { isolationLevel, maxWait: 1500, timeout: TRANSACTION_TIMEOUT_MS });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (!workCompleted && !(error instanceof Prisma.PrismaClientKnownRequestError ||
        error instanceof Prisma.PrismaClientUnknownRequestError || error instanceof Prisma.PrismaClientInitializationError)) {
        // An unexpected error can include SQL parameters or Prisma invocation values.
        throw new InternalServerErrorException('预算事务发生未预期异常');
      }
      // Transaction/driver errors may include request details. Never forward them
      // or claim that a lost commit acknowledgement proves rollback.
      // 只记录安全的 Prisma 和驱动错误码，不记录可能包含 SQL、参数或凭据的消息。
      const code = error instanceof Prisma.PrismaClientKnownRequestError && /^P\d{4}$/.test(error.code)
        ? error.code : 'UNKNOWN';
      const meta = error instanceof Prisma.PrismaClientKnownRequestError
        ? error.meta as { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } } | undefined
        : undefined;
      const original = meta?.driverAdapterError?.cause?.originalCode ?? meta?.code;
      const driver = typeof original === 'string' && /^(?:\d{1,5}|ER_[A-Z0-9_]{1,48})$/.test(original)
        ? original : 'UNKNOWN';
      this.logger.warn(`预算事务结果不可确认，Prisma 错误码=${code}，驱动错误码=${driver}`);
      throw new ServiceUnavailableException();
    }
  }

  get(identity: Identity, cycle: BudgetCycle) {
    const selector = periodKey(identity.userId, cycle);
    // RepeatableRead keeps the budget row and the expense aggregate on one snapshot,
    // so a concurrent entry cannot make the two halves of the response disagree.
    return this.authorized(identity, async (tx) => {
      const budget = await tx.budget.findUnique({ where: { userId_period_startOn: selector } });
      // Aggregate in the database: never page entries back and sum them in Node.
      const rows = await tx.$queryRaw<unknown>(Prisma.sql`
        SELECT /*+ MAX_EXECUTION_TIME(4000) */
          CAST(COALESCE(SUM(amount_minor), 0) AS CHAR) AS spentMinor
        FROM ledger_entries
        WHERE user_id = ${identity.userId}
          AND direction = 'expense'
          AND occurred_on >= ${cycle.start}
          AND occurred_on < ${cycle.end}`);
      return present(cycle, budget, spentMinorOf(rows));
    }, 'RepeatableRead', 'read');
  }

  async put(identity: Identity, key: string, input: BudgetSetting) {
    const { cycle, amountMinor, expectedVersion } = input;
    const selector = periodKey(identity.userId, cycle);
    const keyHash = digestIdempotencyKey(key);
    const scope = { userId: identity.userId, keyHash };
    const fingerprint = digestIdempotencyKey(JSON.stringify([
      'budget:put:v1', cycle.period, cycle.start, amountMinor.toString(), expectedVersion,
    ]));
    const pendingKey = `${identity.userId}:${keyHash}`;
    if (this.pending.has(pendingKey)) {
      throw new ConflictException({
        code: ErrorCode.REQUEST_IN_PROGRESS, message: '原预算请求仍在处理，请使用原幂等键重试',
        details: { retryAfterSeconds: 1 },
      });
    }
    this.pending.add(pendingKey);
    try {
      return await this.authorized(identity, async (tx) => {
        const where = { userId_period_startOn: selector };
        const previous = await tx.budgetOperation.findUnique({ where: { userId_keyHash: scope } });
        if (previous) {
          if (previous.fingerprint !== fingerprint) {
            throw new ConflictException({ code: ErrorCode.IDEMPOTENCY_CONFLICT, message: '请求标识与原操作不一致' });
          }
          if (previous.receiptAmountMinor !== null) {
            return present(cycle, { amountMinor: previous.receiptAmountMinor, version: previous.version });
          }
          const current = await tx.budget.findUnique({ where });
          if (current?.version === previous.version && current.amountMinor === amountMinor) return present(cycle, current);
          throw new ConflictException({
            code: ErrorCode.IDEMPOTENCY_RESULT_UNAVAILABLE, message: '原预算结果已无法恢复，请读取当前预算核对',
          });
        }
        if (expectedVersion === MAX_BUDGET_VERSION) throw versionConflict();
        const version = expectedVersion + 1;
        if (expectedVersion === 0) {
          try {
            await tx.budget.create({ data: { ...selector, amountMinor, version } });
          } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw versionConflict();
            throw error;
          }
        } else {
          const updated = await tx.budget.updateMany({ where: { ...selector, version: expectedVersion }, data: { amountMinor, version } });
          if (updated.count !== 1) throw versionConflict();
        }
        const createdAt = new Date();
        await tx.budgetOperation.create({ data: {
          ...selector, keyHash, fingerprint, version, source: 'api', createdAt, receiptAmountMinor: amountMinor,
          // Include the remaining transaction budget so normal commit latency cannot shorten the receipt window.
          receiptExpiresAt: new Date(createdAt.getTime() + RECEIPT_RETAIN_MS + TRANSACTION_TIMEOUT_MS),
        } });
        return present(cycle, { amountMinor, version });
      });
    } finally {
      this.pending.delete(pendingKey);
    }
  }
}
