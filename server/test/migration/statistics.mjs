import assert from 'node:assert/strict';
import request from 'supertest';
import { ledgerKey } from './ledger-fixture.mjs';

const december = 'period=month&year=2026&month=12';
const noTotals = { income: '0.00', expense: '0.00', balance: '0.00' };

/** Extend the real #47 HTTP and MySQL fixture instead of duplicating its accounts and rows. */
export async function statisticsChecks({ app, prisma, instance, database, tokens, users, entries, check, socketTimeoutMs }) {
  const http = (query, token = tokens[0]) => request(app.getHttpServer())
    .get(`/statistics/overview?${query}`).set('Authorization', `Bearer ${token}`);
  const authorization = `Bearer ${tokens[0]}`;

  await check('统计 HTTP：本人月/年、整期合计、零节点和跨年过滤', async () => {
    const response = await http(december).expect(200);
    const data = response.body.data;
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.deepEqual(data.totals, { income: '1000.00', expense: '26.00', balance: '974.00' });
    assert.equal(data.trend.length, 31);
    assert.deepEqual(data.trend[1], { bucket: '2026-12-02', ...noTotals });
    assert.deepEqual(data.trend[30], { bucket: '2026-12-31', income: '0.00', expense: '21.00', balance: '-21.00' });

    const yearly = (await http('period=year&year=2026').expect(200)).body.data;
    assert.equal(yearly.trend.length, 12);
    assert.deepEqual(yearly.totals, { income: '1000.00', expense: '46.00', balance: '954.00' });
    assert.deepEqual(yearly.trend[11], { bucket: '2026-12', ...data.totals });
    assert.equal((await http(december, tokens[1]).expect(200)).body.data.totals.expense, '500.00');

    const empty = (await http('period=year&year=2020').expect(200)).body.data;
    assert.deepEqual(empty.totals, noTotals);
    assert.ok(empty.trend.every((node) => node.income === '0.00' && node.expense === '0.00' && node.balance === '0.00'));
    console.log('DEMO issue74 december=' + JSON.stringify({
      totals: data.totals, firstDay: data.trend[0], emptyDay: data.trend[1], lastDay: data.trend[30], nodes: data.trend.length,
    }));
  });

  await check('统计边界：时区不改变 DATE 分桶，闰日和 1000/9999 年正确', async () => {
    const original = prisma.$transaction.bind(prisma);
    const tz = process.env.TZ;
    try {
      for (const [zone, offset] of [['America/Los_Angeles', '+12:00'], ['Asia/Shanghai', '-07:00']]) {
        process.env.TZ = zone;
        prisma.$transaction = (work, options) => original(async (tx) => {
          await tx.$executeRaw`SET SESSION time_zone = ${offset}`;
          try { return await work(tx); }
          finally { await tx.$executeRaw`SET SESSION time_zone = '+00:00'`; }
        }, options);
        const leap = (await http('period=month&year=2024&month=2').expect(200)).body.data;
        assert.equal(leap.endInclusive, '2024-02-29');
        assert.deepEqual(leap.trend.at(-1), { bucket: '2024-02-29', income: '0.00', expense: '3.00', balance: '-3.00' });
        const earliest = (await http('period=year&year=1000').expect(200)).body.data;
        assert.deepEqual(earliest.trend[0], { bucket: '1000-01', income: '0.01', expense: '0.00', balance: '0.01' });
        const finalMonth = (await http('period=month&year=9999&month=12').expect(200)).body.data;
        assert.equal(finalMonth.endInclusive, '9999-12-31');
        assert.equal(finalMonth.trend[30].expense, '9999999999.99');
        const finalYear = (await http('period=year&year=9999').expect(200)).body.data;
        assert.deepEqual(finalYear.trend[11], { bucket: '9999-12', ...finalMonth.totals });
        assert.equal(finalYear.endInclusive, '9999-12-31');
      }
    } finally {
      prisma.$transaction = original;
      if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz;
    }
  });

  await check('统计精度：真实 SQL 结果跨节点累加超过 JS 安全整数仍保留分位', async () => {
    await request(app.getHttpServer()).post('/ledger/entries').set('Authorization', `Bearer ${tokens[3]}`)
      .set('Idempotency-Key', ledgerKey()).send({ amount: '0.02', direction: 'income', occurredOn: '2026-12-01' }).expect(201);
    const data = (await http(december, tokens[3]).expect(200)).body.data;
    assert.deepEqual(data.totals, { income: '0.02', expense: '99999999999900.01', balance: '-99999999999899.99' });
    assert.deepEqual(data.trend[0], { bucket: '2026-12-01', income: '0.02', expense: '0.00', balance: '0.02' });
    assert.equal(data.trend[30].expense, '99999999999900.01');
  });

  await check('统计快照：同次请求只执行一次分桶聚合，并发提交只在新请求可见', async () => {
    const original = prisma.$transaction.bind(prisma);
    let groupedReads = 0;
    prisma.$transaction = (work, options) => original((tx) => work(new Proxy(tx, { get(target, property) {
      if (property !== '$queryRaw') return Reflect.get(target, property);
      return async (...args) => {
        const rows = await target.$queryRaw(...args);
        if (args[0]?.sql?.includes('FROM ledger_entries')) {
          groupedReads++;
          if (groupedReads === 1) {
            // This independent connection commits after the stats statement has read its snapshot.
            await instance.query(database, 'UPDATE ledger_entries SET amount_minor = amount_minor + 100 WHERE id = ?', [entries[1].id]);
          }
        }
        return rows;
      };
    } })), options);
    let snapshot;
    try { snapshot = (await http(december).expect(200)).body.data; }
    finally { prisma.$transaction = original; }
    assert.equal(groupedReads, 1);
    assert.equal(snapshot.totals.expense, '26.00');
    assert.equal(snapshot.trend[30].expense, '21.00');
    const fresh = (await http(december).expect(200)).body.data;
    assert.equal(fresh.totals.expense, '27.00');
    assert.equal(fresh.trend[30].expense, '22.00');
  });

  await check('统计活动账目：编辑和删除后重新查询，忽略历史回执与墓碑', async () => {
    await request(app.getHttpServer()).patch(`/ledger/entries/${entries[1].id}`).set('Authorization', authorization)
      .set('Idempotency-Key', ledgerKey()).send({ version: 1, amount: '15.30' }).expect(200);
    assert.equal((await http(december).expect(200)).body.data.totals.expense, '28.00');
    await request(app.getHttpServer()).delete(`/ledger/entries/${entries[2].id}`).set('Authorization', authorization)
      .set('Idempotency-Key', ledgerKey()).set('X-Ledger-Version', '1').expect(200);
    const data = (await http(december).expect(200)).body.data;
    assert.deepEqual(data.totals, { income: '1000.00', expense: '20.30', balance: '979.70' });
    assert.equal(data.trend[30].expense, '15.30');
  });

  await check('统计超时：用户行锁冲突有界失败，释放后可恢复', async () => {
    await instance.query(database, 'START TRANSACTION');
    try {
      await instance.query(database, 'SELECT id FROM users WHERE id = ? FOR UPDATE', [users[0].id]);
      // Prisma's transaction timeout does not interrupt a driver statement already waiting on a row lock.
      // The configured socket timeout bounds this wait, including the existing guard's user lock.
      const failure = await http(december).timeout({ deadline: socketTimeoutMs + 10000 }).expect(503);
      assert.equal(failure.body.error.code, 'SERVICE_UNAVAILABLE');
      assert.equal(failure.body.data, undefined);
    } finally { await instance.query(database, 'ROLLBACK'); }
    assert.equal((await http(december).expect(200)).body.data.totals.expense, '20.30');
  });

  await check('统计失败：真实 SQL 故障返回 503，恢复后正确；无会话和撤销/禁用均拒绝', async () => {
    await instance.query(database, 'RENAME TABLE ledger_entries TO ledger_entries_statistics_failure');
    try {
      const failure = await http(december).expect(503);
      assert.equal(failure.body.error.code, 'SERVICE_UNAVAILABLE');
      assert.equal(failure.body.data, undefined);
    } finally { await instance.query(database, 'RENAME TABLE ledger_entries_statistics_failure TO ledger_entries'); }
    assert.equal((await http(december).expect(200)).body.data.totals.expense, '20.30');
    await request(app.getHttpServer()).get(`/statistics/overview?${december}`).expect(401);
    await prisma.user.update({ where: { id: users[1].id }, data: { enabled: false } });
    await http(december, tokens[1]).expect(401);
    await request(app.getHttpServer()).post('/auth/logout').set('Authorization', `Bearer ${tokens[2]}`).expect(200);
    await http(december, tokens[2]).expect(401);
    for (const query of ['period=year&year=10000', 'period=month&year=2024', 'period=year&month=1',
      'period=year&year=2026&y%65ar=2027', 'period=year&ownerId=forged', 'period=year&granularity=day']) {
      assert.equal((await http(query).expect(400)).body.error.code, 'INVALID_REQUEST');
    }
  });
}
