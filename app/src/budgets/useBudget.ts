import { useCallback, useEffect, useRef, useState } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import { ApiError } from '../api/client';
import { useSession } from '../auth/context';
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

// 读取当前周/月预算与进度。周、月分别缓存；每个周期只采纳最后一次请求的结果，
// 会话切换（换号、退出）后迟到的响应一律丢弃。
export function useBudget(period: BudgetPeriod) {
  const { manager } = useSession();
  const [states, setStates] = useState<Partial<Record<BudgetPeriod, BudgetState>>>({});
  const sequence = useRef<Record<BudgetPeriod, number>>({ week: 0, month: 0 });
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(
    async (target: BudgetPeriod) => {
      const id = ++sequence.current[target];
      let scope: ReturnType<typeof manager.scope>;
      try {
        scope = manager.scope();
      } catch {
        return;
      }
      const accept = () => mounted.current && scope.current() && sequence.current[target] === id;
      setStates(current =>
        current[target]?.status === 'ready' ? current : { ...current, [target]: { status: 'loading' } },
      );
      const start = periodStart(target, businessToday());
      try {
        const data = await scope.client.get<unknown>(
          `/budgets?period=${target}&start=${start}`,
          { signal: scope.signal },
        );
        if (accept()) {
          const view = asBudgetView(data, target, start);
          setStates(current => ({
            ...current,
            [target]: view
              ? { status: 'ready', view }
              : { status: 'error', message: '预算暂时无法读取' },
          }));
        }
      } catch (error) {
        if (accept()) {
          setStates(current => ({
            ...current,
            [target]: { status: 'error', message: budgetLoadMessage(error) },
          }));
        }
      }
    },
    [manager],
  );

  useFocusEffect(
    useCallback(() => {
      load(period);
    }, [load, period]),
  );

  const reload = useCallback(() => load(period), [load, period]);
  return { state: states[period] ?? ({ status: 'loading' } as BudgetState), reload };
}
