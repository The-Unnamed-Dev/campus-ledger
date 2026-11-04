import { randomBytes } from 'node:crypto';
import type { AuthConfig } from '../../src/auth/auth-config.js';
import { decodeLedgerCursor, encodeLedgerCursor } from '../../src/ledger/query-cursor.js';
import type { LedgerQuery } from '../../src/ledger/query-entry.dto.js';

describe('账单查询游标', () => {
  const config: AuthConfig = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', randomBytes(32)]]) };
  const owner = 'a'.repeat(32), position = { occurredOn: '2026-12-31', id: 'b'.repeat(32) };
  const query: LedgerQuery = { from: '2026-12-01', to: '2027-01-01', direction: 'expense', categoryId: null, limit: 2 };
  const token = () => encodeLedgerCursor(config, owner, query, position);
  it('恢复稳定排序位置，允许调整分页大小', () => {
    expect(decodeLedgerCursor(config, owner, { ...query, limit: 100, cursor: token() })).toEqual(position);
    expect(decodeLedgerCursor(config, owner, query)).toBeUndefined();
  });
  it.each([{ from: '2026-12-02' }, { to: '2027-01-02' }, { direction: 'income' as const },
    { categoryId: undefined }, { categoryId: 'c'.repeat(32) }])('筛选变更必须重新查询：%j', (changes) => {
    expect(() => decodeLedgerCursor(config, owner, { ...query, ...changes, cursor: token() })).toThrow();
  });
  it('拒绝跨用户、篡改内容、篡改签名、无效编码及额外字段', () => {
    const cursor = token();
    expect(() => decodeLedgerCursor(config, 'c'.repeat(32), { ...query, cursor })).toThrow();
    const [body, mac] = cursor.split('.');
    const payload = JSON.parse(Buffer.from(body!, 'base64url').toString()) as unknown[];
    payload[4] = 'c'.repeat(32);
    for (const forged of [`${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${mac}`,
      `${body}.${'0'.repeat(64)}`, `${body}=.${mac}`, `${cursor}.extra`, 'a.b']) {
      expect(() => decodeLedgerCursor(config, owner, { ...query, cursor: forged })).toThrow();
    }
  });
  it('保留旧密钥时可继续翻页，撤下旧密钥时需刷新，不变成认证失败', () => {
    const rotated: AuthConfig = { ...config, activeKeyId: 'v2', keys: new Map([...config.keys, ['v2', randomBytes(32)]]) };
    expect(decodeLedgerCursor(rotated, owner, { ...query, cursor: token() })).toEqual(position);
    expect(() => decodeLedgerCursor({ ...rotated, keys: new Map([['v2', rotated.keys.get('v2')!]]) }, owner,
      { ...query, cursor: token() })).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }));
  });
  it('密钥不可用不能返回缺失分页信息的成功响应', () => {
    expect(() => encodeLedgerCursor({ ...config, keys: new Map() }, owner, query, position)).toThrow(expect.objectContaining({ status: 503 }));
  });
});
