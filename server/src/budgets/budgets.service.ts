import {
  ConflictException, HttpException, Injectable, InternalServerErrorException, Logger, ServiceUnavailableException,
} from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import { SessionService, type Identity } from '../auth/session.service.js';
import { ErrorCode } from '../common/errors/error-codes.js';
import { Prisma } from '../generated/prisma/client.js';
import { digestIdempotencyKey } from '../ledger/ledger-idempotency.js';
import { formatMinorAmount } from '../ledger/money.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MAX_BUDGET_VERSION, type BudgetCycle, type BudgetDeletion, type BudgetSetting } from './budget-input.js';
import { budgetPeriodKey, presentProgress, readPlannedMinor, readSpentMinor } from './budget-progress.js';
import { BudgetReadPrismaService } from './budget-read-prisma.service.js';

const TRANSACTION_TIMEOUT_MS = 5000;
const RECEIPT_RETAIN_MS = 24 * 60 * 60 * 1000;

const versionConflict = () => new ConflictException({
  code: ErrorCode.BUDGET_VERSION_CONFLICT, message: '预算版本已变更，请重新读取后再设置',
});
const idempotencyConflict = () => new ConflictException({
  code: ErrorCode.IDEMPOTENCY_CONFLICT, message: '请求标识与原操作不一致',
});
const requestInProgress = () => new ConflictException({
  code: ErrorCode.REQUEST_IN_PROGRESS, message: '原预算请求仍在处理，请使用原幂等键重试',
  details: { retryAfterSeconds: 1 },
});

function present(cycle: BudgetCycle, value: { amountMinor: bigint; version: number } | null,
  aggregate?: { spentMinor: bigint; plannedMinor?: bigint }) {
  const base = { ...cycle, budget: value === null ? null : { amount: formatMinorAmount(value.amountMinor), version: value.version } };
  // 只有读取才附带进度；保存响应仍按 Spec 04 §3.3 只回预算本身。
  return aggregate === undefined ? base : {
    ...base, progress: presentProgress(value?.amountMinor ?? null, aggregate.spentMinor, aggregate.plannedMinor),
  };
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

  get(identity: Identity, cycle: BudgetCycle, includePlanned = false) {
    const selector = budgetPeriodKey(identity.userId, cycle);
    // RepeatableRead keeps the budget row and the expense aggregate on one snapshot,
    // so a concurrent entry cannot make the two halves of the response disagree.
    return this.authorized(identity, async (tx) => {
      const budget = await tx.budget.findUnique({ where: { userId_period_startOn: selector } });
      const spentMinor = await readSpentMinor(tx, identity.userId, cycle);
      // Spec 13 §3.2：没有明确要求时不查计划表，旧客户端的行为一点不变。
      return present(cycle, budget, includePlanned
        ? { spentMinor, plannedMinor: await readPlannedMinor(tx, identity.userId, cycle) }
        : { spentMinor });
    }, 'RepeatableRead', 'read');
  }

  async put(identity: Identity, key: string, input: BudgetSetting) {
    const { cycle, amountMinor, expectedVersion } = input;
    const selector = budgetPeriodKey(identity.userId, cycle);
    const keyHash = digestIdempotencyKey(key);
    const scope = { userId: identity.userId, keyHash };
    const fingerprint = digestIdempotencyKey(JSON.stringify([
      'budget:put:v1', cycle.period, cycle.start, amountMinor.toString(), expectedVersion,
    ]));
    const pendingKey = `${identity.userId}:${keyHash}`;
    if (this.pending.has(pendingKey)) throw requestInProgress();
    this.pending.add(pendingKey);
    try {
      return await this.authorized(identity, async (tx) => {
        const where = { userId_period_startOn: selector };
        const previous = await tx.budgetOperation.findUnique({ where: { userId_keyHash: scope } });
        if (previous) {
          if (previous.fingerprint !== fingerprint) throw idempotencyConflict();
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
        if (expectedVersion === 0) {
          // #175：清除预算后该周期没有预算行，但历史操作仍在。版本沿该周期已用过的最大版本继续递增，
          // 避免清除后重新设置又从 v1 开始，让旧设备手里的旧版本号能误覆盖或误清除新预算。
          // 该周期从未设置过时最大版本为空，首次成功版本仍为 1（Spec 04 §3.2）。
          const version = await this.nextVersion(tx, selector, expectedVersion);
          try {
            await tx.budget.create({ data: { ...selector, amountMinor, version } });
          } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw versionConflict();
            throw error;
          }
          await this.recordPut(tx, selector, keyHash, fingerprint, version, amountMinor);
          return present(cycle, { amountMinor, version });
        }
        await this.checkVersionAfterDelete(tx, selector, expectedVersion);
        const version = await this.nextVersion(tx, selector, expectedVersion);
        const updated = await tx.budget.updateMany({ where: { ...selector, version: expectedVersion }, data: { amountMinor, version } });
        if (updated.count !== 1) throw versionConflict();
        await this.recordPut(tx, selector, keyHash, fingerprint, version, amountMinor);
        return present(cycle, { amountMinor, version });
      });
    } finally {
      this.pending.delete(pendingKey);
    }
  }

  private async nextVersion(tx: Prisma.TransactionClient, selector: ReturnType<typeof budgetPeriodKey>,
    expectedVersion: number): Promise<number> {
    const latest = await tx.budgetOperation.aggregate({ _max: { version: true }, where: selector });
    const version = Math.max(expectedVersion, latest._max.version ?? 0) + 1;
    if (version > MAX_BUDGET_VERSION) throw versionConflict();
    return version;
  }

  // 回退期间旧服务可能从 v1 重建预算。即使当前行匹配，也不能接受已清除的任一历史版本。
  // 在账号写锁内、幂等重放之后检查；异常周期按预算恢复手册核对后再开放写入。
  private async checkVersionAfterDelete(tx: Prisma.TransactionClient, selector: ReturnType<typeof budgetPeriodKey>,
    expectedVersion: number) {
    const cleared = await tx.budgetOperation.findFirst({
      where: { ...selector, operation: 'delete', version: { gte: expectedVersion } },
      select: { version: true },
    });
    if (cleared) throw versionConflict();
  }

  private async recordPut(tx: Prisma.TransactionClient, selector: ReturnType<typeof budgetPeriodKey>, keyHash: string,
    fingerprint: string, version: number, amountMinor: bigint) {
    const createdAt = new Date();
    await tx.budgetOperation.create({ data: {
      ...selector, keyHash, fingerprint, operation: 'put', version, source: 'api', createdAt, receiptAmountMinor: amountMinor,
      // Include the remaining transaction budget so normal commit latency cannot shorten the receipt window.
      receiptExpiresAt: new Date(createdAt.getTime() + RECEIPT_RETAIN_MS + TRANSACTION_TIMEOUT_MS),
    } });
  }

  /**
   * #175：清除预算设置——真正删除该周期的预算行，而不是把金额写成 0。
   *
   * 与 PUT 共用同一账号/会话写锁串行化；幂等键与指纹沿用 budget_operations 的持久证据，
   * 删除后的重放只返回首次的 `budget: null` 结果，不会再次删除后来重新设置的预算。
   */
  async delete(identity: Identity, key: string, input: BudgetDeletion) {
    const { cycle, expectedVersion } = input;
    const selector = budgetPeriodKey(identity.userId, cycle);
    const keyHash = digestIdempotencyKey(key);
    const scope = { userId: identity.userId, keyHash };
    const fingerprint = digestIdempotencyKey(JSON.stringify([
      'budget:delete:v1', cycle.period, cycle.start, expectedVersion,
    ]));
    const pendingKey = `${identity.userId}:${keyHash}`;
    if (this.pending.has(pendingKey)) throw requestInProgress();
    this.pending.add(pendingKey);
    try {
      return await this.authorized(identity, async (tx) => {
        const previous = await tx.budgetOperation.findUnique({ where: { userId_keyHash: scope } });
        if (previous) {
          // 同一个键被用于不同语义（含此前用于 PUT 或另一版本/周期）一律冲突，不能当作清除成功。
          if (previous.operation !== 'delete' || previous.fingerprint !== fingerprint) throw idempotencyConflict();
          return present(cycle, null);
        }
        const where = { userId_period_startOn: selector };
        const current = await tx.budget.findUnique({ where });
        if (!current) throw new AuthProblem('NOT_FOUND');
        if (current.version !== expectedVersion) throw versionConflict();
        await this.checkVersionAfterDelete(tx, selector, expectedVersion);
        const removed = await tx.budget.deleteMany({ where: { ...selector, version: expectedVersion } });
        if (removed.count !== 1) {
          const still = await tx.budget.findUnique({ where });
          if (!still) throw new AuthProblem('NOT_FOUND');
          throw versionConflict();
        }
        // 删除结果恒为未设置，不需要临时回执；持久证据保留用户、操作类型、指纹与版本。
        await tx.budgetOperation.create({ data: {
          ...selector, keyHash, fingerprint, operation: 'delete', version: expectedVersion,
          source: 'api', createdAt: new Date(), receiptAmountMinor: null, receiptExpiresAt: null,
        } });
        return present(cycle, null);
      });
    } finally {
      this.pending.delete(pendingKey);
    }
  }
}
