import Animated from 'react-native-reanimated';
import { MotionPressable, useToastMotion } from '../motion/primitives';
import { ComponentProps, PropsWithChildren, ReactNode } from 'react';
import { Image, Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import LinearGradient from 'react-native-linear-gradient';
import campus from '../assets/campus.jpg';
import xiaohe from '../assets/xiaohe.jpg';
import { Button } from './AccountUI';
import { Icon, IconName } from './Icon';
import {
  budgetLevel,
  businessToday,
  formatYuan,
  isZeroAmount,
  LEVEL_TEXT,
  periodRangeText,
  remainingPercent,
  usedPercentText,
} from '../budgets/budget';
import type { BudgetState } from '../budgets/useBudget';
import { colors, font, radius, spacing, typography } from '../theme/tokens';

export type Period = 'month' | 'week';
export const EMPTY = '—';

export function periodName(period: Period) {
  return period === 'month' ? '本月' : '本周';
}

export function Brand({ subtitle }: { subtitle: string }) {
  return (
    <View style={styles.brand}>
      <Image accessibilityIgnoresInvertColors source={xiaohe} style={styles.brandAvatar} accessibilityHint="查看对应信息" accessibilityLabel="小禾头像" />
      <View>
        <Text style={styles.brandTitle}>青禾记账</Text>
        <Text style={styles.brandSub}>{subtitle}</Text>
      </View>
    </View>
  );
}

export function Segmented<T extends string>(props: {
  label: string;
  options: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  small?: boolean;
  filledSelection?: boolean;
}) {
  const { label, options, value, onChange, disabled = false, small = false } = props;
  return (
    <View style={styles.tabs} accessibilityHint="查看对应信息" accessibilityLabel={label}>
      {options.map(option => {
        const selected = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="button"
            accessibilityHint="查看对应信息" accessibilityLabel={`${label}：${option.label}`}
            accessibilityState={{ selected, disabled }}
            disabled={disabled}
            onPress={() => onChange(option.value)}
            style={[styles.tab, small && styles.tabSmall, selected && styles.tabSelected]}
          >
            <Text style={[styles.tabText, small && styles.tabTextSmall, selected && styles.tabTextSelected]}>
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function Chip({
  text,
  tone = 'default',
}: {
  text: string;
  tone?: 'default' | 'gold' | 'green' | 'red';
}) {
  return (
    <View style={[
      styles.chip,
      tone === 'gold' && styles.chipGold,
      tone === 'green' && styles.chipGreen,
      tone === 'red' && styles.chipRed,
    ]}>
      <Text style={[
        styles.chipText,
        tone === 'gold' && styles.chipGoldText,
        tone === 'green' && styles.chipGreenText,
        tone === 'red' && styles.chipRedText,
      ]}>
        {text}
      </Text>
    </View>
  );
}

export function HomeCard({ children }: PropsWithChildren) {
  return (
    <LinearGradient
      colors={[colors.surfaceHigh, colors.surface]}
      style={styles.card}
    >
      {children}
    </LinearGradient>
  );
}

export function Hud({
  avatar,
  name,
  detail,
  onAvatarPress,
  avatarRef,
  points,
  streakDays,
  onPointsPress,
  pointsRef,
}: {
  avatar: ReactNode;
  name: string;
  detail?: string;
  onAvatarPress: () => void;
  avatarRef?: ComponentProps<typeof Pressable>['ref'];
  points?: string;
  streakDays?: number;
  onPointsPress?: () => void;
  pointsRef?: ComponentProps<typeof Pressable>['ref'];
}) {
  return (
    <View style={styles.hud} accessibilityHint="查看对应信息" accessibilityLabel="角色">
      <Pressable
        ref={avatarRef}
        accessibilityRole="button"
        accessibilityHint="查看对应信息" accessibilityLabel="编辑个人资料"
        onPress={onAvatarPress}
        style={styles.avatarRing}
      >
        <View style={styles.avatarClip}>{avatar}</View>
      </Pressable>
      <View style={styles.hudInfo}>
        <Text style={styles.name}>{name}</Text>
        {detail ? <Text style={styles.profileSub}>{detail}</Text> : null}
        <Pressable ref={pointsRef} onPress={onPointsPress} disabled={!onPointsPress} hitSlop={spacing.md} accessibilityRole="button"
          style={styles.points} accessibilityHint="查看积分流水" accessibilityLabel={points === undefined ? '积分暂时不可用' : `积分余额 ${points}`}>
          <Icon name="coin" size={18} />
          <Text style={styles.pointsLabel}>积分</Text>
          <Text style={styles.pointsValue}>{points ?? EMPTY}</Text>
        </Pressable>
      </View>
      <View style={styles.streak} accessibilityHint="签到与记账分别统计" accessibilityLabel={streakDays === undefined ? '连续记账天数暂时不可用' : `连续记账 ${streakDays} 天`}>
        <Icon name="flame" size={20} />
        <Text style={styles.streakValue}>{streakDays ?? EMPTY}</Text>
        <Text style={styles.streakUnit}>天</Text>
      </View>
    </View>
  );
}

// 首页预算卡（PRD §8）：未设置、已设置四种状态、0 元预算、读取中与失败。
// 金额与比例全部取自服务端（Spec 07），读取失败或进度不可用时不显示为 0。
export function BudgetCard({
  period,
  state,
  onAdjust,
  onRetry,
  adjustRef,
}: {
  period: Period;
  state: BudgetState;
  onAdjust: () => void;
  onRetry: () => void;
  adjustRef?: ComponentProps<typeof Pressable>['ref'];
}) {
  const name = periodName(period);
  if (state.status === 'loading') {
    return (
      <HomeCard>
        <Text style={styles.cardLabel}>{name}预算</Text>
        <Text style={styles.range} accessibilityLiveRegion="polite">正在读取预算…</Text>
      </HomeCard>
    );
  }
  if (state.status === 'error') {
    return (
      <HomeCard>
        <Text style={styles.cardLabel}>{name}预算</Text>
        <Text style={styles.budgetError} accessibilityLiveRegion="polite">{state.message}</Text>
        <Button title="重试" secondary onPress={onRetry} />
      </HomeCard>
    );
  }
  const { view } = state;
  const range = periodRangeText(view.start, view.end);
  const progress = view.progress;
  const spentText = progress ? formatYuan(progress.spent) : '进度不可用';
  if (!view.budget) {
    return (
      <HomeCard>
        <View style={styles.budgetTop}>
          <Text style={styles.cardLabel}>{name}预算</Text>
          <Text style={styles.budgetUnset}>未设置</Text>
        </View>
        <Text style={styles.range}>{range} · {name}已支出 {spentText}</Text>
        <Button title="设置预算" onPress={onAdjust} ref={adjustRef} />
      </HomeCard>
    );
  }
  const level = budgetLevel(view);
  const levelText = level === 'unset' ? '' : LEVEL_TEXT[level];
  const warn = level === 'tight' || level === 'over' || level === 'full';
  const zero = isZeroAmount(view.budget.amount);
  const percent = progress ? usedPercentText(progress.ratioBps) : null;
  const remaining = progress?.remaining ?? null;
  const left = remainingPercent(progress?.ratioBps ?? null);
  return (
    <HomeCard>
      <View style={styles.budgetTop}>
        <Text style={styles.cardLabel}>{name}预算剩余</Text>
        <Text style={styles.budgetValue}>
          <Text style={[styles.budgetLeft, remaining !== null && remaining.startsWith('-') && styles.budgetOver]}>
            {remaining === null ? '进度不可用' : formatYuan(remaining)}
          </Text>
          {` / ${formatYuan(view.budget.amount)}`}
        </Text>
      </View>
      {progress && !zero ? (
        <View
          style={styles.budgetBar}
          accessible
          accessibilityRole="progressbar"
          accessibilityLabel={`${name}预算剩余比例`}
          accessibilityHint={`剩余 ${Math.round(left)}%，${levelText}`}
          accessibilityValue={{ min: 0, max: 100, now: Math.round(left) }}
        >
          <View
            style={[styles.budgetFill, warn && styles.budgetFillWarn, { width: `${left}%` }]}
          />
        </View>
      ) : null}
      <View style={styles.budgetCaption}>
        <Text style={styles.range}>
          已用 {spentText}{percent ? ` · ${percent}` : ''}
        </Text>
        {progress ? (
          <Text style={[styles.budgetStatus, warn && styles.budgetStatusWarn]}>{levelText}</Text>
        ) : null}
      </View>
      <View style={styles.budgetCaption}>
        <Text style={styles.range}>{range}</Text>
        <Pressable
          ref={adjustRef}
          accessibilityRole="button"
          accessibilityLabel="调整预算"
          accessibilityHint={`修改${name}预算金额`}
          onPress={onAdjust}
          style={styles.budgetLink}
        >
          <Text style={styles.budgetLinkText}>调整预算</Text>
        </Pressable>
      </View>
    </HomeCard>
  );
}

export function DayStrip({ items = [], onPress }: {
  items?: { id: string; amount: string; direction: 'income' | 'expense' }[];
  onPress?: () => void;
}) {
  const today = businessToday();
  const date = `${Number(today.slice(5, 7))}/${Number(today.slice(8))}`;
  const expense = items.filter(item => item.direction === 'expense')
    .reduce((sum, item) => sum + BigInt(item.amount.replace('.', '')), 0n);
  const expenseText = `${expense / 100n}.${String(expense % 100n).padStart(2, '0')}`;
  return (
    <View style={styles.dayStrip}>
      <Text style={styles.dayDate}>{date}</Text>
      <View style={styles.dot} />
      <Text style={styles.dayEmpty}>
        {items.length === 0 ? '今天还没有记录'
          : `今天 ${items.length} 笔 · 支出 ${formatYuan(expenseText)}`}
      </Text>
      {onPress ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="查看账单"
          accessibilityHint="打开账单明细"
          onPress={onPress}
          style={styles.dayLink}
        >
          <Text style={styles.dayLinkText}>查看</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function Scene({
  onSettings,
  settingsRef,
  streakDays,
}: {
  onSettings: () => void;
  settingsRef?: ComponentProps<typeof Pressable>['ref'];
  streakDays?: number;
}) {
  const { width } = useWindowDimensions();
  const source = Image.resolveAssetSource(campus);
  const imageHeight = width * ((source?.height ?? 1024) / (source?.width ?? 768));
  return (
    <View style={styles.scene}>
      <Image
        accessibilityIgnoresInvertColors
        source={campus}
        resizeMode="cover"
        style={[styles.sceneImage, { height: imageHeight }]}
        accessibilityHint="查看对应信息" accessibilityLabel="校园小路插画：小林走在去食堂的路上"
      />
      <View style={styles.ribbon}>
        <Text style={styles.ribbonBig}>{streakDays ?? EMPTY}</Text>
        <Text style={styles.ribbonText}>{'连续\n记账'}</Text>
      </View>
      <Pressable
        ref={settingsRef}
        accessibilityRole="button"
        accessibilityHint="查看对应信息" accessibilityLabel="设置"
        onPress={onSettings}
        style={styles.gear}
      >
        <Icon name="gear" size={22} color={colors.bubble} />
      </Pressable>
      <View style={styles.speech}>
        <Image accessibilityIgnoresInvertColors source={xiaohe} style={styles.mascot} accessibilityHint="查看对应信息" accessibilityLabel="小禾" />
        <View style={styles.bubble}>
          <Text style={styles.bubbleText}>{EMPTY}</Text>
        </View>
      </View>
    </View>
  );
}

export function AskBar() {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityHint="查看对应信息" accessibilityLabel="问问小禾：这个月钱花哪了？"
      accessibilityState={{ disabled: true }}
      disabled
      style={styles.askbar}
    >
      <Text style={styles.askbarText}>问问小禾：这个月钱花哪了？</Text>
      <View style={styles.askbarGo}>
        <Icon name="up" size={22} color={colors.onPrimary} />
      </View>
    </Pressable>
  );
}

export function StatsRow({ period, totals }: {
  period: Period;
  totals?: { income: string; expense: string; balance: string };
}) {
  const name = periodName(period);
  const values = [totals?.income, totals?.expense, totals?.balance];
  return (
    <View style={styles.stats} accessibilityHint="查看对应信息" accessibilityLabel={`${name}收支`}>
      {['收入', '支出', '结余'].map((label, index) => (
        <HomeCard key={label}>
          <Text style={styles.statLabel}>{name}{label}</Text>
          <Text style={styles.statValue}>
            {values[index] === undefined ? EMPTY : formatYuan(values[index] as string)}
          </Text>
        </HomeCard>
      ))}
    </View>
  );
}

const QUESTS: { title: string; reward: string; icon: IconName }[] = [
  { title: '导入微信账单', reward: '+20 积分', icon: 'inbox' },
  { title: '问问 AI', reward: '+20 积分', icon: 'search' },
  { title: '签到', reward: '+20 积分', icon: 'check' },
];

export function QuestList({ onImport, tasks, onCheckIn, busy = false, pending = false }: {
  onImport: () => void;
  tasks?: { kind: string; state: string; reward: string }[];
  onCheckIn?: () => void;
  busy?: boolean;
  pending?: boolean;
}) {
  return (
    <>
      <View style={styles.sectionHead}>
        <Text accessibilityRole="header" style={styles.sectionTitle}>
          今日任务
        </Text>
        <Chip text={`${tasks ? tasks.filter(task => task.state === 'completed').length : EMPTY} / 3`} tone="gold" />
      </View>
      <HomeCard>
        {QUESTS.map((quest, index) => {
          const kind = ['import', 'ai', 'checkin'][index];
          const task = tasks?.find(item => item.kind === kind);
          const complete = task?.state === 'completed';
          const waiting = task?.state === 'pending';
          const actionable = kind === 'import' || (kind === 'checkin' && !!onCheckIn && !busy && (!complete || pending));
          const label = kind === 'checkin' && busy ? '确认中' : kind === 'checkin' && pending ? '重试签到' : complete ? '已完成' : waiting ? '处理中' : kind === 'checkin' ? '签到' : '前往';
          return (
          <View key={quest.title} style={styles.quest}>
            <View style={styles.questIcon}>
              <Icon name={quest.icon} size={22} color={colors.primary} />
            </View>
            <View style={styles.questInfo}>
              <Text style={styles.questTitle}>{quest.title}</Text>
              <Text style={styles.questReward}>{task ? `+${task.reward} 积分` : quest.reward}</Text>
            </View>
            <Pressable
              disabled={!actionable}
              onPress={kind === 'import' ? onImport : onCheckIn}
              accessibilityRole="button"
              accessibilityLabel={kind === 'import' ? quest.title : `${quest.title}：${label}`}
              accessibilityHint={kind === 'import' ? '打开导入账单' : kind === 'checkin' ? '签到不会生成账目或增加连续记账天数' : '问答服务暂未开放'}
              accessibilityState={{ disabled: !actionable, busy: kind === 'checkin' && busy }}
              style={[styles.questAction, !actionable && styles.questActionDisabled]}
            >
              <Text style={styles.questActionText}>{label}</Text>
            </Pressable>
          </View>
          );
        })}
      </HomeCard>
    </>
  );
}

export function TabBar({ active = 'home', onHome, onLedger, onAdd, onImport }: {
  active?: 'home' | 'ledger' | 'import';
  onHome?: () => void;
  onLedger?: () => void;
  onAdd?: () => void;
  onImport?: () => void;
}) {
  const tab = (label: string, icon: IconName, selected = false, onPress?: () => void) => (
    <MotionPressable
      key={label}
      disabled={!selected && !onPress}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityHint="查看对应信息" accessibilityLabel={label}
      accessibilityState={{ disabled: !selected && !onPress, selected }}
      style={styles.tabItem}
    >
      <Icon name={icon} size={24} color={selected ? colors.primary : colors.muted} />
      <Text style={[styles.tabLabel, selected && styles.tabLabelActive]}>{label}</Text>
    </MotionPressable>
  );
  return (
    <View style={styles.tabbar} accessibilityHint="查看对应信息" accessibilityLabel="主导航">
      {tab('首页', 'home', active === 'home', onHome)}
      {tab('账单', 'chart', active === 'ledger', onLedger)}
      <MotionPressable
        disabled={!onAdd}
        onPress={onAdd}
        accessibilityRole="button"
        accessibilityHint={onAdd ? '打开记一笔面板' : '记一笔尚未接入'}
        accessibilityLabel="记一笔"
        accessibilityState={{ disabled: !onAdd }}
        style={styles.diamondWrap}
      >
        <View style={[styles.diamondOuter, !onAdd && styles.diamondDisabled]}>
          <LinearGradient
            colors={[colors.infoHigh, colors.info, colors.infoLow]}
            start={{ x: 0, y: 0 }}
            end={{ x: 1, y: 1 }}
            style={styles.diamond}
          >
            <View style={styles.diamondIcon}>
              <Icon name="plus" size={26} color={colors.bubble} />
            </View>
          </LinearGradient>
        </View>
      </MotionPressable>
      {tab('小禾', 'sprout')}
      {tab('导入', 'inbox', active === 'import', onImport)}
    </View>
  );
}

export function LogoutConfirm({
  onCancel,
  onConfirm,
  disabled = false,
}: {
  onCancel: () => void;
  onConfirm: () => void;
  disabled?: boolean;
}) {
  return (
    <View style={styles.logoutBox}>
      <Text style={styles.logoutText}>确定退出登录吗？退出后需要重新登录。</Text>
      <View style={styles.rowButtons}>
        <Button title="取消" secondary onPress={onCancel} disabled={disabled} grow />
        <Button title="退出登录" danger onPress={onConfirm} disabled={disabled} grow />
      </View>
    </View>
  );
}

export function Toast({ text }: { text?: string }) {
  if (!text) {
    return null;
  }
  return <ToastBubble key={text} text={text} />;
}

function ToastBubble({ text }: { text: string }) {
  const animatedStyle = useToastMotion();
  return (
    <Animated.View pointerEvents="none" style={[styles.toast, animatedStyle]} accessibilityLiveRegion="polite">
      <Image accessibilityIgnoresInvertColors source={xiaohe} style={styles.toastAvatar} accessibilityHint="查看对应信息" accessibilityLabel="小禾" />
      <View style={styles.bubble}>
        <Text style={styles.bubbleText}>{text}</Text>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  brand: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, marginBottom: spacing.md },
  brandAvatar: {
    width: 52,
    height: 52,
    borderRadius: radius.round,
    borderWidth: 3,
    borderColor: colors.bubble,
  },
  brandTitle: { color: colors.text, fontSize: 22, fontWeight: '700' },
  brandSub: { color: colors.muted, fontSize: typography.small + 1 },
  tabs: {
    flexDirection: 'row',
    gap: 4,
    padding: 4,
    borderRadius: 12,
    backgroundColor: colors.backgroundDeep,
    borderWidth: 1,
    borderColor: colors.border,
  },
  tab: {
    flex: 1,
    minHeight: 40,
    borderRadius: 9,
    borderWidth: 2,
    borderColor: colors.transparent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabSmall: { minHeight: 34 },
  tabSelected: { backgroundColor: colors.surfaceHigh, borderColor: colors.primary },
  tabText: { color: colors.textSecondary, fontSize: 14.5, fontWeight: '600', fontFamily: font },
  tabTextSmall: { fontSize: 13 },
  tabTextSelected: { color: colors.text },
  chip: {
    paddingHorizontal: 7,
    paddingVertical: spacing.xs,
    borderRadius: 6,
    backgroundColor: 'rgba(255,255,255,0.1)',
  },
  chipGold: { backgroundColor: 'rgba(245,195,78,0.16)' },
  chipGreen: { backgroundColor: colors.successTint },
  chipRed: { backgroundColor: colors.dangerTint },
  chipText: { color: colors.textSecondary, fontSize: typography.chip, fontFamily: font },
  chipGoldText: { color: colors.primary },
  card: {
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    gap: spacing.sm,
    shadowColor: colors.shadow,
    shadowOpacity: 0.45,
    shadowOffset: { width: 0, height: 4 },
    shadowRadius: 0,
    elevation: 3,
  },
  hud: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  avatarRing: {
    width: 58,
    height: 58,
    borderRadius: radius.round,
    padding: 3,
    backgroundColor: colors.primary,
  },
  avatarClip: {
    width: 52,
    height: 52,
    borderRadius: radius.round,
    overflow: 'hidden',
    backgroundColor: colors.surfaceHigh,
  },
  hudInfo: { flex: 1, minWidth: 0 },
  name: { color: colors.text, fontSize: typography.heading, fontWeight: '700' },
  profileSub: { color: colors.muted, fontSize: typography.chip, marginTop: 2 },
  points: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    alignSelf: 'flex-start',
    marginTop: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: radius.round,
    backgroundColor: colors.backgroundDeep,
    borderWidth: 1,
    borderColor: colors.primary,
  },
  pointsLabel: { color: colors.textSecondary, fontSize: typography.chip },
  pointsValue: { color: colors.primary, fontSize: typography.caption, fontWeight: '700', flexShrink: 1 },
  streak: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    padding: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.backgroundDeep,
    borderWidth: 1,
    borderColor: colors.border,
  },
  streakValue: { color: colors.text, fontSize: typography.form, fontWeight: '700' },
  streakUnit: { color: colors.textSecondary, fontSize: typography.chip },
  cardLabel: { color: colors.textSecondary, fontSize: typography.small + 1 },
  budgetUnset: { color: colors.primary, fontSize: typography.body, fontWeight: '700' },
  budgetTop: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: spacing.sm, flexWrap: 'wrap' },
  budgetValue: { color: colors.textSecondary, fontSize: typography.form, fontFamily: font },
  budgetLeft: { color: colors.text, fontSize: typography.stat, fontWeight: '700' },
  budgetOver: { color: colors.dangerText },
  budgetError: { color: colors.dangerText, fontSize: typography.caption },
  budgetBar: {
    height: 14,
    borderRadius: radius.sm - 2,
    backgroundColor: colors.barTrack,
    borderWidth: 2,
    borderColor: colors.barEdge,
    overflow: 'hidden',
  },
  budgetFill: { height: '100%', backgroundColor: colors.successFill },
  budgetFillWarn: { backgroundColor: colors.dangerFill },
  budgetCaption: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.sm, flexWrap: 'wrap' },
  budgetStatus: { color: colors.success, fontSize: typography.small + 0.5, fontWeight: '700' },
  budgetStatusWarn: { color: colors.dangerText },
  budgetLink: { minHeight: 44, justifyContent: 'center' },
  budgetLinkText: { color: colors.primary, fontSize: typography.caption, textDecorationLine: 'underline' },
  range: { color: colors.muted, fontSize: typography.small },
  dayStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    marginHorizontal: -spacing.md,
    backgroundColor: colors.backgroundDeep,
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: colors.border,
  },
  dayDate: { color: colors.text, fontSize: typography.caption, fontWeight: '700', fontFamily: font },
  dot: { width: 6, height: 6, backgroundColor: colors.primary, transform: [{ rotate: '45deg' }] },
  dayEmpty: { color: colors.textSecondary, fontSize: typography.caption, fontFamily: font },
  dayLink: { marginLeft: 'auto', paddingHorizontal: spacing.sm, paddingVertical: 2, borderRadius: radius.sm, backgroundColor: colors.surface },
  dayLinkText: { color: colors.primary, fontSize: typography.chip, fontWeight: '600' },
  scene: { height: 318, marginHorizontal: -spacing.md, overflow: 'hidden', borderBottomWidth: 2, borderBottomColor: colors.border },
  sceneImage: { position: 'absolute', left: 0, bottom: 0, width: '100%' },
  ribbon: {
    position: 'absolute',
    left: 0,
    top: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
    backgroundColor: colors.surface,
    borderWidth: 2,
    borderColor: colors.primary,
    borderLeftWidth: 0,
    borderTopRightRadius: 10,
    borderBottomRightRadius: 10,
  },
  ribbonBig: { color: colors.primary, fontSize: 28, fontWeight: '700' },
  ribbonText: { color: colors.text, fontSize: typography.chip, fontWeight: '700' },
  gear: {
    position: 'absolute',
    right: spacing.md,
    top: spacing.md,
    width: 42,
    height: 42,
    borderRadius: radius.md,
    backgroundColor: colors.scrim,
    borderWidth: 1,
    borderColor: colors.borderHigh,
    alignItems: 'center',
    justifyContent: 'center',
  },
  speech: { position: 'absolute', left: spacing.md, right: 112, bottom: spacing.md, flexDirection: 'row', alignItems: 'flex-end', gap: spacing.sm },
  mascot: { width: 54, height: 54, borderRadius: radius.round, borderWidth: 3, borderColor: colors.bubble },
  bubble: {
    flex: 1,
    backgroundColor: colors.bubble,
    borderWidth: 2,
    borderColor: colors.bubbleEdge,
    borderRadius: radius.md + 2,
    padding: spacing.sm,
  },
  bubbleText: { color: colors.bubbleInk, fontSize: typography.caption, fontWeight: '600' },
  askbar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: 54,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.lg,
    backgroundColor: colors.paper,
    opacity: 0.6,
  },
  askbarText: { flex: 1, color: colors.paperMuted, fontSize: typography.caption + 0.5 },
  askbarGo: {
    width: 38,
    height: 38,
    borderRadius: radius.round,
    backgroundColor: colors.primary,
    borderWidth: 2,
    borderColor: colors.primaryLow,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stats: { flexDirection: 'row', gap: spacing.sm },
  statLabel: { color: colors.muted, fontSize: typography.small, fontFamily: font },
  statValue: { color: colors.text, fontSize: typography.body, fontWeight: '700', fontFamily: font },
  sectionHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: spacing.sm },
  sectionTitle: { color: colors.text, fontSize: typography.body, letterSpacing: 0.3 },
  quest: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingVertical: spacing.md, borderBottomWidth: 1, borderBottomColor: colors.border },
  questIcon: {
    width: 40,
    height: 40,
    borderRadius: radius.md - 2,
    backgroundColor: colors.backgroundDeep,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  questInfo: { flex: 1 },
  questTitle: { color: colors.text, fontSize: typography.caption + 0.5, fontWeight: '700' },
  questReward: { color: colors.primary, fontSize: typography.small },
  questAction: {
    minHeight: 48,
    paddingHorizontal: spacing.md,
    borderRadius: 10,
    backgroundColor: colors.surface,
    borderWidth: 2,
    borderColor: colors.borderHigh,
    alignItems: 'center',
    justifyContent: 'center',
  },
  questActionDisabled: { opacity: 0.45, minHeight: 34 },
  chipGreenText: { color: colors.success },
  chipRedText: { color: colors.danger },
  questActionText: { color: colors.text, fontSize: typography.chip + 1, fontWeight: '600' },
  tabbar: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    paddingHorizontal: spacing.xs + 2,
    paddingTop: spacing.sm,
    paddingBottom: spacing.md,
    backgroundColor: colors.tabBar,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  tabItem: { flex: 1, alignItems: 'center', gap: 3, minHeight: 50, paddingTop: spacing.xs },
  tabLabel: { color: colors.muted, fontSize: typography.small, fontFamily: font },
  tabLabelActive: { color: colors.primary, fontWeight: '700' },
  diamondWrap: { flex: 1, alignItems: 'center', minHeight: 50 },
  diamondOuter: {
    marginTop: -30,
    padding: 4,
    borderRadius: 12,
    backgroundColor: '#1d1c44',
    transform: [{ rotate: '45deg' }],
    shadowColor: '#000',
    shadowOpacity: 0.5,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 6 },
    elevation: 8,
  },
  diamond: {
    width: 54,
    height: 54,
    borderRadius: 10,
    borderWidth: 3,
    borderColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  diamondIcon: { transform: [{ rotate: '-45deg' }] },
  diamondDisabled: { opacity: 0.5 },
  logoutBox: { borderTopWidth: 1, borderTopColor: colors.border, paddingTop: spacing.sm, gap: spacing.sm },
  logoutText: { color: colors.textSecondary, fontSize: typography.caption },
  rowButtons: { flexDirection: 'row', gap: spacing.sm, flex: 1 },
  toast: {
    position: 'absolute',
    left: spacing.md,
    right: spacing.md,
    bottom: 96,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    zIndex: 30,
  },
  toastAvatar: { width: 46, height: 46, borderRadius: radius.round, borderWidth: 2, borderColor: colors.bubble },
});
