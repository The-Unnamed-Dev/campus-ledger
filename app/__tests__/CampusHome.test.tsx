import React from 'react';
import { AccessibilityInfo, Vibration } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { NavigationContainer } from '@react-navigation/native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { SessionProvider } from '../src/auth/context';
import { SessionManager } from '../src/auth/session';
import { clearAvatarCache } from '../src/screens/account/profileState';
import { RootNavigator } from '../src/navigation/RootNavigator';
import { MotionProvider } from '../src/motion/MotionProvider';
import { CampusMap } from '../src/game/CampusMap';
import { pendingAddStore } from '../src/screens/ledger/addEntry';

jest.mock('../src/auth/registrationMode', () => ({ directRegistrationEnabled: jest.fn(() => true) }));

type Reply = { status: number; data: unknown };
const ok = (data: unknown): Reply => ({ status: 200, data });
const fail = (status: number, code: string): Reply => ({ status, data: code });
const respond = ({ status, data }: Reply) => ({
  status, ok: status < 300,
  json: async () => ({ data }),
  text: async () => JSON.stringify(status < 300 ? { data } : { error: { code: data, message: 'safe' } }),
});

const tile = (order: number) => ({ x: (order - 1) % 5, y: Math.floor((order - 1) / 5) });
const building = (order: number, family = 'canteen') => ({ id: `b${order}`, family, level: 1, tile: tile(order), staff: [], hourlyRate: 0 });
const campus = (buildings: ReturnType<typeof building>[], used = buildings.length) => ({
  rulesVersion: 'campus-v1', businessDay: '2026-11-25', serverNow: '2026-11-25T04:00:00.000Z', season: '2026-11',
  seasonScore: buildings.length, coins: 200, vault: { amount: 0, cap: 1000 }, land: { columns: 5, rows: 6 },
  buildings, citizens: [], quota: { used, limit: 5 }, weather: null, streakDays: 0,
  exchange: { available: false, weekRemaining: 0 }, settledSeason: null,
});
const sync = (buildings: ReturnType<typeof building>[], built: ReturnType<typeof building>[] = [], used?: number, landFull = false) => ok({
  built: built.map(b => ({ building: b, entry: { id: `e-${b.id}`, direction: 'expense', amount: '12.50', categoryName: '餐饮', occurredOn: '2026-11-25' } })),
  landFull, campus: campus(buildings, used),
});

async function setup(game: () => Reply, exchange?: (request: RequestInit | undefined) => Reply) {
  let vault = { active: { token: 'a'.repeat(43), expiresAt: new Date(Date.now() + 86400000).toISOString() }, revocations: [], changes: [] };
  const http = jest.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/game/builds/sync')) return respond(game());
    if (url.endsWith('/game/exchanges') && exchange) return respond(exchange(init));
    if (url.endsWith('/auth/me')) return respond(ok({ userId: 'person' }));
    if (url.endsWith('/users/me')) return respond(ok({ userId: 'person', account: 'student', nickname: null, school: null, grade: null, version: 1, avatarUrl: null }));
    if (url.endsWith('/ledger/entries') && init?.method === 'POST') return respond(ok({ id: 'f'.repeat(32) }));
    if (url.endsWith('/categories')) return respond(ok([]));
    if (url.includes('/ledger/entries?')) return respond(ok({ items: [], nextCursor: null, totalCount: 0, totals: { income: '0.00', expense: '0.00', balance: '0.00' } }));
    return respond(ok({}));
  });
  const manager = new SessionManager('https://api.example.com', {
    read: async () => vault, write: async value => { vault = value as typeof vault; },
  }, http as unknown as typeof fetch);
  const view = await render(
    <SafeAreaProvider>
      <SessionProvider manager={manager}>
        <NavigationContainer><RootNavigator /></NavigationContainer>
      </SessionProvider>
    </SafeAreaProvider>,
  );
  await waitFor(() => expect(view.getByText('student')).toBeTruthy());
  const syncCalls = () => http.mock.calls.filter(([url]) => String(url).endsWith('/game/builds/sync'));
  return { view, http, syncCalls };
}

beforeAll(() => {
  (globalThis as typeof globalThis & { RN$Bridgeless: boolean }).RN$Bridgeless = true;
});
beforeEach(() => {
  jest.clearAllMocks();
  clearAvatarCache();
  pendingAddStore.reset();
});

test('游戏开启：首页主体是校园地图，预算与统计收进抽屉', async () => {
  const { view, syncCalls } = await setup(() => sync([building(1, 'library'), building(2, 'canteen')]));
  await waitFor(() => expect(view.getByLabelText('青禾校园地图，共 2 栋楼：书店 1 栋，食堂窗口 1 栋')).toBeTruthy());
  const sent = syncCalls()[0][1] as RequestInit;
  expect(sent.method).toBe('POST');
  expect(sent.body).toBeUndefined();
  expect(view.getByLabelText('今日建造 2 栋，上限 5 栋')).toBeTruthy();
  expect(view.getByLabelText('青禾币 200')).toBeTruthy();
  expect(view.getByLabelText('11月赛季 2 分')).toBeTruthy();
  expect(view.queryByLabelText('校园小路插画：小林走在去食堂的路上')).toBeNull();
  expect(view.queryByRole('button', { name: '预算周期：月' })).toBeNull();
  const drawer = view.getByRole('button', { name: '预算与统计' });
  expect(drawer.props.accessibilityState.expanded).toBe(false);
  await fireEvent.press(drawer);
  await waitFor(() => expect(view.getByRole('button', { name: '预算周期：月' })).toBeTruthy());
  expect(view.getByRole('button', { name: '预算与统计' }).props.accessibilityState.expanded).toBe(true);
  expect(view.getByText('今天还能盖 3 栋楼，记一笔就开工。')).toBeTruthy();
});

test('游戏应急关闭（503 GAME_UNAVAILABLE）：仍是校园首页，小禾说明暂未开放，预算与统计直接展开', async () => {
  const { view, syncCalls } = await setup(() => fail(503, 'GAME_UNAVAILABLE'));
  await waitFor(() => expect(syncCalls().length).toBeGreaterThan(0));
  await waitFor(() => expect(view.getByText('青禾校园暂未开放，记账、预算和统计照常使用。')).toBeTruthy());
  // 旧版插画首页已退役。
  expect(view.queryByLabelText('校园小路插画：小林走在去食堂的路上')).toBeNull();
  expect(view.getByRole('image', { name: '青禾校园预览' })).toBeTruthy();
  expect(view.queryByLabelText(/^青禾币/)).toBeNull();
  expect(view.queryByRole('button', { name: '预算与统计' })).toBeNull();
  expect(view.getByRole('button', { name: '预算周期：月' })).toBeTruthy();
  expect(view.queryByText(/青禾校园暂时无法读取/)).toBeNull();
  expect(view.getByRole('button', { name: '记一笔' }).props.accessibilityState.disabled).toBe(false);
});

test('首次读取失败：校园首页提示可重试，重试成功后显示楼', async () => {
  let reply = fail(503, 'SERVICE_UNAVAILABLE');
  const { view } = await setup(() => reply);
  await waitFor(() => expect(view.getByText('校园暂时没连上，记账不受影响，可以点下面的“重试校园”。')).toBeTruthy());
  expect(view.getByRole('image', { name: '青禾校园预览' })).toBeTruthy();
  expect(view.queryByLabelText('校园小路插画：小林走在去食堂的路上')).toBeNull();
  expect(view.getByRole('button', { name: '预算周期：月' })).toBeTruthy();
  reply = sync([building(1)]);
  await fireEvent.press(view.getByRole('button', { name: '重试校园' }));
  await waitFor(() => expect(view.getByLabelText('青禾校园地图，共 1 栋楼：食堂窗口 1 栋')).toBeTruthy());
  expect(view.queryByText(/校园暂时没连上/)).toBeNull();
  // 有了校园后预算与统计收回抽屉。
  expect(view.getByRole('button', { name: '预算与统计' })).toBeTruthy();
});

test('点青禾币打开兑换，未知结果按原请求重试并刷新余额与积分', async () => {
  let coins = 200;
  const campusState = () => ({ ...campus([]), coins, exchange: { available: true, weekRemaining: coins === 200 ? 20 : 19 } });
  const send = jest.fn((request: RequestInit | undefined): Reply => {
    expect(request?.body).toBe('{"points":1}');
    if (send.mock.calls.length === 1) return fail(503, 'SERVICE_UNAVAILABLE');
    coins = 100;
    return ok({ points: 1, coinsSpent: 100, weekRemaining: 19, campus: campusState() });
  });
  const { view, http } = await setup(() => ok({ built: [], landFull: false, campus: campusState() }), send);
  const reads = () => http.mock.calls.filter(([url]) => url.endsWith('/engagement/summary')).length;
  await fireEvent.press(await view.findByRole('button', { name: '青禾币 200' }));
  expect(view.getByRole('header', { name: '青禾币兑换积分' })).toBeTruthy();
  expect(view.getByText('本次扣除 100 青禾币')).toBeTruthy();
  await fireEvent.changeText(view.getByLabelText('兑换积分'), '3');
  expect(view.getByRole('button', { name: '确认兑换' })).toBeDisabled();
  await fireEvent.changeText(view.getByLabelText('兑换积分'), '1');
  await fireEvent.press(view.getByRole('button', { name: '确认兑换' }));
  await waitFor(() => expect(view.getByText(/兑换结果尚未确认/)).toBeTruthy());
  const before = reads();
  await fireEvent.press(view.getByRole('button', { name: '重试原兑换' }));
  await waitFor(() => expect(view.getByText('兑换成功，获得 1 积分')).toBeTruthy());
  await waitFor(() => expect(reads()).toBeGreaterThan(before));
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[0][0]?.headers).toEqual(send.mock.calls[1][0]?.headers);
  await waitFor(() => expect(view.getByText('100 枚')).toBeTruthy());
});

test('已有地图后同步失败：保留画面并标“未同步”', async () => {
  let reply = sync([building(1)]);
  const { view } = await setup(() => reply);
  await waitFor(() => expect(view.getByLabelText(/青禾校园地图，共 1 栋楼/)).toBeTruthy());
  reply = fail(503, 'SERVICE_UNAVAILABLE');
  // 记一笔后触发同步，此时失败。
  await fireEvent.press(view.getByRole('button', { name: '记一笔' }));
  await waitFor(() => expect(view.getByLabelText('1')).toBeTruthy());
  await fireEvent.press(view.getByLabelText('1'));
  await fireEvent.press(view.getByLabelText('保存'));
  await waitFor(() => expect(view.getByText('未同步')).toBeTruthy());
  expect(view.getByLabelText(/青禾校园地图，共 1 栋楼/)).toBeTruthy();
  expect(view.getByText('校园暂未同步，记账不受影响')).toBeTruthy();
});

test('第 6 笔：不出新楼，小禾提示今日已满', async () => {
  const five = [1, 2, 3, 4, 5].map(n => building(n));
  const { view, syncCalls } = await setup(() => sync(five, [], 5));
  await waitFor(() => expect(view.getByText('今天的楼盖满啦，明天记账继续盖。')).toBeTruthy());
  const before = syncCalls().length;
  await fireEvent.press(view.getByRole('button', { name: '记一笔' }));
  await waitFor(() => expect(view.getByLabelText('6')).toBeTruthy());
  await fireEvent.press(view.getByLabelText('6'));
  await fireEvent.press(view.getByLabelText('保存'));
  await waitFor(() => expect(syncCalls().length).toBeGreaterThan(before));
  await waitFor(() => expect(view.getByText('今天的 5 栋楼已经盖满啦！这笔账照常记下，明天记账接着盖。')).toBeTruthy());
  expect(view.queryByTestId(/^arrival-/)).toBeNull();
});

test('跨日后回到首页：旧的“今日已满”提示不再显示', async () => {
  const five = [1, 2, 3, 4, 5].map(n => building(n));
  let used = 5;
  const { view } = await setup(() => sync(five, [], used));
  await waitFor(() => expect(view.getByText('今天的楼盖满啦，明天记账继续盖。')).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '记一笔' }));
  await waitFor(() => expect(view.getByLabelText('6')).toBeTruthy());
  await fireEvent.press(view.getByLabelText('6'));
  await fireEvent.press(view.getByLabelText('保存'));
  await waitFor(() => expect(view.getByText(/今天的 5 栋楼已经盖满啦/)).toBeTruthy());
  used = 0;
  await fireEvent.press(view.getByRole('button', { name: '账单' }));
  await waitFor(() => expect(view.getByRole('button', { name: '首页' })).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '首页' }));
  await waitFor(() => expect(view.getByText('今天还能盖 5 栋楼，记一笔就开工。')).toBeTruthy());
  expect(view.queryByText(/今天的 5 栋楼已经盖满啦/)).toBeNull();
});

test('补建出新楼：先播放落地并显示标签，结束后移出队列', async () => {
  const { view } = await setup(() => sync([building(1), building(2, 'library')], [building(2, 'library')]));
  await waitFor(() => expect(view.getByText('新楼落成：书店！')).toBeTruthy());
  await fireEvent(view.getByLabelText(/青禾校园地图/), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 450 } } });
  expect(view.getByTestId('arrival-b2')).toBeTruthy();
  // 已有的楼直接画出，新楼播落地；空地本身就是铺好的地块，不再另铺地基。暗色首页配夜晚的校园，8 个同学在走。
  expect(view.getByTestId('building-b1')).toBeTruthy();
  expect(view.queryByTestId('building-b3')).toBeNull();
  expect(view.getByTestId('campus-ground-night')).toBeTruthy();
  expect(view.getAllByTestId(/^walker-/)).toHaveLength(8);
  expect(view.getByText('餐饮 ¥12.5')).toBeTruthy();
  await waitFor(() => expect(view.queryByTestId('arrival-b2')).toBeNull(), { timeout: 5000 });
  expect(view.queryByText('餐饮 ¥12.5')).toBeNull();
}, 10000);

describe('移除动画', () => {
  const mapProps = (arrivals: boolean) => {
    const b = { id: 'b1', family: 'canteen' as const, level: 1, tile: { x: 0, y: 0 }, staff: [], hourlyRate: 0 };
    return {
      buildings: [b], height: 400, bubble: '你好', onSettings: jest.fn(), onSettle: jest.fn(),
      arrivals: arrivals ? [{ building: b, entry: { direction: 'expense' as const, amount: '5.00', categoryName: '餐饮' } }] : [],
    };
  };
  async function show(reduced: boolean) {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(reduced);
    const vibrate = jest.spyOn(Vibration, 'vibrate').mockImplementation(() => undefined);
    const props = mapProps(true);
    const view = await render(<MotionProvider><CampusMap {...props} /></MotionProvider>);
    await act(async () => {});
    await fireEvent(view.getByLabelText(/青禾校园地图/), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 400 } } });
    return { view, vibrate, props };
  }
  afterEach(() => jest.restoreAllMocks());

  it('开启时新楼直接出现、不震动，标签照常显示后移出队列', async () => {
    const { view, vibrate, props } = await show(true);
    expect(view.getByTestId('arrival-b1')).toBeTruthy();
    expect(view.getByText('餐饮 ¥5')).toBeTruthy();
    await waitFor(() => expect(props.onSettle).toHaveBeenCalledWith(['b1']), { timeout: 4000 });
    expect(vibrate).not.toHaveBeenCalled();
  });

  it('关闭时播放落地并轻震一次', async () => {
    const { vibrate, props } = await show(false);
    await waitFor(() => expect(vibrate).toHaveBeenCalledWith(12));
    await waitFor(() => expect(props.onSettle).toHaveBeenCalledWith(['b1']), { timeout: 5000 });
  }, 10000);
});
