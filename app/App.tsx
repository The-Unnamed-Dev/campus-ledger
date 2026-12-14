import { MotionProvider } from './src/motion/MotionProvider';
import { StatusBar } from 'react-native';
import { DarkTheme, DefaultTheme, NavigationContainer } from '@react-navigation/native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { RootNavigator } from './src/navigation/RootNavigator';
import { SessionProvider } from './src/auth/context';
import { ReminderPresentation } from './src/reminders/ReminderPresentation';
import { HomeAppearanceProvider, useHomeAppearance } from './src/theme/homeAppearance';
import { darkHomeColors, lightHomeColors } from './src/theme/homeColors';

const navigationThemes = {
  light: { ...DefaultTheme, colors: { ...DefaultTheme.colors, background: lightHomeColors.background } },
  dark: { ...DarkTheme, colors: { ...DarkTheme.colors, background: darkHomeColors.background } },
};

function AppNavigation() {
  const { appearance } = useHomeAppearance();
  return (
    <>
      <StatusBar barStyle={appearance === 'light' ? 'dark-content' : 'light-content'} />
      <NavigationContainer theme={navigationThemes[appearance]}>
        <ReminderPresentation>
          <RootNavigator />
        </ReminderPresentation>
      </NavigationContainer>
    </>
  );
}

function App() {
  return (
    <SafeAreaProvider>
      <MotionProvider>
        <HomeAppearanceProvider>
          <SessionProvider>
            <AppNavigation />
          </SessionProvider>
        </HomeAppearanceProvider>
      </MotionProvider>
    </SafeAreaProvider>
  );
}

export default App;
