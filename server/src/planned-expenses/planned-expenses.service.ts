import { createHash } from 'node:crypto';
import {
  BadRequestException, ConflictException, HttpException, Inject, Injectable, ServiceUnavailableException,
} from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import { SessionService, type Identity } from '../auth/session.service.js';
import { ErrorCode } from '../common/errors/error-codes.js';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import { businessDateAt } from '../ledger/business-date.js';
import type { CreateEntryDto } from '../ledger/create-entry.dto.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { formatMinorAmount } from '../ledger/money.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DEFAULT_REMINDER_PREFERENCES } from '../reminders/reminder-input.js';
import { REMINDER_CLOCK } from '../reminders/reminders.service.js';
import {
  PLANNED_EXPENSE_DEFAULT_LEAD_DAYS, newPlannedExpenseEventId, plannedExpenseOccurrence, shiftBusinessDay,
} from './planned-expense-reminders.js';
import { MAX_PLANNED_EXPENSE_VERSION } from './planned-expense-input.js';
import type {
  PlannedExpenseConversion, PlannedExpenseConversionField, PlannedExpenseDraft, PlannedExpensePatch,
  PlannedExpensePatchField,
} from './planned-expense-input.js';

const TRANSACTION_TIMEOUT_MS = 5000;
const EVALUATE_BATCH_LIMIT = 200;
export const LIST_LIMIT_DEFAULT = 200;
export const LIST_LIMIT_MAX = 500;

const versionConflict = () => new ConflictException({
  code: ErrorCode.PLANNED_EXPENSE_VERSION_CONFLICT, message: '计划支出已在其他地方更新，请重新读取',
});

const stateConflict = () => new ConflictException({
  code: ErrorCode.PLANNED_EXPENSE_STATE_CONFLICT, message: '计划支出的当前状态不允许该操作',
});

const idempotencyConflict = () => new ConflictException({
  code: ErrorCode.IDEMPOTENCY_CONFLICT, message: '相同的计划 ID 已用于不同的请求',
});

// Spec 13 §2：非空分类必须属于本人且是支出方向，与 Spec 03 的写入校验同口径。
const categoryUnavailable = () => new BadRequestException({
  code: ErrorCode.CATEGORY_UNAVAILABLE, message: '分类不可用',
});

type Row = Prisma.PlannedExpenseGetPayload<object>;

export interface PlannedExpenseView {
  id: string;
  name: string;
  amount: string;
  plannedOn: string;
  categoryId: string | null;
  note: string | null;
  status: Row['status'];
  convertedEntryId: string | null;
  version: number;
}

export interface ConvertedEntryView {
  id: string;
  amount: string;
  direction: 'expense';
  categoryId: string | null;
  occurredOn: string;
  note: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface ListPage {
  items: PlannedExpenseView[];
  /** 还有下一页时给出；把它原样带回 `cursor` 即可继续读取。 */
  nextCursor: string | null;
}

const isoDate = (value: Date) => value.toISOString().slice(0, 10);

const planKey = (userId: string, id: string) => ({ userId_id: { userId, id } });

function present(row: Row): PlannedExpenseView {
  return {
    id: row.id,
    name: row.name,
    amount: formatMinorAmount(row.amountMinor),
    plannedOn: isoDate(row.plannedOn),
    categoryId: row.categoryId,
    note: row.note,
    status: row.status,
    convertedEntryId: row.convertedEntryId,
    version: row.version,
  };
}

/** 只包含业务字段：重试时的字段顺序与多余空白不影响幂等判断。 */
function requestHash(draft: PlannedExpenseDraft): string {
  return createHash('sha256').update(JSON.stringify([
    draft.id, draft.name, draft.amountMinor.toString(), draft.plannedOn,
    draft.categoryId ?? '', draft.note ?? '',
  ])).digest('hex');
}

/**
 * 修改请求指纹：覆盖提交版本与每个字段的出现状态（Spec 13 §2.2）。
 * 省略字段与显式 `null` 必须区分，否则「清空备注」与「不改备注」会被当成同一请求。
 */
function mutationHash(patch: PlannedExpensePatch): string {
  const has = (field: PlannedExpensePatchField) => patch.provided.includes(field);
  return createHash('sha256').update(JSON.stringify([
    'planned-expense-patch/v1', patch.version, patch.provided,
    has('name') ? patch.name : '#absent',
    has('amount') ? patch.amountMinor?.toString() : '#absent',
    has('plannedOn') ? patch.plannedOn : '#absent',
    has('categoryId') ? patch.categoryId : '#absent',
    has('note') ? patch.note : '#absent',
  ])).digest('hex');
}

/**
 * 转换请求指纹：覆盖计划 ID、提交版本与各覆盖字段的值和出现状态（Spec 13 §4.3）。
 * 合法金额已按分规范化，因此 `299` 与 `299.00` 得到同一指纹。
 */
function conversionHash(id: string, conversion: PlannedExpenseConversion): string {
  const has = (field: PlannedExpenseConversionField) => conversion.provided.includes(field);
  return createHash('sha256').update(JSON.stringify([
    'planned-expense-convert/v1', id, conversion.version,
    has('amount') ? conversion.amountMinor?.toString() : '#absent',
    has('occurredOn') ? conversion.occurredOn : '#absent',
    has('categoryId') ? conversion.categoryId : '#absent',
    has('note') ? conversion.note : '#absent',
  ])).digest('hex');
}

/** 转换写入账本的载荷：省略字段取计划值，显式 `null` 清空。 */
function ledgerPayload(row: Row, conversion: PlannedExpenseConversion): CreateEntryDto {
  return {
    amount: formatMinorAmount(conversion.amountMinor ?? row.amountMinor),
    direction: 'expense',
    // 省略时用计划日作为实际业务日；这里不改计划行自身。
    occurredOn: conversion.occurredOn ?? isoDate(row.plannedOn),
    categoryId: conversion.categoryId === undefined ? row.categoryId : conversion.categoryId,
    note: conversion.note === undefined ? row.note : conversion.note,
  } as CreateEntryDto;
}

/** 列表游标：与排序键一一对应，伪造的结果只会落在本人数据范围内，最多导致空页。 */
function encodeCursor(row: Row): string {
  return Buffer.from(JSON.stringify([isoDate(row.plannedOn), row.createdAt.getTime(), row.id]), 'utf8')
    .toString('base64url');
}

function decodeCursor(value: string): { plannedOn: Date; createdAt: Date; id: string } {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length !== 3) throw new Error();
    const [day, millis, id] = parsed as [unknown, unknown, unknown];
    if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error();
    if (typeof millis !== 'number' || !Number.isSafeInteger(millis)) throw new Error();
    if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) throw new Error();
    const plannedOn = new Date(`${day}T00:00:00.000Z`);
    if (Number.isNaN(plannedOn.getTime())) throw new Error();
    return { plannedOn, createdAt: new Date(millis), id };
  } catch {
    throw new BadRequestException({ code: 'VALIDATION_ERROR', message: '计划支出请求参数无效' });
  }
}

@Injectable()
export class PlannedExpensesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
    @Inject(REMINDER_CLOCK) private readonly now: () => Date,
    private readonly ledger: LedgerService,
  ) {}

  private async authorized<T>(identity: Identity, write: boolean,
    work: (tx: Prisma.TransactionClient) => Promise<T>, client: PrismaClient = this.prisma): Promise<T> {
    try {
      return await client.$transaction(async (tx) => {
        if (write) await this.sessions.authorizeWrite(tx, identity);
        else await this.sessions.authorizeRead(tx, identity);
        return await work(tx);
      }, {
        isolationLevel: write ? 'ReadCommitted' : 'RepeatableRead',
        maxWait: 1500,
        timeout: TRANSACTION_TIMEOUT_MS,
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException();
    }
  }

  /** 计划 ID 按账号唯一（Spec 13 §2）：查不到与不属于本人是同一结果。 */
  private async own(tx: Prisma.TransactionClient, userId: string, id: string): Promise<Row> {
    const row = await tx.plannedExpense.findUnique({ where: planKey(userId, id) });
    if (!row) throw new AuthProblem('NOT_FOUND');
    return row;
  }

  /** 非空分类必须是本人的支出分类；与账本写入用同一条件，避免计划里挂着别人的分类。 */
  private async assertCategory(tx: Prisma.TransactionClient, userId: string, categoryId: string | null) {
    if (categoryId === null) return;
    const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id FROM categories
      WHERE id = ${categoryId} AND user_id = ${userId} AND direction = 'expense'
      FOR SHARE`);
    if (!Array.isArray(rows) || rows.length !== 1) throw categoryUnavailable();
  }

  private async preference(tx: Prisma.TransactionClient, userId: string) {
    const stored = await tx.reminderPreference.findUnique({
      where: { userId },
      select: { plannedExpenseEnabled: true, plannedExpenseLeadDays: true },
    });
    return {
      enabled: stored?.plannedExpenseEnabled ?? DEFAULT_REMINDER_PREFERENCES.plannedExpenseEnabled,
      leadDays: stored?.plannedExpenseLeadDays ?? PLANNED_EXPENSE_DEFAULT_LEAD_DAYS,
    };
  }

  /** 撤回该计划尚未确认的提醒；已确认的保留为历史。 */
  private async withdraw(tx: Prisma.TransactionClient, userId: string, plannedExpenseId: string) {
    await tx.plannedExpenseReminderEvent.deleteMany({
      where: { userId, plannedExpenseId, confirmedAt: null },
    });
  }

  private async emit(tx: Prisma.TransactionClient, userId: string, row: Row, today: string) {
    if (row.deletedAt !== null || row.status !== 'planned') return 0;
    const { enabled, leadDays } = await this.preference(tx, userId);
    if (!enabled) return 0;
    const occurrence = plannedExpenseOccurrence({
      id: row.id, name: row.name, amountMinor: row.amountMinor, plannedOn: isoDate(row.plannedOn),
    }, today, leadDays);
    if (!occurrence) return 0;
    try {
      await tx.plannedExpenseReminderEvent.create({
        data: {
          id: newPlannedExpenseEventId(), userId, plannedExpenseId: row.id, periodOn: row.plannedOn,
          title: occurrence.title, detail: occurrence.detail,
        },
      });
      return 1;
    } catch (error) {
      // 同期次唯一：已存在说明这一期已经入队或已确认（已确认的保留为永久去重证据），
      // 重复生成既不能覆盖终态，也不能换掉仍在等待确认的那个 ID。
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return 0;
      throw error;
    }
  }

  list(identity: Identity, options: { cursor?: string; limit?: number } = {}) {
    const limit = Math.min(options.limit ?? LIST_LIMIT_DEFAULT, LIST_LIMIT_MAX);
    const after = options.cursor === undefined ? undefined : decodeCursor(options.cursor);
    return this.authorized(identity, false, async (tx) => {
      const rows = await tx.plannedExpense.findMany({
        where: {
          userId: identity.userId, deletedAt: null,
          // 复合排序键的严格后继：先比计划日，再比创建时间，最后比 ID。
          ...(after === undefined ? {} : {
            OR: [
              { plannedOn: { gt: after.plannedOn } },
              { plannedOn: after.plannedOn, createdAt: { gt: after.createdAt } },
              { plannedOn: after.plannedOn, createdAt: after.createdAt, id: { gt: after.id } },
            ],
          }),
        },
        orderBy: [{ plannedOn: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        take: limit + 1,
      });
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        items: page.map(present),
        nextCursor: rows.length > limit && last !== undefined ? encodeCursor(last) : null,
      } satisfies ListPage;
    });
  }

  async create(identity: Identity, draft: PlannedExpenseDraft) {
    const userId = identity.userId;
    const hash = requestHash(draft);
    try {
      return await this.authorized(identity, true, async (tx) => {
        const existing = await tx.plannedExpense.findUnique({ where: planKey(userId, draft.id) });
        if (existing) {
          // 同账号同 ID 只有同载荷能重放；异载荷不能覆盖首次创建。
          if (existing.createRequestHash !== hash) throw idempotencyConflict();
          return { planned: this.replayCreated(existing), replayed: true };
        }
        await this.assertCategory(tx, userId, draft.categoryId);
        const row = await tx.plannedExpense.create({
          data: {
            id: draft.id, userId, name: draft.name, amountMinor: draft.amountMinor,
            categoryId: draft.categoryId,
            plannedOn: new Date(`${draft.plannedOn}T00:00:00.000Z`),
            note: draft.note, createRequestHash: hash, version: 1,
            // 首次成功的快照：后续修改不影响创建重放返回的内容（§2.1）。
            createSnapshot: {
              id: draft.id, name: draft.name, amount: formatMinorAmount(draft.amountMinor),
              plannedOn: draft.plannedOn, categoryId: draft.categoryId, note: draft.note,
              status: 'planned', convertedEntryId: null, version: 1,
            },
          },
        });
        await this.emit(tx, userId, row, businessDateAt(this.now()));
        return { planned: present(row), replayed: false };
      });
    } catch (error) {
      // 同 ID 并发创建：唯一键冲突后按首次写入的内容判定重放还是冲突。
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
      return this.authorized(identity, false, async (tx) => {
        const row = await tx.plannedExpense.findUnique({ where: planKey(userId, draft.id) });
        if (!row || row.createRequestHash !== hash) throw idempotencyConflict();
        return { planned: this.replayCreated(row), replayed: true };
      });
    }
  }

  /** 创建重放返回首次快照；历史行没有快照时退化为当前值。 */
  private replayCreated(row: Row): PlannedExpenseView {
    const snapshot = row.createSnapshot;
    if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) return present(row);
    return snapshot as unknown as PlannedExpenseView;
  }

  update(identity: Identity, id: string, patch: PlannedExpensePatch) {
    const userId = identity.userId;
    const hash = mutationHash(patch);
    return this.authorized(identity, true, async (tx) => {
      const row = await this.own(tx, userId, id);
      if (row.deletedAt !== null) throw new AuthProblem('NOT_FOUND');
      // 终态（已取消、已转换）上的任何修改都是状态冲突（§2.2）。
      if (row.status !== 'planned') throw stateConflict();

      if (patch.version !== row.version) {
        // 只有「最近一次实际修改」的完全匹配请求可以重放：版本已推进到那次修改的结果，
        // 且指纹一致。其余过期版本一律冲突（§2.2）。
        if (row.version === patch.version + 1 && row.lastMutationHash === hash) return present(row);
        throw versionConflict();
      }

      const next = {
        name: patch.name ?? row.name,
        amountMinor: patch.amountMinor ?? row.amountMinor,
        plannedOn: patch.plannedOn ?? isoDate(row.plannedOn),
        categoryId: patch.categoryId === undefined ? row.categoryId : patch.categoryId,
        note: patch.note === undefined ? row.note : patch.note,
      };
      // 当前版本的空操作不推进版本、不替换提醒事件 ID（§2.2）。
      if (next.name === row.name && next.amountMinor === row.amountMinor &&
          next.plannedOn === isoDate(row.plannedOn) && next.categoryId === row.categoryId &&
          next.note === row.note) {
        return present(row);
      }
      await this.assertCategory(tx, userId, next.categoryId);
      const updated = await tx.plannedExpense.updateMany({
        where: { userId, id, version: patch.version, status: 'planned', deletedAt: null },
        data: {
          name: next.name,
          amountMinor: next.amountMinor,
          plannedOn: new Date(`${next.plannedOn}T00:00:00.000Z`),
          categoryId: next.categoryId,
          note: next.note,
          version: patch.version + 1,
          lastMutationHash: hash,
          lastMutationVersion: patch.version + 1,
        },
      });
      if (updated.count === 0) throw versionConflict();
      const after = await tx.plannedExpense.findUniqueOrThrow({ where: planKey(userId, id) });
      // 改期或改金额后旧的未确认提醒立即失效，再按新日期判断是否已进入提醒窗口。
      await this.withdraw(tx, userId, id);
      await this.emit(tx, userId, after, businessDateAt(this.now()));
      return present(after);
    });
  }

  cancel(identity: Identity, id: string, version: number) {
    return this.authorized(identity, true, async (tx) => {
      const row = await this.own(tx, identity.userId, id);
      if (row.deletedAt !== null) throw new AuthProblem('NOT_FOUND');
      if (row.status === 'converted') throw stateConflict();
      // 取消是终态：已取消时合法版本请求直接返回当前取消结果（§5）。
      if (row.status === 'canceled') {
        if (version > row.version) throw versionConflict();
        return { canceled: true as const, version: row.version };
      }
      if (version !== row.version) throw versionConflict();
      const updated = await tx.plannedExpense.updateMany({
        where: { userId: identity.userId, id, version, status: 'planned', deletedAt: null },
        data: { status: 'canceled', canceledAt: this.now(), version: version + 1 },
      });
      if (updated.count === 0) throw versionConflict();
      await this.withdraw(tx, identity.userId, id);
      return { canceled: true as const, version: version + 1 };
    });
  }

  softDelete(identity: Identity, id: string, version: number) {
    const userId = identity.userId;
    return this.authorized(identity, true, async (tx) => {
      const row = await this.own(tx, userId, id);
      if (row.deletedAt !== null) {
        if (version > row.version) throw versionConflict();
        return { deleted: true, version: row.version };
      }
      if (version !== row.version || version === MAX_PLANNED_EXPENSE_VERSION) throw versionConflict();
      const now = this.now();
      const planned = row.status === 'planned';
      const updated = await tx.plannedExpense.updateMany({
        where: { userId, id, version, deletedAt: null },
        data: {
          deletedAt: now, version: version + 1,
          ...(planned ? { status: 'canceled' as const, canceledAt: now } : {}),
        },
      });
      if (updated.count !== 1) throw versionConflict();
      if (planned) await this.withdraw(tx, userId, id);
      return { deleted: true, version: version + 1 };
    });
  }

  /**
   * 转换为实际支出（Spec 13 §4）。
   *
   * 账目、账务追溯、幂等回执、计划终态与账目关联、版本递增和提醒撤回都在**同一个
   * MySQL 事务**里提交：中途任何一步失败都整笔回滚，不存在「账目已入账但计划仍占用
   * 预算」的中间态，也不需要分步补写。
   *
   * 已转换时先在本人的转换域核对指纹：同载荷交给账本按内部键 `planned:<id>` 重放
   * 首次回执，异载荷返回 `IDEMPOTENCY_CONFLICT`，回执已清理且无法安全重建时返回
   * `IDEMPOTENCY_RESULT_UNAVAILABLE`。
   */
  convert(identity: Identity, id: string, conversion: PlannedExpenseConversion) {
    const userId = identity.userId;
    const fingerprint = conversionHash(id, conversion);
    return this.authorized(identity, true, async (tx) => {
      const row = await this.own(tx, userId, id);
      if (row.deletedAt !== null && row.status !== 'converted') throw new AuthProblem('NOT_FOUND');
      if (row.status === 'canceled') throw stateConflict();

      if (row.status === 'converted') {
        if (row.convertRequestHash !== fingerprint) throw idempotencyConflict();
        // 计划部分由不可变的转换终态还原，账目部分由现有创建回执提供（§4.4）。
        const entry = await this.ledger.createIn(tx, identity, `planned:${id}`, ledgerPayload(row, conversion));
        // 指纹已核对原提交版本。删除递增的版本不属于首次转换回执。
        return { planned: { ...present(row), version: conversion.version + 1 }, entry: presentEntry(entry) };
      }

      if (conversion.version !== row.version) throw versionConflict();

      const dto = ledgerPayload(row, conversion);
      // 分类校验放在抢占版本之前：非法分类直接 400，不必先推进版本再回滚。
      await this.assertCategory(tx, userId, typeof dto.categoryId === 'string' ? dto.categoryId : null);

      // 先抢占版本：与并发取消、并发修改互斥，同一行只能有一个转换在推进。
      const claimed = await tx.plannedExpense.updateMany({
        where: { userId, id, version: conversion.version, status: 'planned', deletedAt: null },
        data: { version: conversion.version + 1 },
      });
      if (claimed.count === 0) throw versionConflict();

      const entry = await this.ledger.createIn(tx, identity, `planned:${id}`, dto);

      const converted = await tx.plannedExpense.updateMany({
        where: { userId, id, version: conversion.version + 1, status: 'planned', deletedAt: null },
        data: {
          status: 'converted', convertedEntryId: entry.id, convertedAt: this.now(),
          convertRequestHash: fingerprint,
        },
      });
      if (converted.count === 0) throw stateConflict();
      await this.withdraw(tx, userId, id);
      const after = await tx.plannedExpense.findUniqueOrThrow({ where: planKey(userId, id) });
      return { planned: present(after), entry: presentEntry(entry) };
    });
  }

  /** 前台恢复时调用：把已进入提醒窗口的计划纳入待确认队列。 */
  evaluate(identity: Identity) {
    const userId = identity.userId;
    return this.authorized(identity, true, async (tx) => {
      const { enabled, leadDays } = await this.preference(tx, userId);
      if (!enabled) return { evaluated: true as const, created: 0 };
      const today = businessDateAt(this.now());
      const limit = shiftBusinessDay(today, leadDays);
      // 候选先排除「当前期次已有事件」的计划：已确认的期次是永久去重证据，若让它们
      // 参与排序，历史计划会把本轮扫描额度吃光，后面新到期的计划永远轮不到。
      const candidates = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT p.id AS id FROM planned_expenses p
        WHERE p.user_id = ${userId}
          AND p.status = 'planned'
          AND p.deleted_at IS NULL
          AND p.planned_on <= ${limit}
          AND NOT EXISTS (
            SELECT 1 FROM planned_expense_reminder_events e
            WHERE e.user_id = p.user_id
              AND e.planned_expense_id = p.id
              AND e.period_on = p.planned_on)
        ORDER BY p.planned_on ASC, p.id ASC
        LIMIT ${EVALUATE_BATCH_LIMIT}`);
      const ids = candidates.map((row) => row.id);
      if (!ids.length) return { evaluated: true as const, created: 0 };
      const rows = await tx.plannedExpense.findMany({ where: { userId, id: { in: ids }, deletedAt: null } });
      const byId = new Map(rows.map((row) => [row.id, row]));
      let created = 0;
      for (const candidateId of ids) {
        const row = byId.get(candidateId);
        if (!row) continue;
        // 改期前的旧期次不能继续显示：只保留当前计划日对应的那一条。
        await tx.plannedExpenseReminderEvent.deleteMany({
          where: { userId, plannedExpenseId: row.id, confirmedAt: null, periodOn: { not: row.plannedOn } },
        });
        created += await this.emit(tx, userId, row, today);
      }
      return { evaluated: true as const, created };
    });
  }
}

function presentEntry(entry: { id: string; amount: string; categoryId: string | null;
  occurredOn: string; note: string | null; version: number; createdAt: string; updatedAt: string;
}): ConvertedEntryView {
  return {
    id: entry.id,
    amount: entry.amount,
    direction: 'expense',
    categoryId: entry.categoryId,
    occurredOn: entry.occurredOn,
    note: entry.note,
    version: entry.version,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}
