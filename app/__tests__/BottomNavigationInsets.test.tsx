import { render } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { TabBar, Toast } from '../src/components/HomeParts';

describe('bottom navigation insets', () => {
  test.each([
    [0, true, 16, 96],
    [24, true, 40, 120],
    [48, true, 64, 144],
    [48, false, 16, 96],
  ])('with bottom inset %i and component handling set to %p', async (bottom, includeBottomInset, paddingBottom, toastBottom) => {
    const view = await render(
      <SafeAreaProvider initialMetrics={{
        frame: { x: 0, y: 0, width: 390, height: 844 },
        insets: { top: 24, bottom, left: 0, right: 0 },
      }}>
        <TabBar includeBottomInset={includeBottomInset} />
        <Toast text="已保存" includeBottomInset={includeBottomInset} />
      </SafeAreaProvider>,
    );

    expect(StyleSheet.flatten(view.getByLabelText('主导航').props.style)).toMatchObject({ paddingBottom });
    const toast = view.getByText('已保存').parent?.parent;
    expect(toast?.props.accessibilityLiveRegion).toBe('polite');
    expect(StyleSheet.flatten(toast?.props.style)).toMatchObject({ bottom: toastBottom });
  });
});
