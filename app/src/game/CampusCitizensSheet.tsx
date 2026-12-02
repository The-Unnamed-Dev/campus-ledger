import { ComponentRef, RefObject, useState } from 'react';
import { Image, Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { Button, Feedback } from '../components/AccountUI';
import { Icon } from '../components/Icon';
import { Sheet } from '../components/Sheet';
import { useHomeAppearance } from '../theme/homeAppearance';
import { darkHomeColors, lightHomeColors } from '../theme/homeColors';
import { colors, radius, spacing, typography } from '../theme/tokens';
import { Ability, Building, CampusSnapshot, Citizen, CitizenAction, citizenAbilities } from './campus';
import { BUILDING_ART } from './campusArt';
import { FAMILY_ART } from './campusLayout';
import { primaryAbility, slotsOf } from './gameRules';
import { CitizenPortrait } from './Walker';
import { citizenKid } from './walkers';

type Props = {
  campus: CampusSnapshot;
  stale: boolean;
  busy: boolean;
  pending: CitizenAction | null;
  feedback?: { message: string; error: boolean };
  onAction: (action?: CitizenAction) => Promise<boolean>;
  onRefresh: () => void;
  onClose: () => void;
  returnFocus: RefObject<ComponentRef<typeof Pressable> | null>;
};

const abilityKeys = Object.keys(citizenAbilities) as Ability[];
const moods = { happy: '开心', neutral: '平静', unhappy: '不开心' } as const;

function useAppearance() {
  const { appearance } = useHomeAppearance();
  return appearance === 'light' ? {
    appearance, text: lightHomeColors.text, detail: lightHomeColors.textSecondary,
    border: lightHomeColors.border, surface: lightHomeColors.surface, tint: lightHomeColors.surfaceMuted,
    accent: lightHomeColors.success, portrait: lightHomeColors.budgetPanel,
  } : {
    appearance, text: colors.text, detail: colors.textSecondary,
    border: darkHomeColors.border, surface: darkHomeColors.surface, tint: darkHomeColors.settingsSelected,
    accent: colors.successHigh, portrait: darkHomeColors.settingsSelected,
  };
}

function Portrait({ citizen, large }: { citizen: Citizen; large?: boolean }) {
  const palette = useAppearance();
  return (
    <View style={[styles.portrait, large && styles.largePortrait, { backgroundColor: palette.portrait }]}
      importantForAccessibility="no-hide-descendants">
      <CitizenPortrait kid={citizenKid(citizen.templateKey)} />
    </View>
  );
}

function buildingName(building: Building) {
  return `${FAMILY_ART[building.family].names[building.level - 1]} · Lv${building.level}`;
}

function CitizenCard({ citizen, building, doubleColumn, open }: {
  citizen: Citizen; building?: Building; doubleColumn: boolean; open: () => void;
}) {
  const { text, detail, border, surface, tint, portrait } = useAppearance();
  const state = citizen.status === 'visitor' ? citizen.personality : building ? buildingName(building) : '待业';
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`${citizen.name}，${state}，查看档案`}
      accessibilityHint="查看能力、喜欢的楼和当前状态"
      onPress={open} style={({ pressed }) => [styles.illustratedCard, doubleColumn && styles.half,
        { backgroundColor: pressed ? tint : surface, borderColor: border }]}>
      <View style={[styles.portraitStage, { backgroundColor: citizen.status === 'visitor' ? portrait : tint }]}>
        <Portrait citizen={citizen} large />
      </View>
      <View style={styles.cardLine}>
        <View style={styles.grow}>
          <Text style={[styles.name, { color: text }]}>{citizen.name}</Text>
          <Text style={[styles.detail, { color: detail }]}>{state}</Text>
        </View>
        <Icon name="right" size={14} color={detail} />
      </View>
    </Pressable>
  );
}

function CitizenSection({ title, citizens, buildings, empty, doubleColumn, onOpen }: {
  title: string; citizens: Citizen[]; buildings: Building[]; empty: string; doubleColumn: boolean;
  onOpen: (id: string) => void;
}) {
  const { text, detail, border } = useAppearance();
  return (
    <View style={styles.section}>
      <View style={styles.sectionHeading}>
        <Text accessibilityRole="header" style={[styles.name, { color: text }]}>{title}</Text>
        <Text style={[styles.count, { color: detail }]}>{citizens.length} 人</Text>
      </View>
      {citizens.length ? (
        <View style={styles.grid}>
          {citizens.map(citizen => (
            <CitizenCard key={citizen.id} citizen={citizen} doubleColumn={doubleColumn}
              building={buildings.find(entry => entry.id === citizen.buildingId)} open={() => onOpen(citizen.id)} />
          ))}
        </View>
      ) : <Text style={[styles.empty, { color: detail, borderColor: border }]}>{empty}</Text>}
    </View>
  );
}

function BuildingThumbnail({ family, level, small }: { family: Building['family']; level: number; small?: boolean }) {
  const { appearance, tint } = useAppearance();
  const mode = appearance === 'light' ? 'day' : 'night';
  return (
    <View style={[styles.jobThumb, small && styles.smallThumb, { backgroundColor: tint }]}
      importantForAccessibility="no-hide-descendants">
      <Image source={BUILDING_ART[family][level - 1][mode]} resizeMode="contain" fadeDuration={0}
        accessibilityIgnoresInvertColors style={small ? styles.smallArt : styles.jobArt} />
    </View>
  );
}

const abilitySteps = [1, 2, 3, 4, 5];

function Profile({ citizen, building }: { citizen: Citizen; building?: Building }) {
  const { text, detail, border, surface, tint, accent } = useAppearance();
  return (
    <>
      <View style={[styles.profileCard, { borderColor: border, backgroundColor: surface }]}>
        <View style={styles.profileHead}>
          <Portrait citizen={citizen} large />
          <View style={styles.grow}>
            <Text style={[styles.name, { color: text }]}>
              {citizen.status === 'visitor' ? '今日访客' : building ? `在${buildingName(building)}工作` : '已入住 · 待业'}
            </Text>
            <Text style={[styles.detail, { color: detail }]}>{citizen.personality}</Text>
          </View>
        </View>
        {citizen.lines[0] ? (
          <Text style={[styles.quote, { color: detail, borderColor: border }]}>「{citizen.lines[0]}」</Text>
        ) : null}
        <View style={[styles.profileDetail, { borderColor: border }]}>
          <BuildingThumbnail family={citizen.favoriteFamily} level={1} small />
          <View style={styles.grow}>
            <Text style={[styles.jobMeta, { color: detail }]}>喜欢的楼</Text>
            <Text style={[styles.fact, { color: text }]}>{FAMILY_ART[citizen.favoriteFamily].name}</Text>
          </View>
        </View>
        {building && citizen.mood && citizen.matchScore ? (
          <View style={[styles.profileDetail, { borderColor: border }]}>
            <BuildingThumbnail family={building.family} level={building.level} small />
            <Text style={[styles.detail, styles.grow, { color: detail }]}>
              当前岗位匹配 {citizen.matchScore}/5 · 心情{moods[citizen.mood]}
            </Text>
          </View>
        ) : null}
      </View>
      <View style={styles.section}>
        <Text accessibilityRole="header" style={[styles.name, { color: text }]}>能力</Text>
        <View style={[styles.skills, { backgroundColor: surface, borderColor: border }]}>
          {abilityKeys.map(key => (
            <View key={key} accessible accessibilityLabel={`${citizenAbilities[key]} ${citizen.abilities[key]}，满分 5`}
              accessibilityHint="同学能力评分" style={styles.skill}>
              <Text style={[styles.detail, { color: detail }]}>{citizenAbilities[key]}</Text>
              <View style={styles.track} importantForAccessibility="no-hide-descendants">
                {abilitySteps.map(step => (
                  <View key={step} style={[styles.segment, { backgroundColor: step <= citizen.abilities[key] ? accent : tint }]} />
                ))}
              </View>
              <Text style={[styles.count, { color: text }]}>{citizen.abilities[key]}/5</Text>
            </View>
          ))}
        </View>
      </View>
    </>
  );
}

function JobGrid({ campus, jobs, citizen, blocked, doubleColumn, onChoose }: {
  campus: CampusSnapshot; jobs: Building[]; citizen: Citizen; blocked: boolean; doubleColumn: boolean;
  onChoose: (id: string) => void;
}) {
  const { text, detail, border, surface, tint, accent } = useAppearance();
  return (
    <View style={styles.grid}>
      {jobs.map(item => {
        const ability = primaryAbility[item.family];
        const match = citizen.abilities[ability];
        const name = FAMILY_ART[item.family].names[item.level - 1];
        const label = buildingName(item);
        const vacancies = slotsOf(item.level) - item.staff.length;
        const sharesName = campus.buildings.some(other => other.id !== item.id && buildingName(other) === label);
        const location = `第 ${item.tile.y + 1} 排第 ${item.tile.x + 1} 格`;
        return (
          <Pressable key={item.id} accessibilityRole="button" accessibilityState={{ disabled: blocked }}
            accessibilityLabel={`派到${label}，${sharesName ? `${location}，` : ''}空岗 ${vacancies} 个，${citizenAbilities[ability]}匹配 ${match}/5`}
            accessibilityHint="把同学安排到这个空岗位" disabled={blocked} onPress={() => onChoose(item.id)}
            style={({ pressed }) => [styles.illustratedCard, doubleColumn && styles.half,
              { backgroundColor: pressed ? tint : surface, borderColor: border }, blocked && styles.pressed]}>
            <BuildingThumbnail family={item.family} level={item.level} />
            <View style={styles.cardLine}>
              <View style={styles.grow}>
                <Text style={[styles.jobName, { color: text }]}>
                  {name}{' '}<Text style={[styles.jobLevel, { color: detail }]}>Lv{item.level}</Text>
                </Text>
                <Text style={[styles.jobMeta, { color: detail }]}>空岗 {vacancies} 个</Text>
              </View>
              <View style={styles.jobMatch}>
                <Text style={[styles.jobMeta, { color: detail }]}>{citizenAbilities[ability]}</Text>
                <Text style={[styles.jobScore, { color: match >= 4 ? accent : text }]}>
                  {match}<Text style={[styles.jobLevel, { color: detail }]}>/5</Text>
                </Text>
              </View>
            </View>
            {sharesName ? <Text style={[styles.jobMeta, { color: detail }]}>{location}</Text> : null}
          </Pressable>
        );
      })}
    </View>
  );
}

export function CampusCitizensSheet({ campus, stale, busy, pending, feedback, onAction, onRefresh, onClose, returnFocus }: Props) {
  const { appearance, accent, border, detail } = useAppearance();
  const { width, fontScale } = useWindowDimensions();
  const doubleColumn = width >= 330 && fontScale <= 1.25;
  const [selectedId, setSelectedId] = useState<string>();
  const [choosingJob, setChoosingJob] = useState(false);
  const selected = campus.citizens.find(item => item.id === selectedId);
  const choosing = !!selected && selected.status === 'resident' && choosingJob;
  const occupied = campus.buildings.find(item => item.id === selected?.buildingId);
  const visitors = campus.citizens.filter(item => item.status === 'visitor');
  const residents = campus.citizens.filter(item => item.status === 'resident');
  const blocked = busy || stale || pending !== null;
  const availableJobs = selected && campus.buildings
    .filter(item => item.id !== selected.buildingId && item.staff.length < slotsOf(item.level))
    .sort((a, b) => selected.abilities[primaryAbility[b.family]] - selected.abilities[primaryAbility[a.family]]);
  const goBack = () => {
    if (choosing) setChoosingJob(false);
    else if (selectedId) setSelectedId(undefined);
    else onClose();
  };
  const submit = async (action?: CitizenAction) => {
    if (await onAction(action)) setChoosingJob(false);
  };
  const shownFeedback = choosing && !feedback?.error ? undefined : feedback;
  const profileAction = selected && !choosing ? selected.status === 'visitor' ? (
    <Button title="邀请入住" colorScheme={appearance} compact busy={busy && !pending} disabled={blocked}
      onPress={() => { submit({ kind: 'invite', id: selected.id }); }} />
  ) : (
    <Button title={occupied ? '更换岗位' : '安排工作'} colorScheme={appearance} compact disabled={blocked}
      onPress={() => setChoosingJob(true)} />
  ) : null;

  return (
    <Sheet visible title={choosing ? `为${selected.name}${occupied ? '换岗' : '选岗位'}` : selected?.name ?? '校园同学'} appearance="homeSettings"
      onClose={onClose} closable={!busy} returnFocus={returnFocus}
      closeInHeader back={selectedId ? { title: choosing ? '返回档案' : '返回同学列表', onPress: goBack } : undefined}
      contentKey={choosing ? 'jobs' : selected?.id ?? 'list'} footer={profileAction}>
      {shownFeedback && !shownFeedback.error && !stale ? (
        <View style={styles.success}>
          <Icon name="check" size={16} color={accent} />
          <Text accessibilityLiveRegion="polite" style={[styles.fact, { color: accent }]}>{shownFeedback.message}</Text>
        </View>
      ) : <Feedback text={shownFeedback?.message ?? (stale ? '校园尚未同步，请刷新后继续' : '')}
        error={shownFeedback?.error ?? stale} colorScheme={appearance} />}
      {pending ? <Button title="重试原操作" colorScheme={appearance} compact busy={busy} onPress={() => { submit(); }} /> : null}
      {stale ? <Button title="刷新校园" colorScheme={appearance} compact secondary disabled={busy} onPress={onRefresh} /> : null}
      {choosing ? (
        <>
          {occupied ? <Text style={[styles.detail, { color: detail }]}>当前岗位 · {buildingName(occupied)}</Text> : null}
          {availableJobs?.length ? (
            <JobGrid campus={campus} jobs={availableJobs} citizen={selected} blocked={blocked} doubleColumn={doubleColumn}
              onChoose={id => { submit({ kind: 'job', id: selected.id, buildingId: id }); }} />
          ) : (
            <Text style={[styles.empty, { color: detail, borderColor: border }]}>
              {campus.buildings.length ? '其他楼暂时没有空岗位。' : '先记一笔盖楼，就能给同学安排工作。'}
            </Text>
          )}
          {occupied ? <Button title="离开当前岗位" colorScheme={appearance} compact secondary disabled={blocked}
            onPress={() => { submit({ kind: 'job', id: selected.id, buildingId: null }); }} /> : null}
        </>
      ) : selected ? <Profile citizen={selected} building={occupied} /> : (
        <>
          {selectedId ? <Text style={[styles.detail, { color: detail }]}>这位访客已离开校园。</Text> : null}
          <CitizenSection title="今日来访" citizens={visitors} buildings={campus.buildings}
            empty="今天暂时没有访客。" doubleColumn={doubleColumn} onOpen={setSelectedId} />
          <CitizenSection title="已入住" citizens={residents} buildings={campus.buildings}
            empty="还没有同学入住。" doubleColumn={doubleColumn} onOpen={setSelectedId} />
        </>
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  section: { gap: spacing.sm },
  sectionHeading: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: spacing.sm },
  count: { minWidth: 24, fontSize: typography.caption, fontWeight: '600', fontVariant: ['tabular-nums'], textAlign: 'right' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', rowGap: spacing.sm, justifyContent: 'space-between' },
  illustratedCard: { width: '100%', borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, padding: spacing.sm, gap: 6 },
  half: { width: '48.5%' },
  cardLine: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.xs },
  portraitStage: { height: 64, alignItems: 'center', justifyContent: 'center', borderRadius: radius.sm },
  empty: { fontSize: typography.caption, borderTopWidth: StyleSheet.hairlineWidth, paddingVertical: spacing.sm },
  profileCard: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.lg, padding: 12, gap: spacing.sm },
  profileHead: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  profileDetail: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: spacing.sm },
  portrait: { width: 44, height: 44, borderRadius: radius.round, overflow: 'hidden' },
  largePortrait: { width: 60, height: 60 },
  grow: { flex: 1, minWidth: 0, gap: 2 },
  name: { fontSize: typography.body, fontWeight: '700' },
  detail: { fontSize: typography.caption },
  fact: { fontSize: typography.caption, fontWeight: '600', flexShrink: 1 },
  quote: { fontSize: typography.caption, borderLeftWidth: 2, marginTop: spacing.xs, paddingLeft: spacing.sm },
  success: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  skills: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, paddingHorizontal: 12,
    paddingVertical: spacing.sm, gap: spacing.xs },
  skill: { flexDirection: 'row', gap: spacing.sm, alignItems: 'center' },
  track: { flex: 1, flexDirection: 'row', gap: spacing.xs },
  segment: { flex: 1, height: 5, borderRadius: radius.round },
  jobThumb: { height: 70, borderRadius: radius.sm, alignItems: 'center', justifyContent: 'center' },
  jobArt: { width: '100%', maxWidth: 104, height: 64 },
  smallThumb: { width: 36, height: 36, borderRadius: radius.sm },
  smallArt: { width: 30, height: 30 },
  jobName: { fontSize: typography.form, fontWeight: '700' },
  jobLevel: { fontSize: typography.small, fontWeight: '500' },
  jobMeta: { fontSize: typography.small },
  jobMatch: { alignItems: 'flex-end' },
  jobScore: { fontSize: typography.body, fontWeight: '700', fontVariant: ['tabular-nums'] },
  pressed: { opacity: 0.75 },
});
