import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import request from 'supertest';

const id = () => randomBytes(16).toString('hex');
const key = () => randomBytes(24).toString('base64url');

/**
 * Real MySQL GROUP BY and real HTTP for #75.
 *
 * Owns two dedicated accounts instead of reusing the shared #47 fixture: the
 * statistics checks that run earlier mutate some of those entries, so asserting
 * against fixed totals there would depend on execution order.
 */
export async function categoryShareChecks({ app, prisma, instance, database, users, password, check }) {
  const owner = { id: id(), account: `share_owner_${id().slice(0, 8)}`, passwordHash: users[0].passwordHash };
  const other = { id: id(), account: `share_other_${id().slice(0, 8)}`, passwordHash: users[0].passwordHash };
  await prisma.user.createMany({ data: [owner, other] });
  const login = async (account) => (await request(app.getHttpServer()).post('/auth/login')
    .set('Idempotency-Key', key()).send({ account, password }).expect(200)).body.data.token;
  const ownerToken = await login(owner.account);
  const otherToken = await login(other.account);

  const http = (query, bearer = ownerToken) => request(app.getHttpServer())
    .get(`/statistics/categories?${query}`).set('Authorization', `Bearer ${bearer}`);
  const send = (method, path, body, bearer = ownerToken) => request(app.getHttpServer())[method](path)
    .set('Authorization', `Bearer ${bearer}`).set('Idempotency-Key', key()).send(body);
  const category = async (name, direction, bearer = ownerToken) =>
    (await send('post', '/categories', { name, icon: 'food', direction }, bearer).expect(201)).body.data;
  const entry = async (amount, direction, occurredOn, categoryId, bearer = ownerToken) =>
    (await send('post', '/ledger/entries', { amount, direction, occurredOn, categoryId }, bearer).expect(201)).body.data;

  const dining = await category('餐饮', 'expense');
  const salary = await category('工资', 'income');
  const otherDining = await category('他人餐饮', 'expense', otherToken);
  await entry('1000.00', 'income', '2026-12-01', salary.id);
  const editable = await entry('12.30', 'expense', '2026-12-31', dining.id);
  const removable = await entry('7.70', 'expense', '2026-12-31', dining.id);
  await entry('5.00', 'expense', '2026-12-15', null);
  await entry('20.00', 'expense', '2026-11-30', null);
  await entry('0.01', 'expense', '2027-01-01', dining.id);
  await entry('9999999999.99', 'expense', '9999-12-31', null);
  await entry('500.00', 'expense', '2026-12-31', otherDining.id, otherToken);

  await check('分类占比：月度分母为同方向合计，未分类参与分母且占比向下取整', async () => {
    const response = await http('period=month&year=2026&month=12').expect(200);
    const data = response.body.data;
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(data.direction, 'expense');
    assert.equal(data.total, '25.00');
    // 12.30 + 7.70 = 20.00 classified, 5.00 unclassified; 20/25 and 5/25.
    assert.deepEqual(data.categories, [
      { categoryId: dining.id, name: '餐饮', amount: '20.00', shareBps: 8000 },
      { categoryId: null, name: null, amount: '5.00', shareBps: 2000 },
    ]);
  });

  await check('分类占比：年度份额之和可以小于一万，不为凑整改金额', async () => {
    const data = (await http('period=year&year=2026').expect(200)).body.data;
    assert.equal(data.total, '45.00');
    assert.deepEqual(data.categories, [
      { categoryId: null, name: null, amount: '25.00', shareBps: 5555 },
      { categoryId: dining.id, name: '餐饮', amount: '20.00', shareBps: 4444 },
    ]);
    assert.equal(data.categories.reduce((sum, item) => sum + item.shareBps, 0), 9999);
  });

  await check('分类占比：切换收入时分子分母同向，支出账目不出现在响应中', async () => {
    const data = (await http('period=month&year=2026&month=12&direction=income').expect(200)).body.data;
    assert.equal(data.direction, 'income');
    assert.equal(data.total, '1000.00');
    assert.deepEqual(data.categories, [
      { categoryId: salary.id, name: '工资', amount: '1000.00', shareBps: 10000 },
    ]);
  });

  await check('分类占比：本人隔离，他人分类与金额不进入响应', async () => {
    const mine = (await http('period=month&year=2026&month=12').expect(200)).body.data;
    const theirs = (await http('period=month&year=2026&month=12', otherToken).expect(200)).body.data;
    assert.equal(theirs.total, '500.00');
    assert.deepEqual(theirs.categories, [
      { categoryId: otherDining.id, name: '他人餐饮', amount: '500.00', shareBps: 10000 },
    ]);
    assert.ok(mine.categories.every((item) => item.categoryId !== otherDining.id));
  });

  await check('分类占比：周期边界左闭右开按业务日归属，跨年账目只进下一年', async () => {
    const january = (await http('period=month&year=2027&month=1').expect(200)).body.data;
    assert.equal(january.total, '0.01');
    assert.deepEqual(january.categories, [
      { categoryId: dining.id, name: '餐饮', amount: '0.01', shareBps: 10000 },
    ]);
    const november = (await http('period=month&year=2026&month=11').expect(200)).body.data;
    assert.equal(november.total, '20.00');
    assert.deepEqual(november.categories, [{ categoryId: null, name: null, amount: '20.00', shareBps: 10000 }]);
  });

  await check('分类占比：极大合计保留最后一分，不截断也不转浮点', async () => {
    const data = (await http('period=month&year=9999&month=12').expect(200)).body.data;
    assert.equal(data.total, '9999999999.99');
    assert.deepEqual(data.categories, [{ categoryId: null, name: null, amount: '9999999999.99', shareBps: 10000 }]);
  });

  await check('分类占比：金额相同时按分类标识升序，未分类排最后', async () => {
    const transport = await category('交通', 'expense');
    await entry('10.00', 'expense', '2025-06-10', dining.id);
    await entry('10.00', 'expense', '2025-06-11', transport.id);
    await entry('10.00', 'expense', '2025-06-12', null);

    const data = (await http('period=month&year=2025&month=6').expect(200)).body.data;
    assert.equal(data.total, '30.00');
    assert.deepEqual(data.categories.map((item) => item.categoryId), [...[dining.id, transport.id].sort(), null]);
    assert.deepEqual(data.categories.map((item) => item.amount), ['10.00', '10.00', '10.00']);
    assert.ok(data.categories.every((item) => item.shareBps === 3333));
  });

  await check('分类占比：改名后新读取返回新名称，不复制分类历史', async () => {
    const rename = async (name) => send('patch', `/categories/${dining.id}`, { name }).expect(200);
    await rename('饮食');
    const renamed = (await http('period=month&year=2026&month=12').expect(200)).body.data;
    assert.equal(renamed.categories[0].name, '饮食');
    assert.equal(renamed.categories[0].amount, '20.00');
    await rename('餐饮');
    assert.equal((await http('period=month&year=2026&month=12').expect(200)).body.data.categories[0].name, '餐饮');
  });

  await check('分类占比：账目编辑与删除后，新读取按当前活动数据重算', async () => {
    await send('patch', `/ledger/entries/${editable.id}`, { version: editable.version, amount: '2.30' }).expect(200);
    const afterEdit = (await http('period=month&year=2026&month=12').expect(200)).body.data;
    assert.equal(afterEdit.total, '15.00');
    assert.deepEqual(afterEdit.categories[0], { categoryId: dining.id, name: '餐饮', amount: '10.00', shareBps: 6666 });

    await request(app.getHttpServer()).delete(`/ledger/entries/${removable.id}`)
      .set('Authorization', `Bearer ${ownerToken}`).set('Idempotency-Key', key())
      .set('X-Ledger-Version', String(removable.version)).expect(200);
    const afterDelete = (await http('period=month&year=2026&month=12').expect(200)).body.data;
    assert.equal(afterDelete.total, '7.30');
    assert.deepEqual(afterDelete.categories, [
      { categoryId: null, name: null, amount: '5.00', shareBps: 6849 },
      { categoryId: dining.id, name: '餐饮', amount: '2.30', shareBps: 3150 },
    ]);
  });

  await check('分类占比：数据库失败返回 503 而不伪装为空分类，恢复后可重查', async () => {
    await instance.query(database, 'RENAME TABLE ledger_entries TO ledger_entries_share_failure');
    try {
      const failure = await http('period=month&year=2026&month=12').expect(503);
      assert.equal(failure.body.error.code, 'SERVICE_UNAVAILABLE');
      assert.equal(failure.body.data, undefined);
    } finally {
      await instance.query(database, 'RENAME TABLE ledger_entries_share_failure TO ledger_entries');
    }
    await http('period=month&year=2026&month=12').expect(200);
  });
}
