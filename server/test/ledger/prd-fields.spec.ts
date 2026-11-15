import { BadRequestException } from '@nestjs/common';
import {
  LEDGER_SCENES, normalizeCreateRequest, parseCreateEntry,
  type NormalizedCreateEntry,
} from '../../src/ledger/create-entry.dto.js';
import { normalizeEditEntry, parseEditEntry } from '../../src/ledger/edit-entry.dto.js';
import {
  fingerprintCreateEntry, fingerprintCreateEntryV2, fingerprintEditEntry,
} from '../../src/ledger/ledger-idempotency.js';
import { LedgerProblem } from '../../src/ledger/ledger-problem.js';
import { present, validLedgerReceiptFields } from '../../src/ledger/prisma-ledger.store.js';

const valid = { amount: '18.00', direction: 'expense', occurredOn: '2026-11-03' };
const income = { amount: '18.00', direction: 'income', occurredOn: '2026-11-03' };
const base: NormalizedCreateEntry = {
  amountMinor: 1800n, direction: 'expense', categoryId: null, occurredOn: '2026-11-03',
  merchant: null, note: null, scene: null,
};

function capture(action: () => unknown): unknown {
  try { action(); return undefined; } catch (error) { return error; }
}

describe('PRD 餐饮场景与来源字段的写入边界', () => {
  it.each(LEDGER_SCENES)('支出账目接受合法场景 %s 并带入规范化载荷', (scene) => {
    const dto = parseCreateEntry({ ...valid, scene });
    expect(normalizeCreateRequest(dto, new Date('2026-11-03T12:00:00.000Z')).entry.scene).toBe(scene);
  });
  it.each(['堂食', 'DINE_IN', 'dine_in ', 1, {}, ['takeout']])('拒绝非法场景值 %p', (scene) => {
    const error = capture(() => parseCreateEntry({ ...valid, scene }));
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toMatchObject({ code: 'INVALID_REQUEST' });
  });
  it('收入账目带场景返回 INVALID_SCENE，不带场景仍可创建', () => {
    const error = capture(() => parseCreateEntry({ ...income, scene: 'takeout' }));
    expect(error).toBeInstanceOf(LedgerProblem);
    expect((error as LedgerProblem).code).toBe('INVALID_SCENE');
    expect(parseCreateEntry({ ...income, scene: null }).scene).toBeNull();
  });
  it('客户端伪造 source 字段一律拒绝，服务端不接受来源写入', () => {
    for (const source of ['wechat', 'manual', null]) {
      const error = capture(() => parseCreateEntry({ ...valid, source }));
      expect(error).toBeInstanceOf(LedgerProblem);
      expect((error as LedgerProblem).code).toBe('INVALID_REQUEST');
    }
  });
  it('场景可省略、可显式清空，规范化后都是无场景', () => {
    expect(normalizeCreateRequest(parseCreateEntry(valid), new Date()).entry.scene).toBeNull();
    expect(normalizeCreateRequest(parseCreateEntry({ ...valid, scene: null }), new Date()).entry.scene).toBeNull();
  });
  it('编辑请求支持场景写入与清空，拒绝收入方向带场景和伪造来源', () => {
    const version = 1;
    expect(normalizeEditEntry(parseEditEntry({ version, scene: 'takeout' }), 'e'.repeat(32)).scene).toBe('takeout');
    expect(normalizeEditEntry(parseEditEntry({ version, scene: null }), 'e'.repeat(32)).scene).toBeNull();
    expect(normalizeEditEntry(parseEditEntry({ version, note: '午餐' }), 'e'.repeat(32)).scene).toBeUndefined();
    expect((capture(() => parseEditEntry({ version, direction: 'income', scene: 'takeout' })) as LedgerProblem).code)
      .toBe('INVALID_SCENE');
    expect((capture(() => parseEditEntry({ version, source: 'wechat' })) as LedgerProblem).code)
      .toBe('INVALID_REQUEST');
  });
});

describe('重建重放路径的账目列校验', () => {
  const row = {
    id: 'e'.repeat(32), amountMinor: 1800n, direction: 'expense' as const, categoryId: null,
    scene: null, source: 'manual', occurredOn: new Date('2026-11-03T00:00:00.000Z'),
    merchant: null, note: null, version: 1,
    createdAt: new Date('2026-11-03T00:00:00.000Z'), updatedAt: new Date('2026-11-03T00:00:00.000Z'),
  };
  it('合法列可呈现，非法场景或来源在呈现层被拒绝', () => {
    expect(present(row).source).toBe('manual');
    expect(present({ ...row, scene: 'takeout' }).scene).toBe('takeout');
    expect((capture(() => present({ ...row, source: 'HACKED' })) as LedgerProblem).code)
      .toBe('IDEMPOTENCY_RESULT_UNAVAILABLE');
    expect((capture(() => present({ ...row, scene: 'garbage' })) as LedgerProblem).code)
      .toBe('IDEMPOTENCY_RESULT_UNAVAILABLE');
  });
});

describe('历史回执字段值域', () => {
  it('合法场景与来源可重放，损坏回执必须拒绝', () => {
    expect(validLedgerReceiptFields(null, 'manual')).toBe(true);
    expect(validLedgerReceiptFields('takeout', 'wechat')).toBe(true);
    expect(validLedgerReceiptFields('garbage', 'manual')).toBe(false);
    expect(validLedgerReceiptFields(null, 'HACKED')).toBe(false);
    expect(validLedgerReceiptFields(undefined, 'manual')).toBe(false);
    expect(validLedgerReceiptFields(null, undefined)).toBe(false);
  });
});

describe('场景纳入幂等指纹但保持历史回执可重放', () => {
  it('同一幂等载荷不同场景产生不同指纹', () => {
    const withScene = { ...base, scene: 'takeout' as const };
    expect(fingerprintCreateEntry(base)).not.toBe(fingerprintCreateEntry(withScene));
    expect(fingerprintCreateEntryV2(base)).not.toBe(fingerprintCreateEntryV2(withScene));
    expect(fingerprintCreateEntry(withScene)).not.toBe(fingerprintCreateEntry({ ...base, scene: 'dine_in' }));
  });
  it('无场景时 v1/v2 指纹与历史（未定义场景）完全一致', () => {
    const legacy = { ...base, scene: undefined } as unknown as NormalizedCreateEntry;
    expect(fingerprintCreateEntry(base)).toBe(fingerprintCreateEntry(legacy));
    expect(fingerprintCreateEntryV2(base)).toBe(fingerprintCreateEntryV2(legacy));
  });
  it('编辑指纹区分未提交、清空与不同场景', () => {
    const input = { entryId: 'e'.repeat(32), clientVersion: 1, amount: undefined,
      direction: undefined, categoryId: undefined, occurredOn: undefined,
      merchant: undefined, note: undefined, scene: undefined };
    const omitted = fingerprintEditEntry({ ...input });
    expect(omitted).not.toBe(fingerprintEditEntry({ ...input, scene: null }));
    expect(fingerprintEditEntry({ ...input, scene: null }))
      .not.toBe(fingerprintEditEntry({ ...input, scene: 'takeout' }));
    expect(fingerprintEditEntry({ ...input, scene: 'takeout' }))
      .not.toBe(fingerprintEditEntry({ ...input, scene: 'dine_in' }));
  });
});
