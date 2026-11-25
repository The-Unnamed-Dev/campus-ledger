import assert from 'node:assert/strict';
import { ROW, workbook, zip } from '../imports/xlsx-fixture.ts';
import { ledgerKey } from './ledger-fixture.mjs';

export async function reminderTriggerChecks({ api, clock, check, instance, db, tokens }) {
  const auth = (request, owner = 0) => request.set('Authorization', `Bearer ${tokens[owner]}`);
  const withKey = (request, key = ledgerKey()) => request.set('Idempotency-Key', key);
  const dailyPath = '/reminders/daily-ledger-status';
  const evaluationPath = '/reminders/budget-alerts/evaluate';
  const status = async (owner = 0) => (await auth(api.get(dailyPath), owner)
    .expect('Cache-Control', 'no-store').expect(200)).body.data.lastRecordedAt;
  const evaluate = (owner = 0) => auth(api.post(evaluationPath), owner);
  const pending = async (owner = 0) => (await auth(api.get('/reminders/pending'), owner).expect(200)).body.data.groups;
  const entry = (amount, occurredOn, direction = 'expense', owner = 0, key = ledgerKey()) =>
    withKey(auth(api.post('/ledger/entries'), owner), key).send({ amount, occurredOn, direction });
  const budget = (period, start, amount, expectedVersion = 0, owner = 0) =>
    withKey(auth(api.put('/budgets'), owner)).send({ period, start, amount, expectedVersion }).expect(200);
  const setPreferences = async (changes, owner = 0) => {
    const path = '/reminders/preferences';
    const current = (await auth(api.get(path), owner).expect(200)).body.data;
    await auth(api.put(path), owner).send({ ...current, ...changes }).expect(200);
  };
  const titles = (groups) => groups.flatMap(({ items }) => items.map(({ title }) => title)).sort();

  await check('每日入账状态按账号鉴权，补录、编辑、删除与原键重放保持首次入账时间', async () => {
    await api.get(dailyPath).expect(401);
    await api.post(evaluationPath).expect(401);
    await auth(api.get(`${dailyPath}?userId=another`)).expect(400);
    await auth(api.post(`${evaluationPath}?period=month`)).expect(400);
    await evaluate().send({ userId: 'another' }).expect(400);
    assert.equal(await status(), null);
    const key = ledgerKey(), date = '2026-01-02';
    await entry('0', date).expect(400);
    assert.equal(await status(), null);
    const created = (await entry('12.30', date, 'expense', 0, key).expect(201)).body.data;
    assert.equal(created.occurredOn, date);
    assert.notEqual(created.createdAt.slice(0, 10), date);
    assert.equal(await status(), created.createdAt);
    const path = `/ledger/entries/${created.id}`;
    await withKey(auth(api.patch(path))).send({ version: 1, note: '测试修改' }).expect(200);
    assert.equal((await entry('12.30', date, 'expense', 0, key).expect(201)).body.data.createdAt, created.createdAt);
    await withKey(auth(api.delete(path))).set('X-Ledger-Version', '2').expect(200);
    assert.equal(await status(), created.createdAt);
    assert.equal(await status(1), null);
  });

  await check('分期首次入账、真实导入及空确认的入账状态', async () => {
    const installment = (await withKey(auth(api.post('/ledger/installments'))).send({
      totalAmount: '100', periodCount: 2, firstOccurredOn: '2026-01-31',
    }).expect(201)).body.data;
    const first = (await auth(api.get(`/ledger/entries/${installment.entries[0].id}`)).expect(200)).body.data;
    assert.equal(await status(), first.createdAt);

    const upload = async () => (await withKey(auth(api.post('/imports'), 1))
      .set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .send(zip(workbook({ rows: [ROW] }))).expect(201)).body.data;
    const preview = await upload();
    assert.equal(await status(1), null);
    const patched = (await withKey(auth(api.patch(`/imports/${preview.id}/rows/0`), 1)).send({
      version: preview.version, source: { sheet: '微信明细', row: 2 }, decision: 'skip',
    }).expect(200)).body.data;
    await withKey(auth(api.post(`/imports/${preview.id}/confirm`), 1)).send({ version: patched.version })
      .expect(409).expect((response) => assert.equal(response.body.error.code, 'IMPORT_NOTHING_SELECTED'));
    assert.equal(await status(1), null);

    const accepted = await upload();
    const key = ledgerKey();
    const confirm = () => withKey(auth(api.post(`/imports/${accepted.id}/confirm`), 1), key)
      .send({ version: accepted.version }).expect(201);
    const receipt = (await confirm()).body.data;
    assert.equal(receipt.entries.length, 1);
    const imported = (await auth(api.get(`/ledger/entries/${receipt.entries[0].entryId}`), 1).expect(200)).body.data;
    assert.equal(imported.source, 'wechat');
    assert.equal(await status(1), imported.createdAt);
    assert.deepEqual((await confirm()).body.data, receipt);
    assert.equal(await status(1), imported.createdAt);
  });

  await check('预算以整数分检测 80%、100%、120%，并发与确认后重试防重', async () => {
    clock.now = new Date('2026-11-29T15:59:59.999Z');
    await setPreferences({ customBudgetPercent: 120 });
    await budget('week', '2026-11-23', '1000');
    await budget('month', '2026-11-01', '1000');
    await entry('799.99', '2026-11-23').expect(201);
    await entry('5000', '2026-11-23', 'income').expect(201);
    await entry('1000', '2026-12-01').expect(201);
    assert.deepEqual((await evaluate().expect(200)).body.data, { evaluated: true });
    assert.deepEqual(await pending(), []);

    await entry('0.01', '2026-11-23').expect(201);
    assert.deepEqual(await pending(), []);
    await Promise.all([evaluate().expect(200), evaluate().expect(200)]);
    const reached = await pending();
    assert.deepEqual(reached.map(({ group }) => group), ['week_budget', 'month_budget']);
    assert.deepEqual(titles(reached), ['周预算达到 80%', '月预算达到 80%']);
    assert.match(reached[0].items[0].detail, /2026-11-23/);
    assert.match(reached[1].items[0].detail, /2026-11-01/);
    assert.deepEqual(await pending(1), []);

    const ids = [reached[0].items[0].id];
    const confirmation = '/reminders/groups/week_budget/confirmation';
    await auth(api.put(confirmation), 1).send({ ids }).expect(404);
    await auth(api.put(confirmation)).send({ ids }).expect(200);
    await evaluate().expect(200);
    assert.deepEqual(titles(await pending()), ['月预算达到 80%']);

    await entry('199.99', '2026-11-23').expect(201);
    await evaluate().expect(200);
    assert.deepEqual(titles(await pending()), ['月预算达到 80%']);
    await entry('0.01', '2026-11-23').expect(201);
    await evaluate().expect(200);
    assert.deepEqual(titles(await pending()), ['周预算达到 100%', '月预算达到 100%', '月预算达到 80%']);
    await entry('200', '2026-11-29').expect(201);
    await evaluate().expect(200);
    assert.deepEqual(titles(await pending()), [
      '周预算达到 100%', '周预算达到 120%', '月预算达到 100%', '月预算达到 120%', '月预算达到 80%',
    ]);
    await setPreferences({ customBudgetPercent: 125 });
    assert.equal(titles(await pending()).some((title) => title.endsWith('120%')), false);
  });

  await check('预算周期以北京时间切换，零预算与关闭开关不生成百分比预警', async () => {
    const path = '/reminders/groups/week_budget/deferral';
    await auth(api.put(path)).send({ businessDay: '2026-11-29' }).expect(200);
    assert.equal((await pending()).some(({ group }) => group === 'week_budget'), false);
    clock.now = new Date('2026-11-29T16:00:00.000Z');
    await budget('week', '2026-11-30', '1000');
    await evaluate().expect(200);
    let groups = await pending();
    const week = groups.find(({ group }) => group === 'week_budget');
    assert.ok(week.items.some(({ title, detail }) => title === '周预算达到 80%' && detail.includes('2026-11-30')));

    clock.now = new Date('2026-11-30T16:00:00.000Z');
    await budget('month', '2026-12-01', '0');
    await evaluate().expect(200);
    groups = await pending();
    assert.equal(groups.find(({ group }) => group === 'month_budget').items.length, 2);
    await budget('month', '2026-12-01', '1000', 1);
    await setPreferences({ budgetEnabled: false });
    await evaluate().expect(200);
    assert.deepEqual(await pending(), []);
    await setPreferences({ budgetEnabled: true });
    assert.equal((await pending()).find(({ group }) => group === 'month_budget').items.length, 2);
    await evaluate().expect(200);
    const month = (await pending()).find(({ group }) => group === 'month_budget');
    assert.equal(month.items.length, 4);
    assert.equal(month.items.filter(({ detail }) => detail.includes('2026-12-01')).length, 2);
  });

  await check('预算提醒一组写入失败时两组都保留原状，记账可继续，重试可恢复', async () => {
    await budget('week', '2026-11-30', '1000', 0, 1);
    await budget('month', '2026-12-01', '1000', 0, 1);
    await entry('800', '2026-12-01', 'expense', 1).expect(201);
    await instance.query(db, `CREATE TRIGGER issue102_fail_month BEFORE INSERT ON reminder_events FOR EACH ROW
      BEGIN
        IF NEW.reminder_group = 'month_budget' THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture failure';
        END IF;
      END`);
    try {
      await evaluate(1).expect(503).expect((response) => assert.equal(response.body.error.code, 'SERVICE_UNAVAILABLE'));
      assert.deepEqual(await pending(1), []);
      await entry('1', '2026-12-01', 'income', 1).expect(201);
    } finally {
      await instance.query(db, 'DROP TRIGGER issue102_fail_month');
    }
    await evaluate(1).expect(200);
    assert.deepEqual(titles(await pending(1)), ['周预算达到 80%', '月预算达到 80%']);
  });
}
