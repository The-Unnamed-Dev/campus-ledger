// 由 .document-work/game-assets/app-export/export.py 从 campus-scene-review-v3 生成，勿手改。
// 楼位：服务器 tile (x, y) 按 order = y * 5 + x + 1 查表；位置不是规则网格。
export const WORLD = { width: 2172, height: 2896 } as const;
export const CORE = { x: 360, y: 360, width: 1448, height: 2172, plaza: { x: 1095.31, y: 1477.11 } } as const;

/** 楼种的默认显示宽度（世界像素）与高宽比；脚底中心对准楼位。 */
export const FAMILY_ART = {
  canteen: { name: '食堂窗口', width: 365.39, aspect: 0.91196 },
  bike_shed: { name: '单车棚', width: 296.88, aspect: 0.80652 },
  dorm: { name: '宿舍楼', width: 361.36, aspect: 1.07226 },
  clinic: { name: '医务室', width: 311.66, aspect: 1.0245 },
  library: { name: '书店', width: 351.96, aspect: 0.86196 },
  bank: { name: '校园 ATM', width: 247.18, aspect: 1.15578 },
  store: { name: '小卖部', width: 334.5, aspect: 0.88152 },
  court: { name: '篮球场', width: 257.93, aspect: 1.08619 },
  post: { name: '快递驿站', width: 327.78, aspect: 0.88261 },
  work_center: { name: '勤工助学岗', width: 333.15, aspect: 0.94022 },
  club: { name: '社团摊位', width: 331.81, aspect: 1.1457 },
} as const;

export interface Site {
  order: number;
  x: number;
  y: number;
  footX: number;
  footY: number;
  widthCap: number | null;
  /** 该楼位原设计楼宽，用来算地块框。 */
  plotWidth: number;
  neighbors: readonly number[];
}
export const SITES: readonly Site[] = [
  { order: 1, x: 0, y: 0, footX: 618.77, footY: 1547.81, widthCap: null, plotWidth: 439.95, neighbors: [2, 4, 5, 11] },
  { order: 2, x: 1, y: 0, footX: 617.36, footY: 1191.47, widthCap: null, plotWidth: 451.705, neighbors: [1, 3, 6] },
  { order: 3, x: 2, y: 0, footX: 1348.43, footY: 1197.12, widthCap: null, plotWidth: 389.574, neighbors: [2, 4, 7] },
  { order: 4, x: 3, y: 0, footX: 1597.3, footY: 1547.81, widthCap: null, plotWidth: 308.973, neighbors: [1, 3, 8] },
  { order: 5, x: 4, y: 0, footX: 945.42, footY: 1875.88, widthCap: null, plotWidth: 322.406, neighbors: [1, 8, 9, 10, 11] },
  { order: 6, x: 0, y: 1, footX: 621.6, footY: 801.19, widthCap: null, plotWidth: 456.742, neighbors: [2, 7] },
  { order: 7, x: 1, y: 1, footX: 1332.88, footY: 801.19, widthCap: null, plotWidth: 371.103, neighbors: [3, 6] },
  { order: 8, x: 2, y: 1, footX: 1577.51, footY: 1878.7, widthCap: null, plotWidth: 409.725, neighbors: [4, 5, 9] },
  { order: 9, x: 3, y: 1, footX: 1215.51, footY: 2212.42, widthCap: null, plotWidth: 414.762, neighbors: [5, 8, 10] },
  { order: 10, x: 4, y: 1, footX: 618.77, footY: 2195.45, widthCap: null, plotWidth: 416.441, neighbors: [5, 9, 11] },
  { order: 11, x: 0, y: 2, footX: 579.18, footY: 1892.84, widthCap: null, plotWidth: 418.121, neighbors: [1, 5, 10] },
  { order: 12, x: 1, y: 2, footX: 182, footY: 1356, widthCap: 280, plotWidth: 350.0, neighbors: [18, 13, 2, 1] },
  { order: 13, x: 2, y: 2, footX: 196, footY: 996, widthCap: 280, plotWidth: 350.0, neighbors: [22, 12, 2, 6] },
  { order: 14, x: 3, y: 2, footX: 1984, footY: 1000, widthCap: 280, plotWidth: 350.0, neighbors: [15, 21] },
  { order: 15, x: 4, y: 2, footX: 1994, footY: 1342, widthCap: 280, plotWidth: 308.973, neighbors: [14, 16, 4] },
  { order: 16, x: 0, y: 3, footX: 1976, footY: 1688, widthCap: 280, plotWidth: 350.0, neighbors: [17, 15, 4, 8] },
  { order: 17, x: 1, y: 3, footX: 1986, footY: 2014, widthCap: 280, plotWidth: 350.0, neighbors: [16, 23, 8] },
  { order: 18, x: 2, y: 3, footX: 202, footY: 1680, widthCap: 280, plotWidth: 350.0, neighbors: [12, 19, 11, 1] },
  { order: 19, x: 3, y: 3, footX: 178, footY: 2016, widthCap: 280, plotWidth: 350.0, neighbors: [24, 18, 11, 10] },
  { order: 20, x: 4, y: 3, footX: 1116, footY: 330, widthCap: 320, plotWidth: 400.0, neighbors: [25, 7, 26, 6] },
  { order: 21, x: 0, y: 4, footX: 1992, footY: 656, widthCap: 280, plotWidth: 308.973, neighbors: [14, 25] },
  { order: 22, x: 1, y: 4, footX: 176, footY: 654, widthCap: 280, plotWidth: 350.0, neighbors: [13, 6, 26] },
  { order: 23, x: 2, y: 4, footX: 1984, footY: 2350, widthCap: 280, plotWidth: 350.0, neighbors: [17, 30] },
  { order: 24, x: 3, y: 4, footX: 200, footY: 2344, widthCap: 280, plotWidth: 350.0, neighbors: [19, 29, 10] },
  { order: 25, x: 4, y: 4, footX: 1584, footY: 330, widthCap: 320, plotWidth: 400.0, neighbors: [20, 21, 7] },
  { order: 26, x: 0, y: 5, footX: 586, footY: 330, widthCap: 320, plotWidth: 371.103, neighbors: [6, 22, 20, 13] },
  { order: 27, x: 1, y: 5, footX: 1308, footY: 2750, widthCap: 320, plotWidth: 400.0, neighbors: [28, 9, 30] },
  { order: 28, x: 2, y: 5, footX: 876, footY: 2750, widthCap: 320, plotWidth: 371.103, neighbors: [27, 29, 10, 9] },
  { order: 29, x: 3, y: 5, footX: 376, footY: 2750, widthCap: 320, plotWidth: 400.0, neighbors: [24, 28, 10] },
  { order: 30, x: 4, y: 5, footX: 1862, footY: 2750, widthCap: 320, plotWidth: 400.0, neighbors: [23, 27] },
];
