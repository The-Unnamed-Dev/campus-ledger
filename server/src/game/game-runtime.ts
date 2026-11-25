import type { Prisma } from '../generated/prisma/client.js';

export const GAME_CLOCK = Symbol('GAME_CLOCK');
/** Spec 10 §2.1：“今天”按数据库当前时间判定，不读取进程时钟。 */
export type GameClock = (tx: Prisma.TransactionClient) => Promise<Date>;

export async function databaseNow(tx: Prisma.TransactionClient): Promise<Date> {
  const [row] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT UTC_TIMESTAMP(3) AS now`;
  if (!(row?.now instanceof Date) || Number.isNaN(row.now.getTime())) throw new Error('GAME_CLOCK_INVALID');
  return row.now;
}

export const GAME_CAPABILITY = Symbol('GAME_CAPABILITY');
export interface GameCapability { readonly enabled: boolean }

/** Spec 10 §13.2：GAME_ENABLED=true 才开放接口。 */
export function readGameCapability(): GameCapability {
  return { enabled: process.env['GAME_ENABLED'] === 'true' };
}
