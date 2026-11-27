/** 订阅到期展示的共用计算：首页横幅和订阅列表用同一套口径，避免两处不一致。 */

/** 北京业务日，与提醒和续费日判定保持一致。 */
export function businessToday(now: number = Date.now()): string {
  return new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** 7 天内到期算「值得提醒」，与提醒提前量（1–30 天）解耦，只作展示阈值。 */
export const DUE_SOON_DAYS = 7;

export function dueState(
  nextRenewalOn: string, businessDay: string,
): { days: number; label: string; urgent: boolean } {
  const days = Math.round(
    (Date.parse(`${nextRenewalOn}T00:00:00.000Z`) - Date.parse(`${businessDay}T00:00:00.000Z`)) / 86400000,
  );
  if (!Number.isFinite(days)) return { days: 0, label: '', urgent: false };
  if (days < 0) return { days, label: `已逾期 ${-days} 天`, urgent: true };
  if (days === 0) return { days, label: '今天到期', urgent: true };
  if (days <= DUE_SOON_DAYS) return { days, label: `${days} 天后到期`, urgent: true };
  return { days, label: `${days} 天后`, urgent: false };
}

/**
 * 订阅到期概览：把「已逾期」和「即将到期」分开计数，避免把逾期项也算进
 * 「将在 7 天内到期」。首页横幅与订阅页提示条共用同一口径。
 */
export function dueSummary(
  items: ReadonlyArray<{ enabled: boolean; nextRenewalOn: string }>, businessDay: string,
): { overdue: number; dueSoon: number } {
  let overdue = 0;
  let dueSoon = 0;
  for (const item of items) {
    if (!item.enabled) continue;
    const days = dueState(item.nextRenewalOn, businessDay).days;
    if (days < 0) overdue += 1;
    else if (days <= DUE_SOON_DAYS) dueSoon += 1;
  }
  return { overdue, dueSoon };
}
