import { BadRequestException } from '@nestjs/common';
import { parseBusinessDate } from '../ledger/business-date.js';
import { LedgerValueError } from '../ledger/ledger-value.error.js';
import { parseEntryAmount } from '../ledger/money.js';

export const MAX_PLANNED_NAME_LENGTH = 60;
export const MAX_PLANNED_NOTE_LENGTH = 120;
export const PLANNED_EXPENSE_ID_PATTERN = /^[0-9a-f]{32}$/;
export const MAX_PLANNED_EXPENSE_VERSION = 2147483647;

export const invalidPlannedExpense = (_field?: string) => new BadRequestException({
  code: 'VALIDATION_ERROR',
  message: '计划支出请求参数无效',
});

function readObject(body: unknown, required: readonly string[], optional: readonly string[] = []) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalidPlannedExpense();
  const keys = Object.keys(body);
  if (required.some((key) => !Object.hasOwn(body, key))) throw invalidPlannedExpense();
  if (keys.some((key) => !required.includes(key) && !optional.includes(key))) throw invalidPlannedExpense();
  return body as Record<string, unknown>;
}

function readText(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string') throw invalidPlannedExpense();
  const trimmed = value.trim();
  if (!trimmed || [...trimmed].length > max || trimmed.includes('\0')) throw invalidPlannedExpense(label);
  return trimmed;
}

function readOptionalText(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw invalidPlannedExpense();
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if ([...trimmed].length > max || trimmed.includes('\0')) throw invalidPlannedExpense();
  return trimmed;
}

function readAmount(value: unknown): bigint {
  try {
    return parseEntryAmount(value);
  } catch (error) {
    if (error instanceof LedgerValueError) throw invalidPlannedExpense();
    throw error;
  }
}

function readDate(value: unknown): string {
  try {
    return parseBusinessDate(value);
  } catch (error) {
    if (error instanceof LedgerValueError) throw invalidPlannedExpense();
    throw error;
  }
}

function readCategoryId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !PLANNED_EXPENSE_ID_PATTERN.test(value)) throw invalidPlannedExpense();
  return value;
}

export function readPlannedExpenseId(value: unknown): string {
  if (typeof value !== 'string' || !PLANNED_EXPENSE_ID_PATTERN.test(value)) throw invalidPlannedExpense();
  return value;
}

export function readPlannedExpenseDeletion(body: unknown): number {
  return readVersion(readObject(body, ['version'])['version']);
}

export function readVersion(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_PLANNED_EXPENSE_VERSION) {
    throw invalidPlannedExpense();
  }
  return value;
}

export interface PlannedExpenseDraft {
  id: string;
  name: string;
  amountMinor: bigint;
  plannedOn: string;
  categoryId: string | null;
  note: string | null;
}

/** 修改请求体里可选字段的键名；`provided` 用请求体键名，与接口字段名可能不同（amount / amountMinor）。 */
export type PlannedExpensePatchField = 'name' | 'amount' | 'plannedOn' | 'categoryId' | 'note';
/** 转换请求体里可选字段的键名。 */
export type PlannedExpenseConversionField = 'amount' | 'occurredOn' | 'categoryId' | 'note';

export interface PlannedExpensePatch {
  version: number;
  name?: string;
  amountMinor?: bigint;
  plannedOn?: string;
  categoryId?: string | null;
  note?: string | null;
  /**
   * 请求体里实际出现的可选字段，按固定顺序排列。
   * 重放判定要区分「省略」与「显式清空」，只靠值分不出来。
   */
  provided: readonly PlannedExpensePatchField[];
}

/**
 * 转换请求：Spec 13 §4.1 允许覆盖金额、实际业务日、分类与备注。
 * `occurredOn` 是账目的实际业务日，省略时取计划日；它不修改计划自身（计划行保留原预计金额与日期）。
 */
export interface PlannedExpenseConversion {
  version: number;
  amountMinor?: bigint;
  occurredOn?: string;
  categoryId?: string | null;
  note?: string | null;
  /** 同 `PlannedExpensePatch.provided`：转换指纹要求覆盖出现状态。 */
  provided: readonly PlannedExpenseConversionField[];
}

/** 新建：id 由客户端生成，作为幂等锚点；其余字段全量提交。 */
export function readPlannedExpenseDraft(body: unknown): PlannedExpenseDraft {
  const values = readObject(body, ['id', 'name', 'amount', 'plannedOn'], ['categoryId', 'note']);
  return {
    id: readPlannedExpenseId(values['id']),
    name: readText(values['name'], MAX_PLANNED_NAME_LENGTH, 'name'),
    amountMinor: readAmount(values['amount']),
    plannedOn: readDate(values['plannedOn']),
    categoryId: readCategoryId(values['categoryId']),
    note: readOptionalText(values['note'], MAX_PLANNED_NOTE_LENGTH),
  };
}

const PATCH_FIELDS: readonly PlannedExpensePatchField[] = ['name', 'amount', 'plannedOn', 'categoryId', 'note'];
const CONVERSION_FIELDS: readonly PlannedExpenseConversionField[] = ['amount', 'occurredOn', 'categoryId', 'note'];

/** 修改：版本必填，其余按出现字段局部更新。 */
export function readPlannedExpensePatch(body: unknown): PlannedExpensePatch {
  const values = readObject(body, ['version'], PATCH_FIELDS);
  const patch: PlannedExpensePatch = {
    version: readVersion(values['version']),
    provided: PATCH_FIELDS.filter((field) => Object.hasOwn(values, field)),
  };
  if (Object.hasOwn(values, 'name')) patch.name = readText(values['name'], MAX_PLANNED_NAME_LENGTH, 'name');
  if (Object.hasOwn(values, 'amount')) patch.amountMinor = readAmount(values['amount']);
  if (Object.hasOwn(values, 'plannedOn')) patch.plannedOn = readDate(values['plannedOn']);
  if (Object.hasOwn(values, 'categoryId')) patch.categoryId = readCategoryId(values['categoryId']);
  if (Object.hasOwn(values, 'note')) patch.note = readOptionalText(values['note'], MAX_PLANNED_NOTE_LENGTH);
  return patch;
}

/** 转换：版本必填，金额、日期、分类、备注可按实际票据覆盖。 */
export function readPlannedExpenseConversion(body: unknown): PlannedExpenseConversion {
  // 字段名按 Spec 13 §4.1：实际业务日是 occurredOn，与计划的 plannedOn 区分开。
  const values = readObject(body, ['version'], CONVERSION_FIELDS);
  const conversion: PlannedExpenseConversion = {
    version: readVersion(values['version']),
    provided: CONVERSION_FIELDS.filter((field) => Object.hasOwn(values, field)),
  };
  if (Object.hasOwn(values, 'amount')) conversion.amountMinor = readAmount(values['amount']);
  if (Object.hasOwn(values, 'occurredOn')) conversion.occurredOn = readDate(values['occurredOn']);
  if (Object.hasOwn(values, 'categoryId')) conversion.categoryId = readCategoryId(values['categoryId']);
  if (Object.hasOwn(values, 'note')) conversion.note = readOptionalText(values['note'], MAX_PLANNED_NOTE_LENGTH);
  return conversion;
}
