import { demolitionRefund, mergeCost, seasonReward, staffForLevel } from '../../src/game/game-rules.js';

describe('Spec 10 建筑合成与拆除', () => {
  it('按目标等级收取合成费，按拆除楼的等级返还半价', () => {
    expect([2, 3, 4, 5].map(mergeCost)).toEqual([50n, 150n, 400n, 1000n]);
    expect([1, 2, 3, 4, 5].map(demolitionRefund)).toEqual([5n, 20n, 60n, 160n, 400n]);
    expect(() => mergeCost(1)).toThrow(RangeError);
    expect(() => demolitionRefund(6)).toThrow(RangeError);
  });

  it('按派工时刻和 id 选择员工，与输入顺序无关', () => {
    const early = new Date('2026-11-27T01:00:00.000Z');
    const late = new Date('2026-11-27T01:05:00.000Z');
    const staff = [
      { id: 'd', assignedAt: late }, { id: 'b', assignedAt: early },
      { id: 'a', assignedAt: early }, { id: 'c', assignedAt: late },
    ];
    const { kept, released } = staffForLevel(staff, 3);
    expect(kept.map(({ id }) => id)).toEqual(['a', 'b']);
    expect(released.map(({ id }) => id)).toEqual(['c', 'd']);
  });
});

it('按赛季成绩分的档位边界发积分', () => {
  expect([0, 29, 30, 99, 100, 249, 250, 1500].map(seasonReward)).toEqual([0, 0, 10, 10, 20, 20, 40, 40]);
});
