import {
  businessDayBounds, BUILDING_FAMILIES, DAILY_BUILD_LIMIT, familyOf, freeTiles, LAND, seasonOf, seasonScore,
} from '../../src/game/game-rules.js';

describe('青禾校园规则（Spec 10）', () => {
  it('11 种分类图标各对应一种楼，未分类与 other 归社团', () => {
    const icons = ['food', 'transport', 'shopping', 'study', 'entertainment', 'housing', 'health', 'salary',
      'scholarship', 'gift', 'other'] as const;
    expect(icons.map(familyOf)).toEqual([
      'canteen', 'bike_shed', 'store', 'library', 'court', 'dorm', 'clinic', 'bank', 'work_center', 'post', 'club',
    ]);
    expect(familyOf(null)).toBe('club');
    expect(new Set(icons.map(familyOf))).toEqual(new Set(BUILDING_FAMILIES));
  });

  it('地块固定 5×6，空格按行优先、从左到右', () => {
    expect(LAND).toEqual({ columns: 5, rows: 6 });
    expect(DAILY_BUILD_LIMIT).toBe(5);
    const all = freeTiles([]);
    expect(all).toHaveLength(30);
    expect(all.slice(0, 6)).toEqual([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 3, y: 0 }, { x: 4, y: 0 }, { x: 0, y: 1 }]);
    expect(freeTiles([{ tileX: 0, tileY: 0 }, { tileX: 2, tileY: 0 }]).slice(0, 2)).toEqual([{ x: 1, y: 0 }, { x: 3, y: 0 }]);
    expect(freeTiles(all.map(({ x, y }) => ({ tileX: x, tileY: y })))).toEqual([]);
  });

  it('业务日边界固定为北京时间零点，跨月跨年按日历', () => {
    expect(businessDayBounds('2026-11-25')).toEqual({
      start: new Date('2026-11-24T16:00:00.000Z'), end: new Date('2026-11-25T16:00:00.000Z'),
    });
    expect(businessDayBounds('2026-12-31').end).toEqual(new Date('2026-12-31T16:00:00.000Z'));
    expect(businessDayBounds('2027-01-01').start).toEqual(new Date('2026-12-31T16:00:00.000Z'));
    expect(() => businessDayBounds('2026-13-01')).toThrow(RangeError);
  });

  it('赛季为自然月，成绩分按等级分累加', () => {
    expect(seasonOf('2026-11-30')).toBe('2026-11');
    expect(seasonOf('2027-01-01')).toBe('2027-01');
    expect(seasonScore([])).toBe(0);
    expect(seasonScore([1, 1, 2, 3, 4, 5])).toBe(1 + 1 + 3 + 8 + 20 + 50);
  });
});
