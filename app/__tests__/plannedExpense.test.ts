import { allocationNote, splitUsedWidth, type BudgetView } from '../src/budgets/budget';
import {
  newPlannedExpenseId, plannedBusinessToday, plannedDueLabel, plannedExpenseActions, plannedStatusLabel,
} from '../src/planned-expenses/plannedExpenseApi';

const monthView = (allocation?: BudgetView['progress'] extends undefined ? never : {
  planned: string; remaining: string | null; ratioBps: number | null; overBudget: boolean;
}): BudgetView => ({
  period: 'month', start: '2026-11-01', end: '2026-12-01',
  budget: { amount: '1500.00', version: 1 },
  progress: {
    spent: '0.00', remaining: '1500.00', ratioBps: 0, overBudget: false,
    ...(allocation === undefined ? {} : { allocation }),
  },
});

describe('计划占用能力缺失时的文案', () => {
  test('月视图缺 allocation 时明确标注暂不可用，而不是当成零', () => {
    expect(allocationNote(monthView())).toBe(' · 计划占用暂不可用');
  });

  test('有 allocation 时给出金额', () => {
    expect(allocationNote(monthView({
      planned: '299.00', remaining: '1201.00', ratioBps: 1993, overBudget: false,
    }))).toBe(' · 计划占用 ¥299.00');
  });

  test('周视图本来就不含计划占用，不提示不可用', () => {
    expect(allocationNote({ ...monthView(), period: 'week' })).toBe('');
  });

  test('计划占用为零时不啰嗦，也不误报缺失', () => {
    expect(allocationNote(monthView({
      planned: '0.00', remaining: '1500.00', ratioBps: 0, overBudget: false,
    }))).toBe('');
  });
});

describe('计划支出展示逻辑', () => {
  test('到期文案区分逾期、今天与未来', () => {
    expect(plannedDueLabel('2026-11-28', '2026-11-26')).toEqual({ label: '2 天后', urgent: true });
    expect(plannedDueLabel('2026-11-26', '2026-11-26')).toEqual({ label: '今天', urgent: true });
    expect(plannedDueLabel('2026-11-24', '2026-11-26')).toEqual({ label: '已逾期 2 天', urgent: true });
    expect(plannedDueLabel('2026-12-20', '2026-11-26')).toEqual({ label: '24 天后', urgent: false });
  });

  test('非法日期不制造文案，也不标记为紧急', () => {
    expect(plannedDueLabel('not-a-date', '2026-11-26')).toEqual({ label: '', urgent: false });
  });

  test('业务日按北京时间计算，跨 UTC 日界不偏移', () => {
    // 2026-11-26T16:30Z 是北京时间 11-27 00:30。
    expect(plannedBusinessToday(new Date('2026-11-26T16:30:00.000Z'))).toBe('2026-11-27');
    expect(plannedBusinessToday(new Date('2026-11-26T15:30:00.000Z'))).toBe('2026-11-26');
  });

  test('客户端 ID 是 32 位小写十六进制，两次生成不同', () => {
    const first = newPlannedExpenseId();
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(newPlannedExpenseId()).not.toBe(first);
  });

  test('状态文案覆盖三种状态', () => {
    expect(plannedStatusLabel('planned')).toBe('计划中');
    expect(plannedStatusLabel('converted')).toBe('已转为支出');
    expect(plannedStatusLabel('canceled')).toBe('已取消');
  });

  test('取消与转换都是终态，只能从列表移除，不能编辑、再转换或恢复', () => {
    expect(plannedExpenseActions('planned')).toEqual(['edit', 'convert', 'cancel', 'remove']);
    // Spec 13 §5：取消是终态，本批不提供恢复；已转换撤销只能去账本删除那笔支出。
    expect(plannedExpenseActions('canceled')).toEqual(['remove']);
    expect(plannedExpenseActions('converted')).toEqual(['remove']);
  });
});

describe('预算已用宽度拆分', () => {
  // Spec 13 §3.2：顶层 remaining/ratioBps 仍是实际支出口径，计划占用只在 allocation 里。
  const base = {
    spent: '420.50', remaining: '1079.50', ratioBps: 2803, overBudget: false,
    allocation: { planned: '299.00', remaining: '780.50', ratioBps: 4796, overBudget: false },
  };

  test('两段之和等于 allocation 给出的占用比例', () => {
    const width = splitUsedWidth(base);
    expect(width.actual + width.planned).toBeCloseTo(47.96, 5);
    expect(width.actual).toBeGreaterThan(width.planned);
  });

  test('没有计划时全部归入已支出，且占用比例等于实际支出比例', () => {
    const width = splitUsedWidth({
      ...base,
      allocation: { planned: '0.00', remaining: '1079.50', ratioBps: 2803, overBudget: false },
    });
    expect(width).toEqual({ actual: 28.03, planned: 0 });
  });

  test('服务不返回 allocation 时退回实际支出口径，不退化成整条为空', () => {
    const width = splitUsedWidth({ spent: '420.50', remaining: '1079.50', ratioBps: 2803, overBudget: false });
    expect(width.actual).toBeCloseTo(28.03, 5);
    expect(width.planned).toBe(0);
  });

  test('超预算时已用封顶 100%，仍在两段内分摊', () => {
    const width = splitUsedWidth({
      spent: '150.00', remaining: '0.00', ratioBps: 7500, overBudget: false,
      allocation: { planned: '50.00', remaining: '-50.00', ratioBps: 20000, overBudget: true },
    });
    expect(width.actual + width.planned).toBeCloseTo(100, 5);
    expect(width.actual).toBeCloseTo(75, 5);
    expect(width.planned).toBeCloseTo(25, 5);
  });

  test('比例不可用时两段都为零', () => {
    expect(splitUsedWidth({
      ...base, ratioBps: null,
      allocation: { planned: '299.00', remaining: null, ratioBps: null, overBudget: false },
    })).toEqual({ actual: 0, planned: 0 });
  });
});
