/**
 * 删除账目时释放来源证据（本批新增行为）。
 *
 * 背景：重复判定查的是 importSourceEvidences 里的来源摘要，不是账本。若删除账目后证据仍在，
 * 用户误删账本之后再导入同一份账单，每一笔都会被判「疑似重复」，逐行点「保留并计入」才能入账。
 * 现在改为：删除账目即释放对应来源，让同一笔交易可以重新导入。
 *
 * 边界：只释放链尾。若仍有更高 occurrence 挂在这条证据上（用户 override 过），删除会破坏
 * #66 证据链的自引用外键，这种情形保留证据，维持原有行为。
 */
import { PrismaLedgerTransaction } from '../../src/ledger/prisma-ledger.store.js';

const owner = 'a'.repeat(32);
const entryId = 'b'.repeat(32);
const now = new Date('2026-11-22T10:00:00.000Z');

function harness(options: { chained: boolean }) {
  const released: string[] = [];
  const tx = {
    $queryRaw: async () => [{ id: entryId, version: 1 }],
    $executeRaw: async () => 1,
    importSourceEvidence: {
      findUnique: async () => ({ userId: owner, batchId: 'c'.repeat(32), sourceType: 'wechat',
        sourceKey: 'd'.repeat(64), occurrence: 0 }),
      findFirst: async () => (options.chained ? { id: 'e'.repeat(32) } : null),
      delete: async ({ where }: { where: { entryId: string } }) => { released.push(where.entryId); },
    },
    importRow: { deleteMany: async () => ({ count: 0 }) },
    importOperation: { updateMany: async () => ({ count: 0 }) },
    ledgerEntry: { findFirst: async () => null },
  };
  const transaction = new PrismaLedgerTransaction(tx as never, {} as never);
  return { transaction, released };
}

describe('删除账目时释放导入来源', () => {
  it('链尾证据随账目一起删除，同一笔交易可以重新导入', async () => {
    const { transaction, released } = harness({ chained: false });
    const result = await transaction.deleteEntry(owner, { entryId, clientVersion: 1 } as never, now);

    expect(result.deleted).toBe(true);
    expect(released).toEqual([entryId]);
  });

  it('有更高 occurrence 挂在链上时保留证据，不破坏证据链外键', async () => {
    const { transaction, released } = harness({ chained: true });
    const result = await transaction.deleteEntry(owner, { entryId, clientVersion: 1 } as never, now);

    expect(result.deleted).toBe(true);
    expect(released).toEqual([]);
  });
});
