import { useCallback, useEffect, useRef, useState, type ComponentRef, type PropsWithChildren, type RefObject } from 'react';
import { Image, Pressable, StyleSheet, Text, View, type ImageStyle } from 'react-native';
import xiaoheReward from '../assets/xiaohe-reward.png';
import { useSession } from '../auth/context';
import { Button, Feedback } from '../components/AccountUI';
import { Icon } from '../components/Icon';
import { Sheet } from '../components/Sheet';
import { useHomeAppearance } from '../theme/homeAppearance';
import { darkHomeColors, lightHomeColors } from '../theme/homeColors';
import { colors, radius, spacing, typography } from '../theme/tokens';
import { listCampusSeasons, type CampusSnapshot, type SeasonRecord } from './campus';
import { placeBuildingBox, siteOf } from './camera';
import { BUILDING_ART, GROUND, SCENERY, type Mode } from './campusArt';
import { WORLD, type Rect } from './campusLayout';
import { objectZ } from './walkers';

type SheetActions = {
  onClose: () => void;
  returnFocus: RefObject<ComponentRef<typeof Pressable> | null>;
};
const monthTitle = (season: string) => `${season.slice(0, 4)} 年 ${Number(season.slice(5))} 月`;
const seasonMonth = (season: string) => `${Number(season.slice(5))} 月`;
const pointsTiers = [{ score: 30, points: 10 }, { score: 100, points: 20 }, { score: 250, points: 40 }];
const count = (value: number) => value.toLocaleString('zh-CN');

function useSeasonColors() {
  const { appearance } = useHomeAppearance();
  return appearance === 'light'
    ? {
      appearance, text: lightHomeColors.text, muted: lightHomeColors.textSecondary,
      surface: lightHomeColors.surface, border: lightHomeColors.border,
      green: lightHomeColors.success, onGreen: lightHomeColors.surface, postcard: '#E4EDD9',
      gold: lightHomeColors.gold, stamp: lightHomeColors.budgetPanel,
    } : {
      appearance, text: colors.text, muted: colors.textSecondary,
      surface: darkHomeColors.surface, border: darkHomeColors.border,
      green: colors.success, onGreen: darkHomeColors.surface, postcard: '#304844',
      gold: colors.primary, stamp: darkHomeColors.settingsSelected,
    };
}

export function CampusSeasonTicket({ record, onPress }: { record: SeasonRecord; onPress: () => void }) {
  const theme = useSeasonColors();
  const coins = record.buildingCoins + record.vaultCoins;
  const status = record.pointsReward === 0 ? undefined : record.pointsPending
    ? `${record.pointsReward} 积分待发放` : `+${record.pointsReward} 积分`;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel="上一季已结算 · 查看奖励"
      accessibilityHint={`${monthTitle(record.season)}，+${count(coins)} 青禾币${status ? `，${status}` : ''}`}
      onPress={onPress} style={({ pressed }) => [
        styles.ticket, frameColors(theme), pressed && styles.pressed,
      ]}>
      <View style={[styles.stamp, { backgroundColor: theme.stamp }]} importantForAccessibility="no-hide-descendants">
        <Icon name="inbox" color={theme.gold} size={19} />
      </View>
      <View style={styles.flex}>
        <Text style={[styles.title, { color: theme.text }]}>{seasonMonth(record.season)}奖励已入账</Text>
        <Text style={[styles.copy, { color: theme.muted }]}>+{count(coins)} 青禾币{status ? ` · ${status}` : ''}</Text>
      </View>
      <Icon name="right" size={16} color={theme.green} />
    </Pressable>
  );
}

export function CampusSeasonsSheet({ campus, initialSeason, onClose, returnFocus }: SheetActions & {
  campus: CampusSnapshot; initialSeason?: string;
}) {
  const theme = useSeasonColors();
  const { manager, state } = useSession();
  const [records, setRecords] = useState<SeasonRecord[]>([]);
  const [selected, setSelected] = useState<string>();
  const [cursor, setCursor] = useState<string | null>(null);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const inFlight = useRef<AbortController | null>(null);
  const load = useCallback(async (after?: string) => {
    if (inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setPhase('loading');
    try {
      const scope = manager.scope();
      const page = await listCampusSeasons(scope.client, after, controller.signal);
      if (controller.signal.aborted || !scope.current()) return;
      setRecords(previous => after ? [...previous, ...page.items] : page.items);
      setCursor(page.nextCursor);
      setPhase('ready');
    } catch {
      if (!controller.signal.aborted) setPhase('error');
    } finally {
      if (inFlight.current === controller) inFlight.current = null;
    }
  }, [manager]);

  useEffect(() => {
    setRecords([]);
    setSelected(initialSeason);
    setCursor(null);
    load();
    return () => {
      inFlight.current?.abort();
      inFlight.current = null;
    };
  }, [initialSeason, load, state.userId]);

  return (
    <Sheet visible title="校史馆" appearance="homeSettings" closeInHeader onClose={onClose} returnFocus={returnFocus}>
      <View style={[styles.current, frameColors(theme), { backgroundColor: theme.postcard }]}>
        <View style={styles.flex}>
          <Text accessibilityRole="header" style={[styles.title, { color: theme.text }]}>{seasonMonth(campus.season)}进度</Text>
          <Text style={[styles.copy, { color: theme.muted }]}>{campus.buildings.length} 栋楼</Text>
        </View>
        <Text style={[styles.score, { color: theme.green }]}>{campus.seasonScore}<Text style={styles.copy}> 成绩分</Text></Text>
      </View>
      <Text accessibilityRole="header" style={[styles.heading, { color: theme.text }]}>往期合影</Text>
      {phase === 'ready' && records.length === 0
        ? <View style={[styles.empty, frameColors(theme)]}>
          <Icon name="file" size={22} color={theme.green} />
          <Text style={[styles.copy, styles.flex, { color: theme.muted }]}>第一个有建筑的赛季结束后，合影会出现在这里。</Text>
        </View> : null}
      {records.map((record, index) => {
        const expanded = selected === record.season;
        const mode = theme.appearance === 'light' ? 'day' : 'night';
        return (
          <View key={record.season} style={[styles.archive, frameColors(theme)]}>
            <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
              accessibilityLabel={`${monthTitle(record.season)} · ${record.score} 成绩分 · ${record.buildingCount} 栋楼`}
              accessibilityHint={expanded ? '收起本季合影与结算明细' : '展开本季合影与结算明细'}
              onPress={() => setSelected(expanded ? undefined : record.season)}
              style={({ pressed }) => pressed && styles.pressed}>
              {index === 0 && !expanded ? <PhotoPreview record={record} mode={mode} /> : null}
              <View style={styles.recordButton}>
                <View style={styles.flex}>
                  <Text style={[styles.title, { color: theme.text }]}>{monthTitle(record.season)}合影</Text>
                  <Text style={[styles.copy, { color: theme.muted }]}>{record.buildingCount} 栋楼 · 最高 Lv{record.highestLevel}</Text>
                </View>
                <Text style={[styles.scoreLabel, { color: theme.green }]}>{record.score} 分</Text>
                <Icon name={expanded ? 'down' : 'right'} color={theme.green} size={16} />
              </View>
            </Pressable>
            {expanded ? <View style={styles.archiveDetail}>
              <SeasonPhoto record={record} mode={mode} />
              <RewardTotals record={record} />
              <RewardBreakdown record={record} />
            </View> : null}
          </View>
        );
      })}
      {phase === 'loading' ? <Text accessibilityLiveRegion="polite" style={[styles.copy, { color: theme.muted }]}>正在读取赛季记录…</Text> : null}
      {phase === 'error' ? <>
        <Feedback colorScheme={theme.appearance} text="赛季记录暂时没连上" error />
        <Button title="重试" secondary colorScheme={theme.appearance} onPress={() => load(cursor ?? undefined)} />
      </> : null}
      {phase === 'ready' && cursor ? <Button title="加载更多赛季" secondary colorScheme={theme.appearance} onPress={() => load(cursor)} /> : null}
      <SeasonDisclosure title="积分奖励档位">
        <View style={styles.tiers}>
          {pointsTiers.map(tier => {
            const reached = campus.seasonScore >= tier.score;
            return <View key={tier.score} style={[styles.tier, { backgroundColor: reached ? theme.postcard : theme.stamp }]}
              accessible accessibilityLabel={`${tier.score} 分奖励 ${tier.points} 积分，${reached ? '已达成' : '未达成'}`}
              accessibilityHint="月末按最高达成档位发放">
              <View style={styles.tierTitle}>
                {reached ? <Icon name="check" size={13} color={theme.green} /> : null}
                <Text style={[styles.scoreLabel, { color: theme.text }]}>{tier.score} 分</Text>
              </View>
              <Text style={[styles.copy, { color: theme.muted }]}>{tier.points} 积分</Text>
            </View>;
          })}
        </View>
      </SeasonDisclosure>
      <SeasonDisclosure title="月预算加成" badge="×1.2">
        <Text style={[styles.copy, styles.ruleText, { color: theme.muted }]}>设有月预算且月底未超额，建筑折算青禾币多 20%。</Text>
      </SeasonDisclosure>
    </Sheet>
  );
}

export function CampusSeasonResult({ record, onClose, onHistory, returnFocus }: SheetActions & {
  record: SeasonRecord; onHistory: () => void;
}) {
  const theme = useSeasonColors();
  return (
    <Sheet visible title="赛季结算" appearance="homeSettings" closeInHeader onClose={onClose} returnFocus={returnFocus}>
      <View style={[styles.hero, frameColors(theme), { backgroundColor: theme.postcard }]}>
        <PhotoPreview record={record} mode={theme.appearance === 'light' ? 'day' : 'night'} />
        <View style={styles.heroCaption}>
          <View style={styles.flex}>
            <Text accessibilityRole="header" style={[styles.heroTitle, { color: theme.text }]}>{seasonMonth(record.season)}结算啦！</Text>
            <Text style={[styles.copy, { color: theme.muted }]}>{record.score} 成绩分 · {record.buildingCount} 栋楼</Text>
          </View>
          <Image source={xiaoheReward} resizeMode="contain" style={styles.heroMascot}
            accessibilityIgnoresInvertColors accessible={false} importantForAccessibility="no" />
        </View>
      </View>
      <RewardTotals record={record} />
      <RewardBreakdown record={record} />
      <Pressable accessibilityRole="button" accessibilityLabel="前往校史馆" accessibilityHint="查看这一季的校园合影" onPress={onHistory}
        style={({ pressed }) => [styles.primary, { backgroundColor: theme.green }, pressed && styles.pressed]}>
        <Text style={[styles.title, { color: theme.onGreen }]}>去校史馆看合影</Text>
        <Icon name="right" size={16} color={theme.onGreen} />
      </Pressable>
      <Button title="回到校园" secondary colorScheme={theme.appearance} onPress={onClose} />
    </Sheet>
  );
}

function RewardTotals({ record }: { record: SeasonRecord }) {
  const theme = useSeasonColors();
  const coinTotal = `+${count(record.buildingCoins + record.vaultCoins)}`;
  const pointTotal = record.pointsPending ? count(record.pointsReward) : `+${count(record.pointsReward)}`;
  const pointTitle = record.pointsPending ? '积分待发放' : '积分';
  const pointStatus = record.pointsReward === 0 ? '未达奖励档位' : record.pointsPending ? '待发放' : '已发放';
  return (
    <View style={styles.totals}>
      <View style={[styles.total, frameColors(theme)]} accessible accessibilityLabel={`${coinTotal} 青禾币已入账`}
        accessibilityHint="建筑折算与金库转入的合计">
        <Icon name="coin" size={19} color={theme.gold} />
        <Text style={[styles.rewardValue, { color: theme.gold }]}>{coinTotal}</Text>
        <Text style={[styles.copy, { color: theme.muted }]}>青禾币</Text>
      </View>
      <View style={[styles.total, frameColors(theme)]} accessible
        accessibilityLabel={`${record.pointsReward} 积分，${pointStatus}`} accessibilityHint="赛季积分可在积分页面查看">
        <Icon name={record.pointsPending ? 'calendar' : 'sprout'} size={19} color={theme.green} />
        <Text style={[styles.rewardValue, { color: theme.green }]}>{record.pointsReward ? pointTotal : '0'}</Text>
        <Text style={[styles.copy, { color: theme.muted }]}>{record.pointsReward ? pointTitle : '积分未达档'}</Text>
      </View>
    </View>
  );
}

function RewardBreakdown({ record }: { record: SeasonRecord }) {
  const theme = useSeasonColors();
  const lines = [
    { label: '建筑折算', amount: count(record.buildingCoins), badge: record.budgetMet ? '预算达标 ×1.2' : undefined },
    { label: '金库转入', amount: count(record.vaultCoins) },
    { label: '最高等级', amount: `Lv${record.highestLevel}` },
    { label: '等级分布', amount: record.levelCounts.flatMap((total, index) => total ? [`Lv${index + 1} ×${total}`] : []).join(' · ') },
  ];
  return (
    <SeasonDisclosure title="奖励明细">
      {lines.map(({ label, amount, badge }) => <View key={label} style={[styles.detailLine, { borderColor: theme.border }]}>
        <View style={styles.flex}>
          <Text style={[styles.copy, { color: theme.muted }]}>{label}</Text>
          {badge ? <Text style={[styles.copy, { color: theme.gold }]}>{badge}</Text> : null}
        </View>
        <Text style={[styles.scoreLabel, styles.amount, { color: theme.text }]}>{amount}</Text>
      </View>)}
    </SeasonDisclosure>
  );
}

function SeasonDisclosure({ title, badge, children }: PropsWithChildren<{ title: string; badge?: string }>) {
  const theme = useSeasonColors();
  const [open, setOpen] = useState(false);
  return (
    <View style={[styles.disclosure, frameColors(theme)]}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }}
        accessibilityLabel={badge ? `${title} ${badge}` : title}
        accessibilityHint={open ? '收起说明' : '展开说明'}
        onPress={() => setOpen(!open)} style={({ pressed }) => [styles.disclosureButton, pressed && styles.pressed]}>
        <Text style={[styles.scoreLabel, styles.flex, { color: theme.text }]}>{title}{badge
          ? <Text style={{ color: theme.gold }}>  {badge}</Text> : null}</Text>
        <Icon name={open ? 'down' : 'right'} size={16} color={theme.green} />
      </Pressable>
      {open ? <View style={styles.disclosureBody}>{children}</View> : null}
    </View>
  );
}

function PhotoPreview({ record, mode }: { record: SeasonRecord; mode: Mode }) {
  return <View style={styles.photoPreview} importantForAccessibility="no-hide-descendants">
    <SeasonPhoto record={record} mode={mode} preview />
  </View>;
}

function photoPosition(rect: Rect, zIndex: number): ImageStyle {
  return {
    position: 'absolute', left: `${rect.x / WORLD.width * 100}%`, top: `${rect.y / WORLD.height * 100}%`,
    width: `${rect.width / WORLD.width * 100}%`, height: `${rect.height / WORLD.height * 100}%`, zIndex,
  };
}

function SeasonPhoto({ record, mode, preview = false }: { record: SeasonRecord; mode: Mode; preview?: boolean }) {
  return (
    <View style={styles.photo} accessible={!preview} accessibilityRole={preview ? undefined : 'image'}
      accessibilityLabel={preview ? undefined : `${monthTitle(record.season)}校园合影，${record.buildingCount} 栋楼`}
      accessibilityHint={preview ? undefined : '建筑按结算时的等级和位置展示'} testID={preview ? undefined : 'campus-season-photo'}>
      <Image source={GROUND[mode]} style={styles.ground} resizeMode="stretch" fadeDuration={0} accessibilityIgnoresInvertColors />
      {SCENERY.map((item, index) => <Image key={index} source={item[mode]} resizeMode="stretch" fadeDuration={0}
        accessibilityIgnoresInvertColors style={photoPosition(item.rect, objectZ(item.y))} />)}
      {record.buildings.map(building => {
        const art = BUILDING_ART[building.family][building.level - 1];
        const depth = objectZ(siteOf(building.tile).footY);
        const key = `${building.tile.x},${building.tile.y}`;
        return [
          <Image key={key} source={art[mode]} resizeMode="stretch" fadeDuration={0}
            accessibilityIgnoresInvertColors style={photoPosition(placeBuildingBox(building, art.box[mode]), depth)} />,
          ...art.parts.map((part, index) => <Image key={`${key}-${index}`} source={part[mode]} resizeMode="stretch" fadeDuration={0}
            accessibilityIgnoresInvertColors style={photoPosition(placeBuildingBox(building, part.box[mode]), depth)} />),
        ];
      })}
    </View>
  );
}

function frameColors(theme: ReturnType<typeof useSeasonColors>) {
  return { backgroundColor: theme.surface, borderColor: theme.border };
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  pressed: { opacity: 0.74 },
  title: { fontSize: typography.body, fontWeight: '700', flexShrink: 1 },
  heroTitle: { fontSize: typography.heading, fontWeight: '800' },
  heading: { fontSize: typography.body, fontWeight: '800' },
  score: { fontSize: typography.title, fontWeight: '800', flexShrink: 1 },
  scoreLabel: { fontSize: typography.caption, fontWeight: '700' },
  copy: { fontSize: typography.caption, fontWeight: '500' },
  current: {
    flexDirection: 'row', alignItems: 'center', gap: spacing.sm, padding: spacing.sm,
    borderRadius: radius.md, borderWidth: 1,
  },
  ticket: {
    flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 54,
    paddingVertical: spacing.xs, paddingHorizontal: spacing.sm, borderWidth: 1, borderRadius: radius.md,
  },
  stamp: { width: 36, height: 36, borderRadius: radius.sm, justifyContent: 'center', alignItems: 'center' },
  hero: { borderWidth: 1, borderRadius: radius.lg, overflow: 'hidden' },
  heroCaption: { flexDirection: 'row', alignItems: 'center', paddingLeft: spacing.sm, minHeight: 66 },
  heroMascot: { width: 76, height: 76, marginTop: -22 },
  archive: { borderWidth: 1, borderRadius: radius.md, padding: spacing.xs, overflow: 'hidden' },
  recordButton: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, minHeight: 48, paddingHorizontal: spacing.xs },
  archiveDetail: { gap: spacing.sm, paddingTop: spacing.xs },
  empty: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, padding: spacing.sm, borderRadius: radius.md, borderWidth: 1 },
  photoPreview: { height: 123, justifyContent: 'center', overflow: 'hidden', borderRadius: radius.sm },
  photo: { width: '100%', aspectRatio: WORLD.width / WORLD.height, flexShrink: 0, overflow: 'hidden', borderRadius: radius.sm },
  ground: { width: '100%', height: '100%' },
  totals: { flexDirection: 'row', gap: spacing.sm },
  total: {
    flex: 1, alignItems: 'center', justifyContent: 'center', gap: 2, padding: spacing.xs,
    minHeight: 79, borderRadius: radius.md, borderWidth: 1,
  },
  rewardValue: { fontSize: typography.title, fontWeight: '800', textAlign: 'center' },
  primary: {
    minHeight: 46, padding: spacing.sm, borderRadius: radius.md, flexDirection: 'row',
    justifyContent: 'center', alignItems: 'center', gap: spacing.xs,
  },
  disclosure: { borderWidth: 1, borderRadius: radius.md },
  disclosureButton: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: spacing.sm, gap: spacing.xs, minHeight: 44 },
  disclosureBody: { paddingHorizontal: spacing.sm, paddingBottom: spacing.xs },
  detailLine: { flexDirection: 'row', gap: spacing.xs, paddingVertical: spacing.xs, borderTopWidth: StyleSheet.hairlineWidth },
  amount: { flexShrink: 1, textAlign: 'right' },
  tiers: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  tier: { flexGrow: 1, alignItems: 'center', borderRadius: radius.sm, padding: spacing.xs },
  tierTitle: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  ruleText: { paddingBottom: spacing.xs },
});
