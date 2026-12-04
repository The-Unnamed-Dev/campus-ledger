import { type ReactNode, useEffect, useState } from 'react';
import { Linking, View } from 'react-native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { useSession } from '../auth/context';
import { phoneAuthEnabled } from '../auth/phoneAuth';
import type { PhoneReceiptPurpose } from '../auth/vault';
import { parseResetLink, ResetSecret } from '../auth/resetLink';
import { Button, Feedback, Page, Panel, ui } from '../components/AccountUI';
import {
  ForgotScreen,
  LoginScreen,
  RegisterScreen,
} from '../screens/auth/PrdAuthScreens';
import { ResetScreen } from '../screens/auth/AuthScreens';
import {
  AccountScreen,
  ChangePasswordScreen,
  ProfileScreen,
} from '../screens/account/AccountScreens';
import { PhoneSecurityScreen, ProtectedPhoneOperationScreen } from '../screens/account/PhoneSecurityScreen';
import { HomeScreen } from '../screens/home/HomeScreen';
import { ImportScreen } from '../screens/imports/ImportScreen';
import { LedgerScreen } from '../screens/ledger/LedgerScreen';
import { CalendarScreen } from '../screens/calendar/CalendarScreen';
import type { CalendarSelection } from '../screens/calendar/calendar';
import { useHomeAppearance } from '../theme/homeAppearance';
import { SettingsAppearanceProvider } from '../theme/settingsAppearance';
import { darkHomeColors, lightHomeColors } from '../theme/homeColors';
import { colors } from '../theme/tokens';
import { ReminderSettingsScreen } from '../reminders/ReminderSettingsScreen';
import { PlannedExpenseScreen } from '../planned-expenses/PlannedExpenseScreen';
import { SubscriptionScreen } from '../subscriptions/SubscriptionScreen';
import { AiScreen } from '../ai/AiScreen';
import { ChatProvider } from '../ai/ChatProvider';
import type { BillRange } from '../ai/aiApi';
import type { LedgerDateRange } from '../screens/ledger/ledgerFormat';

export type RootStackParamList = {
  Login: { account?: string; notice?: string } | undefined;
  Register: undefined;
  Forgot: undefined;
  Home: undefined;
  ReminderSettings: undefined;
  Subscriptions: undefined;
  PlannedExpenses: undefined;
  ImportBills: undefined;
  Ledger: { aiBasis?: BillRange; importedRange?: LedgerDateRange } | undefined;
  AiChat: undefined;
  DailyLedger: { date: string };
  Calendar: { selection?: CalendarSelection } | undefined;
  Account: undefined;
  Profile: undefined;
  ChangePassword: { account: string };
  PhoneSecurity: undefined;
  PhoneOperation: { purpose: PhoneReceiptPurpose; maskedPhone?: string };
};
const Stack = createNativeStackNavigator<RootStackParamList>();

function settingsScreenLayout({ children }: { children: ReactNode }) {
  return <SettingsAppearanceProvider>{children}</SettingsAppearanceProvider>;
}

export function RootNavigator() {
  const { appearance, ready: appearanceReady } = useHomeAppearance();
  const lightHome = appearance === 'light';
  const settingsHeader = {
    headerShown: true,
    headerStyle: { backgroundColor: lightHome ? lightHomeColors.background : darkHomeColors.settingsBackground },
    headerTintColor: lightHome ? lightHomeColors.text : colors.text,
  };
  const { manager, state } = useSession();
  const phoneMode = phoneAuthEnabled();
  const [reset, setReset] = useState<ResetSecret>();
  const [linkError, setLinkError] = useState(false);
  useEffect(() => {
    if (phoneMode) {
      return;
    }
    let live = true;
    const receive = (url: string) => {
      if (!live) {
        return;
      }
      const secret = parseResetLink(url);
      setReset(secret);
      setLinkError(!secret);
    };
    Linking.getInitialURL()
      .then(url => {
        if (url) {
          receive(url);
        }
      })
      .catch(() => {
        if (live) {
          setLinkError(true);
        }
      });
    const subscription = Linking.addEventListener('url', event =>
      receive(event.url),
    );
    return () => {
      live = false;
      subscription.remove();
    };
  }, [phoneMode]);
  if (state.status === 'restoring' || (state.status === 'guest' && !appearanceReady)) {
    return (
      <View style={[ui.flex, { backgroundColor: settingsHeader.headerStyle.backgroundColor }]} accessible
        accessibilityRole="progressbar" accessibilityState={{ busy: true }} accessibilityLabel="正在恢复账户"
        accessibilityHint="请等待读取登录状态和主题设置" />
    );
  }
  // 密码操作结果未知时保留原表单内存及请求身份；普通业务仍由 session 门禁阻断。
  if (reset) {
    return (
      <ResetScreen
        key={reset.challengeId}
        credentials={reset}
        close={() => setReset(undefined)}
      />
    );
  }
  if (state.status === 'blocked') {
    return (
      <Page title="确认登录状态">
        <Panel>
          <Feedback text={state.notice} error />
          <Button title="重新确认登录状态" onPress={() => manager.restore()} />
          <Button
            title="退出本机账户"
            secondary
            onPress={() => manager.logout()}
          />
        </Panel>
      </Page>
    );
  }
  if (linkError) {
    return (
      <Page title="链接无法使用">
        <Panel>
          <Feedback
            text="重置链接无效，请重新申请并从已验证的链接打开。"
            error
          />
          <Button title="返回账户入口" onPress={() => setLinkError(false)} />
        </Panel>
      </Page>
    );
  }
  const stack = (
    <Stack.Navigator
      key={state.status === 'authenticated' ? state.userId : 'guest'}
      screenOptions={{
        headerShown: false,
        contentStyle: { backgroundColor: colors.background },
        statusBarStyle: 'light',
      }}
    >
      {state.status === 'authenticated' ? (
        <>
          <Stack.Screen
            name="Home"
            component={HomeScreen}
            options={{
              title: '首页',
              animation: 'none',
              statusBarStyle: lightHome ? 'dark' : 'light',
              contentStyle: {
                backgroundColor: lightHome ? lightHomeColors.background : darkHomeColors.background,
              },
            }}
          />
          <Stack.Screen
            name="ImportBills"
            component={ImportScreen}
            options={{
              title: '导入账单',
              animation: 'none',
              statusBarStyle: lightHome ? 'dark' : 'light',
              contentStyle: { backgroundColor: lightHome ? lightHomeColors.background : darkHomeColors.background },
            }}
          />
          <Stack.Group screenLayout={settingsScreenLayout} screenOptions={{
            statusBarStyle: lightHome ? 'dark' : 'light',
            contentStyle: { backgroundColor: settingsHeader.headerStyle.backgroundColor },
          }}>
            <Stack.Screen name="Ledger" component={LedgerScreen} options={{ title: '账单', animation: 'none' }} />
            <Stack.Screen name="DailyLedger" component={LedgerScreen} options={{ title: '当日账单' }} />
            <Stack.Screen name="Calendar" component={CalendarScreen} options={{ title: '账单日历', animation: 'none' }} />
          </Stack.Group>
          <Stack.Screen
            name="AiChat"
            component={AiScreen}
            options={{
              title: '小禾',
              animation: 'none',
              statusBarStyle: lightHome ? 'dark' : 'light',
              contentStyle: {
                backgroundColor: lightHome ? lightHomeColors.background : darkHomeColors.background,
              },
            }}
          />
          <Stack.Screen
            name="Account"
            component={AccountScreen}
            options={{ title: '我的账户' }}
          />
          <Stack.Group screenOptions={{
            statusBarStyle: lightHome ? 'dark' : 'light',
            contentStyle: { backgroundColor: settingsHeader.headerStyle.backgroundColor },
          }} screenLayout={settingsScreenLayout}>
            <Stack.Screen
              name="ReminderSettings"
              component={ReminderSettingsScreen}
              options={{ ...settingsHeader, title: '提醒设置' }}
            />
            <Stack.Screen
              name="Subscriptions"
              component={SubscriptionScreen}
              options={{ ...settingsHeader, title: '订阅管理' }}
            />
            <Stack.Screen
              name="PlannedExpenses"
              component={PlannedExpenseScreen}
              options={{ ...settingsHeader, title: '计划支出' }}
            />
            <Stack.Screen name="Profile" component={ProfileScreen} options={{ title: '个人资料' }} />
            {phoneMode ? (
              <>
                <Stack.Screen name="PhoneSecurity" component={PhoneSecurityScreen} options={{ title: '手机号与安全' }} />
                <Stack.Screen name="PhoneOperation" component={ProtectedPhoneOperationScreen} />
              </>
            ) : (
              <Stack.Screen
                name="ChangePassword"
                component={ChangePasswordScreen}
                options={{ ...settingsHeader, title: '修改密码' }}
              />
            )}
          </Stack.Group>
        </>
      ) : (
        <Stack.Group screenLayout={settingsScreenLayout} screenOptions={{
          animation: 'none',
          gestureEnabled: false,
          statusBarStyle: lightHome ? 'dark' : 'light',
          contentStyle: { backgroundColor: settingsHeader.headerStyle.backgroundColor },
        }}>
          <Stack.Screen
            name="Login"
            component={LoginScreen}
            options={{ title: '青禾记账' }}
          />
          <Stack.Screen
            name="Register"
            component={RegisterScreen}
            options={{ title: '注册' }}
          />
          <Stack.Screen
            name="Forgot"
            component={ForgotScreen}
            options={{ title: '找回密码' }}
          />
        </Stack.Group>
      )}
    </Stack.Navigator>
  );
  return <ChatProvider key={state.status === 'authenticated' ? state.userId : 'guest'}>{stack}</ChatProvider>;
}
