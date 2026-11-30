import { ApiClient, ApiError } from '../../api/client';
import { addDays, localDate, monthEndExclusive, monthStart } from './ledgerFormat';

export const classificationNotice = 'classification-v1';
const statuses = ['queued', 'running', 'completed', 'stopped', 'failed', 'cancelled'] as const;
export type ClassificationRange = { startOn: string; endOn: string };
export type PendingClassification = ClassificationRange & {
  operationId: string;
  noticeVersion: typeof classificationNotice;
};
export type ClassificationJob = ClassificationRange & {
  operationId: string;
  status: typeof statuses[number];
  reason: string | null;
  totalCount: number;
  processedCount: number;
  succeededCount: number;
  remainingCount: number;
  chargedPoints: string;
};

export function defaultClassificationRange(now = new Date()): ClassificationRange {
  const today = localDate(now);
  return { startOn: monthStart(today), endOn: addDays(monthEndExclusive(today), -1) };
}

function isDate(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]{3}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

export function validClassificationRange({ startOn, endOn }: ClassificationRange): boolean {
  return isDate(startOn) && isDate(endOn) && startOn <= endOn &&
    startOn >= '2000-01-01' && endOn <= '2099-12-31';
}

export function isClassificationId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
}

export function classificationActive(job?: ClassificationJob | null): boolean {
  return job?.status === 'queued' || job?.status === 'running';
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseJob(value: unknown, id?: string): ClassificationJob {
  const job = value as Partial<ClassificationJob> | null;
  if (!job || !isClassificationId(job.operationId) || (id !== undefined && job.operationId !== id) ||
    !isDate(job.startOn) || !isDate(job.endOn) || job.startOn > job.endOn ||
    !job.status || !statuses.includes(job.status) || (job.reason !== null && typeof job.reason !== 'string') ||
    !isCount(job.totalCount) || !isCount(job.processedCount) || !isCount(job.succeededCount) || !isCount(job.remainingCount) ||
    job.succeededCount > job.processedCount || job.processedCount > job.totalCount || job.remainingCount > job.totalCount ||
    typeof job.chargedPoints !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(job.chargedPoints) ||
    BigInt(job.chargedPoints) > 9223372036854775807n) {
    throw new ApiError('INVALID_RESPONSE', '分类结果暂时无法核对');
  }
  return job as ClassificationJob;
}

export async function latestClassification(client: ApiClient, signal: AbortSignal) {
  const value = await client.get<unknown>('/ai/classification-jobs/latest', { signal });
  return value === null ? null : parseJob(value);
}

export async function getClassification(client: ApiClient, operationId: string, signal: AbortSignal) {
  return parseJob(await client.get<unknown>(`/ai/classification-jobs/${operationId}`, { signal }), operationId);
}

export async function startClassification(client: ApiClient, request: PendingClassification, signal: AbortSignal) {
  const { operationId, startOn, endOn, noticeVersion } = request;
  const value = await client.put<unknown>(`/ai/classification-jobs/${operationId}`, {
    startOn, endOn, consent: { accepted: true, noticeVersion },
  }, { signal });
  const job = parseJob(value, operationId);
  if (job.startOn !== startOn || job.endOn !== endOn) {
    throw new ApiError('INVALID_RESPONSE', '分类日期暂时无法核对');
  }
  return job;
}

export function classificationMessage(job: ClassificationJob): string {
  if (classificationActive(job)) return job.status === 'queued' ? '正在等待处理' : '正在自动分类';
  if (job.reason === 'no_entries') return '所选日期内没有待分类账单';
  if (job.reason === 'points_exhausted') return `积分已用尽，剩余 ${job.remainingCount} 笔未分类`;
  if (job.reason === 'budget_limit') return '自动分类已中止，服务额度暂不足';
  if (job.reason === 'capacity_limit') return '自动分类已中止，服务暂时繁忙';
  if (job.status === 'cancelled') return '自动分类已取消';
  if (job.status === 'completed') return '自动分类已完成';
  return '自动分类已中止，已完成的分类会保留';
}

export function classificationError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 409) {
      switch (error.code) {
        case 'POINTS_INSUFFICIENT': return { rejected: true, message: '可用积分不足，开始自动分类需至少 50 积分。' };
        case 'CATEGORY_FALLBACK_REQUIRED': return { rejected: true, message: '缺少对应收支方向的「其他」分类，请检查分类后再试。' };
        case 'REQUEST_IN_PROGRESS': {
          const operationId = (error.details as { operationId?: unknown } | undefined)?.operationId;
          return { rejected: true, existing: isClassificationId(operationId) ? operationId : undefined,
            message: '已有自动分类或小禾问答正在处理，请稍后再试。' };
        }
      }
    }
    if (error.status === 400 && error.code === 'VALIDATION_ERROR') {
      return { rejected: true, message: '日期范围或授权说明无效，请核对后再试。' };
    }
    if (error.code === 'NETWORK_ERROR' || error.code === 'TIMEOUT') {
      return { rejected: false, message: '网络连接中断，恢复连接后可以核对原任务。' };
    }
    if (error.status === 401 || error.code === 'SESSION_UNCONFIRMED') {
      return { rejected: false, message: '登录状态已失效，请重新登录后核对原任务。' };
    }
  }
  return { rejected: false, message: '自动分类暂不可用，请稍后核对原任务。' };
}
