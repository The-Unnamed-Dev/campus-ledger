
import { HttpException } from '@nestjs/common';
import { ErrorCode } from '../common/errors/error-codes.js';

export class AiDecision extends HttpException {}

export const invalidAiRequest = () => new AiDecision({
  code: ErrorCode.VALIDATION_ERROR, message: '小禾授权请求参数无效',
}, 400);

export const aiConflict = () => new AiDecision({
  code: ErrorCode.AI_AUTHORIZATION_CONFLICT, message: '小禾授权或会话已变更，请刷新后再试',
}, 409);

export const aiConsentRequired = () => new AiDecision({
  code: ErrorCode.AI_CONSENT_REQUIRED, message: '请先授权小禾读取账单',
}, 403);

export const aiYearsRequired = () => new AiDecision({
  code: ErrorCode.AI_YEARS_REQUIRED, message: '请先确认本次对话可读取的年份',
}, 403);

export function fields(value: unknown, expected: string[], invalidRequest = invalidAiRequest): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).length !== expected.length || !expected.every(key => Object.hasOwn(value, key))) {
    throw invalidRequest();
  }
  return value as Record<string, unknown>;
}

export function revisionOf(value: unknown, invalidRequest = invalidAiRequest): string {
  if (typeof value !== 'string' || value.length !== 64 || !/^[0-9a-f]{64}$/.test(value)) throw invalidRequest();
  return value;
}

export function parseConsent(value: unknown) {
  const hasExtended = value !== null && typeof value === 'object' && Object.hasOwn(value, 'extended');
  const { revision, granted, extended } = fields(value, hasExtended ? ['revision', 'granted', 'extended'] : ['revision', 'granted']);
  if (typeof granted !== 'boolean' || (hasExtended && (extended !== true || !granted))) throw invalidAiRequest();
  return { revision: revisionOf(revision), granted, ...(extended === true && { extended: true }) };
}

export function parseForeground(value: unknown) {
  const { revision } = fields(value, ['revision']);
  return revisionOf(revision);
}

export function parseYearList(value: unknown): number[] {
  if (!Array.isArray(value) || value.length > 9000) throw invalidAiRequest();
  const years: number[] = [];
  for (const year of value as unknown[]) {
    if (typeof year !== 'number' || !Number.isInteger(year) || year < 1000 || year > 9999) throw invalidAiRequest();
    years.push(year);
  }
  const unique = new Set(years);
  if (unique.size !== years.length) throw invalidAiRequest();
  return years.sort((left, right) => left - right);
}

export function parseYearGrant(value: unknown) {
  const { revision, years } = fields(value, ['revision', 'years']);
  const requested = parseYearList(years);
  if (requested.length === 0) throw invalidAiRequest();
  return { revision: revisionOf(revision), years: requested };
}

export function parseOpen(value: unknown) {
  const { revision, consentRevision } = fields(value, ['revision', 'consentRevision']);
  return { revision: revisionOf(revision), consentRevision: revisionOf(consentRevision) };
}
