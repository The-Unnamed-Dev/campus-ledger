import { ApiClient } from '../src/api/client';
import {
  cancelSubscription, createSubscription, cycleLabel, listSubscriptions, nextCreateAnchor,
  releaseCreateAnchor, updateSubscription,
} from '../src/subscriptions/subscriptionApi';

const item = {
  id: 'a'.repeat(32), name: '视频会员', amount: '25.00', cycle: 'monthly' as const,
  nextRenewalOn: '2026-12-01', leadDays: null, note: null, enabled: true, version: 2,
};

function clientFor(fetchImpl: jest.Mock) {
  return new ApiClient({
    baseUrl: 'https://api.example.com',
    tokenProvider: () => 'example-token',
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
}

function ok(body: unknown) {
  return { ok: true, status: 200, headers: new Headers({ 'Content-Type': 'application/json' }),
    json: jest.fn(async () => ({ data: body })), text: jest.fn(async () => '') };
}

function requestOf(fetchImpl: jest.Mock) {
  const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
  return { url, init, body: init.body === undefined ? undefined : JSON.parse(String(init.body)) };
}

test('列表读取订阅集合', async () => {
  const fetchImpl = jest.fn().mockResolvedValue(ok({ items: [item] }));
  await expect(listSubscriptions(clientFor(fetchImpl), new AbortController().signal))
    .resolves.toEqual({ items: [item] });
  expect(requestOf(fetchImpl).url).toBe('https://api.example.com/subscriptions');
});

test('登记把客户端 id 与草稿一起提交', async () => {
  const fetchImpl = jest.fn().mockResolvedValue(ok(item));
  const id = 'b'.repeat(32);
  await createSubscription(clientFor(fetchImpl), id, {
    name: '视频会员', amount: '25.00', cycle: 'monthly', nextRenewalOn: '2026-12-01',
    leadDays: 5, note: null,
  }, new AbortController().signal);
  const { url, init, body } = requestOf(fetchImpl);
  expect(url).toBe('https://api.example.com/subscriptions');
  expect(init.method).toBe('POST');
  expect(body).toEqual({
    id, name: '视频会员', amount: '25.00', cycle: 'monthly', nextRenewalOn: '2026-12-01', leadDays: 5, note: null,
  });
});

test('修改带上版本做乐观锁', async () => {
  const fetchImpl = jest.fn().mockResolvedValue(ok({ ...item, version: 3 }));
  await updateSubscription(clientFor(fetchImpl), item.id, { version: 2, name: '新名字' },
    new AbortController().signal);
  const { url, init, body } = requestOf(fetchImpl);
  expect(url).toBe(`https://api.example.com/subscriptions/${item.id}`);
  expect(init.method).toBe('PATCH');
  expect(body).toEqual({ version: 2, name: '新名字' });
});

test('停用把版本放在请求头', async () => {
  const fetchImpl = jest.fn().mockResolvedValue(ok({ canceled: true, version: 3 }));
  await expect(cancelSubscription(clientFor(fetchImpl), item.id, 2, new AbortController().signal))
    .resolves.toEqual({ canceled: true, version: 3 });
  const { url, init } = requestOf(fetchImpl);
  expect(url).toBe(`https://api.example.com/subscriptions/${item.id}`);
  expect(init.method).toBe('DELETE');
  const headers = init.headers as { get(name: string): string | null };
  expect(headers.get('X-Subscription-Version')).toBe('2');
});

test('周期文案与值一一对应', () => {
  expect(cycleLabel('monthly')).toBe('每月');
  expect(cycleLabel('quarterly')).toBe('每季度');
  expect(cycleLabel('yearly')).toBe('每年');
});

describe('登记锚点', () => {
  let seq = 0;
  const nextId = () => `id-${++seq}`;

  beforeEach(() => { seq = 0; });

  test('内容相同沿用 id，结果未知的重试不会变成第二条订阅', () => {
    const first = nextCreateAnchor({ id: 'keep', signature: '{"name":"视频会员"}' }, '{"name":"视频会员"}', nextId);
    expect(first.id).toBe('keep');
    const retry = nextCreateAnchor(first, '{"name":"视频会员"}', nextId);
    expect(retry.id).toBe('keep');
  });

  test('内容变化换新 id', () => {
    const first = nextCreateAnchor({ id: 'old', signature: 'A' }, 'B', nextId);
    expect(first).toEqual({ id: 'id-1', signature: 'B' });
  });

  test('登记成功后作废锚点，两次独立登记即使内容相同也发出不同 id', () => {
    let anchor: ReturnType<typeof nextCreateAnchor> = { id: 'base', signature: '' };
    anchor = nextCreateAnchor(anchor, 'A', nextId);
    const firstId = anchor.id;
    anchor = releaseCreateAnchor(nextId);

    anchor = nextCreateAnchor(anchor, 'A', nextId);
    expect(anchor.id).not.toBe(firstId);
    expect(anchor.id).toBe('id-3');
  });
});
