import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { toPoolConfig } from '../src/prisma/pool-config.js';
import type { DatabaseSettings } from '../src/config/env.js';

const db: DatabaseSettings = {
  host: '127.0.0.1',
  port: 3306,
  user: 'app',
  password: 'pw',
  database: 'campus_ledger',
  connectTimeoutMs: 1000,
  acquireTimeoutMs: 1500,
  poolSize: 10,
  queryTimeoutMs: 10000,
  socketTimeoutMs: 30000,
};

describe('连接池配置', () => {
  it('连接参数原样传递', () => {
    expect(toPoolConfig(db)).toMatchObject({
      host: '127.0.0.1',
      port: 3306,
      user: 'app',
      password: 'pw',
      database: 'campus_ledger',
    });
  });

  it('四个时间参数全部显式传给驱动，不吃默认值', () => {
    // mariadb@3.5.4 的 socketTimeout / queryTimeout 默认是 0（无限等待），
    // 漏传就等于「已建连但服务端不回包」的查询会永久挂住。
    expect(toPoolConfig(db)).toMatchObject({
      connectTimeout: 1000,
      acquireTimeout: 1500,
      queryTimeout: 10000,
      socketTimeout: 30000,
      connectionLimit: 10,
    });
  });

  it('每个时间参数都是有限正数', () => {
    const config = toPoolConfig(db);
    for (const value of [
      config.connectTimeout,
      config.acquireTimeout,
      config.queryTimeout,
      config.socketTimeout,
    ]) {
      expect(typeof value).toBe('number');
      expect(Number.isFinite(value as number)).toBe(true);
      expect(value as number).toBeGreaterThan(0);
    }
  });

  it('适配器接受该配置对象（连接池由适配器创建并拥有）', () => {
    expect(() => new PrismaMariaDb(toPoolConfig(db))).not.toThrow();
  });
});
