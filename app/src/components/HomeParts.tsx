import Animated from 'react-native-reanimated';
import { MotionPressable, useToastMotion } from '../motion/primitives';
import { ComponentProps, PropsWithChildren, ReactNode } from 'react';
import { Image, Pressable, type StyleProp, StyleSheet, Text, useWindowDimensions, View, type ViewStyle } from 'react-native';
import LinearGradient from 'react-native-linear-gradient';
import campus from '../assets/campus.jpg';
import xiaohe from '../assets/xiaohe.jpg';
import { Button } from './AccountUI';
import { Icon, IconName } from './Icon';
import {
  allocationNote,
  budgetLevel,
  businessToday,
  formatYuan,
  isZeroAmount,
  LEVEL_TEXT,
  periodRangeText,
  remainingPercent,
  splitUsedWidth,
  usedPercentText,
} from '../budgets/budget';
import type { BudgetState } from '../budgets/useBudget';
import { type HomeAppearance, useHomeAppearance } from '../theme/homeAppearance';
import { darkHomeColors, homeRecordButtonColors, lightHomeColors } from '../theme/homeColors';
import { colors, font, radius, spacing, typography } from '../theme/tokens';

export type Period = 'month' | 'week';
export const EMPTY = '—';

export function periodName(period: Period) {
  return period === 'month' ? '本月' : '本周';
}

export function Brand({ subtitle }: { subtitle: string }) {
  const styles = darkStyles;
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
  colorScheme?: HomeAppearance;
  square?: boolean;
}) {
  const { label, options, value, onChange, disabled = false, small = false, colorScheme = 'dark', square = false } = props;
  const styles = colorScheme === 'light' ? lightStyles : darkStyles;
  return (
    <View style={[styles.tabs, square && styles.squareTab]} accessibilityHint="查看对应信息" accessibilityLabel={label}>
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
            style={[
              styles.tab,
              small && styles.tabSmall,
              selected && styles.tabSelected,
              square && styles.squareTabOption,
              square && selected && colorScheme === 'dark' && styles.darkSettingsSelected,
            ]}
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
  colorScheme = 'dark',
}: {
  text: string;
  tone?: 'default' | 'gold' | 'green' | 'red';
  colorScheme?: HomeAppearance;
}) {
  const styles = colorScheme === 'light' ? lightStyles : darkStyles;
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
  const light = useHomeAppearance().appearance === 'light';
  const styles = light ? lightStyles : darkStyles;
  return (
    <LinearGradient
      colors={light ? [lightHomeColors.surface, lightHomeColors.surface] : [colors.surfaceHigh, darkHomeColors.surface]}
      style={styles.card}
    >
      {children}
    </LinearGradient>
  );
}

function BudgetPanel({ children }: PropsWithChildren) {
  const styles = useHomePartStyles();
  return (
    <View style={styles.budgetPanel}>
      {children}
      <CornerOutline size={spacing.lg} topRightOutset={2} showOuterVertical={false} />
    </View>
  );
}

function OutlineCorner({ size, position, showOuterVertical }: {
  size: number;
  position: StyleProp<ViewStyle>;
  showOuterVertical: boolean;
}) {
  const styles = useHomePartStyles();
  const inset = size * 0.15;
  const innerLength = size * 0.75;
  const innerWidth = size / 20;
  const outerWidth = innerWidth * 1.5;
  const outerStroke = {
    borderTopWidth: outerWidth,
    borderLeftWidth: showOuterVertical ? outerWidth : 0,
  };
  return (
    <View style={[styles.corner, position, { width: size, height: size }]}>
      <View style={[StyleSheet.absoluteFill, styles.cornerOuter, outerStroke]} />
      <View style={[styles.cornerInner, styles.cornerInnerHorizontal, { top: inset, width: innerLength, height: innerWidth }]} />
      <View style={[styles.cornerInner, styles.cornerInnerVertical, { left: inset, height: innerLength, width: innerWidth }]} />
    </View>
  );
}

export function CornerOutline({ size, topRightOutset = 0, diagonal = false, showOuterVertical = true }: {
  size: number;
  topRightOutset?: number;
  diagonal?: boolean;
  showOuterVertical?: boolean;
}) {
  const styles = darkStyles;
  const cornerProps = { size, showOuterVertical };
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <OutlineCorner position={styles.cornerTopLeft} {...cornerProps} />
      {!diagonal ? (
        <>
          <OutlineCorner
            position={[styles.cornerTopRight, { right: -topRightOutset }]}
            {...cornerProps}
          />
          <OutlineCorner position={styles.cornerBottomLeft} {...cornerProps} />
        </>
      ) : null}
      <OutlineCorner position={styles.cornerBottomRight} {...cornerProps} />
    </View>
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
  const styles = useHomePartStyles();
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
  const { appearance } = useHomeAppearance();
  const styles = appearance === 'light' ? lightStyles : darkStyles;
  const name = periodName(period);
  if (state.status === 'loading') {
    return (
      <BudgetPanel>
        <Text style={styles.cardLabel}>{name}预算</Text>
        <Text style={styles.range} accessibilityLiveRegion="polite">正在读取预算…</Text>
      </BudgetPanel>
    );
  }
  if (state.status === 'error') {
    return (
      <BudgetPanel>
        <Text style={styles.cardLabel}>{name}预算</Text>
        <Text style={styles.budgetError} accessibilityLiveRegion="polite">{state.message}</Text>
        <Button title="重试" colorScheme={appearance} secondary onPress={onRetry} />
      </BudgetPanel>
    );
  }
  const { view } = state;
  const range = periodRangeText(view.start, view.end);
  const progress = view.progress;
  const spentText = progress ? formatYuan(progress.spent) : '进度不可用';
  // #104：计划占用只从 allocation 读；缺失时明确标注「暂不可用」，不能当成「计划为零」。
  const allocation = progress?.allocation;
  const plannedText = allocationNote(view);
  if (!view.budget) {
    return (
      <BudgetPanel>
        <View style={styles.budgetTop}>
          <Text style={styles.cardLabel}>{name}预算</Text>
          <Text style={styles.budgetUnset}>未设置</Text>
        </View>
        <Text style={styles.range}>{range} · {name}已支出 {spentText}{plannedText}</Text>
        <Button title="设置预算" onPress={onAdjust} ref={adjustRef} />
      </BudgetPanel>
    );
  }
  const level = budgetLevel(view);
  const levelText = level === 'unset' ? '' : LEVEL_TEXT[level];
  const warn = level === 'tight' || level === 'over' || level === 'full';
  const zero = isZeroAmount(view.budget.amount);
  // 合计口径：有 allocation 时用「支出 + 计划」，否则退回实际支出。
  const occupied = allocation ?? null;
  const effectiveRatio = occupied ? occupied.ratioBps : progress?.ratioBps ?? null;
  const percent = progress ? usedPercentText(effectiveRatio) : null;
  const remaining = occupied ? occupied.remaining : progress?.remaining ?? null;
  const left = remainingPercent(effectiveRatio);
  // 已用部分拆成「已支出 + 计划占用」两段，颜色区分；剩余留作轨道底色。
  const width = progress ? splitUsedWidth(progress) : { actual: 0, planned: 0 };
  const usedPct = Math.round(100 - left);
  return (
    <BudgetPanel>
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
          accessibilityLabel={`${name}预算已用比例`}
          accessibilityHint={`已用 ${usedPct}%${width.planned > 0 ? `，其中计划占用 ${Math.round(width.planned)}%` : ''}，${levelText}`}
          accessibilityValue={{ min: 0, max: 100, now: usedPct }}
        >
          <View style={styles.budgetBarSegments}>
            <View style={[styles.budgetFill, warn && styles.budgetFillWarn, { width: `${width.actual}%` }]} />
            {width.planned > 0 ? (
              <View style={[styles.budgetFill, styles.budgetFillPlanned, { width: `${width.planned}%` }]} />
            ) : null}
          </View>
        </View>
      ) : null}
      {progress && width.planned > 0 ? (
        <View style={styles.legend}>
          <View style={[styles.legendDot, warn && styles.legendDotWarn]} />
          <Text style={styles.range}>已支出</Text>
          <View style={[styles.legendDot, styles.legendDotPlanned]} />
          <Text style={styles.range}>计划占用</Text>
        </View>
      ) : null}
      <View style={styles.budgetCaption}>
        <Text style={styles.range}>
          {occupied
            ? `已支出 ${spentText}${plannedText}${percent ? ` · 预算占用 ${percent}` : ''}`
            : `已用 ${spentText}${percent ? ` · ${percent}` : ''}`}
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
    </BudgetPanel>
  );
}

export function DayStrip({ items = [], onPress }: {
  items?: { id: string; amount: string; direction: 'income' | 'expense' }[];
  onPress?: () => void;
}) {
  const styles = useHomePartStyles();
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
  const { appearance } = useHomeAppearance();
  const light = appearance === 'light';
  const styles = light ? lightStyles : darkStyles;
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
        <Icon name="gear" size={22} color={light ? lightHomeColors.text : colors.bubble} />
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

export function AskBar({ onAsk }: { onAsk?: () => void }) {
  const { appearance } = useHomeAppearance();
  const light = appearance === 'light';
  const styles = light ? lightStyles : darkStyles;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityHint="查看对应信息" accessibilityLabel="问问小禾：这个月钱花哪了？"
      accessibilityState={{ disabled: !onAsk }}
      disabled={!onAsk}
      onPress={onAsk}
      style={styles.askbar}
    >
      <Text style={styles.askbarText}>问问小禾：这个月钱花哪了？</Text>
      <View style={styles.askbarGo}>
        <Icon name="up" size={22} color={light ? lightHomeColors.onGold : colors.onPrimary} />
      </View>
    </Pressable>
  );
}

export function StatsRow({ period, totals }: {
  period: Period;
  totals?: { income: string; expense: string; balance: string };
}) {
  const styles = useHomePartStyles();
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

export function QuestList({ onImport, onAi, tasks, onCheckIn, busy = false, pending = false }: {
  onImport: () => void;
  onAi?: () => void;
  tasks?: { kind: string; state: string; reward: string }[];
  onCheckIn?: () => void;
  busy?: boolean;
  pending?: boolean;
}) {
  const { appearance } = useHomeAppearance();
  const light = appearance === 'light';
  const styles = light ? lightStyles : darkStyles;
  return (
    <>
      <View style={styles.sectionHead}>
        <Text accessibilityRole="header" style={styles.sectionTitle}>
          今日任务
        </Text>
        <Chip colorScheme={appearance} text={`${tasks ? tasks.filter(task => task.state === 'completed').length : EMPTY} / 3`} tone="gold" />
      </View>
      <HomeCard>
        {QUESTS.map((quest, index) => {
          const kind = ['import', 'ai', 'checkin'][index];
          const task = tasks?.find(item => item.kind === kind);
          const complete = task?.state === 'completed';
          const waiting = task?.state === 'pending';
          const actionable = kind === 'import' || (kind === 'ai' && !!onAi && !complete && !waiting) ||
            (kind === 'checkin' && !!onCheckIn && !busy && (!complete || pending));
          const label = kind === 'checkin' && busy ? '确认中' : kind === 'checkin' && pending ? '重试签到' : complete ? '已完成' : waiting ? '处理中' : kind === 'checkin' ? '签到' : '前往';
          const completedAppearance = complete && !(kind === 'checkin' && pending);
          return (
          <View key={quest.title} style={styles.quest}>
            <View style={styles.questIcon}>
              <Icon name={quest.icon} size={22} color={light ? lightHomeColors.gold : colors.primary} />
            </View>
            <View style={styles.questInfo}>
              <Text style={styles.questTitle}>{quest.title}</Text>
              <Text style={styles.questReward}>{task ? `+${task.reward} 积分` : '奖励待确认'}</Text>
            </View>
            <Pressable
              disabled={!actionable}
              onPress={kind === 'import' ? onImport : kind === 'ai' ? onAi : onCheckIn}
              accessibilityRole="button"
              accessibilityLabel={kind === 'import' ? quest.title : `${quest.title}：${label}`}
              accessibilityHint={kind === 'import' ? '打开导入账单' : kind === 'checkin' ? '签到不会生成账目或增加连续记账天数' : '打开小禾对话'}
              accessibilityValue={kind === 'import' && complete ? { text: label } : undefined}
              accessibilityState={{ disabled: !actionable, busy: kind === 'checkin' && busy }}
              style={[styles.questAction, (!actionable || completedAppearance) && styles.questActionMuted]}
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

export function TabBar({ active = 'home', onHome, onLedger, onAdd, onAi, onImport }: {
  active?: 'home' | 'ledger' | 'ai' | 'import';
  onHome?: () => void;
  onLedger?: () => void;
  onAdd?: () => void;
  onAi?: () => void;
  onImport?: () => void;
}) {
  const { appearance } = useHomeAppearance();
  const home = active === 'home';
  const homeTheme = home || active === 'ai';
  const lightHome = homeTheme && appearance === 'light';
  const styles = lightHome ? lightStyles : darkStyles;
  const activeColor = lightHome ? lightHomeColors.gold : homeTheme ? colors.primaryHigh : colors.primary;
  const inactiveColor = lightHome ? lightHomeColors.muted : homeTheme ? darkHomeColors.navInactive : colors.muted;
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
      <Icon name={icon} size={24} color={selected ? activeColor : inactiveColor} />
      <Text style={[styles.tabLabel, homeTheme && styles.homeTabLabel, selected && (homeTheme ? styles.homeTabLabelActive : styles.tabLabelActive)]}>{label}</Text>
    </MotionPressable>
  );
  return (
    <View style={[styles.tabbar, homeTheme && styles.homeTabbar]} accessibilityHint="查看对应信息" accessibilityLabel="主导航">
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
        <View style={[styles.diamondOuter, homeTheme && styles.homeDiamondOuter, !onAdd && styles.diamondDisabled]}>
          <LinearGradient
            colors={homeTheme
              ? [homeRecordButtonColors.fill, homeRecordButtonColors.fill]
              : [colors.infoHigh, colors.info, colors.infoLow]}
            start={{ x: 0, y: 0 }}
            end={{ x: 1, y: 1 }}
            style={[styles.diamond, homeTheme && styles.homeDiamond]}
          >
            <View style={styles.diamondIcon}>
              <Icon name={homeTheme ? "plusSolid" : "plus"} size={26} color={colors.bubble} />
            </View>
          </LinearGradient>
        </View>
      </MotionPressable>
      {tab('小禾', 'sprout', active === 'ai', onAi)}
      {tab('导入', 'inbox', active === 'import', onImport)}
    </View>
  );
}

export function LogoutConfirm({
  onCancel,
  onConfirm,
  disabled = false,
  colorScheme = 'dark',
  appearance,
}: {
  onCancel: () => void;
  onConfirm: () => void;
  disabled?: boolean;
  colorScheme?: HomeAppearance;
  appearance?: 'settings';
}) {
  const styles = colorScheme === 'light' ? lightStyles : darkStyles;
  return (
    <View style={styles.logoutBox}>
      <Text style={styles.logoutText}>确定退出登录吗？退出后需要重新登录。</Text>
      <View style={styles.rowButtons}>
        <Button title="取消" colorScheme={colorScheme} appearance={appearance} secondary onPress={onCancel} disabled={disabled} grow />
        <Button title="退出登录" colorScheme={colorScheme} appearance={appearance} danger onPress={onConfirm} disabled={disabled} grow />
      </View>
    </View>
  );
}

export function Toast({ text, colorScheme = 'dark' }: { text?: string; colorScheme?: HomeAppearance }) {
  if (!text) {
    return null;
  }
  return <ToastBubble key={text} text={text} colorScheme={colorScheme} />;
}

function ToastBubble({ text, colorScheme }: { text: string; colorScheme: HomeAppearance }) {
  const styles = colorScheme === 'light' ? lightStyles : darkStyles;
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

const createStyles = (light: boolean) => StyleSheet.create({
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
    backgroundColor: light ? lightHomeColors.surfaceMuted : colors.backgroundDeep,
    borderWidth: 1,
    borderColor: light ? lightHomeColors.border : colors.border,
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
  tabSelected: { backgroundColor: light ? lightHomeColors.background : colors.surfaceHigh, borderColor: light ? lightHomeColors.goldBorder : colors.primary },
  squareTab: { borderRadius: 0 },
  squareTabOption: { borderRadius: 0, minHeight: 42 },
  darkSettingsSelected: { backgroundColor: darkHomeColors.settingsSelected },
  tabText: { color: light ? lightHomeColors.textSecondary : colors.textSecondary, fontSize: 14.5, fontWeight: '600', fontFamily: font },
  tabTextSmall: { fontSize: 13 },
  tabTextSelected: { color: light ? lightHomeColors.text : colors.text },
  chip: {
    paddingHorizontal: 7,
    paddingVertical: spacing.xs,
    borderRadius: 6,
    backgroundColor: 'rgba(255,255,255,0.1)',
  },
  chipGold: { backgroundColor: 'rgba(245,195,78,0.16)' },
  chipGreen: { backgroundColor: colors.successTint },
  chipRed: { backgroundColor: colors.dangerTint },
  chipText: { color: light ? lightHomeColors.textSecondary : colors.textSecondary, fontSize: typography.chip, fontFamily: font },
  chipGoldText: { color: light ? lightHomeColors.gold : colors.primary },
  card: {
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: light ? lightHomeColors.border : colors.border,
    padding: spacing.md,
    gap: spacing.sm,
    shadowColor: colors.shadow,
    shadowOpacity: 0.45,
    shadowOffset: { width: 0, height: 4 },
    shadowRadius: 0,
    elevation: 3,
  },
  budgetPanel: {
    padding: spacing.md,
    gap: spacing.sm,
    backgroundColor: light ? lightHomeColors.budgetPanel : darkHomeColors.budgetPanel,
    borderRightWidth: 3,
    borderBottomWidth: 3,
    borderColor: light ? lightHomeColors.budgetEdge : darkHomeColors.budgetEdge,
  },
  corner: { position: 'absolute' },
  cornerTopLeft: { top: 0, left: 0 },
  cornerTopRight: { top: 0, right: 0, transform: [{ scaleX: -1 }] },
  cornerBottomLeft: { bottom: 0, left: 0, transform: [{ scaleY: -1 }] },
  cornerBottomRight: { bottom: 0, right: 0, transform: [{ scaleX: -1 }, { scaleY: -1 }] },
  cornerOuter: {
    borderColor: light ? lightHomeColors.goldBorder : colors.primary,
    borderTopLeftRadius: 1,
  },
  cornerInner: { position: 'absolute', backgroundColor: light ? lightHomeColors.goldBorder : colors.primary, borderRadius: 0.5 },
  cornerInnerHorizontal: { left: 0 },
  cornerInnerVertical: { top: 0 },
  hud: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  avatarRing: {
    width: 58,
    height: 58,
    borderRadius: radius.round,
    padding: 3,
    backgroundColor: light ? lightHomeColors.goldBorder : colors.primary,
  },
  avatarClip: {
    width: 52,
    height: 52,
    borderRadius: radius.round,
    overflow: 'hidden',
    backgroundColor: light ? lightHomeColors.surfaceMuted : colors.surfaceHigh,
  },
  hudInfo: { flex: 1, minWidth: 0 },
  name: { color: light ? lightHomeColors.text : colors.text, fontSize: typography.heading, fontWeight: '700' },
  profileSub: { color: light ? lightHomeColors.muted : colors.muted, fontSize: typography.chip, marginTop: 2 },
  points: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    alignSelf: 'flex-start',
    marginTop: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: radius.round,
    backgroundColor: light ? lightHomeColors.surfaceMuted : colors.backgroundDeep,
    borderWidth: 1,
    borderColor: light ? lightHomeColors.gold : colors.primary,
  },
  pointsLabel: { color: light ? lightHomeColors.textSecondary : colors.textSecondary, fontSize: typography.chip },
  pointsValue: { color: light ? lightHomeColors.gold : colors.primary, fontSize: typography.caption, fontWeight: '700', flexShrink: 1 },
  streak: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    padding: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: light ? lightHomeColors.surfaceMuted : colors.backgroundDeep,
    borderWidth: 1,
    borderColor: light ? lightHomeColors.border : colors.border,
  },
  streakValue: { color: light ? lightHomeColors.text : colors.text, fontSize: typography.form, fontWeight: '700' },
  streakUnit: { color: light ? lightHomeColors.textSecondary : colors.textSecondary, fontSize: typography.chip },
  cardLabel: { color: light ? lightHomeColors.textSecondary : colors.textSecondary, fontSize: typography.small + 1 },
  budgetUnset: { color: light ? lightHomeColors.gold : colors.primary, fontSize: typography.body, fontWeight: '700' },
  budgetTop: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: spacing.sm, flexWrap: 'wrap' },
  budgetValue: { color: light ? lightHomeColors.textSecondary : colors.textSecondary, fontSize: typography.form, fontFamily: font },
  budgetLeft: { color: light ? lightHomeColors.text : colors.text, fontSize: typography.stat, fontWeight: '700' },
  budgetOver: { color: light ? lightHomeColors.danger : colors.dangerText },
  budgetError: { color: light ? lightHomeColors.danger : colors.dangerText, fontSize: typography.caption },
  budgetBar: {
    height: 14,
    borderRadius: radius.sm - 2,
    backgroundColor: light ? lightHomeColors.progressTrack : colors.barTrack,
    borderWidth: 2,
    borderColor: light ? lightHomeColors.progressTrack : colors.barEdge,
    overflow: 'hidden',
  },
  budgetBarSegments: { flexDirection: 'row', height: '100%' },
  budgetFill: { height: '100%', backgroundColor: light ? lightHomeColors.progressFill : darkHomeColors.progressFill },
  budgetFillWarn: { backgroundColor: light ? lightHomeColors.dangerFill : colors.dangerFill },
  budgetFillPlanned: { backgroundColor: light ? lightHomeColors.warningFill : darkHomeColors.warningFill },
  legend: { flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 4 },
  legendDot: {
    width: 7, height: 7, borderRadius: 4,
    backgroundColor: light ? lightHomeColors.progressFill : darkHomeColors.progressFill,
  },
  legendDotWarn: { backgroundColor: light ? lightHomeColors.dangerFill : colors.dangerFill },
  legendDotPlanned: {
    backgroundColor: light ? lightHomeColors.warningFill : darkHomeColors.warningFill,
    marginLeft: spacing.sm,
  },
  budgetCaption: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.sm, flexWrap: 'wrap' },
  budgetStatus: { color: light ? lightHomeColors.success : colors.success, fontSize: typography.small + 0.5, fontWeight: '700' },
  budgetStatusWarn: { color: light ? lightHomeColors.danger : colors.dangerText },
  budgetLink: { minHeight: 44, justifyContent: 'center' },
  budgetLinkText: { color: light ? lightHomeColors.gold : colors.primary, fontSize: typography.caption, textDecorationLine: 'underline' },
  range: { color: light ? lightHomeColors.muted : colors.muted, fontSize: typography.small },
  dayStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    marginHorizontal: -spacing.md,
    backgroundColor: light ? lightHomeColors.surfaceMuted : colors.backgroundDeep,
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: light ? lightHomeColors.border : colors.border,
  },
  dayDate: { color: light ? lightHomeColors.text : colors.text, fontSize: typography.caption, fontWeight: '700', fontFamily: font },
  dot: { width: 6, height: 6, backgroundColor: light ? lightHomeColors.gold : colors.primary, transform: [{ rotate: '45deg' }] },
  dayEmpty: { color: light ? lightHomeColors.textSecondary : colors.textSecondary, fontSize: typography.caption, fontFamily: font },
  dayLink: { marginLeft: 'auto', paddingHorizontal: spacing.sm, paddingVertical: 2, borderRadius: radius.sm, backgroundColor: light ? lightHomeColors.surface : colors.surface },
  dayLinkText: { color: light ? lightHomeColors.gold : colors.primary, fontSize: typography.chip, fontWeight: '600' },
  scene: { height: 318, marginHorizontal: -spacing.md, overflow: 'hidden', borderBottomWidth: 2, borderBottomColor: light ? lightHomeColors.border : colors.border },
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
    backgroundColor: light ? lightHomeColors.surface : colors.surface,
    borderWidth: 2,
    borderColor: light ? lightHomeColors.gold : colors.primary,
    borderLeftWidth: 0,
    borderTopRightRadius: 10,
    borderBottomRightRadius: 10,
  },
  ribbonBig: { color: light ? lightHomeColors.gold : colors.primary, fontSize: 28, fontWeight: '700' },
  ribbonText: { color: light ? lightHomeColors.text : colors.text, fontSize: typography.chip, fontWeight: '700' },
  gear: {
    position: 'absolute',
    right: spacing.md,
    top: spacing.md,
    width: 42,
    height: 42,
    borderRadius: radius.md,
    backgroundColor: light ? lightHomeColors.sceneControl : colors.scrim,
    borderWidth: 1,
    borderColor: light ? lightHomeColors.border : colors.borderHigh,
    alignItems: 'center',
    justifyContent: 'center',
  },
  speech: { position: 'absolute', left: spacing.md, right: 112, bottom: spacing.md, flexDirection: 'row', alignItems: 'flex-end', gap: spacing.sm },
  mascot: { width: 54, height: 54, borderRadius: radius.round, borderWidth: 3, borderColor: light ? lightHomeColors.goldBorder : colors.bubble },
  bubble: {
    flex: 1,
    backgroundColor: light ? lightHomeColors.sceneBubble : colors.bubble,
    borderWidth: 2,
    borderColor: light ? lightHomeColors.border : colors.bubbleEdge,
    borderRadius: radius.md + 2,
    padding: spacing.sm,
  },
  bubbleText: { color: light ? lightHomeColors.text : colors.bubbleInk, fontSize: typography.caption, fontWeight: '600' },
  askbar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: 54,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.lg,
    backgroundColor: light ? lightHomeColors.surface : colors.paper,
    opacity: 0.6,
  },
  askbarText: { flex: 1, color: light ? lightHomeColors.muted : colors.paperMuted, fontSize: typography.caption + 0.5 },
  askbarGo: {
    width: 38,
    height: 38,
    borderRadius: radius.round,
    backgroundColor: light ? lightHomeColors.goldFill : colors.primary,
    borderWidth: 2,
    borderColor: light ? lightHomeColors.goldBorder : colors.primaryLow,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stats: { flexDirection: 'row', gap: spacing.sm },
  statLabel: { color: light ? lightHomeColors.muted : colors.muted, fontSize: typography.small, fontFamily: font },
  statValue: { color: light ? lightHomeColors.text : colors.text, fontSize: typography.body, fontWeight: '700', fontFamily: font },
  sectionHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: spacing.sm },
  sectionTitle: { color: light ? lightHomeColors.text : colors.text, fontSize: typography.body, letterSpacing: 0.3 },
  quest: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingVertical: spacing.md, borderBottomWidth: 1, borderBottomColor: light ? lightHomeColors.border : colors.border },
  questIcon: {
    width: 40,
    height: 40,
    borderRadius: radius.md - 2,
    backgroundColor: light ? lightHomeColors.surfaceMuted : colors.backgroundDeep,
    borderWidth: 1,
    borderColor: light ? lightHomeColors.border : colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  questInfo: { flex: 1 },
  questTitle: { color: light ? lightHomeColors.text : colors.text, fontSize: typography.caption + 0.5, fontWeight: '700' },
  questReward: { color: light ? lightHomeColors.gold : colors.primary, fontSize: typography.small },
  questAction: {
    minHeight: 48,
    paddingHorizontal: spacing.md,
    borderRadius: 10,
    backgroundColor: light ? lightHomeColors.surface : colors.surface,
    borderWidth: 2,
    borderColor: light ? lightHomeColors.border : colors.borderHigh,
    alignItems: 'center',
    justifyContent: 'center',
  },
  questActionMuted: { opacity: 0.45, minHeight: 34 },
  chipGreenText: { color: light ? lightHomeColors.success : colors.success },
  chipRedText: { color: colors.danger },
  questActionText: { color: light ? lightHomeColors.text : colors.text, fontSize: typography.chip + 1, fontWeight: '600' },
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
  homeTabbar: {
    backgroundColor: light ? lightHomeColors.tabBar : darkHomeColors.surface,
    borderTopColor: light ? lightHomeColors.border : darkHomeColors.border,
  },
  homeTabLabel: { color: light ? lightHomeColors.muted : darkHomeColors.navInactive },
  homeTabLabelActive: { color: light ? lightHomeColors.gold : colors.primaryHigh, fontWeight: '700' },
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
  homeDiamondOuter: {
    padding: 2,
    borderRadius: 14,
    borderWidth: 2,
    borderColor: homeRecordButtonColors.frame,
    backgroundColor: homeRecordButtonColors.fill,
  },
  homeDiamond: { borderColor: homeRecordButtonColors.edge },
  diamondDisabled: { opacity: 0.5 },
  logoutBox: { borderTopWidth: 1, borderTopColor: light ? lightHomeColors.border : colors.border, paddingTop: spacing.sm, gap: spacing.sm },
  logoutText: { color: light ? lightHomeColors.textSecondary : colors.textSecondary, fontSize: typography.caption },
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

const darkStyles = createStyles(false);
const lightStyles = createStyles(true);

function useHomePartStyles() {
  return useHomeAppearance().appearance === 'light' ? lightStyles : darkStyles;
}
