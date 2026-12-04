import { useEffect, useRef, useState, type PropsWithChildren } from 'react';
import { AccessibilityInfo, Image, NativeModules, StyleSheet, Text, View } from 'react-native';
import LinearGradient from 'react-native-linear-gradient';
import Animated, {
  cancelAnimation, Easing, useAnimatedStyle, useSharedValue, withRepeat, withTiming, type SharedValue,
} from 'react-native-reanimated';
import { useMotionReduced } from '../motion/MotionProvider';
import { motion, MotionPressable } from '../motion/primitives';
import { Icon } from '../components/Icon';
import { useHomeAppearance } from '../theme/homeAppearance';
import { lightHomeColors, xiaoheAvatarBorder } from '../theme/homeColors';
import { colors, radius, spacing, typography } from '../theme/tokens';
import type { AiOperation, BillBasis } from './aiApi';
import { resultMessage } from './chatSession';

const avatar = require('../assets/xiaohe.jpg');

export const darkChatColors = {
  panel: colors.surfaceHigh, border: colors.borderHigh, questionFill: colors.primary, questionEdge: colors.primaryLow,
  text: colors.text, muted: colors.textSecondary, action: colors.primaryHigh,
  input: colors.paper, inputText: colors.paperInk, inputHint: colors.paperMuted,
  actionFill: colors.primary, onAction: colors.onPrimary, error: colors.danger,
  checked: colors.success, unchecked: colors.borderHigh, thumb: colors.bubble,
};

export const lightChatColors = {
  panel: lightHomeColors.surface, border: lightHomeColors.border,
  questionFill: lightHomeColors.goldFill, questionEdge: lightHomeColors.goldBorder,
  text: lightHomeColors.text, muted: lightHomeColors.muted, action: lightHomeColors.gold,
  input: lightHomeColors.surface, inputText: lightHomeColors.text, inputHint: lightHomeColors.muted,
  actionFill: lightHomeColors.goldFill, onAction: lightHomeColors.onGold, error: lightHomeColors.danger,
  checked: lightHomeColors.success, unchecked: lightHomeColors.muted, thumb: colors.bubble,
};

export function useChatColors() {
  return useHomeAppearance().appearance === 'light' ? lightChatColors : darkChatColors;
}

export function plainAnswerText(text: string) {
  return text.replace(/\*\*/g, '');
}

export function ReplyPending() {
  const color = useChatColors().muted;
  const reduced = useMotionReduced();
  const progress = useSharedValue(0);
  useEffect(() => {
    if (reduced) return;
    progress.value = withRepeat(withTiming(1, { duration: motion.toast * 3, easing: Easing.linear }), -1);
    return () => cancelAnimation(progress);
  }, [progress, reduced]);
  return (
    <View style={styles.replyStatus} accessibilityLiveRegion="polite">
      <Text style={{ color }}>小禾正在回答</Text>
      <View style={styles.replyStatus} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
        {[0, 1, 2].map(index => <ReplyDot key={index} index={index} color={color} progress={progress} reduced={reduced} />)}
      </View>
    </View>
  );
}

function ReplyDot({ index, color, progress, reduced }: {
  index: number; color: string; progress: SharedValue<number>; reduced: boolean;
}) {
  const pulse = useAnimatedStyle(() => {
    const phase = (progress.value + 1 - index / 3) % 1;
    return { opacity: reduced ? 1 : 0.3 + 0.7 * (1 - Math.abs(2 * phase - 1)) };
  });
  return <Animated.Text style={[{ color }, pulse]}>.</Animated.Text>;
}

export function XiaoheAvatar({ large = false }: { large?: boolean }) {
  const { appearance } = useHomeAppearance();
  return <Image testID="xiaohe-avatar" accessible={false} accessibilityIgnoresInvertColors source={avatar}
    style={[styles.avatar, large && styles.avatarLarge, { borderColor: xiaoheAvatarBorder[appearance] }]} />;
}

export function Question({ text }: { text: string }) {
  const theme = useChatColors();
  return (
    <View style={styles.userMessage}>
      <LinearGradient colors={[colors.primaryHigh, theme.questionFill]} style={[styles.bubble, styles.userBubble,
        { borderColor: theme.questionEdge }]}>
        <Text style={[styles.body, styles.question]}>{text}</Text>
      </LinearGradient>
      <CopyMessage text={text} label="复制提问" />
    </View>
  );
}

export function Bubble({ children, copyText }: PropsWithChildren<{ copyText?: string }>) {
  const theme = useChatColors();
  return (
    <View>
      <View style={styles.message}>
        <XiaoheAvatar />
        <View style={[styles.bubble, styles.assistantBubble, { backgroundColor: theme.panel, borderColor: theme.border }]}>
          {children}
        </View>
      </View>
      {copyText ? (
        <View style={styles.assistantActions}>
          <CopyMessage text={copyText} label="复制回答" />
        </View>
      ) : null}
    </View>
  );
}

function CopyMessage({ text, label }: { text: string; label: string }) {
  const theme = useChatColors();
  const [feedback, setFeedback] = useState('');
  const mounted = useRef(false);
  const reset = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(reset.current);
    };
  }, []);

  async function copy() {
    let message = '已复制';
    try {
      await NativeModules.ChatClipboard.copyText(text);
    } catch {
      message = '复制失败，请重试';
    }
    if (!mounted.current) return;
    setFeedback(message);
    AccessibilityInfo.announceForAccessibility(message);
    clearTimeout(reset.current);
    reset.current = setTimeout(() => setFeedback(''), 1800);
  }

  return (
    <MotionPressable accessibilityRole="button" accessibilityLabel={label}
      accessibilityHint="将此消息的文字复制到系统剪贴板" onPress={copy} style={styles.copy}>
      <Icon size={18} name={feedback === '已复制' ? 'check' : 'copy'} color={theme.muted} />
      {feedback ? <Text style={{ color: theme.muted }}>{feedback}</Text> : null}
    </MotionPressable>
  );
}

export function ChatAction({ label, hint, disabled = false, onPress }: {
  label: string; hint: string; disabled?: boolean; onPress: () => void;
}) {
  const theme = useChatColors();
  return (
    <MotionPressable accessibilityRole="button" accessibilityLabel={label} accessibilityHint={hint}
      disabled={disabled} accessibilityState={{ disabled }} onPress={onPress}
      style={[styles.action, { borderColor: theme.action }, disabled && styles.disabled]}>
      <Text style={[styles.actionText, { color: theme.action }]}>{label}</Text>
    </MotionPressable>
  );
}

export function Answer({ operation, showQuestion, onBasis, balance }: {
  operation: AiOperation;
  showQuestion: boolean;
  onBasis: (basis: BillBasis) => void;
  balance?: string;
}) {
  const theme = useChatColors();
  const { answer, points } = operation;
  const text = answer?.text ? plainAnswerText(answer.text) : '';
  const status = operation.reason === 'points_insufficient' && balance !== undefined && BigInt(balance) < 30n
    ? '积分余额低于30积分，无法发起对话！' : resultMessage(operation);
  return (
    <>
      {showQuestion ? <Question text={operation.question} /> : null}
      <Bubble copyText={text}>
        {status ? <Text style={[styles.body, { color: theme.error }]}>{status}</Text> : null}
        {answer?.kind === 'reasoning' ? <Text style={{ color: theme.muted }}>推理片段</Text> : null}
        {text ? <Text selectable style={[styles.body, { color: theme.text }]}>{text}</Text> : null}
        {answer?.basis ? <ChatAction label="查看账单依据" hint="在账单页核对这次回答的日期范围"
          onPress={() => onBasis(answer.basis)} /> : null}
        {points ? <Text style={[styles.points, { color: theme.muted }]}>本次消耗 {points.charged} 积分</Text> : null}
      </Bubble>
    </>
  );
}

const styles = StyleSheet.create({
  avatar: { height: 36, width: 36, borderRadius: radius.round, borderWidth: 2 },
  avatarLarge: { height: 52, width: 52, borderWidth: 3 },
  message: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm },
  userMessage: { alignItems: 'flex-end' },
  assistantActions: { marginLeft: 36 + spacing.sm, alignItems: 'flex-start' },
  copy: { minWidth: 48, minHeight: 48, paddingHorizontal: spacing.sm,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.xs },
  bubble: { padding: 12, borderWidth: 1, borderRadius: radius.lg, gap: spacing.sm },
  assistantBubble: { flex: 1, borderTopLeftRadius: radius.sm },
  userBubble: { maxWidth: '82%', borderTopRightRadius: spacing.xs },
  question: { color: colors.onPrimary, fontWeight: '600' },
  body: { fontSize: typography.body, lineHeight: 24 },
  points: { fontSize: typography.label },
  replyStatus: { flexDirection: 'row', alignItems: 'baseline' },
  action: { minHeight: 48, borderWidth: 1, borderRadius: radius.lg, paddingHorizontal: 12,
    paddingVertical: spacing.sm, justifyContent: 'center', alignSelf: 'flex-start' },
  actionText: { fontSize: typography.caption, fontWeight: '700' },
  disabled: { opacity: 0.5 },
});
