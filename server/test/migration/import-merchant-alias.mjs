import assert from 'node:assert/strict';
import request from 'supertest';
import { ledgerKey } from './ledger-fixture.mjs';

/** #68: real HTTP, independent app instances and a real isolated MySQL; no confirmation API is fabricated. */
export async function merchantAliasChecks({ app, peer, prisma, instance, database, users, tokens, upload, read, patch, row, file, check, cleanup, aliasKeyOf }) {
  const source = (ordinal = 0) => ({ sheet: '微信明细', row: ordinal + 2 });
  const raw = ' ＡＢＣ　商户  门店 ', canonical = 'ABC 商户 门店';
  const sample = file([row(700, { 2: raw }), row(701, { 2: raw })]);
  const fresh = async (bytes = sample, token = tokens[0]) => (await upload(bytes, token).expect(201)).body.data.id;
  const save = (version, merchant) => ({ version, source: source(), corrections: { merchant }, saveMerchantAlias: true });
  const mapping = () => prisma.importMerchantAlias.findUnique({ where: { userId_sourceType_aliasKey: {
    userId: users[0].id, sourceType: 'wechat', aliasKey: aliasKeyOf(canonical) } } });
  const ledgerBefore = await prisma.ledgerEntry.findMany();
  const evidenceBefore = await prisma.importSourceEvidence.findMany();
  let first, matched, original, originalKey;

  await check('商户别名：只改本次不保存，首次保存与行修正原子返回，当前其他行不变', async () => {
    first = await fresh();
    const before = await read(first);
    assert.equal(before.summary.stagingVersion, 3);
    assert.equal(before.rows[0].review.merchantAlias, null);
    console.log('EFFECT ' + JSON.stringify({ step: 'before', merchant: before.rows[0].review.effective.merchant, alias: before.rows[0].review.merchantAlias }));
    await patch(first, 0, { version: 1, source: source(), corrections: { merchant: '仅本次商户' } }).expect(200);
    assert.equal(await mapping(), null);
    originalKey = ledgerKey();
    original = (await patch(first, 0, save(2, '学校食堂'), { key: originalKey }).expect(200)).body.data;
    assert.deepEqual(original.merchantAlias, { outcome: 'created', version: 1 });
    const after = await read(first);
    assert.equal(after.rows[0].review.effective.merchant, '学校食堂');
    assert.equal(after.rows[1].review.merchantAlias, null);
    assert.equal(after.rows[1].review.effective.merchant, before.rows[1].review.effective.merchant);
    console.log('EFFECT ' + JSON.stringify({ step: 'saved', result: original.merchantAlias, merchant: after.rows[0].review.effective.merchant,
      otherRow: after.rows[1].review.effective.merchant }));
    const alias = await mapping();
    assert.equal(alias.aliasKey, aliasKeyOf(canonical)); assert.equal(alias.merchant, '学校食堂');
    assert.equal(Object.hasOwn(alias, 'raw'), false);
  });

  await check('商户别名：后续上传规范化匹配，用户修正及显式清空优先，同值保存不增别名版本', async () => {
    matched = await fresh(file([row(702, { 2: canonical })]));
    const data = await read(matched);
    assert.deepEqual(data.rows[0].review.merchantAlias, { merchant: '学校食堂', version: 1 });
    assert.equal(data.rows[0].review.effective.merchant, '学校食堂');
    console.log('EFFECT ' + JSON.stringify({ step: 'next-upload', merchant: data.rows[0].review.effective.merchant, alias: data.rows[0].review.merchantAlias }));
    await patch(matched, 0, { version: 1, source: source(), corrections: { merchant: '临时名称' } }).expect(200);
    assert.equal((await read(matched)).rows[0].review.effective.merchant, '临时名称');
    await patch(matched, 0, { version: 2, source: source(), corrections: { merchant: null } }).expect(200);
    assert.equal((await read(matched)).rows[0].review.effective.merchant, null);
    await patch(matched, 0, { version: 3, source: source(), corrections: null }).expect(200);
    assert.equal((await read(matched)).rows[0].review.effective.merchant, '学校食堂');
    const unchanged = (await patch(matched, 0, save(4, '学校食堂')).expect(200)).body.data;
    assert.deepEqual(unchanged.merchantAlias, { outcome: 'unchanged', version: 1 });
    assert.equal((await mapping()).version, 1);
  });

  await check('商户别名：覆盖后原键重放首次结果，旧预览快照与来源身份不变', async () => {
    const old = await read(matched);
    const replaced = (await patch(first, 0, save(3, '校内食堂')).expect(200)).body.data;
    assert.deepEqual(replaced.merchantAlias, { outcome: 'replaced', version: 2 });
    assert.deepEqual((await patch(first, 0, save(2, '学校食堂'), { key: originalKey }).expect(200)).body.data, original);
    await patch(first, 0, { ...save(2, '学校食堂'), saveMerchantAlias: false }, { key: originalKey }).expect(409)
      .expect((res) => assert.equal(res.body.error.code, 'IDEMPOTENCY_CONFLICT'));
    const still = await read(matched);
    assert.deepEqual(still, old);
    const next = await fresh(file([row(702, { 2: canonical })]));
    assert.deepEqual((await read(next)).rows[0].review.merchantAlias, { merchant: '校内食堂', version: 2 });
    console.log('EFFECT ' + JSON.stringify({ step: 'replaced', result: replaced.merchantAlias, oldPreview: still.rows[0].review.merchantAlias,
      newPreview: (await read(next)).rows[0].review.merchantAlias }));
    const oldRow = await prisma.importRow.findUnique({ where: { batchId_ordinal: { batchId: matched, ordinal: 0 } } });
    const newRow = await prisma.importRow.findUnique({ where: { batchId_ordinal: { batchId: next, ordinal: 0 } } });
    assert.equal(newRow.sourceKey, oldRow.sourceKey);
  });

  await check('商户别名：本人/来源隔离与大小写区分，篡改归属和非法文本不写数据', async () => {
    const foreign = await fresh(sample, tokens[1]);
    assert.equal((await read(foreign, tokens[1])).rows[0].review.merchantAlias, null);
    await patch(first, 0, save(4, '越权'), { token: tokens[1] }).expect(404);
    const isolatedText = '来源隔离商户';
    await prisma.importMerchantAlias.create({ data: { userId: users[0].id, sourceType: 'alipay', aliasKey: aliasKeyOf(isolatedText),
      merchant: '不应匹配', version: 1, createdAt: new Date(), updatedAt: new Date() } });
    const isolated = await fresh(file([row(703, { 2: isolatedText }), row(704, { 2: 'abc 商户 门店' }), row(705, { 2: '/' })]));
    const before = await read(isolated);
    assert.equal(before.rows[0].review.merchantAlias, null); assert.equal(before.rows[1].review.merchantAlias, null);
    await patch(isolated, 2, { version: 1, source: source(2), corrections: { merchant: '修正' }, saveMerchantAlias: true }).expect(409)
      .expect((res) => assert.equal(res.body.error.code, 'MERCHANT_ALIAS_UNAVAILABLE'));
    for (const merchant of [null, '', ' ', '字'.repeat(101), 'a\nb', 'a\u0000b']) {
      await patch(isolated, 0, save(1, merchant)).expect(400);
    }
    await patch(isolated, 0, { version: 1, source: source(), saveMerchantAlias: true, decision: 'skip' }).expect(400);
    assert.deepEqual(await read(isolated), before);
  });

  await check('商户别名：两个实例首次并发保存同原文，只建一个映射并串行覆盖', async () => {
    const text = '并发首次商户', bytes = file([row(790, { 2: text })]);
    const a = await fresh(bytes), b = await fresh(bytes);
    const responses = await Promise.all([
      patch(a, 0, save(1, '首次甲'), { target: app }), patch(b, 0, save(1, '首次乙'), { target: peer }),
    ]);
    assert.deepEqual(responses.map((res) => res.status), [200, 200]);
    assert.deepEqual(responses.map((res) => res.body.data.merchantAlias.outcome).sort(), ['created', 'replaced']);
    assert.deepEqual(responses.map((res) => res.body.data.merchantAlias.version).sort(), [1, 2]);
    const aliases = await prisma.importMerchantAlias.findMany({ where: { userId: users[0].id, sourceType: 'wechat', aliasKey: aliasKeyOf(text) } });
    assert.equal(aliases.length, 1); assert.equal(aliases[0].version, 2);
  });

  await check('商户别名：跨实例不同批次并发覆盖串行递增，同键重试不再覆盖', async () => {
    const a = await fresh(), b = await fresh(), keys = [ledgerKey(), ledgerKey()];
    const responses = await Promise.all([
      patch(a, 0, save(1, '并发甲'), { key: keys[0], target: app }),
      patch(b, 0, save(1, '并发乙'), { key: keys[1], target: peer }),
    ]);
    assert.deepEqual(responses.map((res) => res.status), [200, 200]);
    assert.deepEqual(responses.map((res) => res.body.data.merchantAlias.version).sort(), [3, 4]);
    const final = await mapping(); assert.equal(final.version, 4);
    const winner = responses.findIndex((res) => res.body.data.merchantAlias.version === 4);
    assert.equal(final.merchant, winner === 0 ? '并发甲' : '并发乙');
    const retry = await patch(a, 0, save(1, '并发甲'), { key: keys[0], target: peer }).expect(200);
    assert.deepEqual(retry.body.data, responses[0].body.data); assert.equal((await mapping()).version, 4);
  });

  await check('商户别名：别名写入故障整体回滚，原键重试可恢复；提交后响应丢失不重复覆盖', async () => {
    const batch = await fresh(), key = ledgerKey(), before = await read(batch), aliasBefore = await mapping();
    await instance.query(database, "CREATE TRIGGER alias_failure BEFORE UPDATE ON import_merchant_aliases FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture'");
    try { await patch(batch, 0, save(1, '失败不得保存'), { key }).expect(503); }
    finally { await instance.query(database, 'DROP TRIGGER alias_failure'); }
    assert.deepEqual(await read(batch), before); assert.deepEqual(await mapping(), aliasBefore);
    const recovered = (await patch(batch, 0, save(1, '安全恢复'), { key }).expect(200)).body.data;
    assert.deepEqual(recovered.merchantAlias, { outcome: 'replaced', version: 5 });
    // Drop the result after the actual transaction committed, the same uncertainty a client timeout presents.
    const service = app.get((await import('../../dist/imports/import-preview.service.js')).ImportPreviewService);
    const { SessionService } = await import('../../dist/auth/session.service.js');
    const identity = await app.get(SessionService).authenticate(tokens[0]);
    const real = prisma.$transaction.bind(prisma); let injected = false;
    prisma.$transaction = async (...args) => {
      const result = await real(...args);
      if (!injected) { injected = true; throw new Error('fixture: committed response lost'); }
      return result;
    };
    const unknownKey = ledgerKey();
    try {
      await assert.rejects(service.updateRow(identity, batch, 0, unknownKey, save(2, '响应丢失')),
        (error) => error.getStatus() === 503);
    } finally { prisma.$transaction = real; }
    const replay = (await patch(batch, 0, save(2, '响应丢失'), { key: unknownKey, target: peer }).expect(200)).body.data;
    assert.deepEqual(replay.merchantAlias, { outcome: 'replaced', version: 6 });
    assert.equal((await mapping()).version, 6);
  });

  await check('商户别名：旧审阅批次可继续修正，取消/到期清理不删除映射，全程不写账目或来源证据', async () => {
    const legacy = await fresh();
    await instance.query(database, "UPDATE import_batches SET summary=JSON_SET(summary,'$.stagingVersion',2) WHERE id=?", [legacy]);
    await instance.query(database, 'UPDATE import_rows SET alias_key=NULL,alias_merchant=NULL,alias_version=NULL WHERE batch_id=?', [legacy]);
    await patch(legacy, 0, { version: 1, source: source(), corrections: { merchant: '旧批次修正' } }).expect(200);
    await patch(legacy, 0, save(2, '旧批次不能保存')).expect(409)
      .expect((res) => assert.equal(res.body.error.code, 'MERCHANT_ALIAS_UNAVAILABLE'));
    const before = await mapping();
    await request(app.getHttpServer()).post(`/imports/${first}/cancel`).set('Authorization', `Bearer ${tokens[0]}`)
      .set('Idempotency-Key', ledgerKey()).send({ version: 4 }).expect(201);
    await prisma.importBatch.update({ where: { id: matched }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await cleanup.run();
    assert.equal(await prisma.importRow.count({ where: { batchId: { in: [first, matched] } } }), 0);
    assert.deepEqual(await mapping(), before);
    assert.deepEqual(await prisma.ledgerEntry.findMany(), ledgerBefore);
    assert.deepEqual(await prisma.importSourceEvidence.findMany(), evidenceBefore);
  });
}
