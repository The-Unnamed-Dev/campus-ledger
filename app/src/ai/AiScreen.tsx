import { useCallback, useEffect, useRef, useState, type ComponentRef } from 'react';
import {
  AccessibilityInfo, ActivityIndicator, Keyboard, KeyboardAvoidingView, Platform, type Pressable,
  StyleSheet, Text, TextInput, View,
} from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import LinearGradient from 'react-native-linear-gradient';
import Animated from 'react-native-reanimated';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useSession } from '../auth/context';
import { TabBar } from '../components/HomeParts';
import { Icon } from '../components/Icon';
import { Sheet } from '../components/Sheet';
import { ConfirmationSheet } from '../components/ConfirmationSheet';
import { TabPageContent, useTabPageLoading } from '../components/TabPageContent';
import { loadSummary } from '../engagement/engagement';
import { MotionPressable } from '../motion/primitives';
import type { MainTabScreenProps } from '../navigation/RootNavigator';
import { useHomeAppearance } from '../theme/homeAppearance';
import { darkHomeColors, lightHomeColors } from '../theme/homeColors';
import { radius, spacing, typography } from '../theme/tokens';
import { useBudget, type BudgetState } from '../budgets/useBudget';
import { formatYuan } from '../budgets/budget';
import { AddEntryModal } from '../screens/ledger/AddEntryModal';
import { useAddEntry } from '../screens/ledger/useAddEntry';
import { validBillDate, type AiQuestion, type BillBasis, type BillRange } from './aiApi';
import { Answer, Bubble, ChatAction, plainAnswerText, Question, ReplyPending, useChatColors, XiaoheAvatar } from './ChatParts';
import { useChat } from './ChatProvider';
import { questionRange } from './chatSession';
import { useChatScroll } from './useChatScroll';
import { AndroidImeInsets } from './AndroidImeInsets';

const disclosure = '小禾可按需把你所有年份的脱敏账单发送给 AI 服务，包含分类、商户和备注。默认只发送本年度账单，可在设置中撤回授权。';
type Props = MainTabScreenProps<'AiChat'>;

export function AiScreen({ navigation }: Props) {
  const isFocused = useIsFocused();
  const { chat, state } = useChat(isFocused);
  const { manager } = useSession();
  const light = useHomeAppearance().appearance === 'light';
  const background = light ? lightHomeColors : darkHomeColors;
  const theme = useChatColors();
  const recorder = useAddEntry();
  const [draft, setDraft] = useState('');
  const [pendingConsent, setPendingConsent] = useState<{ payload: AiQuestion; draft: string; revision: string }>();
  const sendOpener = useRef<ComponentRef<typeof Pressable>>(null);
  const [basisYears, setBasisYears] = useState<number[]>([]);
  const [range, setRange] = useState<{ startOn: string; endOn: string }>();
  const [inputError, setInputError] = useState('');
  const [balance, setBalance] = useState<string>();
  const [ime, setIme] = useState({ visible: false, bottom: 0 });
  const { bottom } = useSafeAreaInsets();
  const usesWindowInsets = Platform.OS === 'android' && Number(Platform.Version) >= 30;
  const consent = state.consent;
  const firstSend = Boolean(consent && !consent.extendedGranted);
  const last = state.completed.at(-1);
  const canAsk = Boolean(consent && (state.ready || firstSend) && !state.busy && !state.live);
  const keyboardVisible = isFocused && ime.visible;
  const showIntro = Boolean(consent) && !state.completed.length && !state.live;
  const { state: introBudget } = useBudget('month', undefined, showIntro);
  const openingTab = useTabPageLoading(isFocused,
    (!consent && !state.message) || (state.busy && !state.ready && !last) ||
    (showIntro && introBudget.status === 'loading'));
  const { scroll, onScroll, onLayout, onContentSizeChange, follow } = useChatScroll(
    isFocused && Boolean(state.live || last), openingTab,
  );

  const refreshBalance = useCallback(async () => {
    let scope: ReturnType<typeof manager.scope>;
    try { scope = manager.scope(); } catch { return; }
    try {
      const summary = await loadSummary(scope.client, scope.signal);
      if (scope.current()) setBalance(summary.account.available);
    } catch {
      if (scope.current()) setBalance(undefined);
    }
  }, [manager]);

  useEffect(() => {
    if (isFocused) refreshBalance();
  }, [isFocused, last, refreshBalance]);

  useEffect(() => {
    if (last?.answer && isFocused) {
      AccessibilityInfo.announceForAccessibility(last.status === 'succeeded' ? '小禾回答已完成' : '小禾回答未完成');
    }
  }, [last, isFocused]);

  useEffect(() => {
    if (!consent?.granted) setBasisYears([]);
  }, [consent?.granted]);

  useEffect(() => {
    if (pendingConsent && (!isFocused || pendingConsent.revision !== consent?.revision)) setPendingConsent(undefined);
  }, [isFocused, consent?.revision, pendingConsent]);

  useEffect(() => {
    if (!isFocused) {
      setIme({ visible: false, bottom: 0 });
      return;
    }
    if (usesWindowInsets) return;
    const shown = Keyboard.addListener('keyboardDidShow', () => setIme({ visible: true, bottom: 0 }));
    const hidden = Keyboard.addListener('keyboardDidHide', () => setIme({ visible: false, bottom: 0 }));
    setIme({ visible: Keyboard.isVisible(), bottom: 0 });
    return () => { shown.remove(); hidden.remove(); };
  }, [isFocused, usesWindowInsets]);

  async function send(payload: AiQuestion, text: string, expectedRevision: string, confirmed = false) {
    const current = chat.snapshot().consent;
    if (!current || current.revision !== expectedRevision) return;
    if (!current.extendedGranted) {
      if (!confirmed) return;
      await chat.changeConsent(true);
    }
    if (!chat.snapshot().consent?.extendedGranted) return;
    Keyboard.dismiss();
    if (await chat.send(payload)) {
      setDraft(prior => prior === text ? '' : prior);
      setRange(undefined);
      setInputError('');
      follow();
    }
  }

  function submit(text: string) {
    const question = text.trim();
    if (!question || !canAsk || !consent) return;
    const dates = range ?? questionRange(question, consent.currentYear);
    if (dates && (!validBillDate(dates.startOn) || !validBillDate(dates.endOn) ||
        dates.startOn > dates.endOn || Number(dates.endOn.slice(0, 4)) - Number(dates.startOn.slice(0, 4)) > 10)) {
      setInputError('输入有效的开始与结束日期（YYYY-MM-DD），日期范围最多跨 10 个年份。');
      return;
    }
    const payload = { question, ...(dates ? { dateRange: dates } : {}) };
    if (firstSend) {
      Keyboard.dismiss();
      setPendingConsent({ payload, draft: text, revision: consent.revision });
      return;
    }
    send(payload, text, consent.revision);
  }

  function openBasis(basis: BillBasis) {
    if (basis.dateRange) {
      navigation.push('LedgerContext', { aiBasis: basis.dateRange });
    } else if (basis.years.length === 1) {
      openYear(basis.years[0]);
    } else {
      setBasisYears(basis.years);
    }
  }

  function openYear(year: number) {
    const rangeForYear: BillRange = { startOn: `${year}-01-01`, endOn: `${year}-12-31` };
    setBasisYears([]);
    navigation.push('LedgerContext', { aiBasis: rangeForYear });
  }

  const body = { color: theme.text };
  const dim = { color: theme.muted };
  const navigationBar = <TabBar active="ai" includeBottomInset={false} onHome={() => navigation.navigate('Home')}
    onLedger={() => navigation.navigate('Ledger')} onImport={() => navigation.navigate('ImportBills')}
    onAdd={recorder.show} />;
  return (
    <LinearGradient colors={[background.background, background.backgroundEnd]} locations={[0.25, 1]} style={styles.flex}>
      <SafeAreaView edges={['top', 'bottom']} style={styles.flex}>
        <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={[styles.flex, usesWindowInsets && keyboardVisible && { paddingBottom: Math.max(0, ime.bottom - bottom) }]}>
          <TabPageContent loading={openingTab} message="正在打开小禾…" color={theme.muted}>
          <Animated.ScrollView ref={scroll} style={styles.flex} contentContainerStyle={styles.content}
            keyboardShouldPersistTaps="handled" scrollEventThrottle={16}
            onScroll={onScroll} onLayout={onLayout} onContentSizeChange={onContentSizeChange}>
            <View style={[styles.header, { borderColor: theme.border }]}>
              <XiaoheAvatar large />
              <View style={styles.titleGroup}>
                <Text accessibilityRole="header" style={[styles.title, body]}>小禾</Text>
                <Text style={dim}>记账小助手</Text>
              </View>
            </View>

            {state.busy && !state.completed.length ? (
              <View style={styles.authRow}>
                <ActivityIndicator color={theme.action} />
                <Text accessibilityLiveRegion="polite" style={body}>正在确认小禾状态…</Text>
              </View>
            ) : null}
            {showIntro ? <MonthIntro budget={introBudget} /> : null}
            {state.completed.map(operation => (
              <Answer key={operation.operationId} operation={operation} showQuestion onBasis={openBasis} balance={balance} />
            ))}
            {state.live ? (
              <>
                <Question text={state.live.question} />
                <Bubble>
                  {state.live.text ? <Text style={[styles.message, body]}>{plainAnswerText(state.live.text)}</Text> : null}
                  {state.live.phase === 'streaming' ? <ReplyPending /> : (
                    <Text accessibilityLiveRegion="polite" style={dim}>{state.live.phase === 'checking'
                      ? '正在确认本轮回答…' : '连接中断，本轮结果尚未确认。'}</Text>
                  )}
                  {state.live.phase === 'recover' || state.live.phase === 'replay'
                    ? <ChatAction label="查询原回答" hint="查询原操作与积分结果" onPress={chat.check} /> : null}
                  {state.live.phase === 'replay'
                    ? <ChatAction label="重试原问题" hint="沿用原请求继续，不重复扣分" onPress={chat.replay} /> : null}
                  <ChatAction label="停止回答" hint="请求停止本轮问答" onPress={chat.stop} />
                </Bubble>
              </>
            ) : null}
            {state.message ? <Text accessibilityLiveRegion="polite" style={{ color: theme.error }}>{state.message}</Text> : null}
            {!state.ready && !state.busy && state.message && !state.live
              ? <ChatAction label="刷新状态" hint="读取当前授权并重新连接小禾" onPress={chat.reload} /> : null}
            {state.ready && last?.reason === 'input_too_large' && !state.live ? (
              <View style={styles.chips}>
                <ChatAction label="缩小账单范围" hint="为下一次提问选择日期范围" onPress={() => {
                  setRange({ startOn: '', endOn: '' });
                  setDraft(last.question);
                }} />
                <ChatAction label="开启新会话" hint="清除本次会话上下文，从新对话开始" onPress={() => {
                  setDraft(last.question);
                  chat.reload();
                }} />
              </View>
            ) : null}
            {range ? (
              <View style={styles.rangeForm}>
                {(['startOn', 'endOn'] as const).map(key => (
                  <TextInput key={key} value={range[key]} onChangeText={value => setRange({ ...range, [key]: value })}
                    accessibilityLabel={key === 'startOn' ? '账单开始日期' : '账单结束日期'}
                    accessibilityHint="输入四位年份、两位月份和两位日期"
                    placeholder={key === 'startOn' ? '开始日期 YYYY-MM-DD' : '结束日期 YYYY-MM-DD'}
                    maxLength={10} autoCorrect={false} editable={canAsk}
                    placeholderTextColor={theme.inputHint}
                    style={[styles.rangeInput, { color: theme.inputText, backgroundColor: theme.input }]} />
                ))}
                <ChatAction label="清除日期范围" hint="恢复默认账单范围" onPress={() => {
                  setRange(undefined);
                  setInputError('');
                }} />
              </View>
            ) : null}
          </Animated.ScrollView>
          <View style={styles.footer}>
            {inputError ? <Text accessibilityLiveRegion="polite" style={{ color: theme.error }}>{inputError}</Text> : null}
            <Text style={[styles.disclaimer, dim]}>小禾的建议仅供个人消费管理参考。</Text>
            <View style={[styles.composer, { backgroundColor: theme.input, borderColor: theme.border }]}>
              <TextInput value={draft} onChangeText={setDraft} editable={Boolean(consent)}
                multiline maxLength={4000} accessibilityLabel="向小禾提问" placeholder="问问小禾…"
                accessibilityHint="输入消费问题，然后点击发送"
                autoCorrect={false} placeholderTextColor={theme.inputHint}
                style={[styles.input, { color: theme.inputText }]} />
              <MotionPressable ref={sendOpener} accessibilityRole="button" accessibilityLabel="发送"
                accessibilityHint="把输入的问题发送给小禾" accessibilityState={{ disabled: !canAsk || !draft.trim() }}
                disabled={!canAsk || !draft.trim()} onPress={() => submit(draft)}
                style={[styles.send, { backgroundColor: theme.actionFill }, (!canAsk || !draft.trim()) && styles.disabled]}>
                <Icon name="up" size={22} color={theme.onAction} />
              </MotionPressable>
            </View>
          </View>
          </TabPageContent>
          {!keyboardVisible ? <View style={styles.navigationGap}>{navigationBar}</View> : null}
        </KeyboardAvoidingView>
      </SafeAreaView>
      {usesWindowInsets && isFocused ? <AndroidImeInsets testID="chat-ime-insets" style={styles.imeObserver}
        onImeInsetsChange={event => setIme(event.nativeEvent)} /> : null}
      {isFocused && firstSend && pendingConsent ? <ConfirmationSheet title="允许小禾使用账单？"
        message={disclosure} confirmLabel="同意并发送" returnFocus={sendOpener}
        onCancel={() => setPendingConsent(undefined)} onConfirm={() => {
          setPendingConsent(undefined);
          send(pendingConsent.payload, pendingConsent.draft, pendingConsent.revision, true);
        }} /> : null}
      {isFocused && basisYears.length ? (
        <Sheet visible title="账单依据年份" onClose={() => setBasisYears([])} appearance="homeSettings">
          {basisYears.map(year => <ChatAction key={year} label={`${year} 年`} hint="打开这一年的账单依据"
            onPress={() => openYear(year)} />)}
        </Sheet>
      ) : null}
      <AddEntryModal recorder={recorder} active={isFocused} />
    </LinearGradient>
  );
}

function MonthIntro({ budget }: { budget: BudgetState }) {
  const theme = useChatColors();
  const progress = budget.status === 'ready' ? budget.view.progress : undefined;
  let message = '你可以问我本月花了多少、预算还剩多少，或者有什么省钱办法。';
  if (progress) {
    const remaining = progress.remaining;
    const budgetMessage = remaining === null ? '还没有设置本月预算。'
      : progress.overBudget ? `本月已超支 ${formatYuan(remaining.slice(1))}。`
        : `本月预算剩余 ${formatYuan(remaining)}。`;
    message = `这个月你已经花了 ${formatYuan(progress.spent)}。${budgetMessage}`;
  }
  return (
    <Bubble>
      <Text style={[styles.message, { color: theme.text }]}>{message}</Text>
    </Bubble>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: spacing.md, gap: 12, flexGrow: 1, paddingBottom: spacing.lg },
  header: { flexDirection: 'row', alignItems: 'center', gap: 12, borderBottomWidth: 1, paddingBottom: 12 },
  titleGroup: { flex: 1, gap: spacing.xs },
  title: { fontWeight: '800', fontSize: typography.title },
  authRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 44 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  message: { fontSize: typography.body, lineHeight: 24 },
  rangeForm: { gap: spacing.sm },
  rangeInput: { borderRadius: radius.md, paddingHorizontal: 12, minHeight: 48 },
  footer: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm, gap: spacing.sm },
  navigationGap: { paddingTop: spacing.lg },
  imeObserver: { position: 'absolute', width: 0, height: 0 },
  composer: { flexDirection: 'row', gap: spacing.sm, alignItems: 'flex-end', borderWidth: 1,
    borderRadius: radius.lg, padding: spacing.sm },
  input: { flex: 1, minHeight: 48, maxHeight: 160, paddingHorizontal: spacing.sm,
    fontSize: typography.body, textAlignVertical: 'center' },
  send: { borderRadius: radius.round, width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  disabled: { opacity: 0.5 },
  disclaimer: { fontSize: typography.small },
});
