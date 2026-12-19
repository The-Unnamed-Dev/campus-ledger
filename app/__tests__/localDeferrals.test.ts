import * as Keychain from 'react-native-keychain';
import {
  parseLocalDeferral,
  readLocalDeferrals,
  recordLocalDeferral,
} from '../src/reminders/localDeferrals';

let storage: Map<string, Keychain.UserCredentials>;

beforeEach(() => {
  storage = new Map<string, Keychain.UserCredentials>();
  jest.mocked(Keychain.getGenericPassword).mockReset().mockImplementation(async (options) => (
    storage.get(options?.service ?? '') ?? false
  ));
  jest.mocked(Keychain.setGenericPassword).mockReset().mockImplementation(async (username, password, options) => {
    const service = options?.service ?? '';
    const storageType = Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH;
    storage.set(service, { service, username, password, storage: storageType });
    return { service, storage: storageType };
  });
});

test('写入与读取按账号和分组隔离的条目级推迟 JSON', async () => {
  await recordLocalDeferral('user-a', 'planned_expense', '2026-12-19', ['id-1', 'id-2']);
  await recordLocalDeferral('user-b', 'planned_expense', '2026-12-19', ['id-9']);

  const entriesA = new Map(await readLocalDeferrals('user-a'));
  const entriesB = new Map(await readLocalDeferrals('user-b'));

  expect(entriesA.get('planned_expense')).toEqual({ day: '2026-12-19', ids: ['id-1', 'id-2'] });
  expect(entriesA.get('subscription')).toBeUndefined();
  expect(entriesB.get('planned_expense')).toEqual({ day: '2026-12-19', ids: ['id-9'] });
});

test('同日多次取消合并去重，跨日自动重置旧日期条目', async () => {
  await recordLocalDeferral('user-a', 'subscription', '2026-12-19', ['a', 'b', 'a']);
  await recordLocalDeferral('user-a', 'subscription', '2026-12-19', ['b', 'c']);
  let entries = new Map(await readLocalDeferrals('user-a'));
  expect(entries.get('subscription')).toEqual({ day: '2026-12-19', ids: ['a', 'b', 'c'] });

  await recordLocalDeferral('user-a', 'subscription', '2026-12-20', ['d']);
  entries = new Map(await readLocalDeferrals('user-a'));
  expect(entries.get('subscription')).toEqual({ day: '2026-12-20', ids: ['d'] });
});

test('旧版纯日期字符串与损坏 JSON 均安全忽略且会被新记录覆盖', async () => {
  const invalidValues = [
    '2026-12-19',
    '',
    'null',
    '{}',
    '[]',
    JSON.stringify({ day: '2026-12-19', ids: [] }),
    JSON.stringify({ day: 'invalid', ids: ['a'] }),
    JSON.stringify({ day: '2026-12-19', ids: [123] }),
    JSON.stringify({ day: '2026-12-19', ids: [''] }),
  ];
  for (const raw of invalidValues) {
    expect(parseLocalDeferral(raw)).toBeUndefined();
  }

  storage.set('campus-ledger.reminder-deferral.user-a.week_budget', {
    service: 'campus-ledger.reminder-deferral.user-a.week_budget',
    username: 'business-day',
    password: '2026-12-19',
    storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH,
  });
  let entries = new Map(await readLocalDeferrals('user-a'));
  expect(entries.get('week_budget')).toBeUndefined();

  await recordLocalDeferral('user-a', 'week_budget', '2026-12-19', ['event-1']);
  entries = new Map(await readLocalDeferrals('user-a'));
  expect(entries.get('week_budget')).toEqual({ day: '2026-12-19', ids: ['event-1'] });
});

test('读取 Keychain 异常时降级为空且空 ID 列表不写入', async () => {
  jest.mocked(Keychain.getGenericPassword).mockRejectedValueOnce(new Error('keystore error'));
  const entries = new Map(await readLocalDeferrals('user-a'));
  expect(entries.get('week_budget')).toBeUndefined();

  const saved = await recordLocalDeferral('user-a', 'subscription', '2026-12-19', ['', '']);
  expect(saved).toBeUndefined();
  expect(Keychain.setGenericPassword).not.toHaveBeenCalled();
});

test('并发 recordLocalDeferral 按账号分组串行合并，不会丢失任一 ID', async () => {
  const [first, second] = await Promise.all([
    recordLocalDeferral('user-a', 'planned_expense', '2026-12-19', ['id-1']),
    recordLocalDeferral('user-a', 'planned_expense', '2026-12-19', ['id-2']),
  ]);
  expect(first).toEqual({ day: '2026-12-19', ids: ['id-1'] });
  expect(second).toEqual({ day: '2026-12-19', ids: ['id-1', 'id-2'] });
  const entries = new Map(await readLocalDeferrals('user-a'));
  expect(entries.get('planned_expense')).toEqual({ day: '2026-12-19', ids: ['id-1', 'id-2'] });
});

test('写入前读取 Keychain 抛错时不覆盖既有推迟记录', async () => {
  await recordLocalDeferral('user-a', 'planned_expense', '2026-12-19', ['existing-id']);
  jest.mocked(Keychain.setGenericPassword).mockClear();
  jest.mocked(Keychain.getGenericPassword).mockRejectedValueOnce(new Error('keystore read failed'));

  await expect(
    recordLocalDeferral('user-a', 'planned_expense', '2026-12-19', ['new-id']),
  ).rejects.toThrow('keystore read failed');
  expect(Keychain.setGenericPassword).not.toHaveBeenCalled();

  const entries = new Map(await readLocalDeferrals('user-a'));
  expect(entries.get('planned_expense')).toEqual({ day: '2026-12-19', ids: ['existing-id'] });
});

test('队列中前一次写入失败后，后续排队的写入仍可正常完成合并', async () => {
  await recordLocalDeferral('user-a', 'planned_expense', '2026-12-19', ['existing-id']);
  jest.mocked(Keychain.getGenericPassword).mockRejectedValueOnce(new Error('transient read error'));

  const [first, second] = await Promise.allSettled([
    recordLocalDeferral('user-a', 'planned_expense', '2026-12-19', ['dropped-on-read-error']),
    recordLocalDeferral('user-a', 'planned_expense', '2026-12-19', ['second-id']),
  ]);
  expect(first.status).toBe('rejected');
  expect(second).toEqual({
    status: 'fulfilled',
    value: { day: '2026-12-19', ids: ['existing-id', 'second-id'] },
  });
});
