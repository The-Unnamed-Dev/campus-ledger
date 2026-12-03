import { useCallback, useEffect, useRef, useState, type ComponentRef, type RefObject } from 'react';
import { Image, Pressable, StyleSheet, Text, View, type ImageStyle } from 'react-native';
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

function useSeasonColors() {
  const { appearance } = useHomeAppearance();
  return appearance === 'light'
    ? { appearance, text: lightHomeColors.text, muted: lightHomeColors.textSecondary, surface: lightHomeColors.surfaceMuted, border: lightHomeColors.border, accent: lightHomeColors.gold }
    : { appearance, text: colors.text, muted: colors.textSecondary, surface: darkHomeColors.surface, border: darkHomeColors.border, accent: colors.primary };
}

export function CampusSeasonsSheet({ campus, onClose, returnFocus }: SheetActions & { campus: CampusSnapshot }) {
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
    setSelected(undefined);
    setCursor(null);
    load();
    return () => {
      inFlight.current?.abort();
      inFlight.current = null;
    };
  }, [load, state.userId]);

  return (
    <Sheet visible title="校史馆" appearance="homeSettings" onClose={onClose} returnFocus={returnFocus}>
      <View style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.border }]}>
        <Text accessibilityRole="header" style={[styles.title, { color: theme.text }]}>本月进度</Text>
        <Text style={[styles.score, { color: theme.accent }]}>{campus.seasonScore} 成绩分</Text>
        <Text style={[styles.copy, { color: theme.muted }]}>{monthTitle(campus.season)} · {campus.buildings.length} 栋楼</Text>
        <Text style={[styles.copy, { color: theme.muted }]}>达到 30 / 100 / 250 分，月末分别奖励 10 / 20 / 40 积分。</Text>
        <Text style={[styles.copy, { color: theme.muted }]}>设有月预算且月末实际支出未超额时，建筑折算青禾币 ×1.2。</Text>
      </View>
      <Text accessibilityRole="header" style={[styles.heading, { color: theme.text }]}>往期赛季</Text>
      {phase === 'ready' && records.length === 0
        ? <Text style={[styles.copy, { color: theme.muted }]}>还没有结算记录。有建筑的赛季结束后，合影会收录在这里。</Text> : null}
      {records.map(record => {
        const expanded = selected === record.season;
        return (
          <View key={record.season} style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.border }]}>
            <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
              accessibilityLabel={`${monthTitle(record.season)} · ${record.score} 成绩分 · ${record.buildingCount} 栋楼`}
              accessibilityHint={expanded ? '收起本季合影与结算明细' : '展开本季合影与结算明细'}
              onPress={() => setSelected(expanded ? undefined : record.season)} style={styles.recordButton}>
              <View style={styles.recordText}>
                <Text style={[styles.title, { color: theme.text }]}>{monthTitle(record.season)}</Text>
                <Text style={[styles.copy, { color: theme.muted }]}>{record.score} 成绩分 · {record.buildingCount} 栋楼</Text>
              </View>
              <Text style={[styles.action, { color: theme.accent }]}>{expanded ? '收起' : '看合影'}</Text>
            </Pressable>
            {expanded ? <><SeasonPhoto record={record} mode={theme.appearance === 'light' ? 'day' : 'night'} /><SeasonStats record={record} /></> : null}
          </View>
        );
      })}
      {phase === 'loading' ? <Text accessibilityLiveRegion="polite" style={[styles.copy, { color: theme.muted }]}>正在读取赛季记录…</Text> : null}
      {phase === 'error' ? <>
        <Feedback colorScheme={theme.appearance} text="赛季记录暂时没连上" error />
        <Button title="重试" secondary colorScheme={theme.appearance} onPress={() => load(cursor ?? undefined)} />
      </> : null}
      {phase === 'ready' && cursor ? <Button title="加载更多赛季" secondary colorScheme={theme.appearance} onPress={() => load(cursor)} /> : null}
    </Sheet>
  );
}

export function CampusSeasonResult({ record, onClose, onHistory, returnFocus }: SheetActions & {
  record: SeasonRecord; onHistory: () => void;
}) {
  const theme = useSeasonColors();
  return (
    <Sheet visible title="赛季结算" appearance="homeSettings" onClose={onClose} returnFocus={returnFocus}>
      <View style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.border }]}>
        <Text accessibilityRole="header" style={[styles.title, { color: theme.text }]}>{monthTitle(record.season)}赛季</Text>
        <Text style={[styles.score, { color: theme.accent }]}>{record.score} 成绩分</Text>
        <SeasonStats record={record} />
      </View>
      <Button title="前往校史馆" colorScheme={theme.appearance} onPress={onHistory} />
      <Button title="回到校园" secondary colorScheme={theme.appearance} onPress={onClose} />
    </Sheet>
  );
}

function SeasonStats({ record }: { record: SeasonRecord }) {
  const theme = useSeasonColors();
  return (
    <View style={styles.stats}>
      <Text style={[styles.copy, { color: theme.muted }]}>{record.buildingCount} 栋楼 · 最高 Lv{record.highestLevel}</Text>
      <Text style={[styles.copy, { color: theme.muted }]}>
        {record.levelCounts.map((count, index) => count ? `Lv${index + 1} × ${count}` : '').filter(Boolean).join(' · ')}
      </Text>
      <View style={styles.coins}>
        <Icon name="coin" size={16} color={theme.accent} />
        <Text style={[styles.title, { color: theme.accent }]}>+{record.buildingCoins + record.vaultCoins} 青禾币</Text>
      </View>
      <Text style={[styles.copy, { color: theme.muted }]}>
        建筑折算 {record.buildingCoins}{record.budgetMet ? '（含预算达标 ×1.2）' : ''} · 金库转入 {record.vaultCoins}
      </Text>
      <Text style={[styles.copy, { color: theme.muted }]}>
        {record.pointsReward === 0 ? '本季未达到积分奖励档位' : record.pointsPending
          ? `${record.pointsReward} 积分待发放` : `已发放 ${record.pointsReward} 积分`}
      </Text>
    </View>
  );
}

function photoPosition(rect: Rect, zIndex: number): ImageStyle {
  return {
    position: 'absolute', left: `${rect.x / WORLD.width * 100}%`, top: `${rect.y / WORLD.height * 100}%`,
    width: `${rect.width / WORLD.width * 100}%`, height: `${rect.height / WORLD.height * 100}%`, zIndex,
  };
}

function SeasonPhoto({ record, mode }: { record: SeasonRecord; mode: Mode }) {
  return (
    <View style={styles.photo} accessible accessibilityRole="image"
      accessibilityLabel={`${monthTitle(record.season)}校园合影，${record.buildingCount} 栋楼`}
      accessibilityHint="建筑按结算时的等级和位置展示" testID="campus-season-photo">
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

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: radius.lg, padding: spacing.sm, gap: spacing.xs, marginBottom: spacing.sm },
  title: { fontSize: typography.body, fontWeight: '700' },
  heading: { fontSize: typography.body, fontWeight: '700', marginBottom: spacing.sm },
  score: { fontSize: typography.title, fontWeight: '800' },
  copy: { fontSize: typography.caption, lineHeight: 19 },
  recordButton: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.sm, minHeight: 48 },
  recordText: { flex: 1, gap: spacing.xs },
  action: { fontSize: typography.label, fontWeight: '700', flexShrink: 1 },
  stats: { gap: spacing.xs, marginTop: spacing.xs },
  coins: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  photo: { width: '100%', aspectRatio: WORLD.width / WORLD.height, overflow: 'hidden', borderRadius: radius.md },
  ground: { width: '100%', height: '100%' },
});
