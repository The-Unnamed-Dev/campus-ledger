import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  CreateEntryDto,
  ledgerIdempotencyKey,
  normalizeCreateEntry,
  normalizeCreateRequest,
  validLedgerMerchant,
  validLedgerNote,
} from '../../src/ledger/create-entry.dto.js';

const validBody = {
  amount: '12.30',
  direction: 'expense',
  categoryId: 'a'.repeat(32),
  occurredOn: '2026-11-03',
  note: '午餐🍜',
};

async function violations(body: object): Promise<string[]> {
  const dto = plainToInstance(CreateEntryDto, body);
  const errors = await validate(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
    forbidUnknownValues: true,
    validationError: { target: false, value: false },
  });
  return errors.map((error) => error.property);
}

describe('添加记录请求', () => {
  it('接受完整请求并转换为精确领域值', async () => {
    expect(await violations(validBody)).toEqual([]);
    const dto = plainToInstance(CreateEntryDto, validBody);
    expect(normalizeCreateEntry(dto)).toEqual({
      amountMinor: 1230n,
      direction: 'expense',
      categoryId: 'a'.repeat(32),
      occurredOn: '2026-11-03',
      merchant: null,
      note: '午餐🍜',
      scene: null,
    });
  });

  it.each(['amount', 'direction'])('拒绝缺少必填字段 %s', async (field) => {
    const body = { ...validBody } as Record<string, unknown>;
    delete body[field];
    expect(await violations(body)).toContain(field);
  });

  it('省略业务日期时进入快速模式并按业务时区补当天', async () => {
    const quick = { amount: '12.30', direction: 'expense' };
    expect(await violations(quick)).toEqual([]);
    expect(normalizeCreateRequest(plainToInstance(CreateEntryDto, quick), new Date('2026-11-03T16:00:00.000Z')))
      .toEqual({
        mode: 'quick',
        entry: {
          amountMinor: 1230n,
          direction: 'expense',
          categoryId: null,
          occurredOn: '2026-11-04',
          merchant: null,
          note: null,
          scene: null,
        },
      });
  });

  it.each([
    [{ ...validBody, amount: 12.3 }, 'amount'],
    [{ ...validBody, amount: '1.000' }, 'amount'],
    [{ ...validBody, direction: 'EXPENSE' }, 'direction'],
    [{ ...validBody, occurredOn: '2026-02-29' }, 'occurredOn'],
    [{ ...validBody, occurredOn: null }, 'occurredOn'],
    [{ ...validBody, categoryId: 'not-an-id' }, 'categoryId'],
    [{ ...validBody, note: 123 }, 'note'],
  ])('拒绝非法字段 %#', async (body, field) => {
    expect(await violations(body)).toContain(field);
  });

  it.each([
    { ...validBody, categoryId: null },
    { ...validBody, categoryId: undefined },
    { ...validBody, note: null },
    { ...validBody, note: undefined },
    { ...validBody, note: '' },
  ])('允许未分类和空备注 %#', async (body) => {
    expect(await violations(body)).toEqual([]);
  });

  it('将空字符串备注规范化为 null，但保留非空内容', async () => {
    const empty = plainToInstance(CreateEntryDto, { ...validBody, note: '' });
    const spaced = plainToInstance(CreateEntryDto, { ...validBody, note: '  午餐  ' });
    expect(empty.note).toBeNull();
    expect(normalizeCreateEntry(empty).note).toBeNull();
    expect(spaced.note).toBe('  午餐  ');
  });

  it('按 Unicode 码点限制备注长度', () => {
    expect(validLedgerNote('🍜'.repeat(500))).toBe(true);
    expect(validLedgerNote('🍜'.repeat(501))).toBe(false);
  });

  it.each(['a\0b', '\ud800', '\udfff', 'a'.repeat(501)])('拒绝 NUL、非法代理码或超长备注', (note) => {
    expect(validLedgerNote(note)).toBe(false);
  });

  it('validLedgerMerchant 拒绝所有 C0/DEL/C1 控制字符（§6.2.9 无 TAB 例外）', () => {
    expect(validLedgerMerchant('\x7f')).toBe(false);       // DEL
    expect(validLedgerMerchant('\x80')).toBe(false);       // C1 start
    expect(validLedgerMerchant('\x9f')).toBe(false);       // C1 end
    expect(validLedgerMerchant('\x85')).toBe(false);       // NEL (C1)
    expect(validLedgerMerchant('\x1f')).toBe(false);       // C0 non-TAB
    expect(validLedgerMerchant('a\tb')).toBe(false);       // TAB in middle (not stripped by trim)
    expect(validLedgerMerchant('\t')).toBe(false);          // TAB only
    expect(validLedgerMerchant('\n校园超市')).toBe(false); // leading LF
    expect(validLedgerMerchant('校园超市\r')).toBe(false); // trailing CR
    expect(validLedgerMerchant('校园超市')).toBe(true);    // normal text
    expect(validLedgerMerchant('  校园超市  ')).toBe(true);
  });

  it.each(['ownerId', 'userId', 'createdAt', 'updatedAt', 'amountMinor', 'version'])('拒绝未声明或伪造字段 %s', async (field) => {
    expect(await violations({ ...validBody, [field]: 'forged' })).toContain(field);
  });
});

describe('记账幂等键', () => {
  it.each(['a'.repeat(32), 'A0_-'.repeat(32)])('接受 32～128 个允许的 ASCII 字符', (key) => {
    expect(ledgerIdempotencyKey(key)).toBe(key);
  });

  it.each([undefined, null, '', 'a'.repeat(31), 'a'.repeat(129), 'a b'.repeat(20), 'a,b'.repeat(20), '键'.repeat(32)])(
    '拒绝缺失、重复头合并形式或非规范幂等键 %#',
    (key) => {
      expect(() => ledgerIdempotencyKey(key)).toThrow(expect.objectContaining({ code: 'INVALID_IDEMPOTENCY_KEY', status: 400 }));
    },
  );
});
