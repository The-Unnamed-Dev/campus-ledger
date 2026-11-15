import { ApiError } from '../../api/client';
import type { Direction, Scene } from './ledgerFormat';

/** 记一笔面板交给提交逻辑的表单值；null 表示用户没有填写。 */
export interface AddPayload {
  amount: string;
  direction: Direction;
  categoryId: string | null;
  merchant: string | null;
  note: string | null;
  scene: Scene | null;
}

/**
 * `POST /ledger/entries` 请求体（Spec 03 §6.2）。
 * - 不发送 occurredOn：PRD §9 的记一笔不选日期，按快速记账由服务端取 Asia/Shanghai 当天；
 *   改日期在账目详情中进行（PRD §5、§11）。显式 null 会被服务端拒绝。
 * - 未填写的分类、商户、备注、场景直接省略，不发送 null：服务端账目写入门禁
 *   （`LEDGER_MUTATIONS_ENABLED`）关闭时，只要带 merchant 或 scene 字段就返回 503。
 */
export interface CreateEntryBody {
  amount: string;
  direction: Direction;
  categoryId?: string;
  merchant?: string;
  note?: string;
  scene?: Scene;
}

export function buildCreateBody(payload: AddPayload): CreateEntryBody {
  const body: CreateEntryBody = { amount: payload.amount, direction: payload.direction };
  if (payload.categoryId !== null) body.categoryId = payload.categoryId;
  if (payload.merchant !== null) body.merchant = payload.merchant;
  if (payload.note !== null) body.note = payload.note;
  if (payload.direction === 'expense' && payload.scene !== null) body.scene = payload.scene;
  return body;
}

/**
 * 一次记账提交失败后的恢复方式（Spec 03 §8.2、§8.3）。
 * - fixable：确定没有入账，解锁表单，修改后作为新操作提交（新幂等键）。
 * - pending：结果未确认，只能用原幂等键和原载荷重试；期间锁定表单，避免改内容换键后重复入账。
 * - conflict：原请求标识无法再安全重试，不自动重试、不换键，引导用户到账单核对。
 * - session：登录状态失效。认证在进入账务事务前完成，首次提交收到它说明本次没有入账。
 */
export type FailureKind = 'fixable' | 'pending' | 'conflict' | 'session';

export interface SubmitFailure {
  kind: FailureKind;
  message: string;
}

const FIXABLE: Record<string, string> = {
  INVALID_AMOUNT: '金额格式或范围无效，请修改后重新保存',
  INVALID_SCENE: '收入账目不支持餐饮场景，请修改后重新保存',
  INVALID_BUSINESS_DATE: '日期无效，本次未记下，请重新保存',
  INVALID_DIRECTION: '收支类型无效，请重新选择',
  CATEGORY_UNAVAILABLE: '该分类已不可用，请换一个分类或不选分类后重新保存',
  INVALID_REQUEST: '填写的内容未通过校验，请检查后重新保存',
  VALIDATION_ERROR: '填写的内容未通过校验，请检查后重新保存',
  INVALID_REQUEST_BODY: '填写的内容无法提交，请检查后重新保存',
  INVALID_IDEMPOTENCY_KEY: '请求标识无效，本次未记下，请重新保存',
};

const CONFLICT: Record<string, string> = {
  IDEMPOTENCY_CONFLICT: '这次保存与原操作不一致，无法安全重试。请到账单中核对是否已经记下',
  IDEMPOTENCY_RESULT_UNAVAILABLE: '原操作的结果已无法确认。请到账单中核对是否已经记下，不要重复记账',
};

const SESSION = new Set(['AUTHENTICATION_FAILED', 'SESSION_UNCONFIRMED', 'TOKEN_PROVIDER_ERROR']);

const PENDING_MESSAGE: Record<string, string> = {
  REQUEST_IN_PROGRESS: '原操作仍在处理中，请稍后点“重试原操作”确认结果',
  LEDGER_RESULT_UNKNOWN: '记账结果未确认，请点“重试原操作”确认，不要重新记一笔',
  LEDGER_TEMPORARILY_UNAVAILABLE: '记账暂时不可用，内容已保留，请稍后点“重试原操作”',
};

export const PENDING_DEFAULT =
  '未同步：网络或服务异常，结果尚未确认。请点“重试原操作”确认，不要重新记一笔';

const RETRY_UNCONFIRMED =
  '重试没有得到确认结果，原操作仍可能已经记下。请稍后再点“重试原操作”，或到账单中核对';

/**
 * @param retry 本次是否在重试一个结果未确认的原操作。重试时收到的明确拒绝（4xx、登录失效）
 *   不能证明原操作没有提交（Spec 03 §8.3.11），因此仍按未确认处理，不解锁表单。
 */
export function classifyFailure(error: unknown, retry = false): SubmitFailure {
  const failure = classifyFirstAttempt(error);
  if (retry && (failure.kind === 'fixable' || failure.kind === 'session')) {
    return { kind: 'pending', message: RETRY_UNCONFIRMED };
  }
  return failure;
}

function classifyFirstAttempt(error: unknown): SubmitFailure {
  if (!(error instanceof ApiError)) {
    // 非接口异常同样不能证明没有入账，按未确认处理。
    return { kind: 'pending', message: PENDING_DEFAULT };
  }
  if (CONFLICT[error.code]) {
    return { kind: 'conflict', message: CONFLICT[error.code] };
  }
  if (SESSION.has(error.code) || error.status === 401) {
    return { kind: 'session', message: '登录状态已失效，请重新登录后再记账' };
  }
  if (FIXABLE[error.code]) {
    return { kind: 'fixable', message: FIXABLE[error.code] };
  }
  // 其余 4xx（不含 408/429）是服务端明确拒绝，没有入账。
  if (
    error.status !== undefined &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429 &&
    error.code !== 'REQUEST_IN_PROGRESS'
  ) {
    return { kind: 'fixable', message: '保存被拒绝，本次未记下，请检查后重新保存' };
  }
  // 网络错误、超时、取消、5xx、非标准响应：均不能证明服务端已回滚（Spec 03 §8.3.3）。
  return { kind: 'pending', message: PENDING_MESSAGE[error.code] ?? PENDING_DEFAULT };
}

/**
 * 结果未确认或冲突的记账操作：保留原幂等键和原表单值，供同键重试（Spec 03 §8.3）。
 *
 * 只保存在内存中、按 userId 隔离，首页与账单页的记一笔共用：
 * - 换页面打开记一笔仍看到同一个待确认操作，不能另起新键重复入账；
 * - 同一用户重新登录后仍能继续确认原操作；换成其他用户时看不到、也用不到；
 * - 不写入设备存储，进程结束即丢失，此时只能到账单核对（Spec 03 §8.3.7）。
 */
export interface PendingAdd {
  key: string;
  payload: AddPayload;
  kind: Extract<FailureKind, 'pending' | 'conflict'>;
  message: string;
}

const pendingByUser = new Map<string, PendingAdd>();
const listeners = new Set<() => void>();

export const pendingAddStore = {
  get(userId: string): PendingAdd | undefined {
    return pendingByUser.get(userId);
  },
  set(userId: string, operation: PendingAdd): void {
    pendingByUser.set(userId, operation);
    listeners.forEach(listener => listener());
  },
  clear(userId: string): void {
    if (pendingByUser.delete(userId)) listeners.forEach(listener => listener());
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  /** 仅供测试重置模块状态。 */
  reset(): void {
    pendingByUser.clear();
  },
};
