import React from 'react';
import { AccessibilityInfo, Vibration } from 'react-native';
import * as Keychain from 'react-native-keychain';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { NavigationContainer } from '@react-navigation/native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { SessionProvider } from '../src/auth/context';
import { SessionManager } from '../src/auth/session';
import { clearAvatarCache } from '../src/screens/account/profileState';
import { RootNavigator } from '../src/navigation/RootNavigator';
import { pendingAddStore } from '../src/screens/ledger/addEntry';
import { MotionProvider } from '../src/motion/MotionProvider';
import { mergeBuildings, parseCampus } from '../src/game/campus';
import { buildingAt, buildingRect, siteOf } from '../src/game/camera';
import { keeperOf, mergeCheck, mergeCostFrom, refundOf, slotsOf, valueOf } from '../src/game/gameRules';
import { mateLabels, mergeHint } from '../src/game/BuildingPanel';
import { ApiClient } from '../src/api/client';
import { spacing } from '../src/theme/tokens';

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
const id = (order: number) => order.toString(16).padStart(32, '0');
const building = (order: number, family = 'canteen', level = 1) =>
  ({ id: id(order), family, level, tile: tile(order), staff: [] as string[], hourlyRate: 0 });
type B = ReturnType<typeof building>;
const campus = (buildings: B[], coins = 200) => ({
  rulesVersion: 'campus-v1', businessDay: '2026-11-28', serverNow: '2026-11-28T04:00:00.000Z', season: '2026-11',
  seasonScore: buildings.length, coins, vault: { amount: 0, cap: 1000 }, land: { columns: 5, rows: 6 },
  buildings, citizens: [], quota: { used: buildings.length, limit: 5 }, weather: null, streakDays: 0,
  exchange: { available: false, weekRemaining: 0 }, settledSeason: null,
});
const sync = (buildings: B[], coins?: number) => ok({ built: [], landFull: false, campus: campus(buildings, coins) });

async function setup(game: { sync: () => Reply; merge?: (body: unknown) => Reply; demolish?: (path: string) => Reply }) {
  let vault = { active: { token: 'a'.repeat(43), expiresAt: new Date(Date.now() + 86400000).toISOString() }, revocations: [], changes: [] };
  const http = jest.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/game/builds/sync')) return respond(game.sync());
    if (url.endsWith('/game/merges') && game.merge) return respond(game.merge(JSON.parse(String(init?.body))));
    if (url.includes('/game/buildings/') && init?.method === 'DELETE' && game.demolish) return respond(game.demolish(url));
    if (url.endsWith('/auth/me')) return respond(ok({ userId: 'person' }));
    if (url.endsWith('/users/me')) return respond(ok({ userId: 'person', account: 'student', nickname: null, school: null, grade: null, version: 1, avatarUrl: null }));
    if (url.endsWith('/categories')) return respond(ok([]));
    if (url.includes('/ledger/entries?')) return respond(ok({ items: [], nextCursor: null, totalCount: 0, totals: { income: '0.00', expense: '0.00', balance: '0.00' } }));
    return respond(ok({}));
  });
  const manager = new SessionManager('https://api.example.com', {
    read: async () => vault, write: async value => { vault = value as typeof vault; },
  }, http as unknown as typeof fetch);
  const view = await render(
    <SafeAreaProvider>
      <MotionProvider>
        <SessionProvider manager={manager}>
          <NavigationContainer><RootNavigator /></NavigationContainer>
        </SessionProvider>
      </MotionProvider>
    </SafeAreaProvider>,
  );
  await waitFor(() => expect(view.getByTestId('campus-map')).toBeTruthy());
  await fireEvent(view.getByTestId('campus-map'), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 420 } } });
  const calls = (match: (url: string, init?: RequestInit) => boolean) =>
    http.mock.calls.filter(([url, init]) => match(String(url), init as RequestInit | undefined)) as [string, RequestInit][];
  /** 读屏的“选下一栋楼”：按地块顺序轮流选中。 */
  const next = async () => fireEvent(view.getByTestId('campus-map'), 'accessibilityAction', { nativeEvent: { actionName: 'nextBuilding' } });
  return { view, http, calls, next };
}

beforeAll(() => {
  (globalThis as typeof globalThis & { RN$Bridgeless: boolean }).RN$Bridgeless = true;
});
beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(Keychain.getGenericPassword).mockImplementation(async options => {
    const service = options?.service ?? '';
    return service === 'campus-ledger.campus-guide.intro.person'
      ? { service, username: 'guide', password: 'done', storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH } : false;
  });
  clearAvatarCache();
  pendingAddStore.reset();
  // 移除动画：合成、拆除动画立即结束，便于断言随后的再同步。
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  jest.spyOn(Vibration, 'vibrate').mockImplementation(() => undefined);
});

describe('数值与判定（Spec 10 §5、§10）', () => {
  test('合成费用、岗位、结算价值与拆除返还', () => {
    expect([1, 2, 3, 4].map(mergeCostFrom)).toEqual([50, 150, 400, 1000]);
    expect(mergeCostFrom(5)).toBe(0);
    expect([1, 2, 3, 4, 5].map(slotsOf)).toEqual([1, 2, 2, 3, 4]);
    expect([1, 2, 3, 4, 5].map(valueOf)).toEqual([10, 40, 120, 320, 800]);
    expect([1, 2, 3, 4, 5].map(refundOf)).toEqual([5, 20, 60, 160, 400]);
  });

  test('可合成判定：满级、没有同种同级、币不足差多少、可合成', () => {
    const [a, b, c, d, top] = [building(1), building(2), building(3, 'canteen', 2), building(4, 'library'), building(5, 'canteen', 5)];
    const all = parseCampus(campus([a, b, c, d, top])).buildings;
    expect(mergeCheck(all, 200, all[4])).toEqual({ kind: 'max' });
    expect(mergeCheck(all, 200, all[2]).kind).toBe('alone');
    expect(mergeCheck(all, 200, all[3]).kind).toBe('alone');
    expect(mergeCheck(all, 30, all[0])).toMatchObject({ kind: 'short', cost: 50, need: 20 });
    const ready = mergeCheck(all, 50, all[0]);
    expect(ready).toMatchObject({ kind: 'ok', cost: 50 });
    expect(ready.kind === 'ok' && ready.mates.map(item => item.id)).toEqual([id(2)]);
    expect(mergeHint(mergeCheck(all, 30, all[0]), all[0])).toBe('合成要 50 青禾币，还差 20 币');
    expect(mergeHint(mergeCheck(all, 200, all[2]), all[2])).toBe('再有一栋食堂窗口 Lv2 就能合成');
    expect(keeperOf(all[1], all[0]).id).toBe(id(1));
  });

  test('方位标签：同方位多栋时按远近区分，标签互不相同', () => {
    const list = parseCampus(campus([building(1), building(2), building(7), building(12), building(17)])).buildings;
    const labels = mateLabels(list[0], list.slice(1));
    expect(new Set(labels.values()).size).toBe(4);
    for (const label of labels.values()) expect(label).toMatch(/^(右|右下|下|左下|左|左上|上|右上)方(近处|远处|第 \d 栋)?的那栋$/);
  });

  test('点按命中：点在楼上选中该楼，点在空地上不选', () => {
    const [a] = parseCampus(campus([building(1)])).buildings;
    const rect = buildingRect(siteOf(a.tile), a.family, a.level);
    expect(buildingAt([a], { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 })?.id).toBe(a.id);
    expect(buildingAt([a], { x: rect.x - rect.width, y: rect.y + rect.height / 2 })).toBeUndefined();
  });

  test('合成响应：保留的楼必须是两栋之一且在快照里，否则视为无法核对', async () => {
    const reply = (kept: B, list: B[]) => jest.fn(async () => respond(ok({ building: kept, campus: campus(list, 150) })));
    const lv2 = { ...building(1), level: 2 };
    const client = (impl: jest.Mock) => new ApiClient({ baseUrl: 'https://api.example.com', fetchImpl: impl as unknown as typeof fetch });
    await expect(mergeBuildings(client(reply(lv2, [lv2])), [id(1), id(2)], 'k'.repeat(32))).resolves.toMatchObject({ building: { level: 2 } });
    await expect(mergeBuildings(client(reply({ ...building(3), level: 2 }, [lv2])), [id(1), id(2)], 'k'.repeat(32))).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    await expect(mergeBuildings(client(reply(lv2, [building(1)])), [id(1), id(2)], 'k'.repeat(32))).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });
});

describe('首页地图上的合成与拆除', () => {
  test('建筑详情统一显示空楼和派工楼的每小时产量及员工人数', async () => {
    const buildings = [
      { ...building(1), hourlyRate: 4.4 },
      { ...building(2), hourlyRate: 99.9, staff: ['resident-a'] },
      { ...building(3), hourlyRate: 105.6, staff: ['resident-b'] },
    ];
    const { view, next } = await setup({ sync: () => sync(buildings) });
    await view.findByLabelText(/青禾校园地图，共 3 栋楼/);
    for (const { hourlyRate, staff } of buildings) {
      await next();
      expect(view.getByLabelText(`员工 ${staff.length} 人，岗位 1 个`)).toBeTruthy();
      expect(view.getByLabelText(`产量每小时 ${hourlyRate} 青禾币`)).toHaveTextContent(`产量${hourlyRate}币/时`);
    }
  });

  test('选中楼显示信息卡，高亮可合成的楼；确认合成后青禾币与地图立即更新', async () => {
    let buildings = [building(1), building(2), building(3, 'library')];
    let coins = 200;
    const { view, calls, next } = await setup({
      sync: () => sync(buildings, coins),
      merge: () => {
        buildings = [{ ...building(1), level: 2 }, building(3, 'library')];
        coins = 150;
        return ok({ building: buildings[0], campus: campus(buildings, coins) });
      },
    });
    await waitFor(() => expect(view.getByLabelText('青禾币 200')).toBeTruthy());
    const toolbar = () => view.getByTestId('campus-people-toolbar');
    const card = () => view.getByTestId('building-card');
    const fixed = { left: spacing.md, right: spacing.md, bottom: spacing.md };
    const toolbarHeight = 64;
    const cardBottom = spacing.md + toolbarHeight + spacing.sm;
    await fireEvent(toolbar(), 'layout', { nativeEvent: { layout: { x: 16, y: 340, width: 358, height: toolbarHeight } } });
    expect(toolbar()).toHaveStyle(fixed);
    await next();
    await fireEvent(card(), 'layout', { nativeEvent: { layout: { height: 140 } } });
    expect(toolbar()).toHaveStyle(fixed);
    expect(card()).toHaveStyle({ bottom: cardBottom });
    expect(view.getByText('食堂窗口 Lv1')).toBeTruthy();
    expect(view.getByLabelText('员工 0 人，岗位 1 个')).toBeTruthy();
    expect(view.getByLabelText('结算价值 10 青禾币')).toBeTruthy();
    expect(view.getByTestId(`ring-selected-${id(1)}`)).toBeTruthy();
    expect(view.getByTestId(`ring-mate-${id(2)}`)).toBeTruthy();
    expect(view.queryByTestId(`ring-mate-${id(3)}`)).toBeNull();
    expect(view.getByText('点地图上的高亮楼选择合成对象')).toBeTruthy();

    // 只有一栋可合成：直接进入确认。
    await fireEvent.press(view.getByRole('button', { name: '合成 · 50 币' }));
    await waitFor(() => expect(view.getByText('花费 50 青禾币，余额 200 → 150。')).toBeTruthy());
    await fireEvent(card(), 'layout', { nativeEvent: { layout: { height: 185 } } });
    expect(toolbar()).toHaveStyle(fixed);
    expect(card()).toHaveStyle({ bottom: cardBottom });
    expect(calls(url => url.endsWith('/game/merges'))).toHaveLength(0);
    await fireEvent.press(view.getByRole('button', { name: '确认合成' }));

    await waitFor(() => expect(view.getByLabelText('青禾币 150')).toBeTruthy());
    const [[, sent]] = calls(url => url.endsWith('/game/merges'));
    expect(sent.method).toBe('POST');
    expect(JSON.parse(String(sent.body))).toEqual({ buildingIds: [id(1), id(2)] });
    expect(new Headers(sent.headers).get('Idempotency-Key')).toMatch(/^[a-f0-9]{48}$/);
    expect(view.getByText('合成成功：食堂窗口升到 Lv2')).toBeTruthy();
    // 卡片跟着保留的楼显示新等级；地图换成 Lv2 的样子。
    expect(view.getByText('食堂窗口 Lv2')).toBeTruthy();
    expect(view.getByTestId(`building-${id(1)}-lv2`)).toBeTruthy();
    expect(view.getByLabelText(/青禾校园地图，共 2 栋楼/)).toBeTruthy();
    expect(await view.findByRole('header', { name: '第一次合成升级' })).toBeTruthy();
    expect(view.getByText(/两栋同类同级的楼合成了食堂窗口 Lv2/)).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '知道了' }));
    expect(Keychain.setGenericPassword).toHaveBeenCalledWith('guide', 'done', {
      service: 'campus-ledger.campus-guide.merge.person',
    });
    // 动画结束后再同步一次（腾出的地块今天还能补建）。
    await waitFor(() => expect(calls(url => url.endsWith('/game/builds/sync')).length).toBeGreaterThanOrEqual(2));
  });

  test('币不足：合成按钮置灰并说明差多少，不发请求', async () => {
    const { view, calls, next } = await setup({ sync: () => sync([building(1), building(2)], 30) });
    await waitFor(() => expect(view.getByLabelText('青禾币 30')).toBeTruthy());
    await next();
    const button = view.getByRole('button', { name: '合成 · 50 币' });
    expect(button.props.accessibilityState.disabled).toBe(true);
    expect(view.getByText('合成要 50 青禾币，还差 20 币')).toBeTruthy();
    expect(view.getByTestId(`ring-muted-${id(2)}`)).toBeTruthy();
    await fireEvent.press(button);
    expect(view.queryByText('合成升级')).toBeNull();
    expect(calls(url => url.endsWith('/game/merges'))).toHaveLength(0);
  });

  test('满级：按钮显示已满级', async () => {
    const { view, next } = await setup({ sync: () => sync([building(1, 'canteen', 5), building(2, 'canteen', 5)]) });
    await waitFor(() => expect(view.getByTestId('campus-map')).toBeTruthy());
    await next();
    expect(view.getByRole('button', { name: '已满级' }).props.accessibilityState.disabled).toBe(true);
    expect(view.getByText('已是最高级 Lv5，不能再合成')).toBeTruthy();
  });

  test('有多栋可合成：在地图选对象，同一张卡显示预览，可以更换或取消', async () => {
    const { view, next, calls } = await setup({ sync: () => sync([building(1), building(2), building(7)]) });
    await waitFor(() => expect(view.getByLabelText('青禾币 200')).toBeTruthy());
    await next();
    const map = view.getByTestId('campus-map');
    const [a, b, c] = parseCampus(campus([building(1), building(2), building(7)])).buildings;
    expect(map.props.accessibilityActions).toContainEqual({ name: `merge:${c.id}`, label: `与${mateLabels(a, [b, c]).get(c.id)}合成` });
    await fireEvent(map, 'accessibilityAction', { nativeEvent: { actionName: `merge:${c.id}` } });
    expect(view.getByRole('header', { name: '合成升级' })).toBeTruthy();
    expect(view.getByTestId(`merge-marker-${a.id}`)).toHaveTextContent('原地升级');
    expect(view.getByTestId(`merge-marker-${c.id}`)).toHaveTextContent('参与合成');
    await fireEvent(map, 'accessibilityAction', { nativeEvent: { actionName: `merge:${b.id}` } });
    expect(view.queryByTestId(`merge-marker-${c.id}`)).toBeNull();
    expect(view.getByTestId(`merge-marker-${b.id}`)).toHaveTextContent('参与合成');
    expect(calls(url => url.endsWith('/game/merges'))).toHaveLength(0);
    await fireEvent.press(view.getByRole('button', { name: '取消' }));
    expect(view.queryByText('合成升级')).toBeNull();
    expect(view.getByRole('header', { name: '食堂窗口 Lv1' })).toBeTruthy();
  });

  test('拆除必须二次确认，显示返还金额；确认后楼消失、币增加', async () => {
    let buildings = [{ ...building(1), level: 2 }];
    let coins = 200;
    const { view, calls, next } = await setup({
      sync: () => sync(buildings, coins),
      demolish: () => { buildings = []; coins = 220; return ok({ refunded: 20, campus: campus(buildings, coins) }); },
    });
    await waitFor(() => expect(view.getByLabelText('青禾币 200')).toBeTruthy());
    await next();
    await fireEvent.press(view.getByRole('button', { name: '拆除 · 返还 20 币' }));
    await waitFor(() => expect(view.getByText('拆除这栋楼？')).toBeTruthy());
    expect(view.getByText('食堂窗口 Lv2 · 返还 20 青禾币')).toBeTruthy();
    expect(calls(url => url.includes('/game/buildings/'))).toHaveLength(0);
    await fireEvent.press(view.getByRole('button', { name: '确认拆除' }));
    await waitFor(() => expect(view.getByLabelText('青禾币 220')).toBeTruthy());
    const [[url, sent]] = calls(u => u.includes('/game/buildings/'));
    expect(url.endsWith(`/game/buildings/${id(1)}`)).toBe(true);
    expect(sent.method).toBe('DELETE');
    expect(new Headers(sent.headers).get('Idempotency-Key')).toMatch(/^[a-f0-9]{48}$/);
    expect(view.getByText('已拆除，返还 20 青禾币')).toBeTruthy();
    expect(view.getByLabelText('青禾校园地图，还没有楼')).toBeTruthy();
    expect(view.queryByTestId('building-card')).toBeNull();
  });

  test('结果未确认（503）：留在确认页，重试沿用原幂等键', async () => {
    let attempt = 0;
    const merged = [{ ...building(1), level: 2 }];
    const { view, calls, next } = await setup({
      sync: () => sync(attempt >= 2 ? merged : [building(1), building(2)], attempt >= 2 ? 150 : 200),
      merge: () => (++attempt === 1 ? fail(503, 'SERVICE_UNAVAILABLE') : ok({ building: merged[0], campus: campus(merged, 150) })),
    });
    await waitFor(() => expect(view.getByLabelText('青禾币 200')).toBeTruthy());
    await next();
    await fireEvent.press(view.getByRole('button', { name: '合成 · 50 币' }));
    await waitFor(() => expect(view.getByRole('button', { name: '确认合成' })).toBeTruthy());
    await fireEvent.press(view.getByRole('button', { name: '确认合成' }));
    await waitFor(() => expect(view.getByText('网络不稳，结果还没确认，请再点一次确认')).toBeTruthy());
    expect(view.getByLabelText('青禾币 200')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '重试确认合成' }));
    await waitFor(() => expect(view.getByLabelText('青禾币 150')).toBeTruthy());
    const keys = calls(url => url.endsWith('/game/merges')).map(([, init]) => new Headers(init.headers).get('Idempotency-Key'));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  test('明确失败（币不足）：关闭确认、提示原因并刷新校园；下次操作换新键', async () => {
    let coins = 200;
    const { view, calls, next } = await setup({
      sync: () => sync([building(1), building(2)], coins),
      merge: () => { coins = 10; return fail(409, 'GAME_COINS_INSUFFICIENT'); },
    });
    await waitFor(() => expect(view.getByLabelText('青禾币 200')).toBeTruthy());
    const before = calls(url => url.endsWith('/game/builds/sync')).length;
    await next();
    await fireEvent.press(view.getByRole('button', { name: '合成 · 50 币' }));
    await waitFor(() => expect(view.getByRole('button', { name: '确认合成' })).toBeTruthy());
    await fireEvent.press(view.getByRole('button', { name: '确认合成' }));
    await waitFor(() => expect(view.getByText('青禾币不够了，校园已刷新')).toBeTruthy());
    await waitFor(() => expect(view.getByLabelText('青禾币 10')).toBeTruthy());
    expect(calls(url => url.endsWith('/game/builds/sync')).length).toBeGreaterThan(before);
    expect(view.queryByText('合成升级')).toBeNull();
  });

  test('动画：被并掉的楼退场、保留的楼升级弹起，播完后再同步', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    let buildings = [building(1), building(2)];
    const { view, calls, next } = await setup({
      sync: () => sync(buildings),
      merge: () => { buildings = [{ ...building(1), level: 2 }]; return ok({ building: buildings[0], campus: campus(buildings, 150) }); },
    });
    await waitFor(() => expect(view.getByLabelText('青禾币 200')).toBeTruthy());
    await next();
    await fireEvent.press(view.getByRole('button', { name: '合成 · 50 币' }));
    await waitFor(() => expect(view.getByRole('button', { name: '确认合成' })).toBeTruthy());
    const syncs = calls(url => url.endsWith('/game/builds/sync')).length;
    await fireEvent.press(view.getByRole('button', { name: '确认合成' }));
    await waitFor(() => expect(view.getByTestId(`ghost-${id(2)}`)).toBeTruthy());
    expect(view.getByTestId(`upgrade-${id(1)}`)).toBeTruthy();
    expect(view.getByTestId(`building-${id(1)}-lv2`)).toBeTruthy();
    await waitFor(() => expect(view.queryByTestId(`ghost-${id(2)}`)).toBeNull(), { timeout: 3000 });
    expect(view.queryByTestId(`upgrade-${id(1)}`)).toBeNull();
    await waitFor(() => expect(calls(url => url.endsWith('/game/builds/sync')).length).toBeGreaterThan(syncs));
  });

  test('点空地或收起按钮：卡片收起，小禾气泡回来', async () => {
    const { view, next } = await setup({ sync: () => sync([building(1)]) });
    await waitFor(() => expect(view.getByLabelText('青禾币 200')).toBeTruthy());
    await next();
    expect(view.getByTestId('building-card')).toBeTruthy();
    expect(view.queryByTestId('xiaohe-speech')).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '收起楼信息' }));
    expect(view.queryByTestId('building-card')).toBeNull();
    expect(view.getByTestId('xiaohe-speech')).toBeTruthy();
    await act(async () => {});
  });
});
