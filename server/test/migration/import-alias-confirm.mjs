import assert from 'node:assert/strict';
import { ledgerKey } from './ledger-fixture.mjs';

/** #68 + #67: confirm the merchant the user reviewed; never re-match mutable aliases at confirmation. */
export async function aliasConfirmChecks({ peer, prisma, instance, database, users, tokens, upload, read, patch, row, file, check, confirm }) {
  const raw = '入账联调原商户', firstAlias = '入账快照一期', secondAlias = '入账快照二期';
  const source = { sheet: '微信明细', row: 2 };
  const fresh = async ordinal => (await upload(file([row(ordinal, { 2: raw })])).expect(201)).body.data.id;
  const save = (batch, version, merchant) => patch(batch, 0, { version, source, corrections: { merchant }, saveMerchantAlias: true }).expect(200);
  const include = (batch, corrections) => patch(batch, 0, { version: 2, source, decision: 'include',
    ...(corrections === undefined ? {} : { corrections }) }).expect(200);
  const sourceOf = async batchId => (await prisma.importRow.findUniqueOrThrow({ where: { batchId_ordinal: { batchId, ordinal: 0 } } })).sourceKey;
  const entryOf = receipt => prisma.ledgerEntry.findUniqueOrThrow({ where: { id: receipt.entries[0].entryId } });
  const counts = async () => ({ entries: await prisma.ledgerEntry.count(), evidence: await prisma.importSourceEvidence.count() });
  let seed, oldBatch, newBatch;

  await check('别名确认：覆盖映射不替换已预览商户，真实入账和来源证据采用原快照', async () => {
    seed = await fresh(9100); await save(seed, 2, firstAlias);
    oldBatch = await fresh(9101);
    const oldView = await read(oldBatch), oldSource = await sourceOf(oldBatch);
    assert.equal(oldView.confirmationAvailable, true);
    assert.deepEqual(oldView.rows[0].review.merchantAlias, { merchant: firstAlias, version: 1 });
    await save(seed, 3, secondAlias);
    assert.deepEqual(await read(oldBatch), oldView);
    newBatch = await fresh(9102);
    assert.deepEqual((await read(newBatch)).rows[0].review.merchantAlias, { merchant: secondAlias, version: 2 });
    await include(oldBatch);
    const key = ledgerKey(), receipt = (await confirm(oldBatch, 3, key).expect(201)).body.data;
    assert.equal(receipt.entries.length, 1);
    const entry = await entryOf(receipt);
    assert.equal(entry.merchant, firstAlias); assert.equal(entry.source, 'wechat');
    const evidence = await prisma.importSourceEvidence.findUniqueOrThrow({ where: { id: receipt.entries[0].evidenceId } });
    assert.equal(evidence.sourceKey, oldSource); assert.equal(evidence.sourceType, 'wechat');
    assert.equal(evidence.entryId, entry.id); assert.equal(evidence.userId, users[0].id);
    assert.equal(await prisma.importRow.count({ where: { batchId: oldBatch } }), 0);
    const before = await counts();
    assert.deepEqual((await confirm(oldBatch, 3, key, tokens[0], peer).expect(201)).body.data, receipt);
    assert.deepEqual(await counts(), before);
    console.log('EFFECT ' + JSON.stringify({ step: 'confirmed-old-snapshot', previewMerchant: firstAlias,
      currentAlias: secondAlias, storedMerchant: entry.merchant, sourceEvidencePreserved: evidence.sourceKey === oldSource, replayedOnce: true }));
  });

  await check('别名确认：新上传使用新快照，用户本次修正及显式清空优先', async () => {
    await include(newBatch);
    const current = (await confirm(newBatch, 3).expect(201)).body.data;
    assert.equal((await entryOf(current)).merchant, secondAlias);
    for (const [ordinal, merchant] of [[9103, '用户本次名称'], [9104, null]]) {
      const batch = await fresh(ordinal), identity = await sourceOf(batch);
      await include(batch, { merchant });
      const receipt = (await confirm(batch, 3).expect(201)).body.data;
      assert.equal((await entryOf(receipt)).merchant, merchant);
      assert.equal((await prisma.importSourceEvidence.findUniqueOrThrow({ where: { id: receipt.entries[0].evidenceId } })).sourceKey, identity);
    }
    console.log('EFFECT ' + JSON.stringify({ step: 'confirmed-priority', newSnapshotMerchant: secondAlias, correctionWins: true, explicitNullWins: true }));
  });

  await check('别名确认：旧版本 2 批次仍能确认，不能用当前别名替换旧解析商户', async () => {
    const legacy = await fresh(9105);
    await instance.query(database, "UPDATE import_batches SET summary=JSON_SET(summary,'$.stagingVersion',2) WHERE id=?", [legacy]);
    await instance.query(database, 'UPDATE import_rows SET alias_key=NULL,alias_merchant=NULL,alias_version=NULL WHERE batch_id=?', [legacy]);
    const view = await read(legacy);
    assert.equal(view.confirmationAvailable, true); assert.equal(view.rows[0].review.merchantAlias, null);
    await include(legacy);
    const receipt = (await confirm(legacy, 3).expect(201)).body.data;
    assert.equal((await entryOf(receipt)).merchant, raw);
  });

  await check('别名确认：写账故障整体回滚，映射再次变化后原键恢复仍使用已预览快照', async () => {
    const batch = await fresh(9106); await include(batch);
    const before = await read(batch), beforeCounts = await counts(), key = ledgerKey();
    await instance.query(database, "CREATE TRIGGER alias_confirm_failure BEFORE INSERT ON ledger_entries FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture'");
    try { await confirm(batch, 3, key).expect(503); }
    finally { await instance.query(database, 'DROP TRIGGER alias_confirm_failure'); }
    assert.deepEqual(await counts(), beforeCounts); assert.deepEqual(await read(batch), before);
    assert.equal(await prisma.importOperation.count({ where: { batchId: batch, operation: 'confirm' } }), 0);
    await save(seed, 4, '映射后续三期');
    const receipt = (await confirm(batch, 3, key, tokens[0], peer).expect(201)).body.data;
    assert.equal((await entryOf(receipt)).merchant, secondAlias);
    assert.deepEqual((await confirm(batch, 3, key).expect(201)).body.data, receipt);
    console.log('EFFECT ' + JSON.stringify({ step: 'confirm-rollback-recovery', storedMerchant: secondAlias,
      laterAlias: '映射后续三期', partialWrite: false }));
  });
}
