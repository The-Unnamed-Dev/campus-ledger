/**
 * 验证「连接建立之后」的等待是否真的有上限，以及连接池能否从该故障中恢复。
 *
 * 为什么需要这个脚本：`connectTimeout` / `acquireTimeout` 只覆盖「拿到连接」之前。
 * 连接建立之后，mariadb@3.5.4 的 `socketTimeout` 默认是 **0（无限等待）**，
 * 此时若服务端收了语句却不回包，探针会因自身预算返回 503，但底层那条查询
 * 会一直占着连接，池被逐步吃光。
 *
 * 方法：在应用与 MySQL 之间插一个 TCP 代理；握手阶段正常转发，拿到连接后
 * 单向「扣留」服务端返回的字节，模拟服务端不回包。用生产同款组合
 * （Prisma 7.10.1 + @prisma/adapter-mariadb 7.10.1 + mariadb 3.5.4）观察四件事：
 *
 *   1. 经代理的正常查询成功——代理本身不是变量；
 *   2. 扣留响应后，查询在 socketTimeout 附近失败，而不是无限等待；
 *   3. 撤销扣留后，池大小为 1 的同一个客户端仍能查通——连接被丢弃并重建，池未死；
 *   4. 对照组（socketTimeout=0，即驱动默认）在预算内不会失败——证明显式配置是必要的。
 *
 * 用法（需要一个可丢弃的 MySQL，不要指向任何真实环境）：
 *
 *   npm run build
 *   MYSQL_URL='mysql://root:test@127.0.0.1:3307/probe' node scripts/verify-statement-timeouts.mjs
 *
 * 任一条不符合预期即非零退出。
 */
import net from 'node:net';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { PrismaClient } from '../dist/generated/prisma/client.js';
import { toPoolConfig } from '../dist/prisma/pool-config.js';

/** 被测的 socket 超时；取小值让实验在数秒内结束。 */
const SOCKET_TIMEOUT_MS = 1500;
const ACQUIRE_TIMEOUT_MS = 1500;
/** 「扣留响应」实验的容忍上限：超时本身 + 池重建连接的余量。 */
const FAIL_BUDGET_MS = SOCKET_TIMEOUT_MS + 5000;
/** 恢复实验的上限。 */
const RECOVERY_BUDGET_MS = 15000;
/** 对照组（无上限）观察窗口。 */
const CONTROL_BUDGET_MS = 8000;

/**
 * 单向可控的 TCP 代理。
 *
 * blackhole = true 时只停止「上游 → 客户端」方向的转发，客户端仍能写入——
 * 这正是「连接已建立、语句已送达、服务端不回包」的形态。
 */
function createProxy(target) {
  const state = { blackhole: false };
  const sockets = new Set();

  const server = net.createServer((client) => {
    const upstream = net.connect(target.port, target.host);
    sockets.add(client);
    sockets.add(upstream);

    client.on('error', () => {});
    upstream.on('error', () => {});

    client.pipe(upstream);
    upstream.on('data', (chunk) => {
      if (state.blackhole) {
        return; // 扣留：不转发也不缓存，服务端响应直接丢弃
      }
      if (!client.destroyed) {
        client.write(chunk);
      }
    });

    const close = () => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    client.on('close', close);
    upstream.on('close', close);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        setBlackhole(value) {
          state.blackhole = value;
        },
        close() {
          for (const s of sockets) {
            s.destroy();
          }
          server.close();
        },
      });
    });
  });
}

function parseUrl(raw) {
  const url = new URL(raw);
  if (url.protocol !== 'mysql:') {
    throw new Error(`MYSQL_URL 必须是 mysql:// 连接串，收到 ${url.protocol}`);
  }
  const database = url.pathname.replace(/^\//, '');
  if (database === '') {
    throw new Error('MYSQL_URL 缺少库名');
  }
  return {
    host: url.hostname,
    port: Number(url.port === '' ? 3306 : url.port),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database,
  };
}

/** 建一个只连代理的客户端；socketTimeoutMs 为 0 表示沿用驱动的「无上限」默认值。 */
function createClient(proxyPort, target, socketTimeoutMs) {
  const db = {
    ...target,
    port: proxyPort,
    connectTimeoutMs: 1000,
    acquireTimeoutMs: ACQUIRE_TIMEOUT_MS,
    poolSize: 1,
    socketTimeoutMs,
  };
  return new PrismaClient({ adapter: new PrismaMariaDb(toPoolConfig(db)) });
}

function withBudget(promise, budgetMs, label) {
  let timer;
  const budget = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超出 ${budgetMs}ms 预算`)), budgetMs);
  });
  return Promise.race([promise, budget]).finally(() => clearTimeout(timer));
}

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`);
}

async function main() {
  const raw = process.env['MYSQL_URL'];
  if (raw === undefined || raw === '') {
    console.error('请通过 MYSQL_URL 指向一个可丢弃的 MySQL 实例');
    process.exit(2);
  }

  const target = parseUrl(raw);
  const proxy = await createProxy(target);
  console.log(`代理 127.0.0.1:${proxy.port} → ${target.host}:${target.port}/${target.database}`);
  console.log(`socketTimeout=${SOCKET_TIMEOUT_MS}ms\n`);

  const client = createClient(proxy.port, target, SOCKET_TIMEOUT_MS);

  // 1) 经代理正常查询：确认代理链路可用
  const t0 = Date.now();
  await client.$queryRaw`SELECT 1`;
  record('经代理的正常查询', true, `${Date.now() - t0}ms`);

  // 2) 已建连后扣留响应：必须在 socketTimeout 附近失败
  proxy.setBlackhole(true);
  const t1 = Date.now();
  let bounded = false;
  let detail = '';
  try {
    await withBudget(client.$queryRaw`SELECT 1`, FAIL_BUDGET_MS, '扣留响应');
    detail = '查询竟然成功了，扣留未生效';
  } catch (error) {
    const elapsed = Date.now() - t1;
    bounded = elapsed < FAIL_BUDGET_MS;
    const reason = String(error.message).replace(/\s+/g, ' ').slice(0, 110);
    detail = `${elapsed}ms 后失败（${reason}）`;
  }
  record(`已建连后扣留响应，${SOCKET_TIMEOUT_MS}ms 量级内失败`, bounded, detail);

  // 3) 撤销扣留：同一个池（limit=1）必须能重新查询
  proxy.setBlackhole(false);
  const t2 = Date.now();
  let recovered = false;
  try {
    await withBudget(client.$queryRaw`SELECT 1`, RECOVERY_BUDGET_MS, '池恢复');
    recovered = true;
  } catch (error) {
    detail = `恢复失败：${String(error.message).replace(/\s+/g, ' ').slice(0, 90)}`;
  }
  record('故障后连接池可恢复', recovered, `${Date.now() - t2}ms`);
  await client.$disconnect().catch(() => {});

  // 4) 对照组：socketTimeout=0（驱动默认）时查询不会被中止
  //    必须先让对照组建好连接、再扣留——否则测到的是「建连」而不是「语句」。
  const unboundedClient = createClient(proxy.port, target, 0);
  await unboundedClient.$queryRaw`SELECT 1`;
  proxy.setBlackhole(true);
  const t3 = Date.now();
  let stillPending = false;
  try {
    await withBudget(unboundedClient.$queryRaw`SELECT 1`, CONTROL_BUDGET_MS, '无上限对照');
  } catch {
    stillPending = Date.now() - t3 >= CONTROL_BUDGET_MS - 500;
  }
  record(
    `对照组（socketTimeout=0）在 ${CONTROL_BUDGET_MS}ms 内未失败`,
    stillPending,
    stillPending ? '确认驱动默认无上限，显式配置是必要的' : '对照组意外失败，结论不成立',
  );

  proxy.close();
  await unboundedClient.$disconnect().catch(() => {});
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 项符合预期`);
  if (failed.length > 0) {
    console.error('存在不符合预期的项，见上方 FAIL 行。');
    process.exit(1);
  }
  process.exit(0);
}

main().catch((error) => {
  console.error(`验证脚本自身失败：${error.message}`);
  process.exit(3);
});
