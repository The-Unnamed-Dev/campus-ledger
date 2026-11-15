import { jest } from '@jest/globals';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import type { SessionService } from '../../src/auth/session.service.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { ImportPreviewService } from '../../src/imports/import-preview.service.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';

const identity = { userId: 'private-owner', sessionId: 'private-session' };
const secret = 'mysql://fixture-user:fixture-password@private-host/private-ledger';

describe('导入事务诊断', () => {
  it.each([['P1001', 'connection'], ['P2002', 'constraint'], ['P2024', 'timeout'], ['P2034', 'transaction'], ['P9999', 'prisma_known']])('Prisma 错误 %s 仅记录安全类别', async (code, category) => {
    const log = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const failure = new Prisma.PrismaClientKnownRequestError(`${secret} SQL private-row`, { code, clientVersion: 'test' });
    const prisma = { $transaction: async () => { throw failure; } };
    const service = new ImportPreviewService(prisma as unknown as PrismaService, {} as SessionService);
    try {
      await expect(service.get(identity, 'a'.repeat(32), 1, { offset: 0, limit: 10 })).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(log).toHaveBeenCalledWith(`IMPORT_TRANSACTION_FAILED operation=preview_read stage=begin category=${category}`);
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/fixture-password|private-row|private-host|SQL/);
    } finally { log.mockRestore(); }
  });
  it.each(['begin', 'authorize', 'operation', 'commit'] as const)('记录安全阶段 %s，外部响应和日志不泄漏异常', async (stage) => {
    const log = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const failure = new Error(`${secret} raw-row private-id private-key private-fingerprint`);
    const tx = { $queryRaw: async () => {
      if (stage === 'operation') throw failure;
      return [];
    }, importBatch: { findFirst: async () => ({ id: 'a'.repeat(32), state: 'expired', version: 1,
      createdAt: new Date('2026-01-01T00:00:00Z'), expiresAt: new Date('2026-01-02T00:00:00Z') }) } };
    const prisma = { $transaction: async (work: (value: typeof tx) => Promise<unknown>) => {
      if (stage === 'begin') throw failure;
      const result = await work(tx);
      if (stage === 'commit') throw failure;
      return result;
    } };
    const sessions = { authorizeWrite: async () => { if (stage === 'authorize') throw failure; } };
    const service = new ImportPreviewService(prisma as unknown as PrismaService, sessions as unknown as SessionService);
    try {
      let caught: unknown;
      try { await service.get(identity, 'a'.repeat(32), 1, { offset: 0, limit: 10 }); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(ServiceUnavailableException);
      expect(JSON.stringify(caught)).not.toContain(secret);
      expect(log).toHaveBeenCalledWith(`IMPORT_TRANSACTION_FAILED operation=preview_read stage=${stage} category=unexpected`);
      const logged = JSON.stringify(log.mock.calls);
      for (const sensitive of [secret, 'raw-row', 'private-id', 'private-key', 'private-fingerprint', 'private-owner', 'private-session']) {
        expect(logged).not.toContain(sensitive);
      }
    } finally { log.mockRestore(); }
  });
});
