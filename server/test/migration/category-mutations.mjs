import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import request from 'supertest';

const key = () => randomBytes(24).toString('base64url');
const missing = '0'.repeat(32);

export async function categoryMutationChecks({ check, app, prisma, sessions, instance, database, post, get, tokenA, tokenB, userId }) {
  const http = (method, path, token, requestKey) => request(app.getHttpServer())[method](path)
    .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', requestKey).timeout(10000);
  const edit = (id, body, requestKey = key(), token = tokenA) => http('patch', `/categories/${id}`, token, requestKey).send(body);
  const remove = (id, requestKey = key(), token = tokenA) => http('delete', `/categories/${id}`, token, requestKey);
  const record = (id) => http('post', '/ledger/entries', tokenA, key())
    .send({ amount: '12.30', direction: 'expense', categoryId: id, occurredOn: '2026-11-03' });
  const create = async (name, requestKey = key()) => {
    const response = await post(tokenA, { name, icon: 'food', direction: 'expense' }, requestKey);
    assert.equal(response.status, 201);
    return response.body.data;
  };
  const error = (response, status, code) => {
    assert.equal(response.status, status, JSON.stringify(response.body));
    assert.equal(response.body.error.code, code);
  };

  await check('分类编辑、删除、原操作重放及创建回执隔离（真实 HTTP/MySQL）', async () => {
    const createKey = key(), mutationKey = key();
    const initial = await create('测试分类', createKey);
    const other = await create('另一目标');
    const edited = await edit(initial.id, { name: '  轻食 Cafe\u0301  ', icon: 'shopping' }, mutationKey);
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.deepEqual(edited.body.data, { ...initial, name: '轻食 Café', icon: 'shopping', updatedAt: edited.body.data.updatedAt });
    const updated = (await get(tokenA)).body.data.find((row) => row.id === initial.id);
    assert.deepEqual(updated, edited.body.data);
    assert.deepEqual((await edit(initial.id, { icon: 'shopping', name: '轻食 Café' }, mutationKey)).body, edited.body);
    error(await edit(initial.id, { name: '异载荷' }, mutationKey), 409, 'IDEMPOTENCY_CONFLICT');
    error(await edit(other.id, { icon: 'shopping', name: '轻食 Café' }, mutationKey), 409, 'IDEMPOTENCY_CONFLICT');
    assert.deepEqual(await create('测试分类', createKey), initial);
    const removed = await remove(initial.id, mutationKey);
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body, { data: { id: initial.id, deleted: true } });
    assert.deepEqual((await remove(initial.id, mutationKey)).body, removed.body);
    error(await remove(other.id, mutationKey), 409, 'IDEMPOTENCY_CONFLICT');
    error(await remove(initial.id), 404, 'NOT_FOUND');
    error(await edit(initial.id, { name: '已删除' }), 404, 'NOT_FOUND');
    assert.deepEqual((await edit(initial.id, { name: '轻食 Café', icon: 'shopping' }, mutationKey)).body, edited.body);
    assert.deepEqual(await create('测试分类', createKey), initial);
    assert.ok((await get(tokenA)).body.data.every((row) => row.id !== initial.id));
    console.log('DEMO issue57=' + JSON.stringify({ before: initial, patch: edited.body, delete: removed.body, listedAfterDelete: false }));
  });

  await check('同名与并发重名、重复请求、他人和不存在资源安全隔离', async () => {
    const left = await create('并发候选一'), right = await create('并发候选二');
    const editMissing = await edit(missing, { icon: 'study' }, key(), tokenB);
    const deleteMissing = await remove(missing, key(), tokenB);
    error(editMissing, 404, 'NOT_FOUND'); error(deleteMissing, 404, 'NOT_FOUND');
    assert.deepEqual((await edit(left.id, { icon: 'study' }, key(), tokenB)).body, editMissing.body);
    assert.deepEqual((await remove(left.id, key(), tokenB)).body, deleteMissing.body);
    const results = await Promise.all([left, right].map((row) => edit(row.id, { name: '同名竞态' })));
    assert.deepEqual(results.map((row) => row.status).sort(), [200, 409]);
    error(results.find((row) => row.status === 409), 409, 'CATEGORY_NAME_CONFLICT');
    const winner = results.find((row) => row.status === 200).body.data.id;
    const loser = winner === left.id ? right.id : left.id;
    error(await edit(loser, { name: '同名竞态' }), 409, 'CATEGORY_NAME_CONFLICT');
    const shared = key();
    const duplicates = await Promise.all(Array.from({ length: 4 }, () => edit(winner, { icon: 'study' }, shared)));
    for (const response of duplicates) {
      assert.equal(response.status, 200); assert.deepEqual(response.body, duplicates[0].body);
    }
    const deletes = await Promise.all(Array.from({ length: 4 }, () => remove(loser, shared)));
    for (const response of deletes) {
      assert.equal(response.status, 200); assert.deepEqual(response.body, deletes[0].body);
    }
  });

  await check('回执写入失败时编辑和删除回滚，原键仍可安全重试', async () => {
    const initial = await create('写回执失败');
    const editKey = key(), deleteKey = key();
    const count = await prisma.categoryMutation.count();
    await instance.query(database, "CREATE TRIGGER category_mutation_failure BEFORE INSERT ON category_mutations FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic private receipt failure'");
    try {
      error(await edit(initial.id, { icon: 'study' }, editKey), 503, 'SERVICE_UNAVAILABLE');
      error(await remove(initial.id, deleteKey), 503, 'SERVICE_UNAVAILABLE');
      assert.deepEqual((await get(tokenA)).body.data.find((row) => row.id === initial.id), initial);
      assert.equal(await prisma.categoryMutation.count(), count);
    } finally { await instance.query(database, 'DROP TRIGGER category_mutation_failure'); }
    assert.equal((await edit(initial.id, { icon: 'study' }, editKey)).status, 200);
    assert.equal((await remove(initial.id, deleteKey)).status, 200);
  });

  await check('编辑与删除真实提交后确认丢失，原键找回已提交回执', async () => {
    const initial = await create('确认丢失'), editKey = key(), deleteKey = key();
    const count = await prisma.categoryMutation.count();
    const original = prisma.$transaction;
    const committed = [];
    prisma.$transaction = async (...args) => {
      const result = await original.apply(prisma, args);
      if (result?.id === initial.id && (result.icon === 'study' || result.deleted === true)) {
        committed.push(result); throw new Error('synthetic lost commit acknowledgement');
      }
      return result;
    };
    try {
      error(await edit(initial.id, { icon: 'study' }, editKey), 503, 'SERVICE_UNAVAILABLE');
      error(await remove(initial.id, deleteKey), 503, 'SERVICE_UNAVAILABLE');
    } finally { prisma.$transaction = original; }
    assert.equal(committed.length, 2);
    assert.equal(await prisma.categoryMutation.count(), count + 2);
    const editReplay = await edit(initial.id, { icon: 'study' }, editKey);
    const deleteReplay = await remove(initial.id, deleteKey);
    assert.equal(editReplay.status, 200); assert.deepEqual(editReplay.body.data, committed[0]);
    assert.equal(deleteReplay.status, 200); assert.deepEqual(deleteReplay.body.data, committed[1]);
    assert.equal(await prisma.categoryMutation.count(), count + 2);
  });

  await check('真实账目与删分类并发：记账先提交保住原账，删除先提交拒绝记账', async () => {
    const originalTransaction = prisma.$transaction, originalAuth = sessions.authenticate;
    async function overlap(first, second, isWinner) {
      const held = Promise.withResolvers(), release = Promise.withResolvers(), arrived = Promise.withResolvers();
      prisma.$transaction = (work, options) => originalTransaction.call(prisma, async (tx) => {
        const result = await work(tx);
        if (isWinner(result)) { held.resolve(); await release.promise; }
        return result;
      }, options);
      const pendingFirst = first().then((response) => response);
      let pendingSecond;
      try {
        assert.equal(await Promise.race([held.promise.then(() => true), pendingFirst.then(() => false)]), true);
        sessions.authenticate = async (token) => {
          arrived.resolve();
          return originalAuth.call(sessions, token);
        };
        pendingSecond = second().then((response) => response);
        assert.equal(await Promise.race([arrived.promise.then(() => true), pendingSecond.then(() => false)]), true);
        release.resolve();
        return await Promise.all([pendingFirst, pendingSecond]);
      } finally {
        release.resolve();
        await Promise.allSettled([pendingFirst, pendingSecond]);
        prisma.$transaction = originalTransaction; sessions.authenticate = originalAuth;
      }
    }

    const retained = await create('并发保留账目');
    const [saved, refused] = await overlap(() => record(retained.id), () => remove(retained.id),
      (result) => result?.categoryId === retained.id);
    assert.equal(saved.status, 201, JSON.stringify(saved.body)); error(refused, 409, 'CATEGORY_IN_USE');
    console.log('DEMO issue57-referenced=' + JSON.stringify(refused.body));
    await assert.rejects(instance.query(database, 'DELETE FROM categories WHERE id=?', [retained.id]),
      (failure) => failure.errno === 1451);
    assert.equal((await edit(retained.id, { icon: 'health' })).status, 200);
    const ledger = await prisma.ledgerEntry.findUniqueOrThrow({ where: { id: saved.body.data.id } });
    assert.equal(ledger.categoryId, retained.id); assert.equal(ledger.userId, userId);
    assert.equal(ledger.direction, 'expense'); assert.equal(ledger.amountMinor, 1230n);

    const removed = await create('并发先删分类');
    const count = await prisma.ledgerEntry.count();
    const [deleted, rejected] = await overlap(() => remove(removed.id), () => record(removed.id),
      (result) => result?.id === removed.id && result.deleted === true);
    assert.equal(deleted.status, 200); error(rejected, 400, 'CATEGORY_UNAVAILABLE');
    assert.equal(await prisma.category.count({ where: { id: removed.id } }), 0);
    assert.equal(await prisma.ledgerEntry.count(), count);
  });
}
