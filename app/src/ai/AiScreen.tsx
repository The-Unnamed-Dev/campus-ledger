import { useCallback, useEffect, useRef, useState, type ComponentRef, type PropsWithChildren } from 'react';
import {
  AccessibilityInfo, ActivityIndicator, Alert, Keyboard, KeyboardAvoidingView, Platform, Pressable,
  StyleSheet, Switch, Text, TextInput, View,
} from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import LinearGradient from 'react-native-linear-gradient';
import Animated, { useAnimatedKeyboard, useAnimatedStyle } from 'react-native-reanimated';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useSession } from '../auth/context';
import { TabBar } from '../components/HomeParts';
import { Icon } from '../components/Icon';
import { Sheet } from '../components/Sheet';
import { loadSummary } from '../engagement/engagement';
import { MotionPressable } from '../motion/primitives';
import type { RootStackParamList } from '../navigation/AccountNavigator';
import { useHomeAppearance } from '../theme/homeAppearance';
import { darkHomeColors, lightHomeColors } from '../theme/homeColors';
import { radius, spacing, typography } from '../theme/tokens';
import { useBudget } from '../budgets/useBudget';
import { formatYuan } from '../budgets/budget';
import { AddEntryModal } from '../screens/ledger/AddEntryModal';
import { useAddEntry } from '../screens/ledger/useAddEntry';
import { validBillDate, type AiQuestion, type BillBasis, type BillRange } from './aiApi';
import { ChatHistory } from './ChatHistory';
import { Answer, Bubble, ChatAction, plainAnswerText, Question, ReplyPending, useChatColors, XiaoheAvatar } from './ChatParts';
import { useChat } from './ChatProvider';
import { requiredYears } from './chatSession';
import { useChatScroll } from './useChatScroll';

const disclosure = '你提问时，AI 服务会收到本年度的脱敏账单，其中包括分类、商户和备注。可随时在这里撤回授权。';
type Props = NativeStackScreenProps<RootStackParamList, 'AiChat'>;

export function AiScreen({ navigation }: Props) {
  const { chat, state } = useChat();
  const { manager } = useSession();
  const isFocused = useIsFocused();
  const light = useHomeAppearance().appearance === 'light';
  const background = light ? lightHomeColors : darkHomeColors;
  const theme = useChatColors();
  const recorder = useAddEntry();
  const [draft, setDraft] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  const [basisYears, setBasisYears] = useState<number[]>([]);
  const [range, setRange] = useState<{ startOn: string; endOn: string }>();
  const [inputError, setInputError] = useState('');
  const [balance, setBalance] = useState<string>();
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const historyOpener = useRef<ComponentRef<typeof Pressable>>(null);
  const consent = state.consent;
  const last = state.completed.at(-1);
  const canAsk = state.ready && !state.busy && !state.live;
  const followsKeyboard = Platform.OS === 'android' && Number(Platform.Version) >= 30 && isFocused;
  const { scroll, onScroll, onLayout, onContentSizeChange, follow } = useChatScroll(isFocused && Boolean(state.live || last));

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
    if (!consent) {
      setShowHistory(false);
      setBasisYears([]);
      setDraft('');
      setRange(undefined);
      setInputError('');
    }
  }, [consent]);

  useEffect(() => {
    const shown = Keyboard.addListener('keyboardDidShow', () => setKeyboardVisible(true));
    const hidden = Keyboard.addListener('keyboardDidHide', () => setKeyboardVisible(false));
    return () => { shown.remove(); hidden.remove(); };
  }, []);

  function toggleConsent(granted: boolean) {
    if (!granted) {
      chat.changeConsent(false);
      return;
    }
    Alert.alert('允许小禾读取账单', disclosure, [
      { text: '取消', style: 'cancel' },
      { text: '允许', onPress: () => { chat.changeConsent(true); } },
    ]);
  }

  function submit(text: string) {
    const question = text.trim();
    if (!question || !canAsk || !consent) return;
    if (range && (!validBillDate(range.startOn) || !validBillDate(range.endOn) ||
        range.startOn > range.endOn || Number(range.endOn.slice(0, 4)) - Number(range.startOn.slice(0, 4)) > 10)) {
      setInputError('输入有效的开始与结束日期（YYYY-MM-DD），日期范围最多跨 10 个年份。');
      return;
    }
    const payload: AiQuestion = { question, ...(range ? { dateRange: range } : {}) };
    const years = requiredYears(payload, consent);
    const send = (next: AiQuestion, approved?: number[]) => {
      if (chat.snapshot().consent?.foreground.revision !== consent.foreground.revision) return;
      setDraft('');
      setInputError('');
      follow();
      chat.send(next, approved);
    };
    if (years.length) {
      Alert.alert('允许读取额外年份的账单',
        `本次对话需要读取 ${years.join('、')} 年的脱敏账单，包含分类、商户和备注。`, [
          { text: '取消', style: 'cancel' },
          { text: '仅用本年度', onPress: () => {
            if (chat.snapshot().consent?.foreground.revision !== consent.foreground.revision) return;
            const current = consent.currentYear;
            const startOn = `${current}-01-01`;
            const endOn = `${current}-12-31`;
            const first = range && range.startOn > startOn ? range.startOn : startOn;
            const lastDay = range && range.endOn < endOn ? range.endOn : endOn;
            if (first > lastDay) {
              setInputError('所选日期不含本年度。请调整日期范围后再提问。');
            } else {
              send({ question, dateRange: { startOn: first, endOn: lastDay } });
            }
          } },
          { text: '允许本次对话', onPress: () => send(payload, years) },
        ]);
      return;
    }
    send(payload);
  }

  function openBasis(basis: BillBasis) {
    setShowHistory(false);
    if (basis.dateRange) {
      navigation.push('Ledger', { aiBasis: basis.dateRange });
    } else if (basis.years.length === 1) {
      openYear(basis.years[0]);
    } else {
      setBasisYears(basis.years);
    }
  }

  function openYear(year: number) {
    const rangeForYear: BillRange = { startOn: `${year}-01-01`, endOn: `${year}-12-31` };
    setBasisYears([]);
    navigation.push('Ledger', { aiBasis: rangeForYear });
  }

  const body = { color: theme.text };
  const dim = { color: theme.muted };
  const navigationBar = <TabBar active="ai" includeBottomInset={false} onHome={() => navigation.popTo('Home')}
    onLedger={() => navigation.navigate('Ledger')} onImport={() => navigation.navigate('ImportBills')}
    onAdd={recorder.show} />;
  return (
    <LinearGradient colors={[background.background, background.backgroundEnd]} locations={[0.25, 1]} style={styles.flex}>
      <SafeAreaView edges={['top', 'bottom']} style={styles.flex}>
        <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.flex}>
          <Animated.ScrollView ref={scroll} style={styles.flex} contentContainerStyle={styles.content}
            keyboardShouldPersistTaps="handled" scrollEventThrottle={16}
            onScroll={onScroll} onLayout={onLayout} onContentSizeChange={onContentSizeChange}>
            <View style={[styles.header, { borderColor: theme.border }]}>
              <XiaoheAvatar large />
              <View style={styles.titleGroup}>
                <Text accessibilityRole="header" style={[styles.title, body]}>小禾</Text>
                <Text style={dim}>记账小助手</Text>
              </View>
              <Pressable ref={historyOpener} accessibilityRole="button" accessibilityLabel="对话历史"
                accessibilityHint="查看以前已完成的问答" onPress={() => setShowHistory(true)} style={styles.history}>
                <Text style={[styles.strong, { color: theme.action }]}>历史</Text>
              </Pressable>
            </View>

            <View style={[styles.authCard, { backgroundColor: theme.panel, borderColor: theme.border }]}>
              <View style={styles.authRow}>
                <Icon name="shield" size={22} color={theme.text} />
                <Text style={[styles.authLabel, body]}>允许小禾读取账单</Text>
                <Switch accessibilityRole="switch" accessibilityLabel="允许小禾读取账单"
                  accessibilityHint="控制小禾在问答时读取脱敏账单的权限"
                  accessibilityState={{ checked: consent?.granted === true, disabled: state.busy || !consent }}
                  disabled={state.busy || !consent} value={consent?.granted === true}
                  trackColor={{ false: theme.unchecked, true: theme.checked }} thumbColor={theme.thumb}
                  onValueChange={toggleConsent} />
              </View>
              <Text style={dim}>{disclosure}</Text>
            </View>

            {state.busy && !state.completed.length ? (
              <View style={styles.authRow}>
                <ActivityIndicator color={theme.action} />
                <Text accessibilityLiveRegion="polite" style={body}>正在确认小禾状态…</Text>
              </View>
            ) : null}
            {consent?.granted === false ? (
              <Bubble><Text style={[styles.message, body]}>我现在看不到你的账单。打开上面的开关，我就能帮你分析本月花销啦。</Text></Bubble>
            ) : null}
            {consent?.granted && !state.completed.length && !state.live ? <MonthIntro /> : null}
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
                <ChatAction label="清除日期范围" hint="恢复授权年份内的账单范围" onPress={() => {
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
              <TextInput value={draft} onChangeText={setDraft} editable={canAsk}
                multiline maxLength={4000} accessibilityLabel="向小禾提问" placeholder="问问小禾…"
                accessibilityHint="输入消费问题，然后点击发送"
                autoCorrect={false} placeholderTextColor={theme.inputHint}
                style={[styles.input, { color: theme.inputText }]} />
              <MotionPressable accessibilityRole="button" accessibilityLabel="发送"
                accessibilityHint="把输入的问题发送给小禾" accessibilityState={{ disabled: !canAsk || !draft.trim() }}
                disabled={!canAsk || !draft.trim()} onPress={() => submit(draft)}
                style={[styles.send, { backgroundColor: theme.actionFill }, (!canAsk || !draft.trim()) && styles.disabled]}>
                <Icon name="up" size={22} color={theme.onAction} />
              </MotionPressable>
            </View>
          </View>
          {followsKeyboard ? (
            <KeyboardDock keyboardVisible={keyboardVisible}>{navigationBar}</KeyboardDock>
          ) : !keyboardVisible ? <View style={styles.navigationGap}>{navigationBar}</View> : null}
        </KeyboardAvoidingView>
      </SafeAreaView>
      {showHistory ? <ChatHistory onClose={() => setShowHistory(false)} returnFocus={historyOpener} onBasis={openBasis} /> : null}
      {basisYears.length ? (
        <Sheet visible title="账单依据年份" onClose={() => setBasisYears([])} appearance="homeSettings">
          {basisYears.map(year => <ChatAction key={year} label={`${year} 年`} hint="打开这一年的账单依据"
            onPress={() => openYear(year)} />)}
        </Sheet>
      ) : null}
      <AddEntryModal recorder={recorder} />
    </LinearGradient>
  );
}

function KeyboardDock({ keyboardVisible, children }: PropsWithChildren<{ keyboardVisible: boolean }>) {
  const { bottom } = useSafeAreaInsets();
  const [barHeight, setBarHeight] = useState(0);
  // Keep this observer on the focused Android chat only. Its native listener supplies the
  // current IME position on every frame and hands the window back when the chat loses focus.
  const { height } = useAnimatedKeyboard();
  const dockStyle = useAnimatedStyle(() => ({
    height: Math.max(barHeight + spacing.lg, height.value - bottom),
  }));
  const barStyle = useAnimatedStyle(() => ({
    opacity: barHeight > 0 ? 1 - Math.min(1, Math.max(0, height.value - bottom) / barHeight) : 1,
  }));
  return (
    <Animated.View style={dockStyle} pointerEvents={keyboardVisible ? 'none' : 'box-none'}>
      <Animated.View onLayout={event => setBarHeight(event.nativeEvent.layout.height)}
        importantForAccessibility={keyboardVisible ? 'no-hide-descendants' : 'auto'}
        style={[styles.navigationLayer, barStyle]}>
        {children}
      </Animated.View>
    </Animated.View>
  );
}

function MonthIntro() {
  const budget = useBudget('month');
  const theme = useChatColors();
  const progress = budget.state.status === 'ready' ? budget.state.view.progress : undefined;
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
  history: { minWidth: 48, minHeight: 48, justifyContent: 'center', alignItems: 'center' },
  strong: { fontWeight: '700' },
  authCard: { borderWidth: 1, borderRadius: radius.lg, padding: 12, gap: spacing.sm },
  authRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 44 },
  authLabel: { fontSize: typography.form, fontWeight: '700', flex: 1 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  message: { fontSize: typography.body, lineHeight: 24 },
  rangeForm: { gap: spacing.sm },
  rangeInput: { borderRadius: radius.md, paddingHorizontal: 12, minHeight: 48 },
  footer: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm, gap: spacing.sm },
  navigationGap: { paddingTop: spacing.lg },
  navigationLayer: { position: 'absolute', left: 0, right: 0, bottom: 0 },
  composer: { flexDirection: 'row', gap: spacing.sm, alignItems: 'flex-end', borderWidth: 1,
    borderRadius: radius.lg, padding: spacing.sm },
  input: { flex: 1, minHeight: 48, maxHeight: 160, paddingHorizontal: spacing.sm,
    fontSize: typography.body, textAlignVertical: 'center' },
  send: { borderRadius: radius.round, width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  disabled: { opacity: 0.5 },
  disclaimer: { fontSize: typography.small },
});
