import { act, fireEvent, render } from '@testing-library/react-native';
import { DeviceEventEmitter, Keyboard, Platform } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AiScreen } from '../src/ai/AiScreen';

const mockChangeConsent = jest.fn();
const mockSend = jest.fn();
const mockConsent = { revision: 'a'.repeat(64), currentYear: 2026, granted: false, extendedGranted: false };
let mockIsFocused = true;
let mockLive: { question: string; text: string; phase: 'streaming' } | undefined;
const keyboardShown = {
  duration: 0, easing: 'keyboard', endCoordinates: { screenX: 0, screenY: 440, width: 390, height: 300 },
};

jest.mock('@react-navigation/native', () => ({
  ...jest.requireActual('@react-navigation/native'), useIsFocused: () => mockIsFocused,
}));
jest.mock('../src/auth/context', () => ({
  useSession: () => ({ manager: { scope: () => { throw new Error('offline fixture'); } } }),
}));
jest.mock('../src/budgets/useBudget', () => ({ useBudget: () => ({ state: { status: 'error', message: '预算暂时无法读取' } }) }));
jest.mock('../src/screens/ledger/useAddEntry', () => ({ useAddEntry: () => ({ show: jest.fn() }) }));
jest.mock('../src/screens/ledger/AddEntryModal', () => ({ AddEntryModal: () => null }));
jest.mock('../src/ai/ChatProvider', () => ({
  useChat: () => ({
    chat: { changeConsent: mockChangeConsent, send: mockSend, snapshot: () => ({ consent: mockConsent }) },
    state: { consent: mockConsent, live: mockLive,
      ready: mockConsent.extendedGranted, busy: false, completed: [], message: '' },
  }),
}));

afterEach(() => {
  DeviceEventEmitter.emit('keyboardDidHide');
  mockIsFocused = true;
  mockConsent.extendedGranted = false;
  mockLive = undefined;
  mockChangeConsent.mockClear();
  mockSend.mockClear();
  jest.restoreAllMocks();
});

function androidChat(navigation = { navigate: jest.fn() }) {
  return <SafeAreaProvider><AiScreen
    navigation={navigation as unknown as React.ComponentProps<typeof AiScreen>['navigation']}
    route={{ key: 'chat', name: 'AiChat' }} />
  </SafeAreaProvider>;
}

test('首次授权弹窗关闭后遵循窗口键盘状态，保留草稿并支持再次打开', async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  jest.spyOn(Platform, 'Version', 'get').mockReturnValue(35);
  const dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => {});
  const screen = await render(androidChat());

  const input = await screen.findByLabelText('向小禾提问');
  await fireEvent.changeText(input, '这周花了多少？');
  await fireEvent(screen.getByTestId('chat-ime-insets'), 'imeInsetsChange', { nativeEvent: { visible: true, bottom: 300 } });
  await act(() => DeviceEventEmitter.emit('keyboardDidShow', keyboardShown));
  expect(screen.queryByRole('button', { name: '首页' })).toBeNull();

  await fireEvent.press(screen.getByRole('button', { name: '发送' }));
  await screen.findByRole('header', { name: '允许小禾使用账单？' });
  expect(dismiss).toHaveBeenCalled();
  await fireEvent(screen.getByTestId('chat-ime-insets', { includeHiddenElements: true }), 'imeInsetsChange', { nativeEvent: { visible: false, bottom: 0 } });
  await fireEvent.press(screen.getByRole('button', { name: '取消' }));

  expect(screen.getByDisplayValue('这周花了多少？')).toBeEnabled();
  expect(screen.getByRole('button', { name: '首页' })).toBeEnabled();
  expect(mockChangeConsent).not.toHaveBeenCalled();
  expect(mockSend).not.toHaveBeenCalled();

  await fireEvent(screen.getByTestId('chat-ime-insets'), 'imeInsetsChange', { nativeEvent: { visible: true, bottom: 300 } });
  expect(screen.queryByRole('button', { name: '首页' })).toBeNull();
  await fireEvent.changeText(screen.getByLabelText('向小禾提问'), '改问这个月');
  await fireEvent.press(screen.getByRole('button', { name: '发送' }));
  expect(screen.getByRole('header', { name: '允许小禾使用账单？' })).toBeOnTheScreen();
});

test('已授权时，回答期间仍可编辑草稿，窗口收起键盘后立即恢复导航', async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  jest.spyOn(Platform, 'Version', 'get').mockReturnValue(36);
  mockConsent.extendedGranted = true;
  const navigation = { navigate: jest.fn() };
  const screen = await render(androidChat(navigation));

  await fireEvent(screen.getByTestId('chat-ime-insets'), 'imeInsetsChange', { nativeEvent: { visible: true, bottom: 280 } });
  mockLive = { question: '本月预算', text: '', phase: 'streaming' };
  await screen.rerender(androidChat(navigation));
  const input = await screen.findByLabelText('向小禾提问');
  expect(input).toBeEnabled();
  await fireEvent.changeText(input, '下一个问题');
  expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: '首页' })).toBeNull();

  await fireEvent(screen.getByTestId('chat-ime-insets'), 'imeInsetsChange', { nativeEvent: { visible: false, bottom: 0 } });
  await act(() => DeviceEventEmitter.emit('keyboardDidShow', keyboardShown));
  await fireEvent.press(screen.getByRole('button', { name: '首页' }));
  expect(navigation.navigate).toHaveBeenCalledWith('Home');

  await fireEvent(screen.getByTestId('chat-ime-insets'), 'imeInsetsChange', { nativeEvent: { visible: true, bottom: 280 } });
  mockIsFocused = false;
  await screen.rerender(androidChat(navigation));
  expect(screen.queryByTestId('chat-ime-insets')).toBeNull();
  mockIsFocused = true;
  await screen.rerender(androidChat(navigation));
  expect(screen.getByRole('button', { name: '首页' })).toBeEnabled();
  expect(await screen.findByDisplayValue('下一个问题')).toBeEnabled();
});

test('已授权发送问题后自动收起软键盘且保留输入框可继续提问；日期非法时不收起', async () => {
  mockConsent.extendedGranted = true;
  mockSend.mockResolvedValue(true);
  const dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => {});
  const screen = await render(androidChat());

  const input = await screen.findByLabelText('向小禾提问');
  await fireEvent.changeText(input, '2010年到2025年花了多少');
  await fireEvent.press(screen.getByRole('button', { name: '发送' }));
  expect(screen.getByText(/输入有效的开始与结束日期/)).toBeOnTheScreen();
  expect(dismiss).not.toHaveBeenCalled();

  await fireEvent.changeText(screen.getByLabelText('向小禾提问'), '这个月花了多少？');
  await fireEvent.press(screen.getByRole('button', { name: '发送' }));
  expect(dismiss).toHaveBeenCalledTimes(1);
  expect(mockSend).toHaveBeenCalledWith({ question: '这个月花了多少？' });
  const nextInput = await screen.findByLabelText('向小禾提问');
  expect(nextInput).toBeOnTheScreen();
  expect(nextInput).toBeEnabled();
});

test('未授权首次点击同意并发送时收起键盘并完成授权后发送；授权未生效时不发送', async () => {
  mockConsent.extendedGranted = false;
  mockSend.mockResolvedValue(true);
  const dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => {});
  const screen = await render(androidChat());

  await fireEvent.changeText(await screen.findByLabelText('向小禾提问'), '帮我看看这个月支出');
  await fireEvent.press(screen.getByRole('button', { name: '发送' }));
  await screen.findByRole('header', { name: '允许小禾使用账单？' });
  expect(dismiss).toHaveBeenCalledTimes(1);

  // 授权未成功时，确认后不发送且保留草稿
  mockChangeConsent.mockResolvedValueOnce(undefined);
  await fireEvent.press(screen.getByRole('button', { name: '同意并发送' }));
  expect(mockChangeConsent).toHaveBeenCalledWith(true);
  expect(mockSend).not.toHaveBeenCalled();
  expect(screen.getByDisplayValue('帮我看看这个月支出')).toBeEnabled();

  // 重新触发并同意成功时，授权后收起键盘并发送，保留输入框
  mockChangeConsent.mockImplementationOnce(async () => {
    mockConsent.extendedGranted = true;
  });
  await fireEvent.press(screen.getByRole('button', { name: '发送' }));
  await screen.findByRole('header', { name: '允许小禾使用账单？' });
  await fireEvent.press(screen.getByRole('button', { name: '同意并发送' }));
  expect(mockSend).toHaveBeenCalledWith({ question: '帮我看看这个月支出' });
  expect(dismiss).toHaveBeenCalledTimes(3);
  expect(await screen.findByLabelText('向小禾提问')).toBeEnabled();
});
