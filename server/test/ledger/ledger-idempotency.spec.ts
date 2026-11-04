import { plainToInstance } from 'class-transformer';
import { CreateEntryDto, normalizeCreateEntry, normalizeCreateRequest } from '../../src/ledger/create-entry.dto.js';
import {
  CREATE_ENTRY_FINGERPRINT_VERSION,
  CREATE_ENTRY_OPERATION,
  digestIdempotencyKey,
  fingerprintCreateEntry,
  QUICK_CREATE_ENTRY_FINGERPRINT_VERSION,
} from '../../src/ledger/ledger-idempotency.js';

function normalize(body: Record<string, unknown>) {
  return normalizeCreateEntry(plainToInstance(CreateEntryDto, body));
}

const base = {
  amount: '12.30',
  direction: 'expense',
  categoryId: 'a'.repeat(32),
  occurredOn: '2026-11-03',
  note: '午餐',
};

describe('记账幂等摘要', () => {
  it('不持久明文幂等键', () => {
    const key = 'Client_Random-Key_0123456789abcdef';
    const digest = digestIdempotencyKey(key);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(digest).not.toContain(key);
    expect(digestIdempotencyKey(key)).toBe(digest);
    expect(digestIdempotencyKey(`${key}x`)).not.toBe(digest);
  });

  it('显式隔离指纹版本和操作域', () => {
    expect(CREATE_ENTRY_FINGERPRINT_VERSION).toBe('ledger-entry:v1');
    expect(QUICK_CREATE_ENTRY_FINGERPRINT_VERSION).toBe('ledger-entry:quick:v1');
    expect(CREATE_ENTRY_OPERATION).toBe('create_ledger_entry');
  });

  it('快速模式跨业务日保持同一语义指纹', () => {
    const dto = plainToInstance(CreateEntryDto, { amount: '12.30', direction: 'expense' });
    const beforeMidnight = normalizeCreateRequest(dto, new Date('2026-11-03T15:59:59.999Z'));
    const afterMidnight = normalizeCreateRequest(dto, new Date('2026-11-03T16:00:00.000Z'));
    expect(beforeMidnight.entry.occurredOn).toBe('2026-11-03');
    expect(afterMidnight.entry.occurredOn).toBe('2026-11-04');
    expect(fingerprintCreateEntry(beforeMidnight.entry, beforeMidnight.mode))
      .toBe(fingerprintCreateEntry(afterMidnight.entry, afterMidnight.mode));
  });

  it('快速与手工日期模式以及快速模式的异载荷不会共用指纹', () => {
    const shared = { amount: '12.30', direction: 'expense', categoryId: 'a'.repeat(32), note: '午餐' };
    const quick = normalizeCreateRequest(
      plainToInstance(CreateEntryDto, shared),
      new Date('2026-11-03T12:00:00.000Z'),
    );
    const manual = normalize({ ...shared, occurredOn: quick.entry.occurredOn });
    expect(quick.entry).toEqual(manual);
    expect(fingerprintCreateEntry(quick.entry, quick.mode)).not.toBe(fingerprintCreateEntry(manual));
    expect(fingerprintCreateEntry(quick.entry, quick.mode)).not.toBe(fingerprintCreateEntry({
      ...quick.entry,
      amountMinor: 1231n,
    }, quick.mode));
  });

  it('对相同语义金额生成相同指纹', () => {
    expect(fingerprintCreateEntry(normalize({ ...base, amount: '12.3' })))
      .toBe(fingerprintCreateEntry(normalize({ ...base, amount: '12.30' })));
  });

  it('不受请求字段顺序影响', () => {
    const reordered = {
      note: '午餐', occurredOn: '2026-11-03', categoryId: 'a'.repeat(32),
      direction: 'expense', amount: '12.30',
    };
    expect(fingerprintCreateEntry(normalize(reordered))).toBe(fingerprintCreateEntry(normalize(base)));
  });

  it('空备注与省略备注的规范语义相同', () => {
    const empty = normalize({ ...base, note: '' });
    const omitted = { ...base };
    delete (omitted as { note?: string }).note;
    expect(fingerprintCreateEntry(empty)).toBe(fingerprintCreateEntry(normalize(omitted)));
  });

  it('无备注不与文本值占位符碰撞', () => {
    expect(fingerprintCreateEntry(normalize({ ...base, note: null })))
      .not.toBe(fingerprintCreateEntry(normalize({ ...base, note: 'no-note' })));
  });

  it.each([
    ['amount', { amount: '12.31' }],
    ['direction', { direction: 'income' }],
    ['category', { categoryId: 'b'.repeat(32) }],
    ['uncategorized', { categoryId: null }],
    ['date', { occurredOn: '2026-11-04' }],
    ['note', { note: '晚餐' }],
  ])('语义字段变化时指纹变化：%s', (_name, changed) => {
    expect(fingerprintCreateEntry(normalize({ ...base, ...changed })))
      .not.toBe(fingerprintCreateEntry(normalize(base)));
  });

  it('长度前缀使备注中的分隔样式不会产生拼接歧义', () => {
    const first = fingerprintCreateEntry(normalize({ ...base, note: '1:a2:bc' }));
    const second = fingerprintCreateEntry(normalize({ ...base, note: '1:a2:b' }));
    expect(first).not.toBe(second);
  });
});
