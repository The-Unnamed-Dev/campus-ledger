// safe-area-context：jest 下原生 insets 事件不会触发，SafeAreaProvider 会因
// insets 为 null 而不渲染子树，改用包内官方 mock（简化 Provider 透传 children）。
jest.mock(
  'react-native-safe-area-context',
  () =>
    require('react-native-safe-area-context/lib/commonjs/jest/mock').default,
);

// react-native-screens 4.x 未随包提供 jest mock，这里手写最小化 mock：
// 活动屏（activityState > 0）透传 children，离屏不渲染，贴近原生行为。
jest.mock('react-native-screens', () => {
  const React = require('react');
  const { View } = require('react-native');

  const passthrough = props => {
    const { children, activityState, ...rest } = props;
    if (typeof activityState === 'number' && activityState <= 0) {
      return null;
    }
    return React.createElement(View, rest, children);
  };

  return {
    __esModule: true,
    enableScreens: jest.fn(),
    enableFreeze: jest.fn(),
    screensEnabled: jest.fn(() => true),
    freezeEnabled: jest.fn(() => false),
    Screen: passthrough,
    InnerScreen: passthrough,
    ScreenContext: React.createContext(null),
    ScreenContainer: passthrough,
    ScreenStack: passthrough,
    ScreenStackItem: passthrough,
    FullWindowOverlay: passthrough,
    ScreenFooter: () => null,
    ScreenContentWrapper: passthrough,
    ScreenStackHeaderConfig: passthrough,
    ScreenStackHeaderSubview: passthrough,
    ScreenStackHeaderLeftView: passthrough,
    ScreenStackHeaderCenterView: passthrough,
    ScreenStackHeaderRightView: passthrough,
    ScreenStackHeaderBackButtonImage: () => null,
    ScreenStackHeaderSearchBarView: passthrough,
    SearchBar: () => null,
    isSearchBarAvailableForCurrentPlatform: false,
    executeNativeBackPress: jest.fn(() => true),
    compatibilityFlags: {
      isNewBackTitleImplementation: true,
      usesHeaderFlexboxImplementation: true,
      usesNewAndroidHeaderHeightImplementation: true,
      usesStableTabsApi: true,
    },
    featureFlags: {},
    useTransitionProgress: () => ({
      progress: { value: 0 },
      closing: { value: 0 },
      goingForward: { value: 0 },
    }),
    Tabs: {},
  };
});
jest.mock('react-native-keychain', () => ({
  getGenericPassword: jest.fn(async () => false),
  resetGenericPassword: jest.fn(async () => true),
  setGenericPassword: jest.fn(async () => ({ service: 'test' })),
  STORAGE_TYPE: { AES_GCM_NO_AUTH: 'KeystoreAESGCM_NoAuth' },
  SECURITY_LEVEL: { SECURE_SOFTWARE: 'SECURE_SOFTWARE' },
  ACCESSIBLE: { WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WhenUnlockedThisDeviceOnly' },
}));
jest.mock('react-native-linear-gradient', () => {
  const React = require('react');
  const { View } = require('react-native');
  return function Gradient({ colors, ...props }) {
    return React.createElement(View, props);
  };
});
jest.mock('react-native-image-picker', () => ({
  launchImageLibrary: jest.fn(async () => ({ didCancel: true })),
}));
global.crypto = {
  getRandomValues: value => require('node:crypto').randomFillSync(value),
};
require('react-native').NativeModules.PrivateImages = {
  clearPicker: jest.fn(async () => {}),
  clearPrivate: jest.fn(async () => {}),
};
jest
  .spyOn(require('react-native').Linking, 'getInitialURL')
  .mockResolvedValue(null);

jest.mock('react-native-svg', () => {
  const React = require('react');
  const { View, Text } = require('react-native');
  const passthrough = React.forwardRef((props, ref) => React.createElement(View, { ...props, ref }));
  return {
    __esModule: true,
    default: passthrough,
    Svg: passthrough,
    Path: passthrough,
    Circle: passthrough,
    Ellipse: passthrough,
    Rect: passthrough,
    G: passthrough,
    Text,
    Defs: passthrough,
    Line: passthrough,
    Polygon: passthrough,
    Polyline: passthrough,
    LinearGradient: passthrough,
    Stop: passthrough,
    Animated: { createAnimatedComponent: (Comp) => Comp },
  };
});
