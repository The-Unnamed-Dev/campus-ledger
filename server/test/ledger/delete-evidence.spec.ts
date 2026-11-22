import { jest } from '@jest/globals';
import { PrismaLedgerTransaction } from '../../src/ledger/prisma-ledger.store.js';

const owner = 'a'.repeat(32);
const entryId = 'b'.repeat(32);
const now = new Date('2026-11-22T10:00:00.000Z');

describe('删除导入账目', () => {
  it('保留来源证据，同时清除关联批次的暂存和回执', async () => {
    const batchId = 'c'.repeat(32);
    const removeStaging = jest.fn(async () => ({ count: 1 }));
    const clearReceipts = jest.fn(async () => ({ count: 1 }));
    const deleteEvidence = jest.fn();
    const tx = {
      $queryRaw: async () => [{ id: entryId, version: 1 }],
      $executeRaw: async () => 1,
      importSourceEvidence: {
        findUnique: async () => ({ userId: owner, batchId }),
        delete: deleteEvidence,
      },
      importRow: { deleteMany: removeStaging },
      importOperation: { updateMany: clearReceipts },
    };
    const transaction = new PrismaLedgerTransaction(tx as never, {} as never);
    const result = await transaction.deleteEntry(owner, { entryId, clientVersion: 1 } as never, now);

    expect(result.deleted).toBe(true);
    expect(deleteEvidence).not.toHaveBeenCalled();
    expect(removeStaging).toHaveBeenCalledWith({ where: { batchId, userId: owner } });
    expect(clearReceipts).toHaveBeenCalledWith({ where: { batchId, userId: owner }, data: expect.objectContaining({ receiptExpiresAt: null }) });
  });
});
