import { ApiError } from '../../api/client';
import type { Category, CategoryIcon, CreateCategoryBody } from './ledgerApi';
import type { Direction } from './ledgerFormat';

/** PRD §10：自定义分类名称 1～4 个字。服务端（#38）上限为 32，App 按 PRD 收紧。 */
export const CATEGORY_NAME_MAX = 4;

/** 与 PRD Demo 的 CUSTOM_IC 顺序和名称一致；键为 #38 的 CategoryIcon。 */
export const CUSTOM_ICONS: { icon: CategoryIcon; label: string }[] = [
  { icon: 'food', label: '餐饮' },
  { icon: 'transport', label: '交通' },
  { icon: 'shopping', label: '购物' },
  { icon: 'study', label: '学习' },
  { icon: 'entertainment', label: '娱乐' },
  { icon: 'housing', label: '住房' },
  { icon: 'health', label: '健康' },
  { icon: 'salary', label: '工资' },
  { icon: 'scholarship', label: '奖学金' },
  { icon: 'gift', label: '礼物' },
  { icon: 'other', label: '其他' },
];

const RESERVED = new Set(['全部', '全部分类']);

export function categoryName(input: string): string {
  return input.trim();
}

/** 新建前的本地校验（PRD §10）；通过时返回 null。 */
export function categoryNameError(input: string, direction: Direction, existing: Category[]): string | null {
  const name = categoryName(input);
  const length = Array.from(name).length;
  if (length === 0) return '请输入分类名称';
  if (length > CATEGORY_NAME_MAX) return `分类名称最多 ${CATEGORY_NAME_MAX} 个字`;
  if (RESERVED.has(name)) return '该名称不可用，请换一个';
  const lower = name.toLowerCase();
  if (existing.some(category => category.direction === direction && category.name.toLowerCase() === lower)) {
    return '已有同名分类';
  }
  return null;
}

/**
 * 分类写操作失败后的处理：
 * - rejected：服务端明确拒绝，没有写入，可修改后重新提交；
 * - unknown：网络、超时、5xx 等，结果未确认，原样再提交会复用同一个请求标识（服务端按原结果返回）；
 * - session：登录失效。
 */
export type CategoryFailure =
  | { kind: 'rejected'; code: string; message: string }
  | { kind: 'unknown'; message: string }
  | { kind: 'session'; message: string };

const REJECTED: Record<string, string> = {
  CATEGORY_NAME_CONFLICT: '已有同名分类',
  CATEGORY_PRESET: '预置分类不能删除，长按自定义分类可删除。',
  CATEGORY_IN_USE: '该分类下还有账目，不能删除',
  VALIDATION_ERROR: '名称或图标无效，请修改后重试',
  IDEMPOTENCY_CONFLICT: '本次操作与上一次未完成的操作不一致，请关闭后重新操作',
};

export function classifyCategoryFailure(error: unknown): CategoryFailure {
  if (error instanceof ApiError) {
    if (error.status === 401 || ['AUTHENTICATION_FAILED', 'SESSION_UNCONFIRMED', 'TOKEN_PROVIDER_ERROR'].includes(error.code)) {
      return { kind: 'session', message: '登录状态已失效，请重新登录后再操作' };
    }
    if (REJECTED[error.code]) return { kind: 'rejected', code: error.code, message: REJECTED[error.code] };
    if (error.status === 404) return { kind: 'rejected', code: 'NOT_FOUND', message: '该分类已不存在' };
    if (error.status !== undefined && error.status >= 400 && error.status < 500 &&
      error.status !== 408 && error.status !== 429) {
      return { kind: 'rejected', code: error.code, message: '操作被拒绝，请检查后重试' };
    }
  }
  return { kind: 'unknown', message: '网络或服务异常，结果未确认' };
}

/**
 * 分类变更通知：记一笔中新建/删除分类后，账单页据此刷新分类列表，
 * 并在筛选正使用被删分类时重置为全部分类（PRD §10）。
 */
export interface CategoryChange {
  userId: string;
  deletedId?: string;
}

const listeners = new Set<(change: CategoryChange) => void>();

export const categoryEvents = {
  emit(change: CategoryChange): void {
    listeners.forEach(listener => listener(change));
  },
  subscribe(listener: (change: CategoryChange) => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
};

export type CreateCategoryOutcome =
  | { ok: true; category: Category }
  | { ok: false; message: string; unknown: boolean };

export type DeleteCategoryOutcome =
  | { ok: true }
  | { ok: false; message: string; unknown: boolean; inUse?: { count: number | null } };

/** 记一笔面板中新建/删除自定义分类所需的接口操作（由 useAddEntry 提供）。 */
export interface CategoryEditorActions {
  create(body: CreateCategoryBody): Promise<CreateCategoryOutcome>;
  /** 该分类下的账目笔数；读取失败返回 null。 */
  count(id: string): Promise<number | null>;
  remove(category: Category): Promise<DeleteCategoryOutcome>;
}
