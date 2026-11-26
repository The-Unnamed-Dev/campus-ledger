import { MotionProvider } from './src/motion/MotionProvider';
import { StatusBar } from 'react-native';
import { NavigationContainer } from '@react-navigation/native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { RootNavigator } from './src/navigation/RootNavigator';
import { SessionProvider } from './src/auth/context';
import { ReminderPresentation } from './src/reminders/ReminderPresentation';
import { HomeAppearanceProvider } from './src/theme/homeAppearance';

function App() {
  return (
    <SafeAreaProvider>
      <StatusBar barStyle="light-content" />
      <MotionProvider>
        <SessionProvider>
          <HomeAppearanceProvider>
            <NavigationContainer>
              <ReminderPresentation>
                <RootNavigator />
              </ReminderPresentation>
            </NavigationContainer>
          </HomeAppearanceProvider>
        </SessionProvider>
      </MotionProvider>
    </SafeAreaProvider>
  );
}

export default App;
