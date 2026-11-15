import assert from 'node:assert/strict';
import request from 'supertest';
import { ledgerId, ledgerKey } from './ledger-fixture.mjs';

const zero = { income: '0.00', expense: '0.00', balance: '0.00' };

/** #71 uses the existing real HTTP/MySQL harness; accounts and mutations below are synthetic fixtures. */
export async function calendarChecks({ app, prisma, instance, database, password, passwordHash, precisionToken, check, socketTimeoutMs }) {
  const users = Array.from({ length: 3 }, () => ({ id: ledgerId(), account: `calendar_${ledgerId().slice(0, 12)}`, passwordHash }));
  await prisma.user.createMany({ data: users });
  const tokens = [];
  for (const user of users) tokens.push((await request(app.getHttpServer()).post('/auth/login').set('Idempotency-Key', ledgerKey())
    .send({ account: user.account, password }).expect(200)).body.data.token);
  const http = (query = 'month=2026-12', token = tokens[0]) => request(app.getHttpServer()).get(`/ledger/calendar?${query}`).set('Authorization', `Bearer ${token}`);
  const create = async (amount, direction, occurredOn, token = tokens[0]) => (await request(app.getHttpServer()).post('/ledger/entries')
    .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', ledgerKey()).send({ amount, direction, occurredOn }).expect(201)).body.data;
  await create('100.00', 'income', '2026-12-05');
  const editable = await create('20.30', 'expense', '2026-12-05');
  const removable = await create('7.70', 'expense', '2026-12-06');
  await create('9.00', 'expense', '2027-01-01');
  await create('0.01', 'income', '1000-01-01');
  await create('3.00', 'expense', '2024-02-29');
  await create('9999999999.99', 'expense', '9999-12-31');
  await create('500.00', 'expense', '2026-12-05', tokens[1]);
  const day = (view, date) => view.days.find((item) => item.date === date);

  await check('月历：受保护单月日聚合、空月补零与用户隔离，读取不新增账务回执', async () => {
    const receipts = await prisma.ledgerRequest.count(), audits = await prisma.ledgerAudit.count();
    const response = await http().expect(200), view = response.body.data;
    assert.equal(response.headers['cache-control'], 'no-store'); assert.equal(view.month, '2026-12'); assert.equal(view.days.length, 31);
    assert.deepEqual(view.totals, { income: '100.00', expense: '28.00', balance: '72.00' });
    assert.deepEqual(day(view, '2026-12-05'), { date: '2026-12-05', inRange: true, income: '100.00', expense: '20.30', balance: '79.70' });
    assert.deepEqual(day(view, '2026-12-01'), { date: '2026-12-01', inRange: true, ...zero });
    const other = (await http('month=2026-12', tokens[1]).expect(200)).body.data;
    assert.deepEqual(other.totals, { income: '0.00', expense: '500.00', balance: '-500.00' });
    const empty = (await http('month=2026-12', tokens[2]).expect(200)).body.data;
    assert.deepEqual(empty.totals, zero); assert.ok(empty.days.every((item) => item.inRange && item.expense === '0.00'));
    assert.equal(await prisma.ledgerRequest.count(), receipts); assert.equal(await prisma.ledgerAudit.count(), audits);
    console.log('EFFECT71 ' + JSON.stringify({ step: 'month', month: view.month, totals: view.totals,
      active: day(view, '2026-12-05'), empty: day(view, '2026-12-01'), days: view.days.length }));
  });

  await check('月历：月份与半开时间段求交集，方向同口径，范围外日期与零日明确区分', async () => {
    const filtered = (await http('month=2026-12&from=2026-12-05&to=2026-12-06&direction=expense').expect(200)).body.data;
    assert.deepEqual(filtered.totals, { income: '0.00', expense: '20.30', balance: '-20.30' });
    assert.deepEqual(day(filtered, '2026-12-06'), { date: '2026-12-06', inRange: false, income: null, expense: null, balance: null });
    assert.deepEqual(day(filtered, '2026-12-05'), { date: '2026-12-05', inRange: true, income: '0.00', expense: '20.30', balance: '-20.30' });
    assert.deepEqual((await http('month=2026-12&direction=income').expect(200)).body.data.totals, { income: '100.00', expense: '0.00', balance: '100.00' });
    const cross = (await http('month=2026-12&from=2026-11-20&to=2026-12-06').expect(200)).body.data;
    assert.deepEqual(cross.totals, { income: '100.00', expense: '20.30', balance: '79.70' });
    const next = (await http('month=2027-01&from=2026-12-31&to=2027-01-02').expect(200)).body.data;
    assert.equal(next.totals.expense, '9.00'); assert.equal(next.days.filter((item) => item.inRange).length, 1);
    const disjoint = (await http('month=2026-12&from=2027-01-01').expect(200)).body.data;
    assert.deepEqual(disjoint.totals, zero); assert.ok(disjoint.days.every((item) => !item.inRange && item.income === null));
    console.log('EFFECT71 ' + JSON.stringify({ step: 'filtered', filters: filtered.filters, totals: filtered.totals,
      selected: day(filtered, '2026-12-05'), excluded: day(filtered, '2026-12-06') }));
  });

  await check('月历：闰日、月长、最高最低月份在多进程/数据库时区中保持业务日', async () => {
    const original = prisma.$transaction.bind(prisma), beforeZone = process.env.TZ;
    try {
      for (const [zone, offset] of [['UTC', '+00:00'], ['America/Los_Angeles', '+12:00'], ['Asia/Shanghai', '-07:00']]) {
        process.env.TZ = zone;
        prisma.$transaction = (work, options) => original(async (tx) => {
          await tx.$executeRaw`SET SESSION time_zone = ${offset}`;
          try { return await work(tx); } finally { await tx.$executeRaw`SET SESSION time_zone = '+00:00'`; }
        }, options);
        const leap = (await http('month=2024-02').expect(200)).body.data;
        assert.equal(leap.days.length, 29); assert.equal(leap.days.at(-1).date, '2024-02-29'); assert.equal(leap.days.at(-1).expense, '3.00');
        assert.equal((await http('month=1900-02').expect(200)).body.data.days.length, 28);
        assert.equal((await http('month=2000-02').expect(200)).body.data.days.length, 29);
        assert.equal((await http('month=2026-04').expect(200)).body.data.days.length, 30);
        const minimum = (await http('month=1000-01').expect(200)).body.data;
        assert.equal(minimum.days[0].income, '0.01');
        const maximum = (await http('month=9999-12&from=9999-12-31').expect(200)).body.data;
        assert.equal(maximum.days.at(-1).date, '9999-12-31'); assert.equal(maximum.totals.expense, '9999999999.99');
        assert.equal(maximum.days.filter((item) => item.inRange).length, 1); assert.ok(!JSON.stringify(maximum).includes('10000-'));
      }
    } finally { prisma.$transaction = original; if (beforeZone === undefined) delete process.env.TZ; else process.env.TZ = beforeZone; }
  });

  await check('月历：真实 SQL 大额按日聚合和跨日合计均不丢最后一分', async () => {
    const view = (await http('month=2026-12', precisionToken).expect(200)).body.data;
    assert.deepEqual(view.totals, { income: '0.02', expense: '99999999999900.01', balance: '-99999999999899.99' });
    assert.equal(view.days.at(-1).expense, '99999999999900.01'); assert.equal(view.days[0].income, '0.02');
  });

  await check('月历：单次请求只执行一次日聚合，并发提交仅影响后续新请求', async () => {
    const original = prisma.$transaction.bind(prisma); let reads = 0;
    prisma.$transaction = (work, options) => original((tx) => work(new Proxy(tx, { get(target, property) {
      if (property !== '$queryRaw') return Reflect.get(target, property);
      return async (...args) => {
        const rows = await target.$queryRaw(...args);
        if (args[0]?.sql?.includes('GROUP BY occurred_on')) {
          reads++;
          if (reads === 1) await instance.query(database, 'UPDATE ledger_entries SET amount_minor=amount_minor+1 WHERE id=?', [editable.id]);
        }
        return rows;
      };
    } })), options);
    let snapshot;
    try { snapshot = (await http().expect(200)).body.data; } finally { prisma.$transaction = original; }
    assert.equal(reads, 1); assert.equal(snapshot.totals.expense, '28.00'); assert.equal(day(snapshot, '2026-12-05').expense, '20.30');
    const fresh = (await http().expect(200)).body.data;
    assert.equal(fresh.totals.expense, '28.01'); assert.equal(day(fresh, '2026-12-05').expense, '20.31');
  });

  await check('月历：真实编辑金额/业务日和删除后，新请求按活动账目重算', async () => {
    await request(app.getHttpServer()).patch(`/ledger/entries/${editable.id}`).set('Authorization', `Bearer ${tokens[0]}`)
      .set('Idempotency-Key', ledgerKey()).send({ version: 1, amount: '30.00', occurredOn: '2026-12-07' }).expect(200);
    const edited = (await http().expect(200)).body.data;
    assert.equal(day(edited, '2026-12-05').expense, '0.00'); assert.equal(day(edited, '2026-12-07').expense, '30.00');
    assert.equal(edited.totals.expense, '37.70');
    await request(app.getHttpServer()).delete(`/ledger/entries/${removable.id}`).set('Authorization', `Bearer ${tokens[0]}`)
      .set('Idempotency-Key', ledgerKey()).set('X-Ledger-Version', '1').expect(200);
    const deleted = (await http().expect(200)).body.data;
    assert.equal(day(deleted, '2026-12-06').expense, '0.00');
    assert.deepEqual(deleted.totals, { income: '100.00', expense: '30.00', balance: '70.00' });
    console.log('EFFECT71 ' + JSON.stringify({ step: 'after-edit-delete', moved: day(deleted, '2026-12-07'),
      deleted: day(deleted, '2026-12-06'), totals: deleted.totals }));
  });

  await check('月历：真实 SQL 故障（含无交集）返回 503，恢复后可重查', async () => {
    await instance.query(database, 'RENAME TABLE ledger_entries TO ledger_entries_calendar_failure');
    try {
      for (const query of ['month=2026-12', 'month=2026-12&from=2027-01-01']) {
        const failure = await http(query).expect(503); assert.equal(failure.body.error.code, 'SERVICE_UNAVAILABLE'); assert.equal(failure.body.data, undefined);
      }
    } finally { await instance.query(database, 'RENAME TABLE ledger_entries_calendar_failure TO ledger_entries'); }
    assert.equal((await http().expect(200)).body.data.totals.expense, '30.00');
  });

  await check('月历：数据库锁等待有界失败，释放后恢复', async () => {
    await instance.query(database, 'LOCK TABLES ledger_entries WRITE');
    try {
      const started = Date.now();
      const failure = await http().timeout({ deadline: socketTimeoutMs + 10000 }).expect(503);
      assert.equal(failure.body.error.code, 'SERVICE_UNAVAILABLE'); assert.equal(failure.body.data, undefined);
      assert.ok(Date.now() - started < socketTimeoutMs + 10000);
    } finally { await instance.query(database, 'UNLOCK TABLES'); }
    await http().expect(200);
  });

  await check('月历：非法参数、伪造归属、GET 请求体和无效会话均在运行时拒绝', async () => {
    for (const query of ['month=', 'month=2026-13', 'month=10000-01', 'month=2026-12&%6donth=2026-12', 'month=2026-12&userId=x',
      'from=2026-02-29', 'from=2027-01-01&to=2026-12-01', 'from=', 'direction=', 'direction=all', 'to=9999-12-31&to=9999-12-31', 'month[]=2026-12']) {
      await http(query).expect(400);
    }
    await http().send({ userId: users[1].id }).expect(400); await http().send({}).expect(400);
    await http().set('Content-Type', 'text/plain').send('ownerId=x').expect(400);
    await request(app.getHttpServer()).get('/ledger/calendar').expect(401);
    await prisma.user.update({ where: { id: users[1].id }, data: { enabled: false } });
    await http('month=2026-12', tokens[1]).expect(401);
    await request(app.getHttpServer()).post('/auth/logout').set('Authorization', `Bearer ${tokens[2]}`).expect(200);
    await http('month=2026-12', tokens[2]).expect(401);
  });
}
