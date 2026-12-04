import React from 'react';
import { NavigationContext } from '@react-navigation/native';
import { fireEvent, render } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import type { Preview, ImportRow } from '../src/screens/imports/importApi';
import { ImportScreen } from '../src/screens/imports/ImportScreen';

jest.mock('../src/auth/context', () => ({
  useSession: () => ({
    manager: {
      scope: () => ({
        client: { get: async () => ({ count: 3 }) },
        current: () => true,
      }),
    },
    state: { userId: 'u'.repeat(32) },
  }),
}));

jest.mock('../src/screens/imports/useImportPreview', () => ({
  useImportPreview: () => mockFlow.current,
}));
jest.mock('../src/screens/imports/useImportConfirmation', () => ({
  useImportConfirmation: () => ({
    state: { stage: 'idle' },
    prepare: jest.fn(),
  }),
}));
jest.mock('../src/screens/imports/ImportConfirmationPanel', () => ({
  ImportConfirmationPanel: () => null,
}));

const mockFlow = { current: {} as Record<string, unknown> };

const duplicateRow: ImportRow = {
  ordinal: 1,
  kind: 'ready',
  source: { sheet: '微信明细', row: 12 },
  normalized: {
    merchant: '瑞幸咖啡', status: '支付成功', occurredOn: '2026-11-17',
    amountMinor: '7', direction: 'expense', transactionType: '商户消费',
  },
  sourceFields: null,
  sourceTime: null,
  problems: [],
  review: {
    decision: 'skip',
    explicit: false,
    duplicate: { reason: 'in_file', firstOrdinal: 0 },
    duplicateOverride: false,
    eligible: false,
    blockers: ['DUPLICATE_NOT_OVERRIDDEN'],
    effective: {
      amount: '0.07',
      direction: 'expense',
      occurredOn: '2026-11-17',
      merchant: '瑞幸咖啡',
      note: null,
      categoryId: null,
    },
  },
};

const autoRow: ImportRow = {
  ordinal: 0,
  kind: 'ready',
  source: { sheet: '微信明细', row: 8 },
  normalized: null,
  sourceFields: null,
  sourceTime: null,
  problems: [],
  review: {
    decision: 'include',
    explicit: true,
    auto: true,
    decisionSource: 'auto',
    duplicate: null,
    duplicateOverride: false,
    eligible: true,
    blockers: [],
    effective: {
      amount: '12.50',
      direction: 'expense',
      occurredOn: '2026-11-16',
      merchant: '食堂三楼',
      note: null,
      categoryId: null,
    },
  },
};

const skippedRow: ImportRow = {
  ...autoRow,
  ordinal: 2,
  source: { ...autoRow.source, row: 9 },
  review: {
    ...autoRow.review!,
    decision: 'skip',
    decisionSource: 'user',
    auto: false,
    eligible: true,
  },
};

function preview(over: {
  rows?: ImportRow[];
  review?: Partial<NonNullable<NonNullable<Preview['summary']>['review']>>;
  reviewRows?: number;
  selection?: { count: number; income: string; expense: string };
}): Preview {
  return {
    id: 'b'.repeat(32),
    version: 2,
    state: 'preview_ready',
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    duplicateDetection: 'complete',
    confirmationAvailable: true,
    selection: over.selection ?? { count: 0, income: '0.00', expense: '0.00' },
    summary: {
      total: 50,
      stagingVersion: 3,
      review: {
        include: 48,
        skip: 0,
        pendingInvalid: 0,
        pendingConfirmation: 0,
        pendingDuplicate: 2,
        autoInclude: 0,
        userInclude: 0,
        pendingAuto: 48,
        pendingEdited: 0,
        ...over.review,
      },
    },
    pagination: { page: 1, limit: 20, totalRows: 2, reviewRows: over.reviewRows ?? 2 },
    rows: over.rows ?? [duplicateRow],
  };
}

async function mount(view: Preview, filter = 'review') {
  mockFlow.current = {
    state: {
      stage: 'preview',
      preview: view,
      name: '微信支付账单.xlsx',
      categories: [],
      message: undefined,
      retry: undefined,
      rowErrorOrdinal: undefined,
      aliasNotice: undefined,
    },
    busy: false,
    filter,
    aliasStorage: 'ready',
    setFilter: jest.fn(),
    retryAliasStorage: jest.fn(),
    reset: jest.fn(),
    refresh: jest.fn(),
    choose: jest.fn(),
    cancel: jest.fn(),
    saveRow: jest.fn(),
    goToPage: jest.fn(),
    loadCategories: jest.fn(),
    applyDefaults: jest.fn(),
    retry: jest.fn(),
  };
  const navigation = {
    navigate: jest.fn(), goBack: jest.fn(), popTo: jest.fn(),
    isFocused: () => true, addListener: () => () => {},
  };
  const screen = await render(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width: 360, height: 780 },
        insets: { top: 0, left: 0, right: 0, bottom: 0 },
      }}
    >
      <NavigationContext.Provider value={navigation as never}>
        <ImportScreen navigation={navigation as never} route={{ key: 'k', name: 'ImportBills' } as never} />
      </NavigationContext.Provider>
    </SafeAreaProvider>,
  );
  await screen.findByRole('header', { name: '导入账单' });
  return Object.assign(screen, { navigation });
}

it('导入页底栏的首页按目的地跳转', async () => {
  const view = await mount(preview({}));
  await fireEvent.press(view.getByRole('button', { name: '首页' }));
  expect(view.navigation.popTo).toHaveBeenCalledWith('Home');
  expect(view.navigation.goBack).not.toHaveBeenCalled();
});

describe('导入确认页的默认决策展示', () => {
  it('待核对摘要只显示各异常类型的数量', async () => {
    const view = await mount(preview({
      reviewRows: 4,
      review: { include: 46, pendingAuto: 46, pendingDuplicate: 1, pendingConfirmation: 2, pendingInvalid: 1 },
    }));
    expect(view.getByText('疑似重复 1')).toBeTruthy();
    expect(view.getByText('需补确认 2')).toBeTruthy();
    expect(view.getByText('无法解析 1')).toBeTruthy();
    expect(view.queryByText('46 行将入账')).toBeNull();
    expect(view.getByText('自动确认这 46 行')).toBeTruthy();
    expect(view.getByText(/其余 46 行没有异常/)).toBeTruthy();
    expect(
      view.getByRole('button', { name: /确认入账 · 还有 50 行未决定/ }),
    ).toBeDisabled();
  });

  it('系统自动确认的行和你跳过的行有不同标签', async () => {
    const view = await mount(
      preview({
        rows: [autoRow, skippedRow],
        reviewRows: 0,
        review: {
          include: 47,
          skip: 3,
          pendingDuplicate: 0,
          pendingAuto: 0,
          autoInclude: 45,
          userInclude: 2,
        },
      }),
    );
    expect(view.getAllByText('食堂三楼')).toHaveLength(2);
    expect(view.getAllByText('¥12.50')).toHaveLength(2);
    expect(view.queryByText('已自动确认')).toBeNull();
    expect(view.queryByText('你已跳过')).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: /^查看第 8 行详情/ }));
    expect(view.getByText('已自动确认')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '关闭弹层' }));
    await fireEvent.press(view.getByRole('button', { name: /^查看第 9 行详情/ }));
    expect(view.getByText('你已跳过')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '关闭弹层' }));
    expect(view.queryByText('47 行将入账')).toBeNull();
    expect(view.queryByText('微信支付账单.xlsx')).toBeNull();
    expect(view.getByRole('button', { name: '确认入账' })).toBeEnabled();
  });

  it('待核对列表保留名称和金额，详情与处理表单通过弹层打开', async () => {
    const view = await mount(preview({}));
    expect(view.getByRole('button', { name: '全选 (2)' })).toBeEnabled();
    expect(view.queryByText(/逐行勾选/)).toBeNull();
    expect(view.getByText('瑞幸咖啡')).toBeTruthy();
    expect(view.getByText('¥0.07')).toBeTruthy();
    expect(view.getByText('2026-11-17')).toBeTruthy();
    expect(view.getByText('同一文件内已有相同交易单号')).toBeTruthy();
    expect(view.queryByText('原始状态：支付成功')).toBeNull();
    expect(view.queryByRole('button', { name: '处理第 12 行' })).toBeNull();

    await fireEvent.press(view.getByRole('checkbox', { name: '勾选第 12 行' }));
    expect(view.getByRole('button', { name: '确认这 1 行' })).toBeEnabled();
    expect(view.getByRole('button', { name: '跳过这 1 行' })).toBeEnabled();

    await fireEvent.press(view.getByRole('button', { name: /^查看第 12 行详情/ }));
    expect(view.getByRole('header', { name: '第 12 行详情' })).toBeTruthy();
    expect(view.getByText('原始状态：支付成功')).toBeTruthy();
    expect(view.getByText('交易类型：商户消费')).toBeTruthy();
    expect(view.getByText('交易日期：2026-11-17')).toBeTruthy();
    expect(view.getByRole('button', { name: '跳过第 12 行' })).toBeEnabled();

    await fireEvent.press(view.getByRole('button', { name: '处理第 12 行' }));
    expect(view.getByRole('header', { name: '处理第 12 行' })).toBeTruthy();
    expect(view.getByLabelText('金额（元）')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: '关闭弹层' }));
    expect(view.queryByLabelText('金额（元）')).toBeNull();
    expect(view.getByRole('button', { name: /^查看第 12 行详情/ })).toBeTruthy();
  });

  it.each(['auto', 'confirmed'])('有待核对记录时，%s 页签仍隐藏入账摘要', async filter => {
    const view = await mount(preview({}), filter);
    expect(view.getByRole('button', { name: '预览筛选：待核对 (2)' })).toBeTruthy();
    expect(view.queryByText('48 行将入账')).toBeNull();
    expect(view.queryByText('疑似重复 2')).toBeNull();
  });

  it('只有可自动确认的记录时，自动页保留确认操作', async () => {
    const view = await mount(preview({ reviewRows: 0, rows: [], review: { pendingDuplicate: 0 } }), 'auto');
    expect(view.getByRole('button', { name: '自动确认这 48 行' })).toBeEnabled();
    expect(view.queryByText('48 行将入账')).toBeNull();
  });

  it('整份都是重复时不给空确认的机会，主按钮改为结束导入', async () => {
    const view = await mount(
      preview({
        review: {
          include: 0,
          skip: 0,
          pendingDuplicate: 50,
          pendingAuto: 0,
        },
      }),
    );
    expect(view.getByText('疑似重复 50')).toBeTruthy();
    expect(view.queryByText('需补确认 0')).toBeNull();
    expect(view.queryByText('无法解析 0')).toBeNull();
    expect(
      view.getByRole('button', { name: '没有要入账的行 · 结束本次导入' }),
    ).toBeEnabled();
    expect(view.queryByRole('button', { name: '确认入账' })).toBeNull();
  });

  it('改过但没选入账的行会单独点名，不会被静默忽略', async () => {
    const view = await mount(
      preview({
        review: {
          autoInclude: 47,
          include: 47,
          pendingAuto: 0,
          pendingEdited: 1,
          pendingDuplicate: 0,
        },
      }),
    );
    expect(view.getByText('你改过但没选入账的 1 行需要在下方逐行选定')).toBeTruthy();
    expect(
      view.getByRole('button', { name: /确认入账 · 还有 1 行未决定/ }),
    ).toBeDisabled();
  });
});
