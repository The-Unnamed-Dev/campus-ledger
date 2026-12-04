import { useCallback, useEffect, useRef, useState } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import { ApiError } from '../api/client';
import { useSession } from '../auth/context';
import type { ScheduleFocusRefresh } from '../navigation/afterTabPaint';
import { asBudgetView, BudgetPeriod, BudgetView, businessToday, periodStart } from './budget';

export type BudgetState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; view: BudgetView };

export function budgetLoadMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'NETWORK_ERROR' || error.code === 'TIMEOUT') {
      return '网络异常，预算暂时无法读取';
    }
    if (error.status === 503 || error.code === 'SERVICE_UNAVAILABLE') {
      return '预算服务暂时不可用';
    }
  }
  return '预算暂时无法读取';
}

// 读取指定周期（周/月）的预算与进度。不传 start 时读当前周期；传入该周期起始日时
// 读历史周期（账单页趋势按所选月份读预算）。每个周期只采纳最后一次请求的结果，
// 会话切换（换号、退出）后迟到的响应一律丢弃。
export function useBudget(period: BudgetPeriod, start?: string, enabled = true, scheduleRefresh?: ScheduleFocusRefresh) {
  const { manager, state: session } = useSession();
  const cycleStart = start ?? periodStart(period, businessToday());
  const key = JSON.stringify([session.userId, period, cycleStart]);
  const [states, setStates] = useState<Record<string, BudgetState>>({});
  const sequence = useRef<Record<string, number>>({});
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    const id = (sequence.current[key] = (sequence.current[key] ?? 0) + 1);
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      return;
    }
    const accept = () => mounted.current && scope.current() && sequence.current[key] === id;
    setStates(current =>
      current[key]?.status === 'ready' ? current : { ...current, [key]: { status: 'loading' } },
    );
    try {
      const data = await scope.client.get<unknown>(
        `/budgets?period=${period}&start=${cycleStart}`,
        // Spec 13 §3.2：只有月查询请计划占用；周预算不查询，服务端也不会返回 allocation。
        { signal: scope.signal, headers: period === 'month' ? { 'x-budget-include-planned': 'true' } : {} },
      );
      if (accept()) {
        const view = asBudgetView(data, period, cycleStart);
        setStates(current => ({
          ...current,
          [key]: view
            ? { status: 'ready', view }
            : { status: 'error', message: '预算暂时无法读取' },
        }));
      }
    } catch (error) {
      if (accept()) {
        setStates(current => ({
          ...current,
          [key]: { status: 'error', message: budgetLoadMessage(error) },
        }));
      }
    }
  }, [manager, period, cycleStart, key]);

  useFocusEffect(
    useCallback(() => {
      if (!enabled) return;
      if (scheduleRefresh) return scheduleRefresh(load);
      load();
    }, [enabled, load, scheduleRefresh]),
  );

  return { state: states[key] ?? ({ status: 'loading' } as BudgetState), reload: load };
}
