import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Pressable, Text } from 'react-native';
import * as Keychain from 'react-native-keychain';
import { XiaoheAvatar } from '../src/ai/ChatParts';
import { HomeAppearanceProvider, useHomeAppearance } from '../src/theme/homeAppearance';
import { lightHomeColors } from '../src/theme/homeColors';
import { colors } from '../src/theme/tokens';

const service = 'campus-ledger:home-appearance';
const storage = Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH;

function AppearanceControl() {
  const { appearance, ready, selectAppearance } = useHomeAppearance();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="切换暗色"
      accessibilityHint="应用暗色首页外观"
      accessibilityState={{ selected: appearance === 'dark', busy: !ready }}
      onPress={() => selectAppearance('dark')}
    >
      <Text>暗色</Text>
    </Pressable>
  );
}

beforeEach(() => {
  jest.mocked(Keychain.getGenericPassword).mockReset().mockResolvedValue(false);
  jest.mocked(Keychain.setGenericPassword).mockReset().mockResolvedValue({ service, storage });
});

test('无已保存偏好时默认亮色，切换后即时应用暗色并保存', async () => {
  await render(<HomeAppearanceProvider><AppearanceControl /></HomeAppearanceProvider>);
  const button = () => screen.getByRole('button', { name: '切换暗色' });
  expect(button().props.accessibilityState.selected).toBe(false);
  await fireEvent.press(button());
  expect(button().props.accessibilityState.selected).toBe(true);
  await waitFor(() => expect(Keychain.setGenericPassword).toHaveBeenCalledWith(
    'appearance', 'dark', { service },
  ));
});

test('重新进入 App 时恢复已保存的暗色偏好', async () => {
  jest.mocked(Keychain.getGenericPassword).mockResolvedValueOnce({
    username: 'appearance', password: 'dark', service, storage,
  });
  await render(<HomeAppearanceProvider><AppearanceControl /></HomeAppearanceProvider>);
  await waitFor(() => expect(
    screen.getByRole('button', { name: '切换暗色' }).props.accessibilityState.selected,
  ).toBe(true));
  expect(Keychain.setGenericPassword).not.toHaveBeenCalled();
});

test('本机主题读取失败时使用默认亮色并结束等待', async () => {
  jest.mocked(Keychain.getGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
  const view = await render(<HomeAppearanceProvider><AppearanceControl /></HomeAppearanceProvider>);
  const button = () => view.getByRole('button', { name: '切换暗色' });
  await waitFor(() => expect(button().props.accessibilityState).toEqual({ selected: false, busy: false }));
});

test('小禾页的大头像和对话头像随首页外观使用金色或白色边框', async () => {
  const view = await render(<HomeAppearanceProvider>
    <AppearanceControl />
    <XiaoheAvatar large />
    <XiaoheAvatar />
  </HomeAppearanceProvider>);
  const avatars = () => view.getAllByTestId('xiaohe-avatar', { includeHiddenElements: true });
  expect(avatars()).toHaveLength(2);
  for (const avatar of avatars()) expect(avatar).toHaveStyle({ borderColor: lightHomeColors.goldBorder });
  await fireEvent.press(view.getByRole('button', { name: '切换暗色' }));
  for (const avatar of avatars()) expect(avatar).toHaveStyle({ borderColor: colors.bubble });
});
