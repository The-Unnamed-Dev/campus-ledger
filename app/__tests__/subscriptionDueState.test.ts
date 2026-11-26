import { dueState, dueSummary } from '../src/subscriptions/due';

const day = '2026-11-26';

describe('订阅到期倒计时', () => {
  test('逾期按天数显示并标记紧急', () => {
    expect(dueState('2026-11-25', day)).toEqual({ days: -1, label: '已逾期 1 天', urgent: true });
    expect(dueState('2026-11-01', day)).toEqual({ days: -25, label: '已逾期 25 天', urgent: true });
  });

  test('当天到期单独措辞', () => {
    expect(dueState('2026-11-26', day)).toEqual({ days: 0, label: '今天到期', urgent: true });
  });

  test('7 天内视为紧急，第 8 天起只显示天数', () => {
    expect(dueState('2026-11-27', day)).toEqual({ days: 1, label: '1 天后到期', urgent: true });
    expect(dueState('2026-12-03', day)).toEqual({ days: 7, label: '7 天后到期', urgent: true });
    expect(dueState('2026-12-04', day)).toEqual({ days: 8, label: '8 天后', urgent: false });
  });

  test('跨月跨年按自然日计算', () => {
    expect(dueState('2026-12-01', day)).toEqual({ days: 5, label: '5 天后到期', urgent: true });
    expect(dueState('2027-01-01', day)).toEqual({ days: 36, label: '36 天后', urgent: false });
  });

  test('非法日期不抛错', () => {
    expect(dueState('not-a-date', day)).toEqual({ days: 0, label: '', urgent: false });
  });
});

describe('订阅到期概览', () => {
  test('已逾期与即将到期分开计数，不再混为一谈', () => {
    const items = [
      { enabled: true, nextRenewalOn: '2026-11-20' }, // 逾期
      { enabled: true, nextRenewalOn: '2026-11-25' }, // 逾期
      { enabled: true, nextRenewalOn: '2026-11-26' }, // 今天
      { enabled: true, nextRenewalOn: '2026-12-03' }, // 7 天内
      { enabled: true, nextRenewalOn: '2027-01-01' }, // 更远
      { enabled: false, nextRenewalOn: '2026-11-20' }, // 停用不计
    ];
    expect(dueSummary(items, day)).toEqual({ overdue: 2, dueSoon: 2 });
  });

  test('停用项不计入任何一类', () => {
    expect(dueSummary([{ enabled: false, nextRenewalOn: '2026-11-20' }], day))
      .toEqual({ overdue: 0, dueSoon: 0 });
  });

  test('无启用项时两类都为零', () => {
    expect(dueSummary([], day)).toEqual({ overdue: 0, dueSoon: 0 });
  });
});
