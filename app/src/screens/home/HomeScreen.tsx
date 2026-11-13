import { ComponentRef, RefObject, useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import LinearGradient from 'react-native-linear-gradient';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useSession } from '../../auth/context';
import { Button, Feedback } from '../../components/AccountUI';
import {
  AskBar,
  BudgetCard,
  DayStrip,
  EMPTY,
  Hud,
  Period,
  QuestList,
  Scene,
  Segmented,
  StatsRow,
  TabBar,
  Toast,
} from '../../components/HomeParts';
import type { RootStackParamList } from '../../navigation/RootNavigator';
import { colors, spacing } from '../../theme/tokens';
import {
  clearAvatarCache,
  HomeAvatar,
  useHomeProfile,
} from '../account/profileState';
import type { BudgetView } from '../../budgets/budget';
import { useBudget } from '../../budgets/useBudget';
import { BudgetSheet } from './BudgetSheet';
import { ProfileSheet } from './ProfileSheet';
import { SettingsSheet } from './SettingsSheet';

type SheetKind = 'profile' | 'settings' | 'budget';
type Props = NativeStackScreenProps<RootStackParamList, 'Home'>;

export function HomeScreen({ navigation }: Props) {
  const { manager, state } = useSession();
  const { profile, load, action, revision, loadFailed } = useHomeProfile();
  const [period, setPeriod] = useState<Period>('month');
  const [sheet, setSheet] = useState<SheetKind | null>(null);
  const [toast, setToast] = useState('');
  const budget = useBudget(period);
  // 弹层打开期间若重新读取失败，继续使用最近一次成功读取的周期数据，避免弹层消失、输入丢失；
  // 版本若已过期，再次保存会得到冲突提示，不会覆盖他人修改。
  const lastBudget = useRef<BudgetView | undefined>(undefined);
  if (budget.state.status === 'ready') {
    lastBudget.current = budget.state.view;
  }
  const sheetBudget = lastBudget.current?.period === period ? lastBudget.current : undefined;
  const avatarRef = useRef<ComponentRef<typeof Pressable>>(null);
  const settingsRef = useRef<ComponentRef<typeof Pressable>>(null);
  const budgetRef = useRef<ComponentRef<typeof Pressable>>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const opener = useRef<RefObject<ComponentRef<typeof Pressable> | null>>(avatarRef);

  useEffect(
    () => () => {
      if (toastTimer.current) {
        clearTimeout(toastTimer.current);
      }
      clearAvatarCache();
    },
    [],
  );

  const showToast = (text: string) => {
    setToast(text);
    if (toastTimer.current) {
      clearTimeout(toastTimer.current);
    }
    toastTimer.current = setTimeout(() => setToast(''), 3000);
  };
  const open = (kind: SheetKind) => {
    opener.current = kind === 'settings' ? settingsRef : kind === 'budget' ? budgetRef : avatarRef;
    setSheet(kind);
  };
  const close = () => setSheet(null);
  const account = profile?.account ?? '';
  const name = profile?.nickname?.trim() || account || EMPTY;
  const detail = [profile?.school, profile?.grade].filter(Boolean).join(' · ') || EMPTY;
  const onLogout = () => {
    close();
    manager.logout();
  };

  return (
    <LinearGradient
      colors={[colors.surface, colors.background, colors.backgroundDeep]}
      style={styles.flex}
    >
      <SafeAreaView edges={['top', 'left', 'right']} style={styles.flex}>
        <ScrollView contentContainerStyle={styles.content}>
          <Hud
            avatar={
              profile ? (
                <HomeAvatar profile={profile} revision={revision} />
              ) : (
                <View style={styles.avatarPlaceholder} />
              )
            }
            name={name}
            detail={detail}
            onAvatarPress={() =>
              profile ? open('profile') : showToast('个人资料尚未读取，请稍后重试')
            }
            avatarRef={avatarRef}
          />
          <Segmented
            label="预算周期"
            options={[
              { value: 'month', label: '月' },
              { value: 'week', label: '周' },
            ]}
            value={period}
            onChange={setPeriod}
          />
          <BudgetCard
            period={period}
            state={budget.state}
            onAdjust={() => open('budget')}
            onRetry={budget.reload}
            adjustRef={budgetRef}
          />
          <DayStrip />
          <Scene onSettings={() => open('settings')} settingsRef={settingsRef} />
          <AskBar />
          <StatsRow period={period} />
          <QuestList onImport={() => navigation.navigate('ImportBills')} />
          {loadFailed ? (
            <>
              <Feedback text="个人资料暂时不可用" error />
              <Button
                title="重试"
                secondary
                onPress={() => action.run(async () => { await load(); })}
              />
            </>
          ) : null}
          <Feedback text={action.message || state.notice} error={action.failed} />
        </ScrollView>
        <TabBar onImport={() => navigation.navigate('ImportBills')} />
      </SafeAreaView>

      {sheet === 'profile' && profile ? (
        <ProfileSheet
          visible
          onClose={close}
          onSaved={message => {
            close();
            showToast(message);
          }}
          onLogout={onLogout}
          profile={profile}
          revision={revision}
          load={load}
          returnFocus={opener.current}
        />
      ) : null}
      {sheet === 'settings' ? (
        <SettingsSheet
          visible
          onClose={close}
          account={account}
          onChangePassword={() => {
            if (!account) {
              showToast('账号尚未读取，请稍后重试');
              return;
            }
            close();
            navigation.navigate('ChangePassword', { account });
          }}
          onLogout={onLogout}
          returnFocus={opener.current}
        />
      ) : null}
      {sheet === 'budget' && sheetBudget ? (
        <BudgetSheet
          visible
          view={sheetBudget}
          onClose={close}
          onSaved={message => {
            close();
            showToast(message);
            budget.reload();
          }}
          onReload={budget.reload}
          returnFocus={opener.current}
        />
      ) : null}
      <Toast text={toast} />
    </LinearGradient>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: spacing.md, gap: spacing.md, flexGrow: 1 },
  avatarPlaceholder: {
    width: 52,
    height: 52,
    borderRadius: 100,
    backgroundColor: colors.surfaceHigh,
  },
});
