import { ComponentProps, PropsWithChildren, ReactNode } from 'react';
import { Image, Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import LinearGradient from 'react-native-linear-gradient';
import campus from '../assets/campus.jpg';
import xiaohe from '../assets/xiaohe.jpg';
import { Button } from './AccountUI';
import { Icon, IconName } from './Icon';
import { colors, radius, spacing, typography } from '../theme/tokens';

export type Period = 'month' | 'week';
export const EMPTY = '—';

export function periodName(period: Period) {
  return period === 'month' ? '本月' : '本周';
}

export function periodRange(period: Period) {
  const now = new Date();
  const two = (value: number) => String(value).padStart(2, '0');
  const text = (date: Date) => `${two(date.getMonth() + 1)}/${two(date.getDate())}`;
  if (period === 'month') {
    return `${text(new Date(now.getFullYear(), now.getMonth(), 1))} - ${text(
      new Date(now.getFullYear(), now.getMonth() + 1, 0),
    )}`;
  }
  const offset = (now.getDay() + 6) % 7;
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
  const sunday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6);
  return `${text(monday)} - ${text(sunday)}`;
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

export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  disabled = false,
  filledSelection = false,
}: {
  label: string;
  options: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  filledSelection?: boolean;
}) {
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
            style={[styles.tab, selected && styles.tabSelected, selected && filledSelection && styles.tabFilled]}
          >
            <Text style={[styles.tabText, selected && styles.tabTextSelected, selected && filledSelection && styles.tabFilledText]}>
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
}: {
  avatar: ReactNode;
  name: string;
  detail: string;
  onAvatarPress: () => void;
  avatarRef?: ComponentProps<typeof Pressable>['ref'];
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
        <Text style={styles.profileSub}>{detail}</Text>
        <View style={styles.points} accessibilityHint="查看对应信息" accessibilityLabel="积分余额尚未接入">
          <Icon name="coin" size={18} />
          <Text style={styles.pointsLabel}>积分</Text>
          <Text style={styles.pointsValue}>{EMPTY}</Text>
        </View>
      </View>
      <View style={styles.streak} accessibilityHint="查看对应信息" accessibilityLabel="连续记账天数尚未接入">
        <Icon name="flame" size={20} />
        <Text style={styles.streakValue}>{EMPTY}</Text>
        <Text style={styles.streakUnit}>天</Text>
      </View>
    </View>
  );
}

export function BudgetCard({
  period,
  onAdjust,
}: {
  period: Period;
  onAdjust: () => void;
}) {
  const name = periodName(period);
  return (
    <HomeCard>
      <Text style={styles.cardLabel}>{name}预算剩余</Text>
      <Text style={styles.budgetUnset}>{name}预算 未设置</Text>
      <Text style={styles.range}>{periodRange(period)}</Text>
      <Text style={styles.cardLabel}>{name}已支出 {EMPTY}</Text>
      <Button title="设置预算" onPress={onAdjust} />
    </HomeCard>
  );
}

export function DayStrip() {
  const now = new Date();
  const date = `${now.getMonth() + 1}/${now.getDate()}`;
  return (
    <View style={styles.dayStrip}>
      <Text style={styles.dayDate}>{date}</Text>
      <View style={styles.dot} />
      <Text style={styles.dayEmpty}>今天还没有记录</Text>
    </View>
  );
}

export function Scene({
  onSettings,
  settingsRef,
}: {
  onSettings: () => void;
  settingsRef?: ComponentProps<typeof Pressable>['ref'];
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
        <Text style={styles.ribbonBig}>{EMPTY}</Text>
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

export function StatsRow({ period }: { period: Period }) {
  const name = periodName(period);
  return (
    <View style={styles.stats} accessibilityHint="查看对应信息" accessibilityLabel={`${name}收支`}>
      {['收入', '支出', '结余'].map(label => (
        <HomeCard key={label}>
          <Text style={styles.statLabel}>{name}{label}</Text>
          <Text style={styles.statValue}>{EMPTY}</Text>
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

export function QuestList({ onImport }: { onImport: () => void }) {
  return (
    <>
      <View style={styles.sectionHead}>
        <Text accessibilityRole="header" style={styles.sectionTitle}>
          今日任务
        </Text>
        <Chip text={`${EMPTY} / 3`} tone="gold" />
      </View>
      <HomeCard>
        {QUESTS.map(quest => (
          <View key={quest.title} style={styles.quest}>
            <View style={styles.questIcon}>
              <Icon name={quest.icon} size={22} color={colors.primary} />
            </View>
            <View style={styles.questInfo}>
              <Text style={styles.questTitle}>{quest.title}</Text>
              <Text style={styles.questReward}>{quest.reward}</Text>
            </View>
            <Pressable
              disabled={quest.icon !== 'inbox'}
              onPress={quest.icon === 'inbox' ? onImport : undefined}
              accessibilityRole="button"
              accessibilityLabel={quest.icon === 'inbox' ? quest.title : '前往'}
              accessibilityHint={quest.icon === 'inbox' ? '打开导入账单' : '该任务尚未接入'}
              accessibilityState={{ disabled: quest.icon !== 'inbox' }}
              style={[styles.questAction, quest.icon !== 'inbox' && styles.questActionDisabled]}
            >
              <Text style={styles.questActionText}>前往</Text>
            </Pressable>
          </View>
        ))}
      </HomeCard>
    </>
  );
}

export function TabBar({ active = 'home', onHome, onImport }: {
  active?: 'home' | 'import';
  onHome?: () => void;
  onImport?: () => void;
}) {
  const tab = (label: string, icon: IconName, selected = false, onPress?: () => void) => (
    <Pressable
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
    </Pressable>
  );
  return (
    <View style={styles.tabbar} accessibilityHint="查看对应信息" accessibilityLabel="主导航">
      {tab('首页', 'home', active === 'home', onHome)}
      {tab('账单', 'chart')}
      <Pressable
        disabled
        accessibilityRole="button"
        accessibilityHint="查看对应信息" accessibilityLabel="记一笔"
        accessibilityState={{ disabled: true }}
        style={styles.diamondWrap}
      >
        <View style={styles.diamond}>
          <View style={styles.diamondIcon}>
            <Icon name="plus" size={26} color={colors.bubble} />
          </View>
        </View>
      </Pressable>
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
  return (
    <View style={styles.toast} accessibilityLiveRegion="polite">
      <Image accessibilityIgnoresInvertColors source={xiaohe} style={styles.toastAvatar} accessibilityHint="查看对应信息" accessibilityLabel="小禾" />
      <View style={styles.bubble}>
        <Text style={styles.bubbleText}>{text}</Text>
      </View>
    </View>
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
    gap: spacing.xs,
    padding: spacing.xs,
    borderRadius: radius.md,
    backgroundColor: colors.backgroundDeep,
    borderWidth: 1,
    borderColor: colors.border,
  },
  tab: {
    flex: 1,
    minHeight: 34,
    borderRadius: radius.sm + 1,
    borderWidth: 2,
    borderColor: colors.transparent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabSelected: { backgroundColor: colors.surfaceHigh, borderColor: colors.primary },
  tabFilled: { backgroundColor: colors.primary, borderColor: colors.primaryLow },
  tabFilledText: { color: colors.onPrimary },
  tabText: { color: colors.textSecondary, fontSize: typography.small + 1, fontWeight: '600' },
  tabTextSelected: { color: colors.text },
  chip: {
    paddingHorizontal: 7,
    paddingVertical: spacing.xs,
    borderRadius: radius.sm - 2,
    backgroundColor: colors.surfaceHigh,
  },
  chipGold: { backgroundColor: colors.surfaceHigh },
  chipGreen: { backgroundColor: colors.successTint },
  chipRed: { backgroundColor: colors.dangerTint },
  chipText: { color: colors.textSecondary, fontSize: typography.chip },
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
  pointsValue: { color: colors.primary, fontSize: typography.caption, fontWeight: '700' },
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
  dayDate: { color: colors.text, fontSize: typography.caption, fontWeight: '700' },
  dot: { width: 6, height: 6, backgroundColor: colors.primary, transform: [{ rotate: '45deg' }] },
  dayEmpty: { color: colors.textSecondary, fontSize: typography.caption },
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
  statLabel: { color: colors.muted, fontSize: typography.small },
  statValue: { color: colors.text, fontSize: typography.body, fontWeight: '700' },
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
  tabLabel: { color: colors.muted, fontSize: typography.small },
  tabLabelActive: { color: colors.primary, fontWeight: '700' },
  diamondWrap: { flex: 1, alignItems: 'center', minHeight: 50 },
  diamondIcon: { transform: [{ rotate: '-45deg' }] },
  diamond: {
    width: 54,
    height: 54,
    marginTop: -26,
    borderRadius: 10,
    transform: [{ rotate: '45deg' }],
    backgroundColor: colors.info,
    borderWidth: 3,
    borderColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
    opacity: 0.5,
  },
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
