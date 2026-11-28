import { parseBusinessDate } from '../ledger/business-date.js';
import { AiDecision, fields } from './ai-input.js';
import { operationKeyOf } from './ai-conversation-input.js';

export const CLASSIFICATION_NOTICE = 'classification-v1';
export const AI_CLASSIFICATION_EXECUTOR_READY = Symbol('AI_CLASSIFICATION_EXECUTOR_READY');
export const AI_CLASSIFICATION_CLOCK = Symbol('AI_CLASSIFICATION_CLOCK');
export interface ClassificationInput { startOn: string; endOn: string; consent: { accepted: true; noticeVersion: typeof CLASSIFICATION_NOTICE } }
export const invalidClassification = () => new AiDecision({ code: 'VALIDATION_ERROR', message: '自动分类请求参数无效' }, 400);
export const classificationConflict = (code: string, message: string) => new AiDecision({ code, message }, 409);
export const activeClassification = { in: ['queued', 'running'] };

export function classificationKey(value: string): string {
  try {
    const key = operationKeyOf(value).replaceAll('-', '');
    if (key.length !== 32) throw invalidClassification();
    return key;
  } catch { throw invalidClassification(); }
}

export function parseClassification(value: unknown): ClassificationInput {
  const body = fields(value, ['startOn', 'endOn', 'consent'], invalidClassification);
  const consent = fields(body.consent, ['accepted', 'noticeVersion'], invalidClassification);
  if (consent.accepted !== true || consent.noticeVersion !== CLASSIFICATION_NOTICE) throw invalidClassification();
  if (typeof body.startOn !== 'string' || body.startOn.length !== 10 || typeof body.endOn !== 'string' || body.endOn.length !== 10) throw invalidClassification();
  try {
    const startOn = parseBusinessDate(body.startOn), endOn = parseBusinessDate(body.endOn);
    if (startOn > endOn) throw invalidClassification();
    return { startOn, endOn, consent: { accepted: true, noticeVersion: CLASSIFICATION_NOTICE } };
  } catch { throw invalidClassification(); }
}
