import { ApiError } from '../api/client';
import { requestId } from '../auth/operations';
import { businessToday } from '../subscriptions/due';
import {
  AiStream, cancelOperation, endForeground, getConsent, openConversation,
  readOperation, setConsent, startForeground, streamOperation,
  type AiConsent, type AiOperation, type AiQuestion, type AiScope, type BillRange,
} from './aiApi';

type PendingTurn = {
  id: string;
  conversationId: string;
  payload: AiQuestion;
  scope: AiScope;
  controller: AbortController;
  detach: () => void;
  timer?: ReturnType<typeof setTimeout>;
  recovering: boolean;
  cancelling: boolean;
};

export type LiveTurn = {
  question: string;
  text: string;
  phase: 'streaming' | 'checking' | 'recover' | 'replay';
};

export type ChatSnapshot = {
  consent?: AiConsent;
  ready: boolean;
  busy: boolean;
  message: string;
  completed: AiOperation[];
  live?: LiveTurn;
};

const initial: ChatSnapshot = { ready: false, busy: false, message: '', completed: [] };
const authConflict = (error: unknown) => error instanceof ApiError && error.code === 'AI_AUTHORIZATION_CONFLICT';

export class ChatSession {
  private value = initial;
  private listeners = new Set<() => void>();
  private generation = 0;
  private active = true;
  private entered = false;
  private conversationId?: string;
  private pending?: PendingTurn;

  constructor(private getScope: () => AiScope, private createId = () => requestId().slice(0, 32)) {}

  snapshot = () => this.value;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private patch(value: Partial<ChatSnapshot>) {
    this.value = { ...this.value, ...value };
    this.listeners.forEach(listener => listener());
  }

  private scope() {
    try { return this.getScope(); } catch { return undefined; }
  }

  private current(scope: AiScope, generation: number) {
    return scope.current() && this.active && generation === this.generation;
  }

  enter = () => {
    if (this.entered) return;
    this.entered = true;
    if (this.active) return this.reload();
  };

  foreground = () => {
    if (this.active) return;
    this.active = true;
    if (this.entered) this.reload();
  };

  background = () => {
    if (!this.active) return;
    const revision = this.value.consent?.foreground.revision;
    const scope = this.scope();
    this.active = false;
    const generation = ++this.generation;
    this.clearTurn();
    this.conversationId = undefined;
    this.patch(initialWithClearedState());
    if (this.entered && scope && revision) this.closeForeground(scope, revision, generation);
  };

  dispose() {
    this.background();
    this.entered = false;
  }

  private async closeForeground(scope: AiScope, revision: string, generation: number, refresh = true) {
    const closing = () => !this.active && generation === this.generation && scope.current();
    if (!closing()) return;
    try {
      await endForeground(scope, revision);
    } catch {
      if (!closing() || !refresh) return;
      try {
        const latest = await getConsent(scope);
        if (closing()) await this.closeForeground(scope, latest.foreground.revision, generation, false);
      } catch {
        // A new foreground revision will invalidate the old scope after reconnecting.
      }
    }
  }

  private async prepare(scope: AiScope, generation: number, consent: AiConsent, retry = true): Promise<void> {
    if (!this.current(scope, generation)) return;
    this.patch({ consent });
    if (!consent.granted) return;
    let next: AiConsent;
    try {
      next = await startForeground(scope, consent);
    } catch (error) {
      if (retry && authConflict(error) && this.current(scope, generation)) {
        return this.prepare(scope, generation, await getConsent(scope), false);
      }
      if (!this.active && this.generation === generation + 1 && scope.current()) {
        this.closeForeground(scope, consent.foreground.revision, this.generation);
      }
      throw error;
    }
    if (!this.current(scope, generation)) {
      if (!this.active && this.generation === generation + 1) {
        this.closeForeground(scope, next.foreground.revision, this.generation);
      }
      return;
    }
    this.patch({ consent: next });
    if (!next.granted || !next.foreground.active) return;
    const conversation = await openConversation(scope, next.foreground.revision);
    if (this.current(scope, generation)) {
      this.conversationId = conversation.id;
      this.patch({ ready: true });
    }
  }

  reload = async () => {
    const scope = this.scope();
    if (!scope || !this.active || this.value.busy || this.pending) return;
    const generation = ++this.generation;
    this.conversationId = undefined;
    this.patch({ ready: false, busy: true, message: '', completed: [], live: undefined });
    try {
      await this.prepare(scope, generation, await getConsent(scope));
    } catch {
      if (this.current(scope, generation)) this.patch({ message: '暂时无法打开小禾，请重试。' });
    } finally {
      if (this.current(scope, generation)) this.patch({ busy: false });
    }
  };

  changeConsent = async (granted: boolean) => {
    const scope = this.scope();
    const previous = this.value.consent;
    if (!scope || !previous || !this.active || this.value.busy || (granted ? previous.extendedGranted : !previous.granted)) return;
    const generation = ++this.generation;
    this.clearTurn();
    this.conversationId = undefined;
    this.patch({ ready: false, busy: true, message: '', completed: [], live: undefined });
    try {
      const next = await setConsent(scope, previous.revision, granted);
      if (granted && !next.extendedGranted) throw new ApiError('INVALID_RESPONSE', '无法确认全部账单的授权');
      await this.prepare(scope, generation, next);
    } catch {
      if (!this.current(scope, generation)) return;
      this.patch({ consent: undefined, message: '授权结果尚未确认，请刷新状态。' });
      try {
        const latest = await getConsent(scope);
        if (this.current(scope, generation)) this.patch({ consent: latest });
      } catch { /* Wait for the user to reload the authorization state. */ }
    } finally {
      if (this.current(scope, generation)) this.patch({ busy: false });
    }
  };

  send = async (payload: AiQuestion) => {
    const scope = this.scope();
    const id = this.conversationId;
    const consent = this.value.consent;
    if (!scope || !id || !consent || !this.value.ready || this.value.busy || this.pending) return;
    let key: string;
    try { key = this.createId(); } catch {
      this.patch({ message: '无法创建本次提问，请使用原生 Android App 重试。' });
      return;
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    scope.signal.addEventListener('abort', abort);
    const turn: PendingTurn = { id: key, conversationId: id, scope, controller, payload,
      detach: () => scope.signal.removeEventListener('abort', abort), recovering: false, cancelling: false };
    this.pending = turn;
    this.patch({ message: '', live: { question: payload.question, text: '', phase: 'streaming' } });
    this.stream(turn);
    return true;
  };

  private live(turn: PendingTurn) {
    return this.pending === turn && turn.scope.current() && !turn.controller.signal.aborted;
  }

  private clearTurn() {
    const turn = this.pending;
    this.pending = undefined;
    if (turn) {
      clearTimeout(turn.timer);
      turn.detach();
      turn.controller.abort();
    }
  }

  private setLive(phase: LiveTurn['phase'], text = this.value.live?.text ?? '') {
    const live = this.value.live;
    if (live) this.patch({ live: { ...live, phase, text } });
  }

  private async stream(turn: PendingTurn) {
    const stream = new AiStream(turn.id, delta => {
      if (this.live(turn)) this.setLive('streaming', (this.value.live?.text ?? '') + delta);
    });
    try {
      await streamOperation(turn.scope, turn.conversationId, turn.id, turn.payload, stream, turn.controller.signal);
    } catch (error) {
      if (!this.live(turn)) return;
      if (error instanceof ApiError && [400, 403, 409, 429].includes(error.status ?? 0)) {
        this.clearTurn();
        const lost = error.status === 403 || authConflict(error);
        this.patch({ live: undefined, ready: !lost, message: error.code === 'REQUEST_IN_PROGRESS'
          ? '还有一轮问答正在处理，请稍后再提问。'
          : lost ? '会话授权已变化，请刷新状态。' : '这次提问未受理，请检查问题或稍后再试。' });
        return;
      }
    }
    if (!this.live(turn)) return;
    if (stream.result) this.applyResult(turn, stream.result);
    else this.recover(turn);
  }

  private applyResult(turn: PendingTurn, result: AiOperation) {
    if (!this.live(turn)) return;
    if (result.status === 'pending') {
      this.setLive('checking');
      if (!turn.timer) {
        turn.timer = setTimeout(() => {
          turn.timer = undefined;
          this.recover(turn);
        }, 1800);
      }
      return;
    }
    this.clearTurn();
    const lost = result.reason === 'authorization_lost' || result.reason === 'years_required';
    this.patch({ live: undefined, ready: !lost, message: lost ? '请重新读取会话授权后继续。' : '',
      completed: [...this.value.completed, result] });
  }

  private async recover(turn: PendingTurn) {
    if (!this.live(turn) || turn.recovering) return;
    turn.recovering = true;
    this.setLive('checking');
    try {
      const result = await readOperation(turn.scope, turn.conversationId, turn.id, turn.controller.signal);
      this.applyResult(turn, result);
    } catch (error) {
      if (!this.live(turn)) return;
      const missing = error instanceof ApiError && error.status === 404;
      this.setLive(missing ? 'replay' : 'recover');
    } finally {
      turn.recovering = false;
    }
  }

  check = () => {
    if (this.pending) this.recover(this.pending);
  };

  replay = () => {
    const turn = this.pending;
    if (!turn || !this.live(turn) || this.value.live?.phase !== 'replay' || turn.cancelling) return;
    this.setLive('streaming', '');
    this.stream(turn);
  };

  stop = async () => {
    const turn = this.pending;
    if (!turn || !this.live(turn) || turn.cancelling) return;
    turn.cancelling = true;
    try {
      this.applyResult(turn, await cancelOperation(turn.scope, turn.conversationId, turn.id, turn.controller.signal));
    } catch {
      if (this.live(turn)) this.patch({ message: '停止请求尚未确认，仍在查询本轮状态。' });
      if (this.live(turn) && this.value.live?.phase !== 'streaming') this.recover(turn);
    } finally {
      turn.cancelling = false;
    }
  };
}

function initialWithClearedState(): ChatSnapshot {
  return { ...initial, consent: undefined, live: undefined };
}

export function questionRange(question: string, currentYear: number, today = businessToday()): BillRange | undefined {
  const dates = [...question.matchAll(/(?:^|[^\d])(\d{4}-\d{2}-\d{2})(?!\d)/g)].map(([, date]) => date).sort();
  if (dates.length) return { startOn: dates[0], endOn: dates[dates.length - 1] };
  const month = /(?:^|[^\d])((?:19|20)\d{2})\s*年\s*(1[0-2]|0?[1-9])\s*月/.exec(question);
  if (month && !/对比|相比|至|和|与/.test(question)) {
    const lastDay = new Date(Date.UTC(Number(month[1]), Number(month[2]), 0)).toISOString().slice(0, 10);
    return { startOn: `${month[1]}-${month[2].padStart(2, '0')}-01`, endOn: lastDay };
  }
  const pastYear = /(?:过去|最近|近)(?:一|1)年|(?:过去|最近|近)\s*12\s*个月/.test(question);
  if (pastYear) {
    const start = new Date(`${today}T00:00:00Z`);
    start.setUTCFullYear(start.getUTCFullYear() - 1);
    return { startOn: start.toISOString().slice(0, 10), endOn: today };
  }
  const years = new Set<number>();
  for (const match of question.matchAll(/(?:^|[^\d])((?:19|20)\d{2})(?=\s*(?:年|至|到|和|、|与|$))/g)) {
    years.add(Number(match[1]));
  }
  if (/去年|上年|上一年/.test(question)) years.add(currentYear - 1);
  if (/前年/.test(question)) years.add(currentYear - 2);
  if (/明年|下一年/.test(question)) years.add(currentYear + 1);
  if (!years.size && today.slice(0, 7) === `${currentYear}-01` && /上个?月/.test(question)) {
    return { startOn: `${currentYear - 1}-12-01`, endOn: /比|对照|本月|这个月/.test(question) ? `${currentYear}-01-31` : `${currentYear - 1}-12-31` };
  }
  if (!years.size) return undefined;
  if (/今年|本年度?|本月|这个月|(?:和|跟|与)(?:去年|上一年|前年)(?:比|对照)/.test(question)) years.add(currentYear);
  return { startOn: `${Math.min(...years)}-01-01`, endOn: `${Math.max(...years)}-12-31` };
}

export function resultMessage(result: AiOperation) {
  if (result.status === 'succeeded') return '';
  if (result.status === 'cancelled') return '已停止这次回答。';
  switch (result.reason) {
    case 'points_insufficient': return '积分不足。可用余额需达到 30 积分，并足以预留本轮用量。可以完成任务或缩小账单范围。';
    case 'output_limit': return '回答未完成。';
    case 'budget_limit': return '小禾已达到今日费用上限，请明天再试。';
    case 'capacity_limit': return '小禾当前繁忙，请稍后再试。';
    case 'input_too_large': return '账单或对话太长，请缩小账单日期范围或开启新会话。';
    case 'years_required': return '当前服务无法读取本轮所需的账单年份，请刷新状态。';
    case 'authorization_lost': return '授权已变化，请刷新小禾后再提问。';
    case 'deadline': return '本次问答超时，请稍后再试。';
    case 'outcome_unknown': return '模型服务未返回可确认的回答，本轮未扣积分。';
    default: return '小禾暂时无法回答，请稍后再试。';
  }
}
