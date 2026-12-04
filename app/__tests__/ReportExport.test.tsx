import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { NativeModules } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { SessionProvider } from '../src/auth/context';
import type { SessionManager } from '../src/auth/session';
import { ReportExport } from '../src/screens/ledger/ReportExport';
import { addDays, dateTitle, localDate } from '../src/screens/ledger/ledgerFormat';

jest.mock('@react-navigation/native', () => ({
  useFocusEffect: (effect: () => void) => jest.requireActual('react').useEffect(effect, [effect]),
}));

const documents = {
  begin: jest.fn(),
  stage: jest.fn(),
  drop: jest.fn(),
  save: jest.fn(),
  share: jest.fn(),
};
const blob = { data: { blobId: 'mock-blob', offset: 0, size: 50 }, close: jest.fn() };

const today = localDate();
const [todayYear, todayMonth] = today.split('-').map(Number);
const monthStart = `${todayYear}-${String(todayMonth).padStart(2, '0')}-01`;

beforeEach(() => {
  jest.resetAllMocks();
  NativeModules.ReportDocuments = documents;
  documents.begin.mockResolvedValue('owner');
  documents.stage.mockResolvedValue('report');
  documents.drop.mockResolvedValue(undefined);
  documents.save.mockResolvedValue(false);
  documents.share.mockResolvedValue(undefined);
});

async function setup() {
  const session = new AbortController();
  const client = { getFile: jest.fn().mockResolvedValue(blob) };
  const snapshot = { status: 'authenticated', userId: 'account-a', pending: 0 };
  const manager = {
    baseUrl: 'https://api.example.com',
    reportScope: () => ({
      client, expiresAt: '2099-01-01', signal: session.signal, current: () => !session.signal.aborted,
    }),
    waitForReportCleanup: jest.fn().mockResolvedValue(undefined),
    restore: jest.fn().mockResolvedValue(undefined),
    subscribe: () => () => undefined,
    snapshot: () => snapshot,
  } as unknown as SessionManager;
  const view = await render(
    <SafeAreaProvider>
      <SessionProvider manager={manager}><ReportExport /></SessionProvider>
    </SafeAreaProvider>,
  );
  const press = (name: string | RegExp) => fireEvent.press(view.getByRole('button', { name }));
  await press('导出报表');
  return { view, client, press, session };
}

test('默认本月区间，选格式后按起止日期请求', async () => {
  const { view, client, press } = await setup();
  expect(view.getByRole('button', { name: '下载报表' })).toBeDisabled();
  await press('文件格式：PDF .pdf');
  await press('下载报表');
  await waitFor(() => expect(view.getByText('报表已下载')).toBeVisible());
  expect(client.getFile).toHaveBeenCalledWith(
    `/reports/statistics?format=pdf&from=${monthStart}&to=${today}`,
    expect.objectContaining({ mime: 'application/pdf' }),
    expect.objectContaining({ signal: expect.anything() }),
  );
  expect(view.getByText(`campus-ledger-report-${monthStart}_${today}.pdf`)).toBeVisible();
  await press('保存到手机');
  await waitFor(() => expect(view.getByText('已取消保存')).toBeVisible());
  expect(documents.drop).toHaveBeenCalledWith('report');
});

test('改起始日期后按新区间请求', async () => {
  const { view, client, press } = await setup();
  await press(`起始日期 ${monthStart}`);
  await press(dateTitle(today));
  await press('文件格式：Excel .xlsx');
  await press('下载报表');
  await waitFor(() => expect(view.getByText('报表已下载')).toBeVisible());
  expect(client.getFile.mock.calls[0][0]).toBe(
    `/reports/statistics?format=xlsx&from=${today}&to=${today}`,
  );
});

test('结束日期选择器允许今天并禁止之后的日期', async () => {
  const { view, press } = await setup();
  await press(`结束日期 ${today}`);
  expect(view.getByRole('button', { name: '下个月' })).toBeDisabled();
  const tomorrow = addDays(today, 1);
  if (tomorrow.slice(0, 7) === today.slice(0, 7)) {
    const future = view.getByRole('button', { name: dateTitle(tomorrow) });
    expect(future).toBeDisabled();
    await fireEvent.press(future);
    expect(view.getByRole('header', { name: '选择结束日期' })).toBeVisible();
  }
  await press(dateTitle(today));
  expect(view.getByRole('button', { name: `结束日期 ${today}` })).toBeVisible();
});

test('换号后清理迟到的原生临时文件', async () => {
  let finish!: (id: string) => void;
  documents.stage.mockReturnValue(new Promise<string>(resolve => { finish = resolve; }));
  const { view, press, session } = await setup();
  await press('文件格式：PDF .pdf');
  await press('下载报表');
  await waitFor(() => expect(documents.stage).toHaveBeenCalledTimes(1));
  await act(async () => { session.abort(); finish('old-report'); });
  await waitFor(() => expect(documents.drop).toHaveBeenCalledWith('old-report'));
  expect(view.queryByRole('button', { name: '保存到手机' })).toBeNull();
});

test('保存失败清理临时文件，反馈可重新下载', async () => {
  documents.save.mockRejectedValueOnce(new Error('provider disconnected'));
  const { view, press } = await setup();
  await press('文件格式：PDF .pdf');
  await press('下载报表');
  await waitFor(() => expect(view.getByText('报表已下载')).toBeVisible());
  await press('保存到手机');
  await waitFor(() => expect(view.getByRole('alert')).toHaveTextContent('无法保存报表，请重新下载后重试'));
  expect(view.getByRole('button', { name: '下载报表' })).toBeEnabled();
  expect(documents.drop).toHaveBeenCalledWith('report');
});
