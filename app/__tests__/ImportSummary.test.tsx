import React from 'react';
import { render } from '@testing-library/react-native';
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
jest.mock('../src/screens/imports/ImportRowEditor', () => ({
  ImportRowEditor: () => null,
}));

const mockFlow = { current: {} as Record<string, unknown> };

const duplicateRow: ImportRow = {
  ordinal: 1,
  kind: 'ready',
  source: { sheet: '微信明细', row: 12 },
  normalized: null,
  sourceFields: null,
  sourceTime: null,
  problems: [],
  review: {
    decision: 'skip',
    explicit: false,
    duplicate: { reason: 'history', firstOrdinal: null },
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
    pagination: { page: 1, limit: 20, totalRows: 2, reviewRows: 2 },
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
  const navigation = { navigate: jest.fn(), goBack: jest.fn(), popTo: jest.fn() };
  return await render(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width: 360, height: 780 },
        insets: { top: 0, left: 0, right: 0, bottom: 0 },
      }}
    >
      <ImportScreen navigation={navigation as never} route={{ key: 'k', name: 'ImportBills' } as never} />
    </SafeAreaProvider>,
  );
}

describe('导入确认页的默认决策展示', () => {
  it('把 48 行能自动确认的和 2 行要人判断的分开说清', async () => {
    const view = await mount(preview({}));
    expect(view.getByText('48 行将入账')).toBeTruthy();
    expect(view.getByText(/2 行待你处理 · 疑似重复 2/)).toBeTruthy();
    expect(view.getByText('自动确认这 48 行')).toBeTruthy();
    expect(view.getByText(/其余 48 行没有异常/)).toBeTruthy();
    expect(
      view.getByRole('button', { name: /确认入账 · 还有 50 行未决定/ }),
    ).toBeDisabled();
  });

  it('系统自动确认的行和你跳过的行有不同标签', async () => {
    const view = await mount(
      preview({
        rows: [autoRow, skippedRow],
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
    expect(view.getByText('已自动确认')).toBeTruthy();
    expect(view.getByText('你已跳过')).toBeTruthy();
    expect(view.getByText(/系统自动确认 45 行 · 你确认 2 行/)).toBeTruthy();
    expect(view.getByRole('button', { name: '确认入账' })).toBeEnabled();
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
    expect(view.getByText('0 行将入账')).toBeTruthy();
    expect(view.getByText(/50 行待你处理 · 疑似重复 50/)).toBeTruthy();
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
    expect(view.getByText(/你改过但没选入账 1/)).toBeTruthy();
    expect(view.getByText(/你改过的行不会被自动确认/)).toBeTruthy();
    expect(
      view.getByRole('button', { name: /确认入账 · 还有 1 行未决定/ }),
    ).toBeDisabled();
  });
});
