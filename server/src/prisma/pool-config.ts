import type { PoolConfig } from 'mariadb';
import type { DatabaseSettings } from '../config/env.js';

/**
 * 把校验过的配置翻译成驱动连接池配置。
 *
 * 五个时间参数全部显式给出，不吃驱动默认值（spec_01 §6.1）：
 * - `connectTimeout` / `acquireTimeout` 管「拿到连接之前」；
 * - `queryTimeout` / `socketTimeout` 管「连接建立之后」。
 *
 * 后者尤其不能省：mariadb@3.5.4 的 `queryTimeout` 与 `socketTimeout` 默认都是 0，
 * 即无限等待。只看 connect/acquire 会让「已建连但服务端不回包」的查询永久挂住，
 * 把连接池拖死。
 */
export function toPoolConfig(db: DatabaseSettings): PoolConfig {
  return {
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.database,
    connectTimeout: db.connectTimeoutMs,
    acquireTimeout: db.acquireTimeoutMs,
    connectionLimit: db.poolSize,
    queryTimeout: db.queryTimeoutMs,
    socketTimeout: db.socketTimeoutMs,
  };
}
