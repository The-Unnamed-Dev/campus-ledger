import { MotionProvider } from './src/motion/MotionProvider';
import { StatusBar } from 'react-native';
import { NavigationContainer } from '@react-navigation/native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { RootNavigator } from './src/navigation/RootNavigator';
import { SessionProvider, useSession } from './src/auth/context';
import { ReminderPresentation } from './src/reminders/ReminderPresentation';
import { HomeAppearanceProvider } from './src/theme/homeAppearance';

function AppNavigation() {
  const { state } = useSession();
  return (
    <HomeAppearanceProvider loadPreference={state.status === 'guest' || state.status === 'authenticated'}>
      <NavigationContainer>
        <ReminderPresentation>
          <RootNavigator />
        </ReminderPresentation>
      </NavigationContainer>
    </HomeAppearanceProvider>
  );
}

function App() {
  return (
    <SafeAreaProvider>
      <StatusBar barStyle="light-content" />
      <MotionProvider>
        <SessionProvider>
          <AppNavigation />
        </SessionProvider>
      </MotionProvider>
    </SafeAreaProvider>
  );
}

export default App;
