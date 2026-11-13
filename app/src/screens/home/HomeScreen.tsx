import { ComponentRef, RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useFocusEffect } from '@react-navigation/native';
import LinearGradient from 'react-native-linear-gradient';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useSession } from '../../auth/context';
import { FormOperation } from '../../auth/operations';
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
import { createEntry, listCategories, listEntries, type Category } from '../ledger/ledgerApi';
import { addDays, localDate, monthEndExclusive, monthStart, weekStart } from '../ledger/ledgerFormat';
import { AddEntrySheet, type AddPayload } from '../ledger/LedgerSheets';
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
  const [totals, setTotals] = useState<{ income: string; expense: string; balance: string }>();
  const [todayItems, setTodayItems] = useState<{ id: string; amount: string; direction: 'income' | 'expense' }[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [addOpen, setAddOpen] = useState(false);
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState('');
  const addForm = useRef(new FormOperation());

  const loadSummary = useCallback(async () => {
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      return;
    }
    const today = localDate();
    const window = period === 'month'
      ? { from: monthStart(today), to: monthEndExclusive(today) }
      : { from: weekStart(today), to: addDays(weekStart(today), 7) };
    try {
      const [periodPage, todayPage] = await Promise.all([
        listEntries(scope.client, { from: window.from, to: window.to, limit: 1 }, scope.signal),
        listEntries(scope.client, { from: today, to: addDays(today, 1), limit: 100 }, scope.signal),
      ]);
      if (!scope.current()) return;
      setTotals(periodPage.totals);
      setTodayItems(todayPage.items);
    } catch {
      if (scope.current()) {
        setTotals(undefined);
        setTodayItems([]);
      }
    }
  }, [manager, period]);

  const loadCategoryOptions = useCallback(async () => {
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      return;
    }
    try {
      setCategories(await listCategories(scope.client, scope.signal));
    } catch {
      setCategories([]);
    }
  }, [manager]);

  useFocusEffect(useCallback(() => {
    loadSummary().catch(() => undefined);
    loadCategoryOptions().catch(() => undefined);
  }, [loadSummary, loadCategoryOptions]));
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
  const saveAdd = async (payload: AddPayload) => {
    let scope: ReturnType<typeof manager.scope>;
    try {
      scope = manager.scope();
    } catch {
      return;
    }
    setAddBusy(true);
    setAddError('');
    const key = addForm.current.for(payload);
    try {
      await createEntry(scope.client, payload, key, scope.signal);
      addForm.current.clear();
      setAddOpen(false);
      showToast('已记一笔');
      budget.reload();
      await loadSummary();
    } catch {
      setAddError('保存失败，请稍后重试');
    } finally {
      setAddBusy(false);
    }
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
          <DayStrip items={todayItems} onPress={() => navigation.navigate('Ledger')} />
          <Scene onSettings={() => open('settings')} settingsRef={settingsRef} />
          <AskBar />
          <StatsRow period={period} totals={totals} />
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
        <TabBar
          onImport={() => navigation.navigate('ImportBills')}
          onLedger={() => navigation.navigate('Ledger')}
          onAdd={() => setAddOpen(true)}
        />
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
      <AddEntrySheet
        visible={addOpen}
        categories={categories}
        busy={addBusy}
        error={addError}
        onClose={() => { setAddOpen(false); setAddError(''); }}
        onSave={saveAdd}
      />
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
