import { describe, expect, it } from 'vitest';
import {
  PendingPublishes,
  classifyFailure,
  fingerprint,
  payloadOf,
} from '../../src/announcements/pending';

const ADMIN = '1'.repeat(32);
const OTHER = '2'.repeat(32);

function keys(...values: string[]): () => string {
  let index = 0;
  return () => {
    const value = values[index];
    index += 1;
    if (value === undefined) throw new Error('测试用尽了预设的幂等键');
    return value;
  };
}

describe('PendingPublishes 幂等键分配', () => {
  it('首次提交分配新键', () => {
    const pending = new PendingPublishes(keys('k1'));
    const outcome = pending.prepare(ADMIN, payloadOf('维护通知', '周五维护'));
    expect(outcome.kind).toBe('send');
    expect(outcome.pending.key).toBe('k1');
  });

  it('同一管理员同内容重试复用原键', () => {
    const pending = new PendingPublishes(keys('k1'));
    const first = pending.prepare(ADMIN, payloadOf('维护通知', '周五维护'));
    const retry = pending.prepare(ADMIN, payloadOf('维护通知', '周五维护'));
    expect(retry.kind).toBe('send');
    expect(retry.pending.key).toBe(first.pending.key);
  });

  it('同内容但字段顺序不同仍视为同一载荷', () => {
    // payloadOf 固定字段顺序；这里验证指纹只比较语义内容，
    // 否则「用户没改内容但对象重建」会被误判为冲突。
    const a = payloadOf('标题', '正文');
    const b = { audience: 'all' as const, title: '标题', body: '正文' };
    expect(fingerprint(a)).toBe(fingerprint(b));
  });

  it('内容变化时返回冲突并保留原待确认公告', () => {
    const pending = new PendingPublishes(keys('k1'));
    pending.prepare(ADMIN, payloadOf('原标题', '原正文'));
    const outcome = pending.prepare(ADMIN, payloadOf('新标题', '原正文'));
    expect(outcome.kind).toBe('conflict');
    expect(outcome.pending.payload.title).toBe('原标题');
    expect(outcome.pending.key).toBe('k1');
  });

  it('不同管理员的待确认公告互不可见', () => {
    const pending = new PendingPublishes(keys('k1', 'k2'));
    pending.prepare(ADMIN, payloadOf('A 的公告', '正文'));
    const other = pending.prepare(OTHER, payloadOf('B 的公告', '正文'));
    expect(other.kind).toBe('send');
    expect(other.pending.key).toBe('k2');
    expect(pending.get(OTHER)?.payload.title).toBe('B 的公告');
    expect(pending.get(ADMIN)?.payload.title).toBe('A 的公告');
  });

  it('resolve 之后下次提交分配新键', () => {
    const pending = new PendingPublishes(keys('k1', 'k2'));
    pending.prepare(ADMIN, payloadOf('标题', '正文'));
    pending.resolve(ADMIN);
    expect(pending.has(ADMIN)).toBe(false);
    expect(pending.prepare(ADMIN, payloadOf('标题', '正文')).pending.key).toBe('k2');
  });

  it('resolve 不存在的用户是安全的空操作', () => {
    const pending = new PendingPublishes(keys('k1'));
    expect(() => pending.resolve(ADMIN)).not.toThrow();
    expect(pending.has(ADMIN)).toBe(false);
  });
});

describe('classifyFailure 失败语义', () => {
  it.each([
    [400, 'discard'],
    [409, 'discard'],
    [422, 'discard'],
    [429, 'retain'],
    [500, 'retain'],
    [502, 'retain'],
    [503, 'retain'],
    [0, 'retain'],
  ] as const)('HTTP %i → %s', (status, expected) => {
    expect(classifyFailure({ status })).toBe(expected);
  });

  it.each([401, 403])('HTTP %i 触发登出而不是丢弃或重试', (status) => {
    expect(classifyFailure({ status })).toBe('sign-out');
  });

  it('401/403 优先于「4xx 丢弃」规则', () => {
    // 会话失效时若按 4xx 丢弃待确认公告，重新登录后就恢复不了原内容，
    // 用户会以为公告已丢失。这条断言锁住优先级。
    for (const status of [401, 403]) {
      expect(classifyFailure({ status })).not.toBe('discard');
    }
  });
});
