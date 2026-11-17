import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { NativeModules } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { SessionProvider } from '../src/auth/context';
import type { SessionManager } from '../src/auth/session';
import { ReportExport } from '../src/screens/ledger/ReportExport';
import { localDate } from '../src/screens/ledger/ledgerFormat';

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
const todayYear = Number(localDate().slice(0, 4));
const selectedYear = todayYear % 10 === 0 ? todayYear + 1 : todayYear - 1;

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

test('两个周期可选年份，切换保留年份，年度请求省略月份', async () => {
  const { view, client, press } = await setup();
  expect(view.getByRole('button', { name: '下载报表' })).toBeDisabled();
  await press(/^年份：/);
  await press(`${selectedYear} 年`);
  await press(/^月份：/);
  await press('2 月');
  await press('报表周期：年度');
  expect(view.queryByRole('button', { name: /^月份：/ })).toBeNull();
  expect(view.getByRole('button', { name: `年份：${selectedYear}年` })).toBeVisible();
  await press(/^年份：/);
  await press(`${todayYear} 年`);
  await press('文件格式：PDF .pdf');
  await press('下载报表');
  await waitFor(() => expect(view.getByText('报表已下载')).toBeVisible());
  expect(client.getFile).toHaveBeenCalledWith(`/reports/statistics?format=pdf&period=year&year=${todayYear}`,
    expect.objectContaining({ mime: 'application/pdf' }), expect.objectContaining({ signal: expect.anything() }));
  await press('保存到手机');
  await waitFor(() => expect(view.getByText('已取消保存')).toBeVisible());
  expect(documents.drop).toHaveBeenCalledWith('report');
});

test('月度 Excel 传递自选年月并区分分享面板反馈', async () => {
  const { view, client, press } = await setup();
  await press(/^年份：/);
  await press(`${selectedYear} 年`);
  await press(/^月份：/);
  await press('2 月');
  await press('文件格式：Excel .xlsx');
  await press('下载报表');
  await waitFor(() => expect(view.getByText('报表已下载')).toBeVisible());
  expect(client.getFile.mock.calls[0][0]).toBe(`/reports/statistics?format=xlsx&period=month&year=${selectedYear}&month=2`);
  await press('分享');
  await waitFor(() => expect(view.getByText('已打开系统分享面板')).toBeVisible());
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
