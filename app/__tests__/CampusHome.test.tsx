import React from 'react';
import { AccessibilityInfo, StyleSheet, Vibration } from 'react-native';
import * as Keychain from 'react-native-keychain';
import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native';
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
const seasonBonus = /建筑折算青禾币 ×1\.2/;
const respond = ({ status, data }: Reply) => ({
  status, ok: status < 300,
  json: async () => ({ data }),
  text: async () => JSON.stringify(status < 300 ? { data } : { error: { code: data, message: 'safe' } }),
});

function unsetMonthBudget(url: string): Reply | undefined {
  const start = url.match(/\/budgets\?period=month&start=(\d{4}-\d{2}-01)/)?.[1];
  if (start) return ok({
    period: 'month', start, end: '2099-01-01', budget: null,
    progress: { spent: '0.00', remaining: null, ratioBps: null, overBudget: false },
  });
}

const tile = (order: number) => ({ x: (order - 1) % 5, y: Math.floor((order - 1) / 5) });
const building = (order: number, family = 'canteen') => ({ id: `b${order}`, family, level: 1, tile: tile(order), staff: [], hourlyRate: 0 });
const campus = (buildings: ReturnType<typeof building>[], used = buildings.length) => ({
  rulesVersion: 'campus-v1', businessDay: '2026-11-25', serverNow: '2026-11-25T04:00:00.000Z', season: '2026-11',
  seasonScore: buildings.length, coins: 200, vault: { amount: 0, cap: 1000 }, land: { columns: 5, rows: 6 },
  buildings, citizens: [], quota: { used, limit: 5 }, weather: null, streakDays: 0,
  exchange: { available: false, weekRemaining: 0 }, settledSeason: null,
});
const sync = (buildings: ReturnType<typeof building>[], built: ReturnType<typeof building>[] = [], used?: number,
  landFull = false, recordedBuilding?: string) => ok({
  built: built.map(b => ({ building: b, entry: { id: b.id === recordedBuilding ? 'f'.repeat(32) : `e-${b.id}`,
    direction: 'expense', amount: '12.50', categoryName: '餐饮', occurredOn: '2026-11-25' } })),
  landFull, campus: campus(buildings, used),
});

async function setup(
  game: () => Reply,
  exchange?: (request: RequestInit | undefined) => Reply,
  announcement?: (url: string) => Reply,
  advice?: (url: string, init?: RequestInit) => Reply | undefined,
) {
  let vault = { active: { token: 'a'.repeat(43), expiresAt: new Date(Date.now() + 86400000).toISOString() }, revocations: [], changes: [] };
  const http = jest.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/game/builds/sync')) return respond(game());
    if (url.endsWith('/game/exchanges') && exchange) return respond(exchange(init));
    if (url.includes('/announcements') && announcement) return respond(announcement(url));
    if (url.endsWith('/auth/me')) return respond(ok({ userId: 'person' }));
    if (url.endsWith('/users/me')) return respond(ok({ userId: 'person', account: 'student', nickname: null, school: null, grade: null, version: 1, avatarUrl: null }));
    if (url.endsWith('/ledger/entries') && init?.method === 'POST') return respond(ok({ id: 'f'.repeat(32) }));
    if (url.endsWith('/categories')) return respond(ok([]));
    const adviceReply = advice?.(url, init);
    if (adviceReply) return respond(adviceReply);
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

test('公告只在主动打开后读取，逐条展开清除未读并停止在三个月边界', async () => {
  const now = Date.now();
  const latest = { id: 'newest', publishedAt: new Date(now).toISOString() };
  const earlier = { id: 'earlier', publishedAt: new Date(now - 1000).toISOString() };
  let failFirstPage = true;
  const { view, http } = await setup(
    () => sync([]), undefined, url => {
      if (url.endsWith('/markers')) return ok({ items: [latest, earlier], nextBefore: null });
      if (url.endsWith('?before=earlier')) {
        return ok({ items: [{ id: 'old', publishedAt: '2024-01-01T00:00:00Z', title: '过期公告', body: '隐藏' }], nextBefore: 'old' });
      }
      if (failFirstPage) return fail(503, 'SERVICE_UNAVAILABLE');
      return ok({ items: [
        { ...latest, title: '校务通知', body: '真实公告正文' },
        { ...earlier, title: '早先通知', body: '早先公告正文' },
      ], nextBefore: 'earlier' });
    },
  );
  const bell = await view.findByRole('button', { name: '公告栏，有未读公告' });
  expect(http.mock.calls.filter(([url]) => url.endsWith('/announcements'))).toHaveLength(0);
  expect(view.queryByText('真实公告正文')).toBeNull();
  await fireEvent.press(bell);
  expect(await view.findByRole('alert', { name: '公告暂未同步，请检查网络后重试' })).toBeTruthy();
  failFirstPage = false;
  await fireEvent.press(view.getByRole('button', { name: '重试' }));
  const announcement = await view.findByRole('button', { name: '校务通知，未读', expanded: false });
  expect(view.getByRole('button', { name: '早先通知，未读' })).toBeTruthy();
  expect(view.queryByText('真实公告正文')).toBeNull();
  await fireEvent.press(announcement);
  expect(view.getByRole('button', { name: '校务通知', expanded: true })).toBeTruthy();
  expect(view.getByText('真实公告正文')).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '加载更多' }));
  expect(view.queryByRole('button', { name: '加载更多' })).toBeNull();
  expect(view.queryByRole('button', { name: /过期公告/ })).toBeNull();
  await fireEvent.press(view.getByRole('button', { name: '关闭公告栏' }));
  await fireEvent.press(await view.findByRole('button', { name: '公告栏，有未读公告' }));
  expect(await view.findByRole('button', { name: '校务通知', expanded: false })).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '早先通知，未读' }));
  expect(view.getByText('早先公告正文')).toBeTruthy();
  expect(view.queryByText('真实公告正文')).toBeNull();
  await fireEvent.press(view.getByRole('button', { name: '关闭公告栏' }));
  expect(await view.findByRole('button', { name: '公告栏' })).toBeTruthy();
  expect(view.queryByRole('button', { name: '公告栏，有未读公告' })).toBeNull();
});
const introService = 'campus-ledger.campus-guide.intro.person';
const storedGuide = (service: string) => ({
  service, username: 'guide', password: 'done', storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH,
});
const localGuide = new Map<string, ReturnType<typeof storedGuide>>();

beforeEach(() => {
  jest.clearAllMocks();
  localGuide.clear();
  localGuide.set(introService, storedGuide(introService));
  jest.mocked(Keychain.getGenericPassword).mockImplementation(async options => localGuide.get(options?.service ?? '') ?? false);
  jest.mocked(Keychain.setGenericPassword).mockImplementation(async (_user, _value, options) => {
    const service = options?.service ?? '';
    localGuide.set(service, storedGuide(service));
    return { service, storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH };
  });
  clearAvatarCache();
  pendingAddStore.reset();
});

test('跨月结果留在首页，校史馆可重试、翻页并展开历史合影', async () => {
  const report = {
    season: '2026-10', buildings: [{ family: 'canteen', level: 5, tile: tile(4) }],
    levelCounts: [0, 0, 0, 0, 1], buildingCount: 1, highestLevel: 5, score: 50,
    buildingCoins: 960, vaultCoins: 18, budgetMet: true, pointsReward: 10, pointsPending: true,
  };
  let attempts = 0;
  const { view } = await setup(() => ok({
    built: [], landFull: false, campus: { ...campus([building(1)]), seasonHistoryAvailable: true, settledSeason: report },
  }), undefined, undefined, url => {
    if (url.endsWith('/game/seasons')) {
      if (++attempts === 1) return fail(503, 'SERVICE_UNAVAILABLE');
      return ok({ items: [{ ...report, pointsPending: false }], nextCursor: '2026-10' });
    }
    if (url.endsWith('/game/seasons?cursor=2026-10')) return ok({ items: [{ ...report, season: '2026-09' }], nextCursor: null });
    return unsetMonthBudget(url);
  });
  const notice = await view.findByRole('button', { name: '上一季已结算 · 查看奖励' });
  expect(attempts).toBe(0);
  await fireEvent.press(notice);
  expect(await view.findByLabelText('+978 青禾币已入账')).toBeTruthy();
  expect(view.getByLabelText('10 积分，待发放')).toBeTruthy();
  expect(view.queryByText('建筑折算')).toBeNull();
  await fireEvent.press(view.getByRole('button', { name: '奖励明细', expanded: false }));
  expect(view.getByText('预算达标 ×1.2')).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '前往校史馆' }));
  expect(await view.findByText('赛季记录暂时没连上')).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '重试' }));
  const recentSeason = await view.findByRole('button', { name: /2026 年 10 月/, expanded: true });
  expect(view.getByRole('image', { name: '2026 年 10 月校园合影，1 栋楼' })).toBeTruthy();
  expect(view.getByLabelText('10 积分，已发放')).toBeTruthy();
  await fireEvent.press(recentSeason);
  expect(view.queryByRole('image', { name: '2026 年 10 月校园合影，1 栋楼' })).toBeNull();
  await fireEvent.press(view.getByRole('button', { name: /2026 年 10 月/, expanded: false }));
  expect(view.getByRole('image', { name: '2026 年 10 月校园合影，1 栋楼' })).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '积分奖励档位', expanded: false }));
  expect(view.getByLabelText('30 分奖励 10 积分，未达成')).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '加载更多赛季' }));
  expect(await view.findByRole('button', { name: /2026 年 9 月/, expanded: false })).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '关闭弹层' }));
  const stats = within(view.getByTestId('campus-status-row'));
  const seasonEntry = stats.getByRole('button', { name: '校史馆 本月 1 分' });
  expect(within(seasonEntry).getByText('11月赛季')).toBeTruthy();
  expect(stats.getByRole('button', { name: '青禾币 200' })).toBeTruthy();
  expect(view.queryByRole('button', { name: '上一季已结算 · 查看奖励' })).toBeNull();
  await fireEvent.press(seasonEntry);
  expect(await view.findByRole('header', { name: '校史馆' })).toBeTruthy();
  expect(await view.findByRole('button', { name: /2026 年 10 月/, expanded: false })).toBeTruthy();
});

test('首次引导通过实际记账和对应的新楼完成，重新打开首页时不重复引导', async () => {
  localGuide.delete(introService);
  const food = building(1);
  let reply = sync([]);
  const { view } = await setup(() => reply);
  expect(await view.findByRole('header', { name: '欢迎来到青禾校园' })).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '开始记账' }));
  await fireEvent.press(await view.findByLabelText('6'));
  reply = sync([food], [food], 1, false, food.id);
  await fireEvent.press(view.getByLabelText('保存'));
  expect(await view.findByRole('header', { name: '看看你的新楼' })).toBeTruthy();
  expect(view.getByText(/食堂窗口.*回到地图/)).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '回到校园' }));
  await waitFor(() => expect(localGuide.has(introService)).toBe(true));
  await view.unmount();
  const reopened = await setup(() => sync([food]));
  await reopened.view.findByLabelText(/青禾校园地图，共 1 栋楼/);
  expect(reopened.view.queryByRole('header', { name: '欢迎来到青禾校园' })).toBeNull();
});

test('跳过引导后重开账号仍直接进入校园', async () => {
  localGuide.delete(introService);
  const { view } = await setup(() => sync([]));
  await fireEvent.press(await view.findByRole('button', { name: '跳过引导' }));
  await waitFor(() => expect(localGuide.has(introService)).toBe(true));
  await view.unmount();
  const reopened = await setup(() => sync([]));
  await reopened.view.findByRole('button', { name: '预算与统计' });
  expect(reopened.view.queryByRole('header', { name: '欢迎来到青禾校园' })).toBeNull();
});

test('访客档案可入住、按匹配度派工和换岗，首次入住触发小禾讲解', async () => {
  const student = {
    id: 'student-1', templateKey: 'test-student', name: '小林', personality: '沉稳',
    abilities: { cooking: 5, knowledge: 4, sports: 3, social: 2, handiwork: 1 },
    favoriteFamily: 'canteen', lines: ['今天想来帮忙。'], status: 'visitor',
    buildingId: null as string | null, matchScore: null as number | null, mood: null as string | null,
  };
  const food = building(1);
  const library = building(2, 'library');
  const secondLibrary = building(3, 'library');
  const snapshot = () => ({
    ...campus([food, library, secondLibrary]), citizens: [student],
    buildings: [food, library, secondLibrary].map(item => item.id === student.buildingId
      ? { ...item, staff: [student.id], hourlyRate: 6 } : item),
  });
  const { view, http } = await setup(() => ok({ campus: snapshot(), built: [], landFull: false }),
    undefined, undefined, (url, init) => {
      if (url.endsWith('/residence')) {
        student.status = 'resident';
        return ok({ citizen: student, campus: snapshot() });
      }
      if (url.endsWith('/job')) {
        student.buildingId = JSON.parse(String(init?.body)).buildingId;
        student.matchScore = student.buildingId === food.id ? 5 : 4;
        student.mood = 'happy';
        return ok({ citizen: student, campus: snapshot() });
      }
    });

  await fireEvent.press(await view.findByRole('button', { name: '校园同学，1 位访客' }));
  await fireEvent.press(view.getByRole('button', { name: '小林，沉稳，查看档案' }));
  expect(view.getByLabelText('厨艺 5，满分 5')).toBeTruthy();
  expect(view.getByText('「今天想来帮忙。」')).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '邀请入住' }));
  await fireEvent.press(await view.findByRole('button', { name: '安排工作' }));
  await fireEvent.press(view.getByRole('button', { name: /^派到食堂窗口 · Lv1，空岗 1 个，厨艺匹配 5\/5$/ }));
  await fireEvent.press(await view.findByRole('button', { name: '更换岗位' }));
  expect(view.queryByRole('button', { name: /派到食堂窗口/ })).toBeNull();
  expect(view.getByRole('button', { name: /派到书店.*第 1 排第 3 格.*学识匹配 4\/5/ })).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: /派到书店.*第 1 排第 2 格.*学识匹配 4\/5/ }));
  expect(await view.findByText('当前岗位匹配 4/5 · 心情开心')).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '关闭弹层' }));
  expect(await view.findByRole('header', { name: '第一位同学入住啦' })).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '知道了' }));
  expect(localGuide.has('campus-ledger.campus-guide.citizen.person')).toBe(true);
  expect(http.mock.calls.filter(([url]) => url.endsWith('/job')).map(([, init]) => JSON.parse(String(init?.body))))
    .toEqual([{ buildingId: food.id }, { buildingId: library.id }]);
});

test('领币回执丢失时保留原键，重放后以当前快照更新钱包', async () => {
  const ready = { ...campus([building(1)]), vault: { amount: 9, cap: 1000 } };
  const receipt = { ...ready, vault: { amount: 0, cap: 1000 }, coins: 209 };
  const latest = { ...receipt, coins: 229 };
  let snapshot = ready;
  const keys: string[] = [];
  const { view } = await setup(() => ok({ campus: snapshot, built: [], landFull: false }), undefined, undefined, (url, init) => {
    if (!url.endsWith('/game/collect')) return undefined;
    keys.push(new Headers(init?.headers).get('Idempotency-Key') ?? '');
    snapshot = latest;
    return keys.length === 1 ? fail(503, 'SERVICE_UNAVAILABLE') : ok({ collected: 9, campus: receipt });
  });
  await fireEvent.press(await view.findByRole('button', { name: '一键领取全部 9 青禾币' }));
  expect(await view.findByRole('alert', { name: '结果还没确认，可以重试原操作' })).toBeTruthy();
  expect(view.getByRole('button', { name: '青禾币 200' })).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '重试原操作' }));
  expect(await view.findByRole('button', { name: '青禾币 229' })).toBeTruthy();
  expect(view.getByRole('button', { name: '金库待领取 0 青禾币，刷新金库' })).toBeTruthy();
  expect(keys[0]).toHaveLength(48);
  expect(keys).toEqual([keys[0], keys[0]]);
});

test('引导保存后校园同步失败，重试同步按原记账结果展示新楼且不重复入账', async () => {
  localGuide.delete(introService);
  const food = building(1);
  let reply = sync([]);
  const { view, http } = await setup(() => reply);
  await fireEvent.press(await view.findByRole('button', { name: '开始记账' }));
  await fireEvent.press(await view.findByLabelText('6'));
  reply = fail(503, 'SERVICE_UNAVAILABLE');
  await fireEvent.press(view.getByLabelText('保存'));
  const retry = await view.findByRole('button', { name: '重试同步' });
  expect(view.queryByRole('header', { name: '看看你的新楼' })).toBeNull();
  reply = sync([food], [food], 1, false, food.id);
  await fireEvent.press(retry);
  expect(await view.findByRole('header', { name: '看看你的新楼' })).toBeTruthy();
  expect(http.mock.calls.filter(([url, init]) => url.endsWith('/ledger/entries') && init?.method === 'POST')).toHaveLength(1);
});

test('建造次数用完时引导确认只记账，没有生成新楼', async () => {
  localGuide.delete(introService);
  const { view } = await setup(() => sync([building(1)], [], 5));
  await fireEvent.press(await view.findByRole('button', { name: '开始记账' }));
  await fireEvent.press(await view.findByLabelText('6'));
  await fireEvent.press(view.getByLabelText('保存'));
  expect(await view.findByRole('header', { name: '账已记下' })).toBeTruthy();
  expect(view.getAllByText(/这笔账照常记下，明天记账接着盖/).length).toBeGreaterThan(0);
  expect(view.queryByRole('header', { name: '看看你的新楼' })).toBeNull();
});

test('从多云直接设置月预算，保留预算卡所选的周，并以新快照刷新天气', async () => {
  let weather = 'cloudy';
  let saved = false;
  const { view, http } = await setup(() => ok({ built: [], landFull: false, campus: { ...campus([]), rulesVersion: 'campus-v2', weather } }),
    undefined, undefined, (url, init) => {
      if (url.endsWith('/budgets') && init?.method === 'PUT') {
        saved = true;
        weather = 'sunny';
        return ok({ budget: { amount: '100.00' } });
      }
      const cycle = url.match(/\/budgets\?period=(month|week)&start=(\d{4}-\d{2}-\d{2})/);
      if (cycle) return ok({
        period: cycle[1], start: cycle[2], end: '2099-01-01',
        budget: saved && cycle[1] === 'month' ? { amount: '100.00', version: 1 } : null,
        progress: { spent: '0.00', remaining: saved && cycle[1] === 'month' ? '100.00' : null, ratioBps: null, overBudget: false },
      });
    });
  const cloudy = await view.findByRole('button', { name: '校园天气：多云' });
  expect(await view.findByRole('button', { name: /小禾：.*还没设月预算[\s\S]*建筑折算青禾币 ×1\.2/ })).toBeTruthy();
  expect(view.queryByText('产量不变')).toBeNull();
  expect(view.queryByText('多云')).toBeNull();
  await fireEvent.press(view.getByRole('button', { name: '预算与统计' }));
  await fireEvent.press(view.getByRole('button', { name: '预算周期：周' }));
  await fireEvent.press(cloudy);
  expect(await view.findByRole('header', { name: '校园天气' })).toBeTruthy();
  expect(view.getByText('产量不变')).toBeTruthy();
  expect(view.getByText('天气会影响地图上所有楼栋的产量。')).toBeTruthy();
  await fireEvent.press(await view.findByRole('button', { name: '设置月预算' }));
  expect(await view.findByRole('header', { name: '设置本月预算' })).toBeTruthy();
  await fireEvent.changeText(view.getByLabelText('预算金额（元）'), '100');
  await fireEvent.press(view.getByRole('button', { name: '保存' }));
  const sunny = await view.findByRole('button', { name: '校园天气：晴' });
  expect(view.getByRole('button', { name: '预算周期：周', selected: true })).toBeTruthy();
  await fireEvent.press(sunny);
  expect(await view.findByText('产量 +10%')).toBeTruthy();
  const [, put] = http.mock.calls.find(([url, init]) => url.endsWith('/budgets') && init?.method === 'PUT')!;
  expect(JSON.parse(String(put?.body))).toMatchObject({ period: 'month', amount: '100' });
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
  expect(view.getByText('今天还没有记账，记一笔吧。')).toBeTruthy();
});

test('游戏应急关闭（503 GAME_UNAVAILABLE）：仍是校园首页，小禾说明暂未开放，预算与统计直接展开', async () => {
  const { view, syncCalls } = await setup(() => fail(503, 'GAME_UNAVAILABLE'), undefined, undefined, unsetMonthBudget);
  await waitFor(() => expect(syncCalls().length).toBeGreaterThan(0));
  await waitFor(() => expect(view.getByText('青禾校园暂未开放，记账、预算和统计照常使用。')).toBeTruthy());
  // 旧版插画首页已退役。
  expect(view.queryByLabelText('校园小路插画：小林走在去食堂的路上')).toBeNull();
  expect(view.getByRole('image', { name: '青禾校园预览' })).toBeTruthy();
  expect(view.queryByLabelText(/^青禾币/)).toBeNull();
  expect(view.queryByRole('button', { name: '预算与统计' })).toBeNull();
  expect(view.getByRole('button', { name: '预算周期：月' })).toBeTruthy();
  expect(view.queryByText(/青禾校园暂时无法读取/)).toBeNull();
  expect(view.getByRole('button', { name: '公告栏' })).toBeEnabled();
  expect(view.getByRole('button', { name: '记一笔' }).props.accessibilityState.disabled).toBe(false);
  expect(await view.findByRole('button', { name: /小禾：青禾校园暂未开放.*还没设月预算/ })).toBeTruthy();
  expect(view.queryByRole('button', { name: seasonBonus })).toBeNull();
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
  const campusState = () => ({ ...campus([]), rulesVersion: 'campus-v2', coins,
    exchange: { available: true, weekRemaining: coins === 200 ? 300 : 299 } });
  const send = jest.fn((request: RequestInit | undefined): Reply => {
    expect(request?.body).toBe('{"points":1}');
    if (send.mock.calls.length === 1) return fail(503, 'SERVICE_UNAVAILABLE');
    coins = 100;
    // 请求可能在服务端升级前完成，按原键重放仍返回 v1 回执。
    return ok({ points: 1, coinsSpent: 100, weekRemaining: 19,
      campus: { ...campusState(), rulesVersion: 'campus-v1', exchange: { available: true, weekRemaining: 19 } } });
  });
  const { view, http } = await setup(() => ok({ built: [], landFull: false, campus: campusState() }), send);
  const reads = () => http.mock.calls.filter(([url]) => url.endsWith('/engagement/summary')).length;
  await fireEvent.press(await view.findByRole('button', { name: '青禾币 200' }));
  expect(view.getByRole('header', { name: '青禾币兑换积分' })).toBeTruthy();
  expect(view.getByText('300 积分')).toBeTruthy();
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

test('第 6 笔不出新楼，楼详情打开时小禾仍会提示今日已满', async () => {
  const five = [1, 2, 3, 4, 5].map(n => building(n));
  const { view, syncCalls } = await setup(() => sync(five, [], 5));
  await waitFor(() => expect(view.getByText('今天还没有记账，记一笔吧。')).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '小禾头像' }));
  const map = view.getByTestId('campus-map');
  await fireEvent(map, 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 420 } } });
  await fireEvent(map, 'accessibilityAction', { nativeEvent: { actionName: 'nextBuilding' } });
  expect(view.getByText('食堂窗口 Lv1')).toBeTruthy();
  const before = syncCalls().length;
  await fireEvent.press(view.getByRole('button', { name: '记一笔' }));
  await waitFor(() => expect(view.getByLabelText('6')).toBeTruthy());
  await fireEvent.press(view.getByLabelText('6'));
  await fireEvent.press(view.getByLabelText('保存'));
  await waitFor(() => expect(syncCalls().length).toBeGreaterThan(before));
  await waitFor(() => expect(view.getByText('今天的 5 栋楼已经盖满啦！这笔账照常记下，明天记账接着盖。')).toBeTruthy());
  expect(view.queryByTestId(/^arrival-/)).toBeNull();
  await fireEvent.press(view.getByRole('button', { name: '小禾头像' }));
  expect(view.queryByRole('button', { name: /今天的 5 栋楼已经盖满/ })).toBeNull();
});

test('额度用完时先提示建造限制，跨日返回后恢复赛季加成说明', async () => {
  const five = [1, 2, 3, 4, 5].map(n => building(n));
  let used = 5;
  const { view } = await setup(() => sync(five, [], used), undefined, undefined, unsetMonthBudget);
  expect(await view.findByText('今天还没有记账，记一笔吧。')).toBeTruthy();
  expect(await view.findByRole('button', { name: seasonBonus })).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '记一笔' }));
  await waitFor(() => expect(view.getByLabelText('6')).toBeTruthy());
  await fireEvent.press(view.getByLabelText('6'));
  await fireEvent.press(view.getByLabelText('保存'));
  await waitFor(() => expect(view.getByText(/今天的 5 栋楼已经盖满啦/)).toBeTruthy());
  expect(view.queryByRole('button', { name: seasonBonus })).toBeNull();
  used = 0;
  await fireEvent.press(view.getByRole('button', { name: '账单' }));
  await waitFor(() => expect(view.getByRole('button', { name: '首页' })).toBeTruthy());
  await fireEvent.press(view.getByRole('button', { name: '首页' }));
  await waitFor(() => expect(view.getByText('今天还没有记账，记一笔吧。')).toBeTruthy());
  expect(view.queryByText(/今天的 5 栋楼已经盖满啦/)).toBeNull();
  expect(await view.findByRole('button', { name: seasonBonus })).toBeTruthy();
});

test('补建出新楼：先播放落地并显示标签，结束后移出队列', async () => {
  const { view } = await setup(() => sync([building(1), building(2, 'library')], [building(2, 'library')]));
  await waitFor(() => expect(view.getByText('今天还没有记账，记一笔吧。')).toBeTruthy());
  expect(view.queryByText(/这笔.*盖起了/)).toBeNull();
  await fireEvent(view.getByLabelText(/青禾校园地图/), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 450 } } });
  expect(view.getByTestId('arrival-b2')).toBeTruthy();
  // 已有的楼直接画出，新楼播落地。默认亮色首页配白天的校园，8 个同学在走。
  expect(view.getByTestId('building-b1')).toBeTruthy();
  expect(view.queryByTestId('building-b3')).toBeNull();
  expect(view.getByTestId('campus-ground-day')).toBeTruthy();
  expect(view.getAllByTestId(/^walker-/)).toHaveLength(8);
  expect(view.getByText('餐饮 ¥12.5')).toBeTruthy();
  await waitFor(() => expect(view.queryByTestId('arrival-b2')).toBeNull(), { timeout: 5000 });
  expect(view.queryByText('餐饮 ¥12.5')).toBeNull();
}, 10000);

test('首页和账单页记账都用账目 ID 匹配新楼，首次回首页提示，离开后恢复今日概览', async () => {
  const food = building(1);
  const unrelated = building(2, 'library');
  const second = building(3, 'canteen');
  let made = [food, unrelated];
  let reply = sync(made, [], 4);
  const { view } = await setup(() => reply, undefined, undefined, url => url.includes('/ledger/entries?')
    ? ok({ items: [], nextCursor: 'next', totalCount: 124, totals: { income: '0.00', expense: '42.50', balance: '-42.50' } })
    : undefined);
  const save = async () => {
    await fireEvent.press(view.getByRole('button', { name: '记一笔' }));
    await fireEvent.press(await view.findByLabelText('1'));
    await fireEvent.press(view.getByLabelText('保存'));
    await waitFor(() => expect(view.queryByLabelText('保存')).toBeNull());
  };
  const daily = '今天记了 124 笔，支出 ¥42.50';
  const newBuilding = '这笔餐饮支出盖起了食堂窗口。';
  expect(await view.findByText(daily)).toBeTruthy();
  made = [food, unrelated, second];
  reply = sync(made, [unrelated, second], 5, true, second.id);
  await save();
  expect(await view.findByRole('button', { name: `小禾：${newBuilding}` })).toBeTruthy();
  reply = sync(made);
  await fireEvent.press(view.getByRole('button', { name: '账单' }));
  await fireEvent.press(await view.findByRole('button', { name: '首页' }));
  expect(await view.findByText(daily)).toBeTruthy();
  expect(view.queryByText(newBuilding)).toBeNull();
  await fireEvent.press(view.getByRole('button', { name: '账单' }));
  await save();
  reply = sync(made, [second], 5, false, second.id);
  await fireEvent.press(await view.findByRole('button', { name: '首页' }));
  expect(await view.findByText(newBuilding)).toBeTruthy();
});

test('气泡使用月预算与今日汇总，说明赛季加成条件并打开小禾问答', async () => {
  const { view, http } = await setup(() => sync([building(1)]), undefined, undefined, url => {
    const start = url.match(/\/budgets\?period=month&start=(\d{4}-\d{2})-01/)?.[1];
    if (!start) return;
    return ok({
      period: 'month', start: `${start}-01`, end: '2099-01-01', budget: { amount: '100.00', version: 1 },
      progress: { spent: '30.00', remaining: '70.00', ratioBps: 3000, overBudget: false,
        allocation: { planned: '10.00', remaining: '60.00', ratioBps: 4000, overBudget: false } },
    });
  });
  const bubble = await view.findByRole('button', { name: /小禾：今天还没有记账.*月预算剩余 ¥60\.00/ });
  expect(bubble.props.accessibilityLabel).toContain('赛季结算上线后，设有月预算且月末实际支出未超预算，建筑折算青禾币 ×1.2。');
  expect(bubble).toHaveTextContent(seasonBonus);
  await fireEvent.press(bubble);
  await waitFor(() => expect(http.mock.calls.some(([url]) => url.endsWith('/ai/consent'))).toBe(true));
  expect(http.mock.calls.some(([url]) => url.includes('/operations'))).toBe(false);
});

test('小禾头像和对话在地图下方，收起和展开时同学与一键领取的位置保持稳定', async () => {
  const snapshot = { ...campus([building(1)]), vault: { amount: 9, cap: 1000 } };
  const { view } = await setup(() => ok({ built: [], landFull: false, campus: snapshot }));
  await view.findByRole('button', { name: '一键领取全部 9 青禾币' });
  const frame = () => within(view.getByTestId('campus-map-frame'));
  const toolbar = () => frame().getByTestId('campus-people-toolbar');
  const xiaohe = () => within(view.getByTestId('xiaohe-row'));
  const mascot = () => xiaohe().getByRole('button', { name: '小禾头像' });
  const bottom = StyleSheet.flatten(toolbar().props.style).bottom;
  const height = StyleSheet.flatten(view.getByTestId('campus-map-frame').props.style).height;
  expect(within(toolbar()).getByRole('button', { name: '校园同学' })).toBeTruthy();
  expect(within(toolbar()).getByRole('button', { name: '一键领取全部 9 青禾币' })).toBeTruthy();
  expect(xiaohe().getByTestId('xiaohe-speech')).toBeTruthy();
  expect(frame().queryByTestId('xiaohe-row')).toBeNull();
  await fireEvent.press(mascot());
  expect(view.queryByTestId('xiaohe-speech')).toBeNull();
  expect(toolbar()).toHaveStyle({ bottom });
  await fireEvent.press(mascot());
  expect(view.getByTestId('xiaohe-speech')).toBeTruthy();
  expect(toolbar()).toHaveStyle({ bottom });
  expect(view.getByTestId('campus-map-frame')).toHaveStyle({ height });
});

test('点头像收起建议，从账单页记账回首页仍弹出建楼提示，结束后恢复收起', async () => {
  const food = building(1);
  let reply = sync([]);
  const { view } = await setup(() => reply);
  const mascot = () => view.getByRole('button', { name: '小禾头像' });
  expect(mascot().props.accessibilityState.expanded).toBe(true);
  await fireEvent.press(mascot());
  expect(mascot().props.accessibilityState.expanded).toBe(false);
  expect(view.queryByRole('button', { name: /^小禾：/ })).toBeNull();
  await fireEvent.press(view.getByRole('button', { name: '账单' }));
  await fireEvent.press(await view.findByRole('button', { name: '记一笔' }));
  await fireEvent.press(await view.findByLabelText('1'));
  await fireEvent.press(view.getByLabelText('保存'));
  await waitFor(() => expect(view.queryByLabelText('保存')).toBeNull());
  reply = sync([food], [food], 1, false, food.id);
  await fireEvent.press(view.getByRole('button', { name: '首页' }));
  expect(await view.findByRole('button', { name: '小禾：这笔餐饮支出盖起了食堂窗口。' })).toBeTruthy();
  expect(mascot().props.accessibilityState.expanded).toBe(true);
  await waitFor(() => expect(mascot().props.accessibilityState.expanded).toBe(false), { timeout: 7200 });
  expect(view.queryByRole('button', { name: /^小禾：/ })).toBeNull();
  await fireEvent.press(mascot());
  expect(await view.findByRole('button', { name: /小禾：今天还没有记账/ })).toBeTruthy();
}, 12000);

test('读取预算和今日账单失败时保留可点击的校园提示，并明确显示账单暂不可用', async () => {
  const { view } = await setup(() => sync([building(1)]), undefined, undefined, url =>
    url.includes('/ledger/entries?') || url.includes('/budgets?')
      ? fail(503, 'SERVICE_UNAVAILABLE') : undefined);
  expect(await view.findByRole('button', { name: /小禾：今天还能盖 4 栋楼/ })).toBeTruthy();
  await fireEvent.press(view.getByRole('button', { name: '预算与统计' }));
  expect(await view.findByText('今日账单暂不可用')).toBeTruthy();
  expect(view.queryByText('今天还没有记账，记一笔吧。')).toBeNull();
  expect(view.queryByText(/还没设月预算/)).toBeNull();
  expect(view.queryByRole('button', { name: seasonBonus })).toBeNull();
});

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
