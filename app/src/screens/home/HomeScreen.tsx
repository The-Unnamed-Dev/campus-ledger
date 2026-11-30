import { ComponentRef, RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useFocusEffect, useIsFocused } from '@react-navigation/native';
import LinearGradient from 'react-native-linear-gradient';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useSession } from '../../auth/context';
import { phoneAuthEnabled } from '../../auth/phoneAuth';
import { Button, Feedback } from '../../components/AccountUI';
import {
  AskBar,
  BudgetCard,
  DayStrip,
  EMPTY,
  Hud,
  Period,
  periodName,
  QuestList,
  Segmented,
  StatsRow,
  TabBar,
  Toast,
} from '../../components/HomeParts';
import type { RootStackParamList } from '../../navigation/RootNavigator';
import { useHomeAppearance } from '../../theme/homeAppearance';
import { darkHomeColors, lightHomeColors } from '../../theme/homeColors';
import { SettingsAppearanceProvider } from '../../theme/settingsAppearance';
import { colors, spacing } from '../../theme/tokens';
import {
  clearAvatarCache,
  HomeAvatar,
  useHomeProfile,
} from '../account/profileState';
import type { BudgetView } from '../../budgets/budget';
import { useBudget } from '../../budgets/useBudget';
import { listEntries } from '../ledger/ledgerApi';
import { addDays, localDate, monthEndExclusive, monthStart, weekStart } from '../ledger/ledgerFormat';
import { AddEntrySheet } from '../ledger/LedgerSheets';
import { useAddEntry } from '../ledger/useAddEntry';
import { BudgetSheet } from './BudgetSheet';
import { ProfileSheet } from './ProfileSheet';
import { SettingsSheet } from './SettingsSheet';
import { useReminderGate } from '../../reminders/presentationGate';
import { useEngagement } from '../../engagement/useEngagement';
import { PointsSheet } from '../../engagement/PointsSheet';
import { useCampus } from '../../game/useCampus';
import { CampusMap } from '../../game/CampusMap';
import { CampusBar, Drawer } from '../../game/CampusParts';
import { CampusExchangeSheet } from '../../game/CampusExchangeSheet';
import { useCampusExchange } from '../../game/useCampusExchange';
import { xiaoheLine } from '../../game/campus';
import { budgetAdvice, buildAdvice, todayAdvice, todaySummary, type TodaySummary } from '../../game/campusAdvice';
import { listSubscriptions } from '../../subscriptions/subscriptionApi';
import { businessToday, DUE_SOON_DAYS, dueSummary } from '../../subscriptions/due';
import { AnnouncementSheet } from '../../announcements/AnnouncementSheet';
import { useAnnouncementBadge } from '../../announcements/useAnnouncementBadge';

type SheetKind = 'profile' | 'settings' | 'budget' | 'points' | 'exchange' | 'announcements';
type Props = NativeStackScreenProps<RootStackParamList, 'Home'>;

export function HomeScreen({ navigation }: Props) {
  const focused = useIsFocused();
  const { appearance } = useHomeAppearance();
  const homeColors = appearance === 'light' ? lightHomeColors : darkHomeColors;
  const { manager, state } = useSession();
  const { profile, load, action, revision, loadFailed } = useHomeProfile();
  const [period, setPeriod] = useState<Period>('month');
  const [sheet, setSheet] = useState<SheetKind | null>(null);
  const [toast, setToast] = useState('');
  const monthBudget = useBudget('month');
  const weekBudget = useBudget('week', undefined, period === 'week');
  const budget = period === 'month' ? monthBudget : weekBudget;
  const engagement = useEngagement();
  const game = useCampus();
  const exchange = useCampusExchange(async () => {
    await Promise.all([game.refresh('focus'), engagement.reload(true)]);
  });
  const screen = useWindowDimensions();
  const [totals, setTotals] = useState<{ income: string; expense: string; balance: string }>();
  const [daily, setDaily] = useState<{ day: string; summary?: TodaySummary }>();
  const dailySequence = useRef(0);
  const today = localDate();
  const todayLedger = daily?.day === today ? daily.summary : undefined;
  // 浮层当天关掉后不会再弹；这条计数保证「不点进订阅页也能看到有东西要到期」。
  const [dueSubscriptions, setDueSubscriptions] = useState(0);
  const [overdueSubscriptions, setOverdueSubscriptions] = useState(0);

  useEffect(() => {
    if (sheet === 'exchange' && !game.campus) setSheet(null);
  }, [sheet, game.campus]);

  const loadSummary = useCallback(async () => {
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      return;
    }
    const window = period === 'month'
      ? { from: monthStart(today), to: monthEndExclusive(today) }
      : { from: weekStart(today), to: addDays(weekStart(today), 7) };
    try {
      const periodPage = await listEntries(scope.client, { from: window.from, to: window.to, limit: 1 }, scope.signal);
      if (!scope.current()) return;
      setTotals(periodPage.totals);
    } catch {
      if (scope.current()) {
        setTotals(undefined);
      }
    }
  }, [manager, period, today]);

  const loadToday = useCallback(async () => {
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      return;
    }
    const sequence = ++dailySequence.current;
    try {
      const page = await listEntries(scope.client, { from: today, to: addDays(today, 1), limit: 1 }, scope.signal);
      if (!scope.current() || sequence !== dailySequence.current) return;
      setDaily({ day: today, summary: todaySummary(page) });
    } catch {
      if (scope.current() && sequence === dailySequence.current) setDaily({ day: today });
    }
  }, [manager, today]);

  const loadDueSubscriptions = useCallback(async () => {
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      return;
    }
    try {
      const { items } = await listSubscriptions(scope.client, scope.signal);
      if (!scope.current()) return;
      const businessDay = businessToday();
      // 已逾期与即将到期分开计数，首页横幅只提示即将到期，逾期项由订阅页单独呈现。
      const { dueSoon, overdue } = dueSummary(items, businessDay);
      setDueSubscriptions(dueSoon + overdue);
      setOverdueSubscriptions(overdue);
    } catch {
      // 首页是概览，读不到订阅时保持安静，不挡住其它内容。
      if (scope.current()) setDueSubscriptions(0);
    }
  }, [manager]);

  useFocusEffect(useCallback(() => {
    loadSummary().catch(() => undefined);
    loadDueSubscriptions().catch(() => undefined);
  }, [loadSummary, loadDueSubscriptions]));
  useFocusEffect(useCallback(() => {
    loadToday().catch(() => undefined);
  }, [loadToday]));
  // 弹层打开期间若重新读取失败，继续使用最近一次成功读取的周期数据，避免弹层消失、输入丢失；
  // 版本若已过期，再次保存会得到冲突提示，不会覆盖他人修改。
  const lastBudget = useRef<BudgetView | undefined>(undefined);
  if (budget.state.status === 'ready') {
    lastBudget.current = budget.state.view;
  }
  const sheetBudget = lastBudget.current?.period === period ? lastBudget.current : undefined;
  const avatarRef = useRef<ComponentRef<typeof Pressable>>(null);
  const pointsRef = useRef<ComponentRef<typeof Pressable>>(null);
  const coinsRef = useRef<ComponentRef<typeof Pressable>>(null);
  const settingsRef = useRef<ComponentRef<typeof Pressable>>(null);
  const budgetRef = useRef<ComponentRef<typeof Pressable>>(null);
  const announcementRef = useRef<ComponentRef<typeof Pressable>>(null);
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
  const recorder = useAddEntry(() => {
    showToast('已记一笔');
    monthBudget.reload();
    if (period === 'week') weekBudget.reload();
    loadSummary().catch(() => undefined);
    loadToday().catch(() => undefined);
    engagement.reload();
    game.refresh('entry').catch(() => undefined);
  });
  const announcementBadge = useAnnouncementBadge(focused && sheet === null && !recorder.open);
  useReminderGate('home', focused && sheet === null && !recorder.open);
  const { buildAdvice: newBuilding, dismissBuildAdvice } = game;
  const showBuildingTip = !!newBuilding && focused && sheet === null && !recorder.open;
  useEffect(() => {
    if (!showBuildingTip) return;
    const timer = setTimeout(dismissBuildAdvice, 6000);
    return () => clearTimeout(timer);
  }, [showBuildingTip, newBuilding, dismissBuildAdvice]);
  const open = (kind: SheetKind) => {
    dismissBuildAdvice();
    opener.current = kind === 'settings' ? settingsRef : kind === 'budget' ? budgetRef : kind === 'points' ? pointsRef : avatarRef;
    setSheet(kind);
  };
  const close = () => setSheet(null);
  const account = profile?.account ?? '';
  const name = profile?.nickname?.trim() || account || EMPTY;
  const onLogout = () => {
    close();
    manager.logout();
  };
  const openPhoneSecurity = phoneAuthEnabled() ? () => {
    close();
    navigation.navigate('PhoneSecurity');
  } : undefined;

  // 校园首页是唯一的首页（旧版插画首页已退役，#130）。游戏应急关闭或首次读取失败时，地图显示空校园并由小禾说明，
  // 预算与统计直接展开，记账照常。
  const campusDown = !game.campus && (game.status === 'off' || game.status === 'error');
  let campusBubble = '正在进入青禾校园…';
  if (game.campus) {
    const notice = game.status === 'ready' ? game.notice : null;
    if (game.status === 'ready' && showBuildingTip && newBuilding) {
      campusBubble = buildAdvice(newBuilding);
    } else {
      campusBubble = (notice ? undefined : todayAdvice(todayLedger)) ?? xiaoheLine(game.campus, notice);
    }
  } else if (game.status === 'off') {
    campusBubble = '青禾校园暂未开放，记账、预算和统计照常使用。';
  } else if (game.status === 'error') {
    campusBubble = '校园暂时没连上，记账不受影响，可以点下面的“重试校园”。';
  }
  const budgetParts = (
    <>
      <Segmented
        label="预算周期"
        colorScheme={appearance}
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
    </>
  );
  const mapHeight = Math.round(Math.max(284, Math.min(screen.width * 1.15, screen.height * 0.56)));

  return (
    <LinearGradient
      colors={[homeColors.background, homeColors.backgroundEnd]}
      locations={[0.25, 1]}
      style={styles.flex}
    >
      <SafeAreaView edges={['top', 'left', 'right']} style={styles.flex}>
        <ScrollView contentContainerStyle={styles.content}>
          <Hud
            avatar={
              profile ? (
                <HomeAvatar profile={profile} revision={revision} />
              ) : (
                <View style={[styles.avatarPlaceholder, appearance === 'light' && styles.lightAvatarPlaceholder]} />
              )
            }
            name={name}
            onAvatarPress={() =>
              profile ? open('profile') : showToast('个人资料尚未读取，请稍后重试')
            }
            avatarRef={avatarRef}
            points={engagement.summary?.account.balance}
            streakDays={engagement.summary?.streak.currentDays}
            onPointsPress={() => open('points')}
            pointsRef={pointsRef}
          />
          {game.campus ? <CampusBar campus={game.campus} stale={game.status === 'error'} coinsRef={coinsRef}
            onCoinsPress={() => { exchange.clearFeedback(); setSheet('exchange'); }} /> : null}
          <CampusMap
            buildings={game.campus?.buildings ?? []}
            arrivals={game.arrivals}
            onSettle={game.settle}
            height={mapHeight}
            bubble={campusBubble}
            bubbleDetail={monthBudget.state.status === 'ready' ? budgetAdvice(monthBudget.state.view) : undefined}
            showBuildTip={game.status === 'ready' && showBuildingTip}
            onDismissBuildTip={dismissBuildAdvice}
            onAsk={() => navigation.navigate('AiChat')}
            onSettings={() => open('settings')}
            settingsRef={settingsRef}
            announcement={{ open: () => setSheet('announcements'), opener: announcementRef, unread: announcementBadge.unread }}
            active={focused && !!game.campus}
            ready={!!game.campus}
            actions={game.campus ? {
              coins: game.campus.coins, busy: game.busy, effect: game.effect,
              merge: game.merge, demolish: game.demolish, onEffectDone: game.finishEffect, onMessage: showToast,
            } : undefined}
          />
          <AskBar onAsk={() => navigation.navigate('AiChat')} />
          {campusDown ? (
            <>
              {budgetParts}
              <DayStrip summary={todayLedger} loading={daily?.day !== today} onPress={() => navigation.navigate('Ledger')} />
              <StatsRow period={period} totals={totals} />
            </>
          ) : (
            <Drawer title="预算与统计">
              {budgetParts}
              <DayStrip summary={todayLedger} loading={daily?.day !== today} onPress={() => navigation.navigate('Ledger')} />
              <StatsRow period={period} totals={totals} />
            </Drawer>
          )}
          {game.status === 'error' ? (
            <>
              {game.campus ? <Feedback colorScheme={appearance} text="校园暂未同步，记账不受影响" error /> : null}
              <Button title="重试校园" colorScheme={appearance} secondary onPress={() => { game.refresh('focus').catch(() => undefined); }} />
            </>
          ) : null}
          {dueSubscriptions > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${dueSubscriptions} 条订阅需要处理${overdueSubscriptions > 0 ? `，其中 ${overdueSubscriptions} 条已逾期` : ''}，打开订阅管理`}
              accessibilityHint="进入订阅管理查看并确认"
              onPress={() => navigation.navigate('Subscriptions')}
              style={styles.dueBanner}
            >
              <Text style={styles.dueBannerText}>
                {overdueSubscriptions > 0
                  ? `${overdueSubscriptions} 条订阅已逾期，${dueSubscriptions - overdueSubscriptions} 条将在 ${DUE_SOON_DAYS} 天内到期`
                  : `${dueSubscriptions} 条订阅将在 ${DUE_SOON_DAYS} 天内到期`}
              </Text>
              <Text style={styles.dueBannerAction}>去查看 ›</Text>
            </Pressable>
          ) : null}
          <QuestList onImport={() => navigation.navigate('ImportBills')} onAi={() => navigation.navigate('AiChat')}
            tasks={engagement.summary?.tasks} busy={engagement.busy} pending={engagement.pending}
            onCheckIn={engagement.summary ? () => { engagement.checkIn(); } : undefined} />
          <Feedback colorScheme={appearance} text={engagement.error || engagement.message || (!engagement.summary ? '正在读取积分和今日任务' : '')} error={!!engagement.error} />
          {engagement.error ? <Button title="重试积分和任务" colorScheme={appearance} secondary onPress={() => { engagement.reload(); }} /> : null}
          {loadFailed ? (
            <>
              <Feedback colorScheme={appearance} text="个人资料暂时不可用" error />
              <Button
                title="重试"
                colorScheme={appearance}
                secondary
                onPress={() => action.run(async () => { await load(); })}
              />
            </>
          ) : null}
          <Feedback colorScheme={appearance} text={action.message || state.notice} error={action.failed} />
        </ScrollView>
        <TabBar
          onAi={() => navigation.navigate('AiChat')}
          onImport={() => navigation.navigate('ImportBills')}
          onLedger={() => navigation.navigate('Ledger')}
          onAdd={() => { dismissBuildAdvice(); recorder.show(); }}
        />
      </SafeAreaView>

      {sheet === 'announcements' ? (
        <AnnouncementSheet onClose={close} read={announcementBadge.read} onRead={announcementBadge.markRead} returnFocus={announcementRef} />
      ) : null}
      {sheet === 'points' ? <PointsSheet onClose={close} returnFocus={pointsRef}
        onEndOldCheckIn={engagement.canEndOldCheckIn ? engagement.endOldCheckIn : undefined} /> : null}
      {sheet === 'exchange' && game.campus ? (
        <CampusExchangeSheet campus={game.campus} stale={game.status !== 'ready'} exchange={exchange}
          onClose={close} returnFocus={coinsRef} />
      ) : null}
      {sheet === 'profile' && profile ? (
        <SettingsAppearanceProvider>
          <ProfileSheet
            visible
            onClose={close}
            onSaved={message => {
              close();
              showToast(message);
            }}
            onLogout={onLogout}
            onPhoneSecurity={openPhoneSecurity}
            profile={profile}
            revision={revision}
            load={load}
            returnFocus={opener.current}
          />
        </SettingsAppearanceProvider>
      ) : null}
      {sheet === 'settings' ? (
        <SettingsSheet
          visible
          onClose={close}
          account={account}
          budgetTitle={`设置${periodName(period)}预算`}
          budgetReady={budget.state.status === 'ready'}
          onAdjustBudget={() => setSheet('budget')}
          onPhoneSecurity={openPhoneSecurity}
          onReminderSettings={() => {
            close();
            navigation.navigate('ReminderSettings');
          }}
          onSubscriptions={() => {
            close();
            navigation.navigate('Subscriptions');
          }}
          onPlannedExpenses={() => {
            close();
            navigation.navigate('PlannedExpenses');
          }}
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
          onClose={() => opener.current === settingsRef ? open('settings') : close()}
          onSaved={message => {
            close();
            showToast(message);
            budget.reload();
          }}
          onReload={budget.reload}
          returnFocus={opener.current}
        />
      ) : null}
      <AddEntrySheet
        visible={recorder.open}
        categories={recorder.categories}
        categoryStatus={recorder.categoryStatus}
        onRetryCategories={recorder.reloadCategories}
        categoryActions={recorder.categoryActions}
        busy={recorder.busy}
        error={recorder.error}
        pending={recorder.pending}
        onClose={recorder.close}
        onAsk={() => {
          recorder.close();
          navigation.navigate('AiChat');
        }}
        onSave={recorder.save}
        onRetry={recorder.retry}
        onAbandon={recorder.abandon}
        onInstallmentSaved={recorder.onInstallmentSaved}
      />
      <Toast text={toast} colorScheme={appearance} />
    </LinearGradient>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: spacing.md, gap: spacing.md, flexGrow: 1 },
  dueBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderRadius: 10,
    backgroundColor: colors.primaryLow,
  },
  dueBannerText: { color: colors.text, fontSize: 13, flexShrink: 1 },
  dueBannerAction: { color: colors.text, fontSize: 13, fontWeight: '600' },
  avatarPlaceholder: {
    width: 52,
    height: 52,
    borderRadius: 100,
    backgroundColor: colors.surfaceHigh,
  },
  lightAvatarPlaceholder: { backgroundColor: lightHomeColors.surfaceMuted },
});
