import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Pressable, Text } from 'react-native';
import * as Keychain from 'react-native-keychain';
import { HomeAppearanceProvider, useHomeAppearance } from '../src/theme/homeAppearance';

const service = 'campus-ledger:home-appearance';
const storage = Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH;

function AppearanceControl() {
  const { appearance, selectAppearance } = useHomeAppearance();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="切换亮色"
      accessibilityHint="应用亮色首页外观"
      accessibilityState={{ selected: appearance === 'light' }}
      onPress={() => selectAppearance('light')}
    >
      <Text>亮色</Text>
    </Pressable>
  );
}

beforeEach(() => {
  jest.mocked(Keychain.getGenericPassword).mockReset().mockResolvedValue(false);
  jest.mocked(Keychain.setGenericPassword).mockReset().mockResolvedValue({ service, storage });
});

test('切换外观即时选中亮色，并将偏好保存到本机', async () => {
  await render(<HomeAppearanceProvider><AppearanceControl /></HomeAppearanceProvider>);
  const button = () => screen.getByRole('button', { name: '切换亮色' });
  expect(button().props.accessibilityState.selected).toBe(false);
  await fireEvent.press(button());
  expect(button().props.accessibilityState.selected).toBe(true);
  await waitFor(() => expect(Keychain.setGenericPassword).toHaveBeenCalledWith(
    'appearance', 'light', { service },
  ));
});

test('重新进入 App 时恢复已保存的亮色偏好', async () => {
  jest.mocked(Keychain.getGenericPassword).mockResolvedValueOnce({
    username: 'appearance', password: 'light', service, storage,
  });
  await render(<HomeAppearanceProvider><AppearanceControl /></HomeAppearanceProvider>);
  await waitFor(() => expect(
    screen.getByRole('button', { name: '切换亮色' }).props.accessibilityState.selected,
  ).toBe(true));
  expect(Keychain.setGenericPassword).not.toHaveBeenCalled();
});

test('会话恢复期间延迟读取首页偏好', async () => {
  const view = await render(
    <HomeAppearanceProvider loadPreference={false}><AppearanceControl /></HomeAppearanceProvider>,
  );
  expect(Keychain.getGenericPassword).not.toHaveBeenCalled();
  await view.rerender(<HomeAppearanceProvider><AppearanceControl /></HomeAppearanceProvider>);
  await waitFor(() => expect(Keychain.getGenericPassword).toHaveBeenCalledWith({ service }));
});
