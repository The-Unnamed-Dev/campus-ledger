
import { AiDecision, fields, revisionOf } from './ai-input.js';
import { containsAiApiKey } from './ai-redaction.js';
import { selectBillDates, type BillDateRange } from './ai-year-range.js';

const ID = /^[0-9a-f]{32}$/;
const OPERATION_KEY = /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

export interface AiQuestion { question: string; dateRange?: BillDateRange }

export function invalidConversationRequest() {
  return new AiDecision({ code: 'VALIDATION_ERROR', message: '小禾问答请求参数无效' }, 400);
}

export function unknownConversation() {
  return new AiDecision({ code: 'NOT_FOUND', message: '小禾对话或问答不存在' }, 404);
}

export function conversationIdOf(value: string): string {
  if (!ID.test(value)) throw invalidConversationRequest();
  return value;
}

export function operationKeyOf(value: string): string {
  if (!OPERATION_KEY.test(value)) throw invalidConversationRequest();
  return value;
}

export function parseConversationOpen(body: unknown): string {
  const { foregroundRevision } = fields(body, ['foregroundRevision'], invalidConversationRequest);
  return revisionOf(foregroundRevision, invalidConversationRequest);
}

export function parseQuestion(body: unknown): AiQuestion {
  const hasRange = body !== null && typeof body === 'object' && Object.hasOwn(body, 'dateRange');
  const data = fields(body, hasRange ? ['question', 'dateRange'] : ['question'], invalidConversationRequest);
  if (typeof data.question !== 'string' || data.question.length > 4000) throw invalidConversationRequest();
  const question = data.question.trim().normalize('NFC');
  if (question.length === 0 || question.length > 4000 || question.includes('\0') || /\p{Cs}/u.test(question) || containsAiApiKey(question)) {
    throw invalidConversationRequest();
  }
  if (!hasRange) return { question };
  const { startOn, endOn } = fields(data.dateRange, ['startOn', 'endOn'], invalidConversationRequest);
  if (typeof startOn !== 'string' || typeof endOn !== 'string') throw invalidConversationRequest();
  const { dateRange } = selectBillDates([], { startOn, endOn }, invalidConversationRequest);
  return { question, dateRange: dateRange ?? undefined };
}

function optionalCursor(query: unknown): string | undefined {
  if (query === null || typeof query !== 'object' || Array.isArray(query)) throw invalidConversationRequest();
  const keys = Object.keys(query);
  if (keys.length === 0) return;
  const { before } = fields(query, ['before'], invalidConversationRequest);
  if (typeof before !== 'string') throw invalidConversationRequest();
  return before;
}

export function conversationCursorOf(query: unknown): string | undefined {
  const before = optionalCursor(query);
  return before === undefined ? undefined : conversationIdOf(before);
}

export function operationCursorOf(query: unknown): number | undefined {
  const before = optionalCursor(query);
  if (before === undefined) return;
  if (!/^[1-9][0-9]{0,9}$/.test(before) || Number(before) > 0xffffffff) throw invalidConversationRequest();
  return Number(before);
}

export function aiInputTooLarge() {
  return new AiDecision({ code: 'AI_INPUT_TOO_LARGE', message: '请缩小账单日期范围或开启新对话' }, 413);
}
