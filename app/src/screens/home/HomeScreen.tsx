import { ComponentRef, RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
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
import { CampusSplash } from '../../components/CampusSplash';
import { TabPageContent, useTabPageLoading } from '../../components/TabPageContent';
import type { MainTabScreenProps } from '../../navigation/RootNavigator';
import { afterTabPaint, type ScheduleFocusRefresh } from '../../navigation/afterTabPaint';
import { useMainTabReady } from '../../navigation/MainTabs';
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
import { AddEntryModal } from '../ledger/AddEntryModal';
import { useLedgerChanges } from '../ledger/ledgerChanges';
import { useAddEntry } from '../ledger/useAddEntry';
import { BudgetSheet } from './BudgetSheet';
import { ProfileSheet } from './ProfileSheet';
import { SettingsSheet } from './SettingsSheet';
import { useReminderGate } from '../../reminders/presentationGate';
import { useEngagement } from '../../engagement/useEngagement';
import { PointsSheet } from '../../engagement/PointsSheet';
import { TaskRewardSheet } from '../../engagement/TaskRewardSheet';
import { useCampus } from '../../game/useCampus';
import { CampusMap } from '../../game/CampusMap';
import { BudgetWeatherDetails, CampusBar, Drawer } from '../../game/CampusParts';
import { CampusGuide } from '../../game/CampusGuide';
import { CampusCitizensSheet } from '../../game/CampusCitizensSheet';
import { CampusExchangeSheet } from '../../game/CampusExchangeSheet';
import { CampusSeasonResult, CampusSeasonsSheet, CampusSeasonTicket } from '../../game/CampusSeasonsSheet';
import { useCampusExchange } from '../../game/useCampusExchange';
import { useCampusGuide } from '../../game/useCampusGuide';
import { recentCampusEntry } from '../../game/campusRecentEntry';
import { FAMILY_ART } from '../../game/campusLayout';
import { type Building, type CitizenAction, xiaoheLine } from '../../game/campus';
import { budgetAdvice, buildAdvice, seasonBudgetAdvice, todayAdvice, todaySummary, type TodaySummary } from '../../game/campusAdvice';
import { listSubscriptions } from '../../subscriptions/subscriptionApi';
import { businessToday, DUE_SOON_DAYS, dueSummary } from '../../subscriptions/due';
import { AnnouncementSheet } from '../../announcements/AnnouncementSheet';
import { useAnnouncementBadge } from '../../announcements/useAnnouncementBadge';

type SheetKind = 'profile' | 'settings' | 'budget' | 'monthBudget' | 'weather' | 'points' | 'exchange' | 'announcements' | 'citizens' | 'seasons' | 'seasonResult';
type Props = MainTabScreenProps<'Home'>;
const noBuildings: Building[] = [];

export function HomeScreen({ navigation }: Props) {
  const focused = useIsFocused();
  const { appearance } = useHomeAppearance();
  const light = appearance === 'light';
  const homeColors = light ? lightHomeColors : darkHomeColors;
  const { manager, state } = useSession();
  const { revision: ledgerRevision } = useLedgerChanges();
  const lastLedgerRevision = useRef(ledgerRevision);
  const shown = useRef(false);
  const scheduleFocusRefresh = useCallback<ScheduleFocusRefresh>(refresh => {
    if (shown.current) return afterTabPaint(refresh);
    refresh();
  }, []);
  const { profile, load, action, revision, loadFailed } = useHomeProfile(scheduleFocusRefresh);
  const [period, setPeriod] = useState<Period>('month');
  const [sheet, setSheet] = useState<SheetKind | null>(null);
  const [seasonToView, setSeasonToView] = useState<string>();
  const [recorderPresent, setRecorderPresent] = useState(false);
  const [toast, setToast] = useState('');
  const [citizenFeedback, setCitizenFeedback] = useState<{ message: string; error: boolean }>();
  const [coinReward, setCoinReward] = useState<{ amount: number }>();
  const monthBudget = useBudget('month', undefined, true, scheduleFocusRefresh);
  const weekBudget = useBudget('week', undefined, period === 'week');
  const { reload: reloadMonthBudget } = monthBudget;
  const { reload: reloadWeekBudget } = weekBudget;
  const budget = period === 'month' ? monthBudget : weekBudget;
  const engagement = useEngagement(scheduleFocusRefresh);
  const game = useCampus(scheduleFocusRefresh);
  const reloadPoints = engagement.reload;
  const seasonPoints = game.seasonResult?.pointsPending === false ? game.seasonResult.pointsReward : 0;
  useEffect(() => { if (seasonPoints) reloadPoints(true); }, [seasonPoints, reloadPoints]);
  const guide = useCampusGuide(state.userId, game.effect);
  const exchange = useCampusExchange(async () => {
    await Promise.all([game.refresh('focus'), engagement.reload(true)]);
  }, game.captureSeasonResult);
  const screen = useWindowDimensions();
  const [periodSummary, setPeriodSummary] = useState<{ key: string; totals?: { income: string; expense: string; balance: string } }>();
  const periodSequence = useRef(0);
  const [daily, setDaily] = useState<{ day: string; summary?: TodaySummary }>();
  const dailySequence = useRef(0);
  const today = localDate();
  const periodKey = `${period}:${today}`;
  const latestPeriod = useRef(periodKey);
  latestPeriod.current = periodKey;
  const periodTotals = periodSummary?.key === periodKey ? periodSummary.totals : undefined;
  const todayLedger = daily?.day === today ? daily.summary : undefined;
  // 浮层当天关掉后不会再弹；这条计数保证「不点进订阅页也能看到有东西要到期」。
  const [dueSubscriptions, setDueSubscriptions] = useState<number>();
  const [overdueSubscriptions, setOverdueSubscriptions] = useState(0);
  const [homeShown, setHomeShown] = useState(false);
  const [overviewLoading, setOverviewLoading] = useState(true);
  const loadingHome = !homeShown && (game.status === 'loading' || monthBudget.state.status === 'loading' ||
    !periodSummary || daily?.day !== today || dueSubscriptions === undefined || (!engagement.summary && !engagement.error));
  const openingTab = useTabPageLoading(focused, loadingHome || overviewLoading);
  const showHomeSplash = !homeShown && openingTab;

  useEffect(() => {
    if (focused && !openingTab) {
      shown.current = true;
      setHomeShown(true);
    }
  }, [focused, openingTab]);

  useEffect(() => {
    if (((sheet === 'exchange' || sheet === 'citizens' || sheet === 'seasons') && !game.campus) ||
      (sheet === 'seasonResult' && !game.seasonResult)) setSheet(null);
  }, [sheet, game.campus, game.seasonResult]);
  useEffect(() => {
    setCitizenFeedback(undefined);
    setCoinReward(undefined);
  }, [state.userId]);

  const loadSummary = useCallback(async () => {
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      return;
    }
    const sequence = ++periodSequence.current;
    const accept = () => scope.current() && sequence === periodSequence.current && latestPeriod.current === periodKey;
    const window = period === 'month'
      ? { from: monthStart(today), to: monthEndExclusive(today) }
      : { from: weekStart(today), to: addDays(weekStart(today), 7) };
    try {
      const periodPage = await listEntries(scope.client, { from: window.from, to: window.to, limit: 1 }, scope.signal);
      if (!accept()) return;
      const totals = periodPage.totals;
      setPeriodSummary(current => current?.key === periodKey && current.totals?.income === totals?.income &&
        current.totals?.expense === totals?.expense && current.totals?.balance === totals?.balance
        ? current : { key: periodKey, totals });
    } catch {
      if (accept()) setPeriodSummary(current => current?.key === periodKey && !current.totals ? current : { key: periodKey });
    }
  }, [manager, period, periodKey, today]);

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
    let active = true;
    const cancel = scheduleFocusRefresh(() => {
      Promise.allSettled([loadSummary(), loadDueSubscriptions()]).then(() => {
        if (active) setOverviewLoading(false);
      });
    });
    return () => {
      active = false;
      cancel?.();
    };
  }, [loadSummary, loadDueSubscriptions, scheduleFocusRefresh]));
  useFocusEffect(useCallback(() => {
    return scheduleFocusRefresh(() => { loadToday().catch(() => undefined); });
  }, [loadToday, scheduleFocusRefresh]));
  useEffect(() => {
    if (lastLedgerRevision.current === ledgerRevision) return;
    lastLedgerRevision.current = ledgerRevision;
    if (!focused) return;
    reloadMonthBudget();
    if (period === 'week') reloadWeekBudget();
    loadSummary().catch(() => undefined);
    loadToday().catch(() => undefined);
  }, [focused, ledgerRevision, loadSummary, loadToday, period, reloadMonthBudget, reloadWeekBudget]);
  // 弹层打开期间若重新读取失败，继续使用最近一次成功读取的周期数据，避免弹层消失、输入丢失；
  // 版本若已过期，再次保存会得到冲突提示，不会覆盖他人修改。
  const lastBudget = useRef<Partial<Record<Period, BudgetView>>>({});
  if (monthBudget.state.status === 'ready') lastBudget.current.month = monthBudget.state.view;
  if (weekBudget.state.status === 'ready') lastBudget.current.week = weekBudget.state.view;
  const sheetPeriod = sheet === 'monthBudget' ? 'month' : period;
  const sheetBudget = lastBudget.current[sheetPeriod];
  const sheetBudgetActions = sheetPeriod === 'month' ? monthBudget : weekBudget;
  const avatarRef = useRef<ComponentRef<typeof Pressable>>(null);
  const pointsRef = useRef<ComponentRef<typeof Pressable>>(null);
  const coinsRef = useRef<ComponentRef<typeof Pressable>>(null);
  const seasonsRef = useRef<ComponentRef<typeof Pressable>>(null);
  const citizensRef = useRef<ComponentRef<typeof Pressable>>(null);
  const settingsRef = useRef<ComponentRef<typeof Pressable>>(null);
  const budgetRef = useRef<ComponentRef<typeof Pressable>>(null);
  const weatherRef = useRef<ComponentRef<typeof Pressable>>(null);
  const recordRef = useRef<ComponentRef<typeof Pressable>>(null);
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

  const showToast = useCallback((text: string) => {
    setToast(text);
    if (toastTimer.current) {
      clearTimeout(toastTimer.current);
    }
    toastTimer.current = setTimeout(() => setToast(''), 3000);
  }, []);
  const { citizenWrite, citizenPending, dismissBuildAdvice, dismissNotice, refresh: refreshCampus,
    busy: campusBusy, merge, demolish, effect: campusEffect, finishEffect } = game;
  const runCitizenAction = useCallback(async (request?: CitizenAction) => {
    setCitizenFeedback(undefined);
    const result = await citizenWrite(request);
    if (result.message) setCitizenFeedback({ message: result.message, error: result.status !== 'done' });
    if (result.collected) setCoinReward({ amount: result.collected });
    if (result.status === 'done' && sheet !== 'citizens') showToast(result.message);
    return result.status === 'done';
  }, [citizenWrite, sheet, showToast]);
  const openCitizens = useCallback(() => {
    if (!citizenPending) setCitizenFeedback(undefined);
    dismissBuildAdvice();
    setSheet('citizens');
  }, [citizenPending, dismissBuildAdvice]);
  const recorder = useAddEntry(() => {
    guide.recorded(recentCampusEntry(manager)?.id);
    engagement.reload(true);
    game.refresh('entry').catch(() => undefined);
  });
  const announcementBadge = useAnnouncementBadge(focused && sheet === null && !recorder.open);
  useReminderGate('home', focused && sheet === null && !recorder.open);
  const { buildAdvice: newBuilding } = game;
  const canShowCampusTip = focused && sheet === null && !recorder.open;
  const showBuildingTip = !!newBuilding && canShowCampusTip;
  const showQuotaTip = game.notice === 'quotaFull' && canShowCampusTip;
  useEffect(() => {
    if (!showBuildingTip) return;
    const timer = setTimeout(dismissBuildAdvice, 6000);
    return () => clearTimeout(timer);
  }, [showBuildingTip, newBuilding, dismissBuildAdvice]);
  const open = useCallback((kind: SheetKind) => {
    dismissBuildAdvice();
    opener.current = kind === 'settings' ? settingsRef : kind === 'budget' ? budgetRef : kind === 'monthBudget' || kind === 'weather'
      ? weatherRef : kind === 'points' ? pointsRef : avatarRef;
    setSheet(kind);
  }, [dismissBuildAdvice]);
  const openSettings = useCallback(() => open('settings'), [open]);
  const openAi = useCallback(() => navigation.navigate('AiChat'), [navigation]);
  const dismissCampusTip = useCallback(() => {
    dismissBuildAdvice();
    if (game.notice === 'quotaFull') dismissNotice();
  }, [dismissBuildAdvice, dismissNotice, game.notice]);
  const close = () => setSheet(null);
  const account = profile?.account ?? '';
  const name = profile?.nickname?.trim() || account || EMPTY;
  const onLogout = () => {
    close();
    manager.logout();
  };

  const weather = game.status === 'ready' ? game.campus?.weather ?? null : null;
  const announcement = useMemo(() => ({
    open: () => setSheet('announcements'), opener: announcementRef, unread: announcementBadge.unread,
  }), [announcementBadge.unread]);
  const weatherControl = useMemo(() => weather ? {
    kind: weather, open: () => open('weather'), opener: weatherRef,
  } : undefined, [weather, open]);
  const { citizens, vault, coins } = game.campus ?? {};
  const campusReady = !!game.campus;
  const campusPeople = useMemo(() => vault && citizens ? {
    citizens, vault, opener: citizensRef, open: openCitizens,
    collect: () => { runCitizenAction({ kind: 'collect' }); },
    refresh: () => { refreshCampus('focus'); },
    retry: () => { runCitizenAction(); },
    pending: !!citizenPending,
    disabled: campusBusy || (game.status !== 'ready' && !citizenPending),
    reward: coinReward,
  } : undefined, [campusBusy, citizenPending, citizens, coinReward, game.status, openCitizens, refreshCampus, runCitizenAction, vault]);
  const campusActions = useMemo(() => coins === undefined ? undefined : {
    coins, busy: campusBusy, effect: campusEffect, merge, demolish, onEffectDone: finishEffect, onMessage: showToast,
  }, [campusBusy, campusEffect, coins, demolish, finishEffect, merge, showToast]);
  const weatherAction = weather === 'cloudy' && monthBudget.state.status !== 'loading' ? {
    label: monthBudget.state.status === 'ready' ? '设置月预算' : '重试读取月预算',
    onPress: monthBudget.state.status === 'ready' ? () => open('monthBudget') : monthBudget.reload,
  } : undefined;

  const guideStep = guide.step;
  const guideEntry = guideStep?.kind === 'waiting' && guideStep.entryId === game.entryResult?.id ? game.entryResult : undefined;
  const startGuideRecord = () => {
    guide.start();
    recorder.show();
  };
  let guideSheet;
  if (focused && sheet === null && !recorder.open) {
    if (game.status === 'ready' && (guideStep?.kind === 'welcome' || guideStep?.kind === 'record')) {
      guideSheet = <CampusGuide title={guideStep.kind === 'welcome' ? '欢迎来到青禾校园' : '记一笔'}
        message="每记一笔账就能盖一栋楼！记下今天的一笔收支，再回校园看看新楼。"
        primary="开始记账" onPrimary={startGuideRecord} onClose={guide.finish} canSkip returnFocus={recordRef} />;
    } else if (guideStep?.kind === 'waiting') {
      if (guideEntry?.building) {
        const nameOfBuilding = FAMILY_ART[guideEntry.building.family].name;
        guideSheet = <CampusGuide title="看看你的新楼" message={`这笔账盖起了${nameOfBuilding}。回到地图就能看到它。`}
          primary="回到校园" onPrimary={guide.finish} onClose={guide.finish} returnFocus={recordRef} />;
      } else if (guideEntry || !guideStep.entryId) {
        const message = guideEntry?.notice && game.campus
          ? xiaoheLine(game.campus, guideEntry.notice) : '这笔账已经记下。校园里可以查看已建成的楼。';
        guideSheet = <CampusGuide title="账已记下" message={message}
          primary="回到校园" onPrimary={guide.finish} onClose={guide.finish} returnFocus={recordRef} />;
      } else {
        const failed = game.status === 'error' || game.status === 'off';
        guideSheet = <CampusGuide title="账已记下" message={failed ? '校园暂未同步，可以重试。' : '正在同步校园。'}
          primary={failed ? '重试同步' : undefined} onPrimary={() => { game.refresh('entry').catch(() => undefined); }}
          onClose={guide.finish} canSkip returnFocus={recordRef} />;
      }
    } else if (guide.upgrade && !game.effect && game.campus) {
      const { family, level } = guide.upgrade;
      guideSheet = <CampusGuide title="第一次合成升级"
        message={`两栋同类同级的楼合成了${FAMILY_ART[family].name} Lv${level}。地图上会保留升级后的楼，腾出的地块还可以继续建造。`}
        primary="知道了" onPrimary={guide.dismissUpgrade} onClose={guide.dismissUpgrade} returnFocus={recordRef} />;
    } else if (guide.canShowFirstResident && game.firstResident && game.campus) {
      guideSheet = <CampusGuide title="第一位同学入住啦"
        message={`${game.firstResident.name}已经住进校园。`}
        xiaoheDetail="可以在同学档案里安排工作。楼里产出的青禾币会存进金库。"
        primary="知道了" onPrimary={guide.dismissFirstResident} onClose={guide.dismissFirstResident} returnFocus={citizensRef} />;
    }
  }
  useMainTabReady('Home', focused && homeShown && !guideSheet && !engagement.checkInReward &&
    sheet === null && !recorder.open);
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
  const monthAdvice = monthBudget.state.status === 'ready' ? budgetAdvice(monthBudget.state.view) : undefined;
  const bubbleDetail = monthAdvice && game.status === 'ready' && !game.campus?.seasonHistoryAvailable && !showBuildingTip && !showQuotaTip
    ? `${monthAdvice}\n${seasonBudgetAdvice}` : monthAdvice;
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
      <SafeAreaView edges={['top', 'left', 'right']} style={styles.flex}
        pointerEvents={showHomeSplash ? 'none' : 'auto'} accessibilityElementsHidden={showHomeSplash}
        importantForAccessibility={showHomeSplash ? 'no-hide-descendants' : 'auto'}>
        <TabPageContent loading={openingTab} message="正在读取首页…"
          color={appearance === 'light' ? lightHomeColors.textSecondary : colors.textSecondary}>
        {!loadingHome ? <ScrollView contentContainerStyle={styles.content}>
          <Hud
            key={state.userId}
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
            streakVisible={focused && sheet === null && !recorder.open && !recorderPresent}
            onPointsPress={() => open('points')}
            pointsRef={pointsRef}
          />
          {game.campus ? <CampusBar campus={game.campus} stale={game.status === 'error'} coinsRef={coinsRef}
            seasonsRef={seasonsRef} onSeasonsPress={game.campus.seasonHistoryAvailable ? () => {
              setSeasonToView(undefined);
              setSheet('seasons');
            } : undefined}
            onCoinsPress={() => { exchange.clearFeedback(); setSheet('exchange'); }} /> : null}
          <CampusMap
            buildings={game.campus?.buildings ?? noBuildings}
            arrivals={game.arrivals}
            onSettle={game.settle}
            height={mapHeight}
            bubble={campusBubble}
            bubbleDetail={bubbleDetail}
            showBuildTip={game.status === 'ready' && (showBuildingTip || showQuotaTip)}
            onDismissBuildTip={dismissCampusTip}
            onAsk={openAi}
            onSettings={openSettings}
            settingsRef={settingsRef}
            announcement={announcement}
            weather={weatherControl}
            active={campusReady}
            ready={campusReady}
            scheduleMotion={scheduleFocusRefresh}
            people={campusPeople}
            actions={campusActions}
          />
          {sheet !== 'citizens' && citizenFeedback?.error ? <Feedback colorScheme={appearance} text={citizenFeedback.message} error /> : null}
          {game.seasonResult ? <CampusSeasonTicket record={game.seasonResult} onPress={() => setSheet('seasonResult')} /> : null}
          <AskBar onAsk={() => navigation.navigate('AiChat')} />
          {campusDown ? (
            <>
              {budgetParts}
              <DayStrip summary={todayLedger} loading={daily?.day !== today} onPress={() => navigation.navigate('Ledger')} />
              <StatsRow period={period} totals={periodTotals} />
            </>
          ) : (
            <Drawer title="预算与统计">
              {budgetParts}
              <DayStrip summary={todayLedger} loading={daily?.day !== today} onPress={() => navigation.navigate('Ledger')} />
              <StatsRow period={period} totals={periodTotals} />
            </Drawer>
          )}
          {game.status === 'error' ? (
            <>
              {game.campus ? <Feedback colorScheme={appearance} text="校园暂未同步，记账不受影响" error /> : null}
              <Button title="重试校园" colorScheme={appearance} secondary onPress={() => { game.refresh('focus').catch(() => undefined); }} />
            </>
          ) : null}
          {dueSubscriptions !== undefined && dueSubscriptions > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${dueSubscriptions} 条订阅需要处理${overdueSubscriptions > 0 ? `，其中 ${overdueSubscriptions} 条已逾期` : ''}，打开订阅管理`}
              accessibilityHint="进入订阅管理查看并确认"
              onPress={() => navigation.navigate('Subscriptions')}
              style={[styles.dueBanner, light && styles.lightDueBanner]}
            >
              <Text style={[styles.dueBannerText, light && styles.lightDueText]}>
                {overdueSubscriptions > 0
                  ? `${overdueSubscriptions} 条订阅已逾期，${dueSubscriptions - overdueSubscriptions} 条将在 ${DUE_SOON_DAYS} 天内到期`
                  : `${dueSubscriptions} 条订阅将在 ${DUE_SOON_DAYS} 天内到期`}
              </Text>
              <Text style={[styles.dueBannerAction, light && styles.lightDueText]}>去查看 ›</Text>
            </Pressable>
          ) : null}
          <QuestList onRecord={() => { dismissBuildAdvice(); recorder.show(); }} onAi={() => navigation.navigate('AiChat')}
            tasks={engagement.summary ? [...engagement.summary.tasks.filter(task => task.kind !== 'import'),
              ...(engagement.summary.recordTask ? [engagement.summary.recordTask] : [])] : undefined}
            busy={engagement.busy} pending={engagement.pending}
            onCheckIn={engagement.summary && !engagement.error ? () => { engagement.checkIn(); } : undefined} />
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
        </ScrollView> : null}
        </TabPageContent>
        <TabBar
          addRef={recordRef}
          onAi={() => navigation.navigate('AiChat')}
          onImport={() => navigation.navigate('ImportBills')}
          onLedger={() => navigation.navigate('Ledger')}
          onAdd={() => { dismissBuildAdvice(); recorder.show(); }}
        />
      </SafeAreaView>
      {showHomeSplash ? <CampusSplash /> : null}

      {focused && engagement.checkInReward ? (
        <TaskRewardSheet points={engagement.checkInReward} onClose={engagement.dismissCheckInReward} />
      ) : null}
      {focused && sheet === 'announcements' ? (
        <AnnouncementSheet onClose={close} read={announcementBadge.read} onRead={announcementBadge.markRead} returnFocus={announcementRef} />
      ) : null}
      {focused && sheet === 'points' ? <PointsSheet onClose={close} returnFocus={pointsRef}
        onEndOldCheckIn={engagement.canEndOldCheckIn ? engagement.endOldCheckIn : undefined} /> : null}
      {focused && sheet === 'exchange' && game.campus ? (
        <CampusExchangeSheet campus={game.campus} stale={game.status !== 'ready'} exchange={exchange}
          onClose={close} returnFocus={coinsRef} />
      ) : null}
      {focused && sheet === 'seasons' && game.campus ? (
        <CampusSeasonsSheet campus={game.campus} initialSeason={seasonToView} onClose={close} returnFocus={seasonsRef} />
      ) : null}
      {focused && sheet === 'seasonResult' && game.seasonResult ? (
        <CampusSeasonResult record={game.seasonResult} returnFocus={seasonsRef}
          onClose={() => { game.dismissSeasonResult(); close(); }}
          onHistory={() => {
            setSeasonToView(game.seasonResult?.season);
            game.dismissSeasonResult();
            setSheet('seasons');
          }} />
      ) : null}
      {focused && sheet === 'citizens' && game.campus?.vault ? (
        <CampusCitizensSheet campus={game.campus} stale={game.status !== 'ready'} busy={game.busy}
          pending={game.citizenPending} feedback={citizenFeedback} onAction={runCitizenAction}
          onRefresh={() => { game.refresh('focus'); }} onClose={close} returnFocus={citizensRef} />
      ) : null}
      {focused && sheet === 'profile' && profile ? (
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
      {focused && sheet === 'settings' ? (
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
      {focused && sheet === 'weather' ? (
        <BudgetWeatherDetails weather={weather} emptyBuildingProduction={game.campus?.rulesVersion === 'campus-v2'}
          action={weatherAction} onClose={close} returnFocus={weatherRef} />
      ) : null}
      {focused && (sheet === 'budget' || sheet === 'monthBudget') && sheetBudget ? (
        <BudgetSheet
          visible
          view={sheetBudget}
          onClose={() => opener.current === settingsRef ? open('settings') : close()}
          onSaved={message => {
            close();
            showToast(message);
            sheetBudgetActions.reload();
            if (sheetPeriod === 'month') game.refresh('focus').catch(() => undefined);
          }}
          onReload={sheetBudgetActions.reload}
          returnFocus={opener.current}
        />
      ) : null}
      <AddEntryModal recorder={recorder} onPresenceChange={setRecorderPresent} active={focused} />
      {focused ? guideSheet : null}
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
    backgroundColor: colors.primary,
  },
  lightDueBanner: { backgroundColor: lightHomeColors.goldFill },
  dueBannerText: { color: colors.onPrimary, fontSize: 13, flexShrink: 1 },
  dueBannerAction: { color: colors.onPrimary, fontSize: 13, fontWeight: '600' },
  lightDueText: { color: lightHomeColors.onGold },
  avatarPlaceholder: {
    width: 52,
    height: 52,
    borderRadius: 100,
    backgroundColor: colors.surfaceHigh,
  },
  lightAvatarPlaceholder: { backgroundColor: lightHomeColors.surfaceMuted },
});
