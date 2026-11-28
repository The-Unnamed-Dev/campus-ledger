import { describe, expect, it } from '@jest/globals';
import { AI_MODEL } from '../../src/ai/ai-model-credentials.js';
import { defaultTokenPrice, pointsForCost, tokenPrice } from '../../src/ai/ai-token-pricing.js';

describe('小禾人民币价表和积分换算', () => {
  it.each([
    ['2026-11-27T00:59:59.999Z', 30],
    ['2026-11-27T01:00:00.000Z', 60],
    ['2026-11-27T03:59:59.999Z', 60],
    ['2026-11-27T04:00:00.000Z', 30],
    ['2026-11-27T06:00:00.000Z', 60],
    ['2026-11-27T10:00:00.000Z', 30],
    ['2026-11-28T01:00:00.000Z', 30],
    ['2026-10-01T01:00:00.000Z', 30],
    ['2027-06-09T01:00:00.000Z', 30],
  ])('按北京时间切换工作日、周末和节假日价格 %s', (instant, cachedRate) => {
    expect(defaultTokenPrice(AI_MODEL, new Date(instant))?.rates).toEqual({
      cached: cachedRate, uncached: cachedRate * 50, output: cachedRate * 200,
    });
  });

  it('按缓存拆分精确计算后只做一次积分舍入，显式区分不同价表', () => {
    const peak = defaultTokenPrice(AI_MODEL, new Date('2026-11-27T02:00:00Z'))!;
    const offPeak = defaultTokenPrice(AI_MODEL, new Date('2026-11-27T04:23:00Z'))!;
    expect(peak.version).not.toBe(offPeak.version);
    expect(tokenPrice(peak.rates, 10_000, 8000, 1000)).toBe(18_480_000n);
    expect(pointsForCost(tokenPrice(peak.rates, 10_000, 8000, 1000))).toBe(2n);
    expect(pointsForCost(tokenPrice(offPeak.rates, 10_000, 8000, 1000))).toBe(1n);
    expect(tokenPrice(offPeak.rates, 1872, 1536, 31)).toBe(736_080n);
    expect(tokenPrice(offPeak.rates, 1872, 0, 31)).toBe(2_994_000n);
    expect(tokenPrice(peak.rates, 2 ** 32 - 1, 0, 2 ** 32 - 1)).toBe(64_424_509_425_000n);
    expect(defaultTokenPrice('unknown-model', new Date('2026-11-27T02:00:00Z'))).toBeUndefined();
  });

  it.each([[0n, 0n], [1n, 1n], [9_999_999n, 1n], [10_000_000n, 1n], [10_000_001n, 2n]])(
    '对单次金额 %s 纳元精确向上取整', (cost, points) => {
      expect(pointsForCost(cost)).toBe(points);
    },
  );
});
