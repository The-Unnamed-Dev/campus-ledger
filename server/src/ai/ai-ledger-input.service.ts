
import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { AuthProblem } from '../auth/auth-error.js';
import { SessionService, type Identity } from '../auth/session.service.js';
import { presentProgress } from '../budgets/budget-progress.js';
import type { Prisma } from '../generated/prisma/client.js';
import { businessDateAt, daysInMonth } from '../ledger/business-date.js';
import { LEDGER_SCENES, type LedgerScene } from '../ledger/create-entry.dto.js';
import { formatMinorAmount } from '../ledger/money.js';
import { AI_CLOCK, AiAuthorizationService } from './ai-authorization.service.js';
import { aiInputTooLarge } from './ai-conversation-input.js';
import { AiDecision, aiConflict, aiYearsRequired } from './ai-input.js';
import { AiReadPrismaService } from './ai-read-prisma.service.js';
import { redactLedgerText } from './ai-redaction.js';
import { selectBillDates, type BillDateRange } from './ai-year-range.js';

type Tx = Prisma.TransactionClient;
const MAX_LEDGER_ROWS = 6000;

export interface AiInputAuthorization {
  readonly identity: Identity;
  readonly foregroundRevision: string;
  readonly consentRevision: string;
  readonly month: string;
  readonly years: readonly number[];
}

export interface AiStoredTurn {
  readonly authorization: AiInputAuthorization;
  readonly question: string;
  readonly answer: string;
}

interface LedgerLine {
  date: string;
  direction: 'income' | 'expense';
  amount: string;
  category: string | null;
  scene: LedgerScene | null;
  merchant: string | null;
  note: string | null;
}

export interface AiLedgerModelInput {
  ledger: {
    currency: 'CNY';
    businessDate: string;
    years: readonly number[];
    dateRange: BillDateRange | null;
    currentMonthBudget: string | null;
    currentMonthBudgetRemaining: string | null;
    monthlyExpenseTotals: Record<string, string>;
    entries: LedgerLine[];
  };
  conversation: { question: string; history: Array<{ question: string; answer: string }> };
}

interface PreparedAiInput {
  readonly authorization: AiInputAuthorization;
  readonly input: AiLedgerModelInput;
}

// The transport might already have accepted the request. Recover the original operation.
export class AiHandoffUnknown extends ServiceUnavailableException {}

function requireYears(allowed: readonly number[], requested: readonly number[]) {
  const permitted = new Set(allowed);
  if (requested.some(year => !permitted.has(year))) throw aiYearsRequired();
}

function recentBillCount(question: string): number {
  const count = /(?:最近|最后)([1-9]\d?)\s*笔(?:记账|账单|消费|账目|收支)/.exec(question)?.[1];
  if (count) return Math.min(Number(count), 20);
  return /(?:最近|最后|上一)(?:的)?一?笔(?:记账|账单|消费|账目|收支)|上次记账/.test(question) ? 1 : 0;
}

@Injectable()
export class AiLedgerInputService {
  private readonly logger = new Logger(AiLedgerInputService.name);
  private readonly ready = new WeakSet<PreparedAiInput>();

  constructor(
    private readonly reads: AiReadPrismaService,
    private readonly authorization: AiAuthorizationService,
    private readonly sessions: SessionService,
    @Inject(AI_CLOCK) private readonly now: () => Date,
  ) {}

  async prepare(identity: Identity, scopeRevision: string, question: string, turns: readonly AiStoredTurn[],
    requestedDates?: BillDateRange): Promise<PreparedAiInput> {
    try {
      const prepared = await this.reads.$transaction(async tx => {
        await this.sessions.authorizeRead(tx, identity);
        const { consent, scope } = await this.authorization.requireScope(tx, identity, scopeRevision);
        const date = businessDateAt(this.now());
        const month = date.slice(0, 7);
        const currentYear = Number(date.slice(0, 4));
        const monthStart = `${month}-01`;
        const monthEnd = `${month}-${daysInMonth(currentYear, Number(month.slice(5)))}`;
        const allowedYears = [...new Set([currentYear, ...scope.additionalYears])].sort((left, right) => left - right);
        // New clients send explicit dates. Legacy clients can still select extra years for their session.
        let selection = selectBillDates(allowedYears, requestedDates);
        if (!consent.extendedGranted) requireYears(allowedYears, selection.years);
        const readEntries = () => tx.ledgerEntry.findMany({
          // Even the shortest 6,000 serialized lines exceed the 512 KiB request limit.
          take: MAX_LEDGER_ROWS,
          where: { userId: identity.userId, OR: selection.ranges.map(range => ({
            occurredOn: { gte: day(range.startOn), lte: day(range.endOn) },
          })) },
          orderBy: [{ occurredOn: 'asc' }, { id: 'asc' }],
          select: { id: true, occurredOn: true, direction: true, amountMinor: true, category: { select: { name: true } },
            scene: true, merchant: true, note: true },
        });
        let entries = await readEntries();
        const requestedCount = consent.extendedGranted && !requestedDates ? recentBillCount(question) : 0;
        if (entries.length < requestedCount) {
          const earlier = await tx.ledgerEntry.findMany({
            where: { userId: identity.userId, occurredOn: { lt: day(`${currentYear}-01-01`) } },
            orderBy: [{ occurredOn: 'desc' }, { id: 'desc' }], take: requestedCount - entries.length,
            select: { occurredOn: true },
          });
          const oldest = earlier.at(-1);
          if (oldest) {
            selection = selectBillDates([], { startOn: oldest.occurredOn.toISOString().slice(0, 10), endOn: `${currentYear}-12-31` });
            entries = await readEntries();
          }
        }
        if (entries.length === MAX_LEDGER_ROWS) throw aiInputTooLarge();
        const carriedYears = new Set([currentYear, ...selection.years]);
        const history = turns.flatMap(turn => {
          const prior = turn.authorization;
          if (prior.identity.userId !== identity.userId || prior.identity.sessionId !== identity.sessionId ||
            prior.foregroundRevision !== scopeRevision || prior.consentRevision !== consent.revision) throw aiConflict();
          if (consent.extendedGranted) {
            if (prior.years.some(year => !carriedYears.has(year))) return [];
          } else requireYears(allowedYears, prior.years);
          for (const year of prior.years) carriedYears.add(year);
          return [{ question: turn.question, answer: turn.answer }];
        });

        const budget = await tx.budget.findUnique({
          where: { userId_period_startOn: { userId: identity.userId, period: 'month', startOn: day(monthStart) } },
          select: { amountMinor: true },
        });
        const expenseByMonth = new Map<string, bigint>();
        const modelEntries = entries.map(entry => {
          const occurredOn = entry.occurredOn.toISOString().slice(0, 10);
          if (entry.direction === 'expense') {
            const expenseMonth = occurredOn.slice(0, 7);
            expenseByMonth.set(expenseMonth, (expenseByMonth.get(expenseMonth) ?? 0n) + entry.amountMinor);
          }
          const knownIds = [identity.userId, identity.sessionId, entry.id];
          return {
            date: occurredOn, direction: entry.direction, amount: formatMinorAmount(entry.amountMinor),
            category: redactLedgerText(entry.category?.name ?? null, knownIds),
            scene: LEDGER_SCENES.find(scene => scene === entry.scene) ?? null,
            merchant: redactLedgerText(entry.merchant, knownIds), note: redactLedgerText(entry.note, knownIds),
          };
        });
        const coversCurrentMonth = selection.ranges.some(range => range.startOn <= monthStart && range.endOn >= monthEnd);
        const amountMinor = budget?.amountMinor ?? null;
        return {
          authorization: {
            identity: { ...identity }, foregroundRevision: scopeRevision, consentRevision: consent.revision, month,
            years: [...carriedYears].sort((left, right) => left - right),
          },
          input: {
            ledger: {
              currency: 'CNY' as const, businessDate: date, years: selection.years, dateRange: selection.dateRange,
              currentMonthBudget: amountMinor === null ? null : formatMinorAmount(amountMinor),
              currentMonthBudgetRemaining: coversCurrentMonth
                ? presentProgress(amountMinor, expenseByMonth.get(month) ?? 0n).remaining : null,
              monthlyExpenseTotals: Object.fromEntries(
                [...expenseByMonth].map(([key, value]) => [key, formatMinorAmount(value)])),
              entries: modelEntries,
            },
            conversation: { question, history },
          },
        };
      }, { isolationLevel: 'RepeatableRead', maxWait: 1500, timeout: 5000 });
      this.ready.add(prepared);
      return prepared;
    } catch (error) {
      if (error instanceof AuthProblem || error instanceof AiDecision) throw error;
      this.logger.warn('小禾账本读取失败');
      throw new ServiceUnavailableException();
    }
  }

  private async requireCurrent(tx: Tx, snapshot: AiInputAuthorization, checkMonth: boolean) {
    const { identity, foregroundRevision, consentRevision, month, years } = snapshot;
    const { consent, scope } = await this.authorization.requireScope(tx, identity, foregroundRevision, true);
    const date = businessDateAt(this.now());
    if (consent.revision !== consentRevision || (checkMonth && date.slice(0, 7) !== month)) throw aiConflict();
    if (!consent.extendedGranted) requireYears([Number(date.slice(0, 4)), ...scope.additionalYears], years);
  }

  /**
   * The adapter synchronously hands the input to its transport. The returned promise settles
   * independently of the transaction, after releasing the account/session locks.
   */
  async handoff<T>(prepared: PreparedAiInput, start: (input: AiLedgerModelInput) => { response: Promise<T> },
    checkOperation?: (tx: Tx) => Promise<void>): Promise<T> {
    let attempted = false;
    try {
      const { response } = await this.authorization.write(prepared.authorization.identity, async tx => {
        if (!this.ready.delete(prepared)) throw aiConflict();
        await this.requireCurrent(tx, prepared.authorization, true);
        await checkOperation?.(tx);
        attempted = true;
        const sent = start(prepared.input);
        // The transport can fail before the dispatch transaction has finished releasing locks.
        void sent.response.catch(() => {});
        return sent;
      });
      return await response;
    } catch (error) {
      if (attempted) {
        this.logger.warn('小禾模型请求结果未确认');
        throw new AiHandoffUnknown();
      }
      throw error;
    }
  }

  /** Call in the result transaction, before taking any other business locks. */
  async authorizeResult(tx: Tx, snapshot: AiInputAuthorization): Promise<void> {
    try {
      await this.sessions.authorizeWrite(tx, snapshot.identity);
      await this.requireCurrent(tx, snapshot, false);
    } catch (error) {
      if (error instanceof AuthProblem || error instanceof AiDecision) throw error;
      this.logger.warn('小禾答复授权复核失败');
      throw new ServiceUnavailableException();
    }
  }
}

function day(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}
