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
    chat: { changeConsent: mockChangeConsent, send: mockSend },
    state: { consent: mockConsent, live: mockLive,
      ready: mockConsent.extendedGranted, busy: false, completed: [], message: '' },
  }),
}));

afterEach(() => {
  DeviceEventEmitter.emit('keyboardDidHide');
  mockIsFocused = true;
  mockConsent.extendedGranted = false;
  mockLive = undefined;
  jest.restoreAllMocks();
});

function androidChat(navigation = { popTo: jest.fn(), navigate: jest.fn() }) {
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
  const navigation = { popTo: jest.fn(), navigate: jest.fn() };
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
  expect(navigation.popTo).toHaveBeenCalledWith('Home');

  await fireEvent(screen.getByTestId('chat-ime-insets'), 'imeInsetsChange', { nativeEvent: { visible: true, bottom: 280 } });
  mockIsFocused = false;
  await screen.rerender(androidChat(navigation));
  expect(screen.queryByTestId('chat-ime-insets')).toBeNull();
  mockIsFocused = true;
  await screen.rerender(androidChat(navigation));
  expect(screen.getByRole('button', { name: '首页' })).toBeEnabled();
  expect(await screen.findByDisplayValue('下一个问题')).toBeEnabled();
});
