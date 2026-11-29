import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { lockKey } from '../../scripts/db/command.mjs';

/**
 * The previous client can exit before MySQL notices its disconnect and releases its locks.
 * Only start the next deploy once both locks are free on this isolated test instance.
 */
export async function waitForMigrationLocks(instance, database, timeoutMs = 5000) {
  const lock = lockKey(new URL(instance.url(database)));
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const [state] = await instance.query(database,
      "SELECT IS_FREE_LOCK(?) AS targetFree, IS_FREE_LOCK('prisma_migrate') AS prismaFree", [lock]);
    if (Number(state.targetFree) === 1 && Number(state.prismaFree) === 1) return;
    assert.ok(performance.now() < deadline,
      `迁移会话未在 ${timeoutMs / 1000} 秒内释放锁（目标锁空闲=${state.targetFree}，Prisma 锁空闲=${state.prismaFree}）`);
    await delay(25);
  }
}

export async function assertFailedHistoryBlocksDeploy(instance, database, deploy) {
  // Only probe the known failed history once both locks are free.
  await waitForMigrationLocks(instance, database);
  const result = await deploy();
  assert.notEqual(result.code, 0, '未解决的失败历史应拒绝部署');
  assert.match(result.output, /\bP3009\b/);
  return result;
}
