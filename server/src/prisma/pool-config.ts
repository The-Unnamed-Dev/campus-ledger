import type { PoolConfig } from 'mariadb';
import type { DatabaseSettings } from '../config/env.js';

/**
 * 把校验过的配置翻译成驱动连接池配置。
 *
 * 时间参数全部显式给出，不吃驱动默认值（spec_01 §6.1）：
 * - `connectTimeout` / `acquireTimeout` 管「拿到连接之前」；
 * - `socketTimeout` 管「连接建立之后」——服务端收了语句却不回包时，到期即断开该连接。
 *
 * **为什么没有 `queryTimeout`**：驱动把它实现为 `SET max_statement_time`，只有
 * MariaDB ≥ 10.1.2 支持。在 MySQL 上设置它会让每一次建连都以
 * `ER_TIMEOUT_NOT_SUPPORTED` 失败（实测依据见 docs/runbooks/数据库超时与就绪.md）。
 * 本项目目标是 MySQL，语句级兜底只能靠 `socketTimeout`。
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
    socketTimeout: db.socketTimeoutMs,
    allowPublicKeyRetrieval: false,
    ...(db.authRsaPublicKey === undefined ? {} : {
      // mariadb 3.5.4 按 PEM 头区分内联公钥与文件路径。
      cachingRsaPublicKey: db.authRsaPublicKey,
      rsaPublicKey: db.authRsaPublicKey,
    }),
  };
}
