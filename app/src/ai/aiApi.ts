import { ApiError } from '../api/client';
import type { SessionManager } from '../auth/session';

export type AiScope = ReturnType<SessionManager['scope']>;
export type BillRange = { startOn: string; endOn: string };
export type BillBasis = { month: string; years: number[]; dateRange: BillRange | null };
export type AiQuestion = { question: string; dateRange?: BillRange };
export type AiConsent = {
  granted: boolean;
  revision: string;
  currentYear: number;
  foreground: { revision: string; active: boolean; additionalYears: number[] };
};
export type AiConversation = { id: string; createdAt: string };
export type AiOperation = {
  operationId: string;
  status: 'pending' | 'succeeded' | 'cancelled' | 'failed' | 'unknown';
  reason: string | null;
  question: string;
  answer: { text: string; basis: BillBasis; kind?: 'reasoning' } | null;
  points?: { charged: string };
};
export type AiPage<T> = { items: T[]; nextBefore: string | null };

const idPattern = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
const revisionPattern = /^[a-f0-9]{64}$/;
const monthPattern = /^\d{4}-(?:0[1-9]|1[0-2])$/;

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function invalid(): never {
  throw new ApiError('INVALID_RESPONSE', '小禾响应格式无法确认');
}

function isYear(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= 1000 && Number(value) <= 9999;
}

export function validBillDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !isYear(Number(value.slice(0, 4)))) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function validRange(value: unknown): value is BillRange {
  return object(value) && validBillDate(value.startOn) && validBillDate(value.endOn) &&
    value.startOn <= value.endOn;
}

function consent(value: unknown): AiConsent {
  if (!object(value) || typeof value.granted !== 'boolean' || !isYear(value.currentYear) ||
      typeof value.revision !== 'string' || !revisionPattern.test(value.revision) ||
      !object(value.foreground) || typeof value.foreground.active !== 'boolean' ||
      typeof value.foreground.revision !== 'string' || !revisionPattern.test(value.foreground.revision) ||
      !Array.isArray(value.foreground.additionalYears) || !value.foreground.additionalYears.every(isYear)) invalid();
  return {
    granted: value.granted,
    revision: value.revision,
    currentYear: value.currentYear,
    foreground: {
      revision: value.foreground.revision,
      active: value.foreground.active,
      additionalYears: value.foreground.additionalYears,
    },
  };
}

function conversation(value: unknown): AiConversation {
  if (!object(value) || typeof value.id !== 'string' || !/^[a-f0-9]{32}$/.test(value.id) ||
      typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) invalid();
  return { id: value.id, createdAt: value.createdAt };
}

export function parseOperation(value: unknown, expectedId?: string): AiOperation {
  if (!object(value) || typeof value.operationId !== 'string' || !idPattern.test(value.operationId) ||
      (expectedId !== undefined && expectedId !== value.operationId) || typeof value.question !== 'string' ||
      !['pending', 'succeeded', 'cancelled', 'failed', 'unknown'].includes(String(value.status)) ||
      (value.reason !== null && typeof value.reason !== 'string')) invalid();
  let answer: AiOperation['answer'] = null;
  if (value.answer !== null) {
    if (!object(value.answer) || typeof value.answer.text !== 'string' || !object(value.answer.basis)) invalid();
    const { text, kind, basis } = value.answer;
    const { month, years, dateRange } = basis;
    if (typeof month !== 'string' || !monthPattern.test(month) || !Array.isArray(years) ||
        !years.length || !years.every(isYear) || (dateRange !== null && !validRange(dateRange))) invalid();
    answer = { text, basis: { month, years, dateRange },
      ...(kind === 'reasoning' ? { kind } : {}) };
  }
  let points: AiOperation['points'];
  if (value.points !== undefined) {
    if (!object(value.points) || typeof value.points.charged !== 'string' ||
        !/^(?:0|[1-9]\d*)$/.test(value.points.charged)) invalid();
    points = { charged: value.points.charged };
  }
  return { operationId: value.operationId, question: value.question, status: value.status as AiOperation['status'],
    reason: value.reason, answer, points };
}

function page<T>(value: unknown, parse: (item: unknown) => T): AiPage<T> {
  if (!object(value) || !Array.isArray(value.items) ||
      (value.nextBefore !== null && typeof value.nextBefore !== 'string')) invalid();
  return { items: value.items.map(parse), nextBefore: value.nextBefore };
}

function cursor(before?: string) { return before ? `?before=${encodeURIComponent(before)}` : ''; }
function operationPath(id: string, key: string) { return `/ai/conversations/${id}/operations/${key}`; }

export async function getConsent(scope: AiScope) {
  return consent(await scope.client.get('/ai/consent', { signal: scope.signal }));
}

export async function setConsent(scope: AiScope, revision: string, granted: boolean) {
  return consent(await scope.client.put('/ai/consent', { revision, granted }, { signal: scope.signal }));
}

export async function startForeground(scope: AiScope, state: AiConsent) {
  return consent(await scope.client.put('/ai/foreground', {
    revision: state.foreground.revision, consentRevision: state.revision,
  }, { signal: scope.signal }));
}

export async function endForeground(scope: AiScope, revision: string) {
  return consent(await scope.client.put('/ai/foreground/end', { revision }, { signal: scope.signal }));
}

export async function addYears(scope: AiScope, revision: string, years: number[]) {
  return consent(await scope.client.put('/ai/foreground/years', { revision, years }, { signal: scope.signal }));
}

export async function openConversation(scope: AiScope, foregroundRevision: string) {
  return conversation(await scope.client.put('/ai/conversations/current', { foregroundRevision }, { signal: scope.signal }));
}

export async function listConversations(scope: AiScope, before?: string) {
  return page(await scope.client.get(`/ai/conversations${cursor(before)}`, { signal: scope.signal }), conversation);
}

export async function listOperations(scope: AiScope, id: string, before?: string) {
  return page(await scope.client.get(`/ai/conversations/${id}/operations${cursor(before)}`, { signal: scope.signal }),
    item => parseOperation(item));
}

export async function readOperation(scope: AiScope, id: string, key: string, signal: AbortSignal) {
  return parseOperation(await scope.client.get(operationPath(id, key), { signal, timeoutMs: 6000 }), key);
}

export async function cancelOperation(scope: AiScope, id: string, key: string, signal: AbortSignal) {
  return parseOperation(await scope.client.put(`${operationPath(id, key)}/cancel`, {}, { signal }), key);
}

// Frames can split across callbacks, including between CR and LF or inside a JSON string.
export class AiStream {
  private buffer = '';
  private terminal = false;
  result?: AiOperation;

  constructor(private key: string, private onDelta: (delta: string) => void) {}

  append(chunk: string) {
    this.buffer += chunk;
    while (!this.terminal) {
      const boundary = /\r?\n\r?\n/.exec(this.buffer);
      if (!boundary) break;
      const frame = this.buffer.slice(0, boundary.index);
      this.buffer = this.buffer.slice(boundary.index + boundary[0].length);
      const lines = frame.split(/\r?\n/);
      const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
      if (!event) continue;
      const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
      if (event === 'delta') {
        const value: unknown = JSON.parse(data);
        if (!object(value) || typeof value.text !== 'string') invalid();
        if (value.text) this.onDelta(value.text);
      } else if (event === 'result') {
        this.result = parseOperation(JSON.parse(data), this.key);
        this.terminal = true;
      } else if (event === 'recover') {
        const value: unknown = JSON.parse(data);
        if (!object(value) || value.operationId !== this.key) invalid();
        this.terminal = true;
      }
    }
    if (this.terminal) this.buffer = '';
    if (this.buffer.length > 512_000) invalid();
  }
}

export function streamOperation(
  scope: AiScope, id: string, key: string, payload: AiQuestion, stream: AiStream, signal: AbortSignal,
) {
  return scope.client.putEventStream(`${operationPath(id, key)}/stream`, payload,
    chunk => stream.append(chunk), { signal, timeoutMs: 95000 });
}
