import { CITIZEN_TEMPLATES, matchScore, pickVisitors } from '../../src/game/game-citizens.js';
import { hourlyMilli, settleVault, VAULT_CAP_MILLI, weatherForBudget } from '../../src/game/game-production.js';
import { BUILDING_FAMILIES } from '../../src/game/game-rules.js';

describe('校园同学与产币规则', () => {
  it('提供 30 个唯一档案、五项能力和覆盖全部楼种的偏好', () => {
    expect(CITIZEN_TEMPLATES).toHaveLength(30);
    expect(new Set(CITIZEN_TEMPLATES.map(({ key }) => key)).size).toBe(30);
    expect(new Set(CITIZEN_TEMPLATES.map(({ favoriteFamily }) => favoriteFamily))).toEqual(new Set(BUILDING_FAMILIES));
    for (const item of CITIZEN_TEMPLATES) {
      expect(Object.keys(item.abilities)).toEqual(['cooking', 'knowledge', 'sports', 'social', 'handiwork']);
      expect(Object.values(item.abilities).every((score) => Number.isInteger(score) && score >= 1 && score <= 5)).toBe(true);
      expect(item.lines.length).toBeGreaterThanOrEqual(2);
    }
  });

  it('在 streak 阈值增加访客，选择可重现且排除居民', () => {
    const select = (streak: number, residents = new Set<string>()) => pickVisitors('user', '2026-11-30', streak, residents);
    expect([0, 2, 3, 5, 6, 100].map((streak) => select(streak).length)).toEqual([1, 1, 2, 2, 3, 3]);
    const first = select(6);
    expect(select(6)).toEqual(first);
    expect(new Set(first).size).toBe(3);
    expect(select(6, new Set(first)).some((key) => first.includes(key))).toBe(false);
    const residents = new Set(CITIZEN_TEMPLATES.map(({ key }) => key));
    expect(select(6, residents)).toEqual([]);
    residents.delete('lin-xiaoman');
    expect(select(6, residents)).toEqual(['lin-xiaoman']);
  });

  it('各楼种使用约定的主能力', () => {
    expect(BUILDING_FAMILIES.map((family) => matchScore('lin-xiaoman', family)))
      .toEqual([5, 2, 4, 3, 2, 3, 3, 3, 3, 4, 4]);
  });

  it('按实际支出比较 80% 和 100% 临界点，并定义零预算', () => {
    expect([7999n, 8000n, 10000n, 10001n].map((spent) => weatherForBudget(10000n, spent)))
      .toEqual(['sunny', 'overcast', 'overcast', 'rainy']);
    expect(weatherForBudget(null, 1000n)).toBe('cloudy');
    expect(weatherForBudget(0n, 0n)).toBe('overcast');
    expect(weatherForBudget(0n, 1n)).toBe('rainy');
  });

  it('产速按毫币计算，频繁结算保留余数，满库后清除余数', () => {
    expect(hourlyMilli(1, 5, 'sunny')).toBe(9900n);
    expect(hourlyMilli(3, 1, 'rainy')).toBe(7200n);
    const first = settleVault(0n, null, 9900n * 207n);
    const next = settleVault(first.vaultMilli, first.vaultRemainder, 9900n * 412n);
    expect(next).toEqual(settleVault(0n, null, 9900n * 619n));
    expect(next).toEqual({ vaultMilli: 1n, vaultRemainder: 2528100 });
    expect(settleVault(VAULT_CAP_MILLI - 1n, 123, 4_000_000n))
      .toEqual({ vaultMilli: VAULT_CAP_MILLI, vaultRemainder: null });
    expect(settleVault(123456n, 123, 4_000_000n)).toEqual({ vaultMilli: 123456n, vaultRemainder: null });
  });

  it.each([
    ['sunny', [4400n, 5500n, 6600n, 8800n, 11000n]],
    ['cloudy', [4000n, 5000n, 6000n, 8000n, 10000n]],
    ['overcast', [4000n, 5000n, 6000n, 8000n, 10000n]],
    ['rainy', [3600n, 4500n, 5400n, 7200n, 9000n]],
  ] as const)('天气 %s 下每档空楼按基础产率计产，最低匹配员工也能增产', (weather, expected) => {
    const levels = [1, 2, 3, 4, 5];
    expect(levels.map(level => hourlyMilli(level, null, weather))).toEqual(expected);
    levels.forEach((level, index) => expect(hourlyMilli(level, 1, weather)).toBeGreaterThan(expected[index]!));
  });
});
