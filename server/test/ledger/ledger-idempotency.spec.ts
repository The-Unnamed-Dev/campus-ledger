import { plainToInstance } from 'class-transformer';
import { CreateEntryDto, normalizeCreateEntry } from '../../src/ledger/create-entry.dto.js';
import {
  CREATE_ENTRY_FINGERPRINT_VERSION,
  CREATE_ENTRY_OPERATION,
  digestIdempotencyKey,
  fingerprintCreateEntry,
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
    expect(CREATE_ENTRY_OPERATION).toBe('create_ledger_entry');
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
