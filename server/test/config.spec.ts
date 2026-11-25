import { ConfigValidationError, loadConfig } from '../src/config/env.js';

const validEnv = {
  NODE_ENV: 'test',
  PORT: '8080',
  DATABASE_URL: 'mysql://user:pw@127.0.0.1:3306/db',
} as NodeJS.ProcessEnv;

function issuesOf(env: NodeJS.ProcessEnv): readonly string[] {
  try {
    loadConfig(env);
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(ConfigValidationError);
    return (error as ConfigValidationError).issues;
  }
  throw new Error('预期配置校验失败，但通过了');
}

describe('loadConfig', () => {
  it.each(['ENGAGEMENT_ENABLED', 'ENGAGEMENT_CHECK_INS_ENABLED', 'ENGAGEMENT_RESERVATIONS_ENABLED', 'ENGAGEMENT_CONSUMER_ENABLED'])('积分开关 %s 拒绝误配而非静默启用', name => {
    for (const value of ['true', 'false']) expect(() => loadConfig({ ...validEnv, [name]: value })).not.toThrow();
    expect(issuesOf({ ...validEnv, [name]: 'False' })).toContain(`${name} 只允许 true 或 false`);
  });
  it('合法配置返回结构化结果', () => {
    expect(loadConfig(validEnv)).toEqual({
      nodeEnv: 'test',
      port: 8080,
      dbReadyTimeoutMs: 2000,
      db: {
        host: '127.0.0.1',
        port: 3306,
        user: 'user',
        password: 'pw',
        database: 'db',
        connectTimeoutMs: 1000,
        acquireTimeoutMs: 1500,
        poolSize: 10,
        socketTimeoutMs: 30000,
      },
    });
  });

  it('缺省 PORT 时为 8080', () => {
    const { PORT: _ignored, ...rest } = validEnv;
    expect(loadConfig(rest).port).toBe(8080);
  });

  it('缺 DATABASE_URL 时报错', () => {
    const { DATABASE_URL: _ignored, ...rest } = validEnv;
    expect(issuesOf(rest)).toContain('DATABASE_URL 未设置');
  });

  it('PORT 非数字 / 越界时报错', () => {
    expect(issuesOf({ ...validEnv, PORT: 'abc' })).toHaveLength(1);
    expect(issuesOf({ ...validEnv, PORT: '0' })).toHaveLength(1);
    expect(issuesOf({ ...validEnv, PORT: '70000' })).toHaveLength(1);
  });

  it('DATABASE_URL 协议不是 mysql 时报错', () => {
    expect(issuesOf({ ...validEnv, DATABASE_URL: 'postgresql://user:pw@host:5432/db' })).toContain(
      'DATABASE_URL 必须是合法的 mysql:// 连接串（含主机与库名）',
    );
  });

  it('照抄 .env.example 的占位符会被拦下', () => {
    // 这种值能被 URL 解析器接受，只查格式会放过，启动后只有 /readyz 才会暴露
    const issues = issuesOf({
      ...validEnv,
      DATABASE_URL: 'mysql://<用户名>:<密码>@127.0.0.1:3306/<库名>',
    });
    expect(issues).toContain('DATABASE_URL 仍包含模板占位符（尖括号），请填入实际连接信息');
  });

  it('DATABASE_URL 缺库名时报错', () => {
    expect(issuesOf({ ...validEnv, DATABASE_URL: 'mysql://user:pw@127.0.0.1:3306/' })).toContain(
      'DATABASE_URL 缺少数据库名',
    );
  });

  it('DATABASE_URL 端口非法时报错', () => {
    expect(issuesOf({ ...validEnv, DATABASE_URL: 'mysql://user:pw@127.0.0.1:0/db' })).toContain(
      'DATABASE_URL 中的端口必须是 1-65535 之间的整数',
    );
  });

  it('URL 编码的账号密码被正确解码', () => {
    // p%40ss 解码后是 p@ss：不能当字面量密码去连库
    const config = loadConfig({
      ...validEnv,
      DATABASE_URL: 'mysql://app:p%40ss@db.internal:3307/campus',
    });

    expect(config.db.user).toBe('app');
    expect(config.db.password).toBe('p@ss');
    expect(config.db.port).toBe(3307);
    expect(config.db.database).toBe('campus');
  });

  it('非法的百分号编码被拒绝，且不回显连接串', () => {
    const issues = issuesOf({ ...validEnv, DATABASE_URL: 'mysql://app:pa%zz@host:3306/db' });
    expect(issues.join(' ')).toContain('非法百分号编码');
    expect(issues.join(' ')).not.toContain('pa%zz');
  });

  it('NODE_ENV 非法时报错', () => {
    expect(issuesOf({ ...validEnv, NODE_ENV: 'staging' })).toHaveLength(1);
  });

  it('NODE_ENV 缺失时报错，不默默当作 development', () => {
    // 生产环境漏设 NODE_ENV 时若默认成 development，任何按环境分支的行为都会静默降级
    const { NODE_ENV: _ignored, ...rest } = validEnv;
    const issues = issuesOf(rest);

    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('NODE_ENV 未设置');
  });

  it('多个问题一次全部报出，而不是只报第一个', () => {
    const issues = issuesOf({ NODE_ENV: 'staging', PORT: 'abc', DATABASE_URL: '' });
    expect(issues).toHaveLength(3);
  });

  it('错误信息不回显连接串中的凭据', () => {
    const secret = 'super-secret-password';
    const error = (() => {
      try {
        loadConfig({ ...validEnv, DATABASE_URL: `mysqlx://user:${secret}@host:3306/db` });
        return null;
      } catch (caught: unknown) {
        return caught as ConfigValidationError;
      }
    })();

    expect(error).not.toBeNull();
    expect(error?.message).not.toContain(secret);
    expect(error?.issues.join(' ')).not.toContain(secret);
  });
});

describe('数据库超时配置', () => {
  it('四个超时/池参数都有显式默认值', () => {
    const config = loadConfig(validEnv);
    expect(config.dbReadyTimeoutMs).toBe(2000);
    expect(config.db.connectTimeoutMs).toBe(1000);
    expect(config.db.acquireTimeoutMs).toBe(1500);
    expect(config.db.poolSize).toBe(10);
  });

  it('零值被拒绝（零意味着不设超时）', () => {
    const zero = '零值与无限等待不被接受';
    expect(issuesOf({ ...validEnv, DB_READY_TIMEOUT_MS: '0' })[0]).toContain(zero);
    expect(issuesOf({ ...validEnv, DB_CONNECT_TIMEOUT_MS: '0' })[0]).toContain(zero);
    expect(issuesOf({ ...validEnv, DB_POOL_ACQUIRE_TIMEOUT_MS: '0' })[0]).toContain(zero);
    expect(issuesOf({ ...validEnv, DB_POOL_SIZE: '0' })[0]).toContain(zero);
  });

  it('负数与 Infinity 被拒绝（等价于无限等待或立即超时）', () => {
    expect(issuesOf({ ...validEnv, DB_READY_TIMEOUT_MS: '-1' })).toHaveLength(1);
    expect(issuesOf({ ...validEnv, DB_CONNECT_TIMEOUT_MS: 'Infinity' })).toHaveLength(1);
    expect(issuesOf({ ...validEnv, DB_POOL_ACQUIRE_TIMEOUT_MS: '1e999' })).toHaveLength(1);
  });

  it('非整数与越界被拒绝', () => {
    expect(issuesOf({ ...validEnv, DB_READY_TIMEOUT_MS: '1500.5' })).toHaveLength(1);
    expect(issuesOf({ ...validEnv, DB_READY_TIMEOUT_MS: '99' })).toHaveLength(1);
    expect(issuesOf({ ...validEnv, DB_READY_TIMEOUT_MS: '30001' })).toHaveLength(1);
    expect(issuesOf({ ...validEnv, DB_POOL_SIZE: '51' })).toHaveLength(1);
  });

  it('已建连后的 socket 超时有默认值', () => {
    expect(loadConfig(validEnv).db.socketTimeoutMs).toBe(30000);
  });

  it('socket 超时的零值与越界被拒绝', () => {
    // 驱动默认 0 就是无限等待，等于没有保护
    expect(issuesOf({ ...validEnv, DB_SOCKET_TIMEOUT_MS: '0' })[0]).toContain('零值与无限等待不被接受');
    expect(issuesOf({ ...validEnv, DB_SOCKET_TIMEOUT_MS: '999999' })).toHaveLength(1);
  });

  it('不接受 queryTimeout 这类对 MySQL 无效的开关', () => {
    // 驱动的 queryTimeout 只对 MariaDB 生效，在 MySQL 上会直接让建连失败，
    // 因此它不该作为可配置项存在——配了也只是幻觉。
    const config = loadConfig({ ...validEnv, DB_QUERY_TIMEOUT_MS: '5000' });
    expect('queryTimeoutMs' in config.db).toBe(false);
  });

  it('合法值被采纳', () => {
    const config = loadConfig({
      ...validEnv,
      DB_READY_TIMEOUT_MS: '5000',
      DB_CONNECT_TIMEOUT_MS: '2000',
      DB_POOL_ACQUIRE_TIMEOUT_MS: '8000',
      DB_POOL_SIZE: '20',
    });

    expect(config.dbReadyTimeoutMs).toBe(5000);
    expect(config.db.connectTimeoutMs).toBe(2000);
    expect(config.db.acquireTimeoutMs).toBe(8000);
    expect(config.db.poolSize).toBe(20);
  });
});
