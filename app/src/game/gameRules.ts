// Spec 10 §10 数值表（campus-v1），客户端只用于展示与按钮可用性；以服务端结果为准。
import type { Ability, Building, Family } from './campus';

export const primaryAbility: Record<Family, Ability> = {
  canteen: 'cooking', library: 'knowledge', work_center: 'knowledge', bank: 'knowledge',
  court: 'sports', bike_shed: 'sports', store: 'social', post: 'social', club: 'social',
  clinic: 'handiwork', dorm: 'handiwork',
};

export const MAX_LEVEL = 5;
/** 下标 = 等级（1～5），0 号位不用。 */
const MERGE_COST = [0, 0, 50, 150, 400, 1000];
const SLOTS = [0, 1, 2, 2, 3, 4];
const VALUE = [0, 10, 40, 120, 320, 800];

const lv = (level: number) => Math.min(MAX_LEVEL, Math.max(1, Math.trunc(level)));

/** 这栋楼的岗位数。 */
export const slotsOf = (level: number) => SLOTS[lv(level)];
/** 这栋楼的结算价值。 */
export const valueOf = (level: number) => VALUE[lv(level)];
/** 拆除返还：结算价值的一半，向下取整（Spec 10 §5.3）。 */
export const refundOf = (level: number) => Math.floor(valueOf(level) / 2);
/** 从 level 合成到 level+1 的费用；满级为 0。 */
export const mergeCostFrom = (level: number) => (lv(level) >= MAX_LEVEL ? 0 : MERGE_COST[lv(level) + 1]);

/** 可与它合成的楼：本人、同楼种、同等级、不是它自己。 */
export function mergeMates(buildings: Building[], target: Building) {
  return buildings.filter(item => item.id !== target.id && item.family === target.family && item.level === target.level);
}

export type MergeCheck =
  | { kind: 'max' }
  | { kind: 'alone' }
  | { kind: 'short'; cost: number; need: number; mates: Building[] }
  | { kind: 'ok'; cost: number; mates: Building[] };

/** 合成按钮的状态：满级 / 没有同种同级的楼 / 币不足（差多少）/ 可合成。 */
export function mergeCheck(buildings: Building[], coins: number, target: Building): MergeCheck {
  if (target.level >= MAX_LEVEL) return { kind: 'max' };
  const mates = mergeMates(buildings, target);
  if (mates.length === 0) return { kind: 'alone' };
  const cost = mergeCostFrom(target.level);
  return coins < cost ? { kind: 'short', cost, need: cost - coins, mates } : { kind: 'ok', cost, mates };
}

/** 服务端保留行优先靠前的一栋（Spec 10 §5.1）。 */
export function keeperOf(a: Building, b: Building) {
  const order = (item: Building) => item.tile.y * 5 + item.tile.x;
  return order(a) <= order(b) ? a : b;
}
