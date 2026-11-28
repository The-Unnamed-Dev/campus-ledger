// 由 .document-work/game-assets/vector-campus/tools/export-app.mjs 从矢量校园生成，勿手改。
// 楼位：服务器 tile (x, y) 按 order = y * 5 + x + 1 查表；位置不是规则网格。
export const WORLD = { width: 2172, height: 2896 } as const;
export const CORE = { x: 352, y: 346, width: 1464, height: 2194, plaza: { x: 1095, y: 1405 } } as const;

/** 楼种：原宽（世界单位）、Lv1～Lv5 的名字与高宽比（矢量 viewBox，高等级会长高）；脚底中心对准楼位。 */
export const FAMILY_ART = {
  canteen: { name: '食堂窗口', names: ['食堂窗口', '食堂窗口', '食堂', '风味档口', '风味餐厅'], width: 365.39, aspects: [0.913, 0.913, 1.0326, 1.0326, 1.1196] },
  bike_shed: { name: '单车棚', names: ['单车棚', '单车棚', '车站亭', '校车站', '公交站'], width: 296.88, aspects: [0.8065, 0.8065, 0.8065, 0.8065, 0.8065] },
  dorm: { name: '宿舍楼', names: ['宿舍楼', '宿舍楼', '宿舍楼', '宿舍楼', '宿舍楼'], width: 361.36, aspects: [1.0698, 1.0698, 1.1977, 1.1977, 1.1977] },
  clinic: { name: '医务室', names: ['医务室', '医务室', '卫生所', '门诊部', '校医院'], width: 311.66, aspects: [1.0444, 1.0444, 1.1667, 1.1667, 1.1667] },
  library: { name: '书店', names: ['书店', '书店', '书店', '阅览室', '图书馆'], width: 351.96, aspects: [0.913, 0.913, 1.0652, 1.0652, 1.0652] },
  bank: { name: '校园 ATM', names: ['校园 ATM', '校园 ATM', '自助银行', '储蓄所', '银行网点'], width: 247.18, aspects: [1.1558, 1.1558, 1.3065, 1.3065, 1.3065] },
  store: { name: '小卖部', names: ['小卖部', '小卖部', '便利店', '生活超市', '校园超市'], width: 334.49, aspects: [0.8815, 0.8815, 1.0011, 1.0011, 1.0011] },
  court: { name: '篮球场', names: ['篮球场', '篮球场', '球场看台', '灯光球场', '体育馆'], width: 257.92, aspects: [1.0862, 1.0862, 1.0862, 1.0862, 1.0862] },
  post: { name: '快递驿站', names: ['快递驿站', '快递驿站', '驿站', '礼品屋', '礼品店'], width: 327.78, aspects: [0.8826, 0.8826, 1.0022, 1.0022, 1.0022] },
  work_center: { name: '勤工助学岗', names: ['勤工助学岗', '勤工助学岗', '助学服务站', '资助中心', '奖学金办公室'], width: 333.15, aspects: [0.9402, 0.9402, 1.0598, 1.0598, 1.0598] },
  club: { name: '社团摊位', names: ['社团摊位', '社团摊位', '社团小屋', '社团之家', '社团活动中心'], width: 331.81, aspects: [1.1457, 1.1457, 1.1457, 1.1457, 1.1457] },
} as const;

export interface Rect { x: number; y: number; width: number; height: number }
export interface Site {
  order: number;
  x: number;
  y: number;
  footX: number;
  footY: number;
  /** 楼宽上限：地块宽 + 24（外圈另有上限）。 */
  maxWidth: number;
  /** 楼高上限：与后面楼位的脚底差 + 30，最南一排不挡南门；没有后排时为 null。 */
  maxHeight: number | null;
  /** 地块（空地铺砖）范围。 */
  plot: Rect;
  neighbors: readonly number[];
}
export const SITES: readonly Site[] = [
  { order: 1, x: 0, y: 0, footX: 618.77, footY: 1547.81, maxWidth: 384, maxHeight: 386.3, plot: { x: 434, y: 1293, width: 360, height: 248 }, neighbors: [2, 4, 5, 11] },
  { order: 2, x: 1, y: 0, footX: 617.36, footY: 1191.47, maxWidth: 383, maxHeight: 420.3, plot: { x: 440, y: 866, width: 359, height: 323 }, neighbors: [1, 3, 6] },
  { order: 3, x: 2, y: 0, footX: 1348.43, footY: 1197.12, maxWidth: 312, maxHeight: 425.9, plot: { x: 1176, y: 869, width: 288, height: 323 }, neighbors: [2, 4, 7] },
  { order: 4, x: 3, y: 0, footX: 1597.3, footY: 1547.81, maxWidth: 347, maxHeight: 380.7, plot: { x: 1422, y: 1293, width: 323, height: 251 }, neighbors: [1, 3, 8] },
  { order: 5, x: 4, y: 0, footX: 945.42, footY: 1875.88, maxWidth: 407, maxHeight: 1575.9, plot: { x: 783, y: 1652, width: 383, height: 212 }, neighbors: [1, 8, 9, 10, 11] },
  { order: 6, x: 0, y: 1, footX: 621.6, footY: 801.19, maxWidth: 368, maxHeight: 501.2, plot: { x: 458, y: 551, width: 344, height: 227 }, neighbors: [2, 7] },
  { order: 7, x: 1, y: 1, footX: 1332.88, footY: 801.19, maxWidth: 309, maxHeight: 501.2, plot: { x: 1176, y: 548, width: 285, height: 233 }, neighbors: [3, 6] },
  { order: 8, x: 2, y: 1, footX: 1577.51, footY: 1878.7, maxWidth: 378, maxHeight: 360.9, plot: { x: 1394, y: 1650, width: 354, height: 217 }, neighbors: [4, 5, 9] },
  { order: 9, x: 3, y: 1, footX: 1215.51, footY: 2212.42, maxWidth: 373, maxHeight: 366.5, plot: { x: 1024, y: 1986, width: 349, height: 212 }, neighbors: [5, 8, 10] },
  { order: 10, x: 4, y: 1, footX: 618.77, footY: 2195.45, maxWidth: 391, maxHeight: 332.6, plot: { x: 447, y: 1983, width: 367, height: 217 }, neighbors: [5, 9, 11] },
  { order: 11, x: 0, y: 2, footX: 579.18, footY: 1892.84, maxWidth: 300, maxHeight: 375, plot: { x: 445, y: 1647, width: 287, height: 217 }, neighbors: [1, 5, 10] },
  { order: 12, x: 1, y: 2, footX: 182, footY: 1356, maxWidth: 280, maxHeight: 390, plot: { x: 44, y: 1127, width: 279, height: 251 }, neighbors: [18, 13, 2, 1] },
  { order: 13, x: 2, y: 2, footX: 196, footY: 996, maxWidth: 280, maxHeight: 372, plot: { x: 44, y: 765, width: 282, height: 282 }, neighbors: [22, 12, 2, 6] },
  { order: 14, x: 3, y: 2, footX: 1984, footY: 1000, maxWidth: 280, maxHeight: 374, plot: { x: 1851, y: 760, width: 282, height: 292 }, neighbors: [15, 21] },
  { order: 15, x: 4, y: 2, footX: 1994, footY: 1342, maxWidth: 280, maxHeight: 372, plot: { x: 1851, y: 1125, width: 282, height: 253 }, neighbors: [14, 16, 4] },
  { order: 16, x: 0, y: 3, footX: 1976, footY: 1688, maxWidth: 280, maxHeight: 376, plot: { x: 1851, y: 1469, width: 282, height: 253 }, neighbors: [17, 15, 4, 8] },
  { order: 17, x: 1, y: 3, footX: 1986, footY: 2014, maxWidth: 280, maxHeight: 356, plot: { x: 1851, y: 1807, width: 282, height: 256 }, neighbors: [16, 23, 8] },
  { order: 18, x: 2, y: 3, footX: 202, footY: 1680, maxWidth: 280, maxHeight: 354, plot: { x: 44, y: 1469, width: 279, height: 253 }, neighbors: [12, 19, 11, 1] },
  { order: 19, x: 3, y: 3, footX: 178, footY: 2016, maxWidth: 280, maxHeight: 366, plot: { x: 44, y: 1807, width: 279, height: 256 }, neighbors: [24, 18, 11, 10] },
  { order: 20, x: 4, y: 3, footX: 1116, footY: 330, maxWidth: 320, maxHeight: null, plot: { x: 856, y: 98, width: 465, height: 225 }, neighbors: [25, 7, 26, 6] },
  { order: 21, x: 0, y: 4, footX: 1992, footY: 656, maxWidth: 280, maxHeight: null, plot: { x: 1851, y: 455, width: 282, height: 235 }, neighbors: [14, 25] },
  { order: 22, x: 1, y: 4, footX: 176, footY: 654, maxWidth: 280, maxHeight: null, plot: { x: 44, y: 450, width: 282, height: 240 }, neighbors: [13, 6, 26] },
  { order: 23, x: 2, y: 4, footX: 1984, footY: 2350, maxWidth: 280, maxHeight: 366, plot: { x: 1851, y: 2149, width: 282, height: 243 }, neighbors: [17, 30] },
  { order: 24, x: 3, y: 4, footX: 200, footY: 2344, maxWidth: 280, maxHeight: 358, plot: { x: 44, y: 2146, width: 282, height: 246 }, neighbors: [19, 29, 10] },
  { order: 25, x: 4, y: 4, footX: 1584, footY: 330, maxWidth: 320, maxHeight: null, plot: { x: 1376, y: 101, width: 434, height: 222 }, neighbors: [20, 21, 7] },
  { order: 26, x: 0, y: 5, footX: 586, footY: 330, maxWidth: 320, maxHeight: null, plot: { x: 390, y: 109, width: 414, height: 212 }, neighbors: [6, 22, 20, 13] },
  { order: 27, x: 1, y: 5, footX: 1308, footY: 2750, maxWidth: 320, maxHeight: 310, plot: { x: 1122, y: 2557, width: 388, height: 241 }, neighbors: [28, 9, 30] },
  { order: 28, x: 2, y: 5, footX: 876, footY: 2750, maxWidth: 320, maxHeight: 310, plot: { x: 608, y: 2555, width: 444, height: 240 }, neighbors: [27, 29, 10, 9] },
  { order: 29, x: 3, y: 5, footX: 376, footY: 2750, maxWidth: 320, maxHeight: 310, plot: { x: 155, y: 2555, width: 401, height: 243 }, neighbors: [24, 28, 10] },
  { order: 30, x: 4, y: 5, footX: 1862, footY: 2750, maxWidth: 320, maxHeight: 310, plot: { x: 1570, y: 2555, width: 455, height: 243 }, neighbors: [23, 27] },
];
