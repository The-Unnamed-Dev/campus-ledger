import assert from 'node:assert/strict';
import { ledgerId, ledgerKey } from './ledger-fixture.mjs';
import { withPlannedExpenseApi } from './planned-expense-migration.mjs';

const subscriptions = '/subscriptions';
const plans = '/planned-expenses';

export async function softDeleteHttpChecks({ root, instance, check }) {
  await withPlannedExpenseApi({ root, instance }, async ({ api, auth, users, db, day }) => {
    const owner = users[0].id;
    const query = (sql, params) => instance.query(db, sql, params);
    const post = (path, body, user = 0) => api.post(path).set(auth(user)).send(body);
    const get = async (path) => (await api.get(path).set(auth()).expect(200)).body.data;
    const remove = (path, version, user = 0) => post(`${path}/delete`, { version }, user);
    const confirm = (group, ids) => api.put(`/reminders/groups/${group}/confirmation`).set(auth()).send({ ids });
    const pending = async (group) => (await get('/reminders/pending')).groups.find((g) => g.group === group)?.items ?? [];
    const progress = async () => (await api.get('/budgets?period=month&start=2026-11-01').set(auth())
      .set('x-budget-include-planned', 'true').expect(200)).body.data.progress;
    const plan = (offset = 1) => ({ id: ledgerId(), name: '教材', amount: '299.00', plannedOn: day(offset) });
    const sub = () => ({ id: ledgerId(), name: '视频会员', amount: '15.00', nextRenewalOn: day(1), cycle: 'monthly' });

    await api.put('/budgets').set(auth()).set('Idempotency-Key', ledgerKey())
      .send({ period: 'month', start: '2026-11-01', amount: '1000.00', expectedVersion: 0 }).expect(200);

    for (const [base, group, draft, header, evaluate] of [
      [subscriptions, 'subscription', sub(), 'x-subscription-version', 'subscription-reminders'],
      [plans, 'planned_expense', plan(), 'x-planned-expense-version', 'planned-expenses'],
    ]) {
      const path = `${base}/${draft.id}`;
      await check(`${group}：归属、撤回失败整笔回滚、并发删除与原请求重试`, async () => {
        const first = (await post(base, draft).expect(201)).body.data;
        const events = await pending(group);
        assert.equal(events.length, 1);
        const original = await progress();
        if (base === plans) assert.equal(original.allocation.planned, '299.00');
        await api.post(`${path}/delete`).send({ version: 1 }).expect(401);
        await post(`${path}/delete?version=1`, { version: 1 }).expect(400);
        await post(`${path}/delete`, { version: '1' }).expect(400);
        await remove(path, 1, 1).expect(404);
        const conflict = await remove(path, 2).expect(409);
        assert.equal(conflict.body.error.code, `${group.toUpperCase()}_VERSION_CONFLICT`);

        await query(`CREATE TRIGGER fail_withdraw BEFORE DELETE ON ${group}_reminder_events FOR EACH ROW
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture failure'`);
        try {
          await remove(path, 1).expect(503);
          assert.deepEqual((await get(base)).items, [first]);
          assert.deepEqual(await pending(group), events);
          assert.deepEqual(await progress(), original);
        } finally {
          await query('DROP TRIGGER fail_withdraw');
        }
        const results = await Promise.all([remove(path, 1).expect(200), remove(path, 1).expect(200)]);
        for (const result of results) assert.deepEqual(result.body.data, { deleted: true, version: 2 });
        assert.deepEqual((await remove(path, 2).expect(200)).body.data, results[0].body.data);
        await remove(path, 3).expect(409);
        await remove(path, 1, 1).expect(404);
        await api.patch(path).set(auth()).send({ version: 2, name: '重新启用' }).expect(404);
        await api.delete(path).set(auth()).set(header, '2').expect(404);
        if (base === plans) await post(`${path}/convert`, { version: 2 }).expect(404);
        assert.deepEqual((await post(base, draft).expect(200)).body.data, first);
        await post(base, { ...draft, name: '异载荷' }).expect(409);
        assert.deepEqual((await get(base)).items, []);
        await confirm(group, [events[0].id]).expect(404);
        await api.post(`/reminders/${evaluate}/evaluate`).set(auth()).expect(200);
        assert.deepEqual(await pending(group), []);
        assert.deepEqual(await query(`SELECT id FROM ${group}_reminder_events WHERE user_id=?`, [owner]), []);
        const after = await progress();
        assert.equal(after.spent, '0.00');
        assert.equal(after.allocation.planned, '0.00');
        assert.equal(after.allocation.remaining, '1000.00');
      });

      await check(`${group}：已确认历史可重放，旧 DELETE 保留列表项，删除保留原取消时间`, async () => {
        const next = { ...draft, id: ledgerId() };
        const target = `${base}/${next.id}`;
        await post(base, next).expect(201);
        const [event] = await pending(group);
        await confirm(group, [event.id]).expect(200);
        const version = base === plans ? 1 : 2;
        await api.delete(target).set(auth()).set(header, String(version)).expect(200);
        assert.equal((await get(base)).items[0].version, version + 1);
        const read = () => query(base === plans
          ? 'SELECT canceled_at, status FROM planned_expenses WHERE user_id=? AND id=?'
          : 'SELECT canceled_at, enabled FROM subscriptions WHERE user_id=? AND id=?', [owner, next.id]);
        const before = await read();
        assert.ok(before[0].canceled_at);
        await remove(target, version).expect(409);
        await remove(target, version + 1).expect(200);
        assert.deepEqual(await read(), before);
        await confirm(group, [event.id]).expect(200);
        assert.deepEqual((await get(base)).items, []);
        if (base === plans) await post(`${target}/convert`, { version }).expect(404);
      });
    }

    await check('防御性过滤：即使状态列与删除标记不一致，已删行也不能占用预算或重新生成提醒', async () => {
      // 在隔离库中模拟只认识旧状态的写入方。保留删除时间，单独验证各查询的过滤条件。
      await query('UPDATE subscriptions SET enabled=1,canceled_at=NULL WHERE user_id=? AND deleted_at IS NOT NULL', [owner]);
      await query(`UPDATE planned_expenses SET status='planned',canceled_at=NULL
        WHERE user_id=? AND status='canceled' AND deleted_at IS NOT NULL`, [owner]);
      for (const category of ['subscription-reminders', 'planned-expenses']) {
        const result = await api.post(`/reminders/${category}/evaluate`).set(auth()).expect(200);
        assert.equal(result.body.data.created, 0);
      }
      assert.deepEqual((await get(subscriptions)).items, []);
      assert.deepEqual((await get(plans)).items, []);
      assert.deepEqual(await pending('planned_expense'), []);
      assert.deepEqual(await pending('subscription'), []);
      assert.equal((await progress()).allocation.planned, '0.00');
    });

    await check('已转换计划：删除不动账目、回执和历史关联，账目另行删除后不能重复入账', async () => {
      const draft = plan();
      const path = `${plans}/${draft.id}`;
      await post(plans, draft).expect(201);
      const convert = () => post(`${path}/convert`, { version: 1, amount: '189.90' });
      const receipt = (await convert().expect(200)).body.data;
      const entries = () => query('SELECT * FROM ledger_entries WHERE user_id=?', [owner]);
      const before = await entries();
      assert.equal(before.length, 1);
      assert.equal(before[0].id, receipt.entry.id);
      const allocation = await progress();
      assert.equal(allocation.spent, '189.90');
      assert.equal(allocation.allocation.planned, '0.00');
      await remove(path, 2).expect(200);
      assert.deepEqual(await entries(), before);
      assert.deepEqual(await progress(), allocation);
      assert.deepEqual((await get(plans)).items, []);
      assert.deepEqual((await convert().expect(200)).body.data, receipt);
      const conflict = await post(`${path}/convert`, { version: 1 }).expect(409);
      assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
      await api.delete(`/ledger/entries/${receipt.entry.id}`).set(auth())
        .set('Idempotency-Key', ledgerKey()).set('x-ledger-version', '1').expect(200);
      const gone = await convert().expect(409);
      assert.equal(gone.body.error.code, 'IDEMPOTENCY_RESULT_UNAVAILABLE');
      assert.deepEqual(await entries(), []);
      const [stored] = await query('SELECT * FROM planned_expenses WHERE user_id=? AND id=?', [owner, draft.id]);
      assert.equal(stored.converted_entry_id, receipt.entry.id);
      assert.equal(stored.status, 'converted');
      assert.ok(stored.deleted_at && stored.convert_request_hash);
    });

    await check('计划分页跳过已删行，删除游标所在行也能读到后续计划，同 ID 他人计划不受影响', async () => {
      const drafts = [plan(0), plan(1), plan(2)];
      for (const draft of drafts) await post(plans, draft).expect(201);
      await post(plans, drafts[1], 1).expect(201);
      const page = await get(plans + '?limit=1');
      assert.equal(page.items[0].id, drafts[0].id);
      for (const { id } of drafts.slice(0, 2)) await remove(`${plans}/${id}`, 1).expect(200);
      const next = await get(`${plans}?limit=1&cursor=${encodeURIComponent(page.nextCursor)}`);
      assert.deepEqual(next.items.map((item) => item.id), [drafts[2].id]);
      assert.equal(next.nextCursor, null);
      const peer = (await api.get(plans).set(auth(1)).expect(200)).body.data.items;
      assert.deepEqual(peer.map((item) => item.id), [drafts[1].id]);
      assert.equal((await progress()).allocation.planned, '299.00');
    });

    await check('计划删除与转换并发只产生一个终态，只有转换成功才出现账目', async () => {
      const draft = plan();
      await post(plans, draft).expect(201);
      const path = `${plans}/${draft.id}`;
      const [deleted, converted] = await Promise.all([remove(path, 1), post(`${path}/convert`, { version: 1 })]);
      const entries = await query('SELECT id FROM ledger_entries WHERE user_id=?', [owner]);
      if (deleted.status === 200) {
        assert.equal(converted.status, 404);
        assert.deepEqual(entries, []);
      } else {
        assert.equal(deleted.status, 409);
        assert.equal(converted.status, 200);
        assert.deepEqual(entries.map((entry) => entry.id), [converted.body.data.entry.id]);
      }
      assert.equal((await progress()).allocation.planned, '299.00');
    });
  });
}
