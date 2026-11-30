import type { Prisma } from '../generated/prisma/client.js';

export const GAME_CLOCK = Symbol('GAME_CLOCK');
// 独立实例，天气查询与预算页面、核心写入使用各自的连接池。
export const GAME_WEATHER_READS = Symbol('GAME_WEATHER_READS');
/** Spec 10 §2.1：“今天”按数据库当前时间判定，不读取进程时钟。 */
export type GameClock = (tx: Prisma.TransactionClient) => Promise<Date>;

export async function databaseNow(tx: Prisma.TransactionClient): Promise<Date> {
  const [row] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT UTC_TIMESTAMP(3) AS now`;
  if (!(row?.now instanceof Date) || Number.isNaN(row.now.getTime())) throw new Error('GAME_CLOCK_INVALID');
  return row.now;
}

export const GAME_CAPABILITY = Symbol('GAME_CAPABILITY');
export interface GameCapability { readonly enabled: boolean }

/**
 * Spec 10 §13.2：青禾校园默认开放，校园首页即 App 主界面。
 * GAME_ENABLED=false（或 0、off，不分大小写）是应急关闭开关：接口返回 503 GAME_UNAVAILABLE，记账不受影响。
 */
export function readGameCapability(source: NodeJS.ProcessEnv = process.env): GameCapability {
  const raw = (source['GAME_ENABLED'] ?? '').trim().toLowerCase();
  return { enabled: !['false', '0', 'off'].includes(raw) };
}
