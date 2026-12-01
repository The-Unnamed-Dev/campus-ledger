import { ComponentRef, RefObject, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Button, Feedback } from '../components/AccountUI';
import { Icon } from '../components/Icon';
import { Sheet } from '../components/Sheet';
import { useHomeAppearance } from '../theme/homeAppearance';
import { darkHomeColors, lightHomeColors } from '../theme/homeColors';
import { colors, radius, spacing, typography } from '../theme/tokens';
import { Ability, Building, CampusSnapshot, Citizen, CitizenAction, citizenAbilities } from './campus';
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
    accent: lightHomeColors.success,
  } : {
    appearance, text: colors.text, detail: colors.textSecondary,
    border: darkHomeColors.border, surface: darkHomeColors.surface, tint: darkHomeColors.settingsSelected,
    accent: colors.successHigh,
  };
}

function Portrait({ citizen }: { citizen: Citizen }) {
  const palette = useAppearance();
  return (
    <View style={[styles.portrait, { backgroundColor: palette.tint }]} importantForAccessibility="no-hide-descendants">
      <CitizenPortrait kid={citizenKid(citizen.templateKey)} />
    </View>
  );
}

function buildingName(building: Building) {
  return `${FAMILY_ART[building.family].names[building.level - 1]} · Lv${building.level}`;
}

function CitizenRow({ citizen, building, open }: { citizen: Citizen; building?: Building; open: () => void }) {
  const { text, detail, border, surface } = useAppearance();
  const state = citizen.status === 'visitor' ? citizen.personality : building ? buildingName(building) : '待业';
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`${citizen.name}，${state}，查看档案`}
      accessibilityHint="查看能力、喜欢的楼和当前状态"
      onPress={open} style={({ pressed }) => [styles.row, { backgroundColor: surface, borderColor: border }, pressed && styles.pressed]}>
      <Portrait citizen={citizen} />
      <View style={styles.grow}>
        <Text style={[styles.name, { color: text }]}>{citizen.name}</Text>
        <Text style={[styles.detail, { color: detail }]}>{state}</Text>
      </View>
      <Icon name="right" size={18} color={detail} />
    </Pressable>
  );
}

function Profile({ citizen, building }: { citizen: Citizen; building?: Building }) {
  const { text, detail, border, surface, tint, accent } = useAppearance();
  return (
    <>
      <View style={[styles.card, { borderColor: border, backgroundColor: surface }]}>
        <View style={styles.profileHead}>
          <Portrait citizen={citizen} />
          <View style={styles.grow}>
            <Text style={[styles.name, { color: text }]}>{citizen.personality}</Text>
            <Text style={[styles.detail, { color: detail }]}>
              {citizen.status === 'visitor' ? '今日访客' : building ? `在${buildingName(building)}工作` : '已入住 · 待业'}
            </Text>
          </View>
        </View>
        <Text style={[styles.detail, { color: detail }]}>喜欢的楼 · {FAMILY_ART[citizen.favoriteFamily].name}</Text>
        {citizen.mood && citizen.matchScore ? (
          <Text style={[styles.detail, { color: detail }]}>当前岗位匹配 {citizen.matchScore}/5 · 心情{moods[citizen.mood]}</Text>
        ) : null}
        {citizen.lines[0] ? <Text style={[styles.quote, { color: detail }]}>「{citizen.lines[0]}」</Text> : null}
      </View>
      <Text accessibilityRole="header" style={[styles.name, { color: text }]}>能力</Text>
      {abilityKeys.map(key => (
        <View key={key} accessible accessibilityLabel={`${citizenAbilities[key]} ${citizen.abilities[key]}，满分 5`}
          accessibilityHint="同学能力评分" style={styles.skill}>
          <Text style={[styles.detail, { color: detail }]}>{citizenAbilities[key]}</Text>
          <View style={[styles.track, { backgroundColor: tint }]}>
            <View style={[styles.fill, { width: `${citizen.abilities[key] * 20}%`, backgroundColor: accent }]} />
          </View>
          <Text style={[styles.detail, { color: text }]}>{citizen.abilities[key]}/5</Text>
        </View>
      ))}
    </>
  );
}

export function CampusCitizensSheet({ campus, stale, busy, pending, feedback, onAction, onRefresh, onClose, returnFocus }: Props) {
  const { appearance, text, detail, border, surface } = useAppearance();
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

  return (
    <Sheet visible title={choosing ? `为${selected.name}选岗位` : selected?.name ?? '校园同学'} appearance="homeSettings"
      onClose={onClose} closable={!busy} returnFocus={returnFocus}
      contentKey={choosing ? 'jobs' : selected?.id ?? 'list'}>
      {selectedId ? <Button title={choosing ? '返回档案' : '返回同学列表'} colorScheme={appearance} secondary disabled={busy} onPress={goBack} /> : null}
      <Feedback text={feedback?.message ?? (stale ? '校园尚未同步，请刷新后继续' : '')}
        error={feedback?.error ?? stale} colorScheme={appearance} />
      {pending ? <Button title="重试原操作" colorScheme={appearance} busy={busy} onPress={() => { submit(); }} /> : null}
      {stale ? <Button title="刷新校园" colorScheme={appearance} secondary disabled={busy} onPress={onRefresh} /> : null}
      {choosing ? (
        <>
          {!availableJobs?.length ? <Text style={[styles.detail, { color: detail }]}>
            {campus.buildings.length ? '其他楼暂时没有空岗位。' : '先记一笔盖楼，就能给同学安排工作。'}
          </Text> : null}
          {availableJobs?.map(item => {
            const ability = primaryAbility[item.family];
            const match = selected.abilities[ability];
            const label = buildingName(item);
            const slot = `${item.tile.y + 1} 行 ${item.tile.x + 1} 列`;
            return (
              <Pressable key={item.id} accessibilityRole="button" accessibilityState={{ disabled: blocked }}
                accessibilityLabel={`派到${label}，${slot}，${citizenAbilities[ability]}匹配 ${match}/5`}
                accessibilityHint="把同学安排到这个空岗位"
                disabled={blocked} onPress={() => { submit({ kind: 'job', id: selected.id, buildingId: item.id }); }}
                style={({ pressed }) => [styles.row, { backgroundColor: surface, borderColor: border }, pressed && styles.pressed]}>
                <Icon name="home" size={24} color={detail} />
                <View style={styles.grow}>
                  <Text style={[styles.name, { color: text }]}>{label}</Text>
                  <Text style={[styles.detail, { color: detail }]}>{slot} · 空岗 {slotsOf(item.level) - item.staff.length}</Text>
                </View>
                <Text style={[styles.detail, { color: text }]}>{citizenAbilities[ability]} {match}/5</Text>
                <Icon name="right" size={18} color={detail} />
              </Pressable>
            );
          })}
          {occupied ? <Button title="离开当前岗位" colorScheme={appearance} secondary disabled={blocked}
            onPress={() => { submit({ kind: 'job', id: selected.id, buildingId: null }); }} /> : null}
        </>
      ) : selected ? (
        <>
          <Profile citizen={selected} building={occupied} />
          {selected.status === 'visitor' ? (
            <Button title="邀请入住" colorScheme={appearance} busy={busy && !pending} disabled={blocked}
              onPress={() => { submit({ kind: 'invite', id: selected.id }); }} />
          ) : (
            <Button title={occupied ? '更换岗位' : '安排工作'} colorScheme={appearance} disabled={blocked}
              onPress={() => setChoosingJob(true)} />
          )}
        </>
      ) : (
        <>
          {selectedId ? <Text style={[styles.detail, { color: detail }]}>这位访客已离开校园。</Text> : null}
          <Text accessibilityRole="header" style={[styles.name, { color: text }]}>今日来访 · {visitors.length}</Text>
          {visitors.length ? visitors.map(item => <CitizenRow key={item.id} citizen={item} open={() => setSelectedId(item.id)} />) : (
            <Text style={[styles.detail, { color: detail }]}>今天暂时没有访客。</Text>
          )}
          <Text accessibilityRole="header" style={[styles.name, { color: text }]}>已入住 · {residents.length}</Text>
          {residents.length ? residents.map(item => <CitizenRow key={item.id} citizen={item}
            building={campus.buildings.find(entry => entry.id === item.buildingId)} open={() => setSelectedId(item.id)} />) : (
            <Text style={[styles.detail, { color: detail }]}>邀请访客入住后，就能为同学安排工作。</Text>
          )}
        </>
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: radius.md, padding: spacing.md, gap: spacing.sm },
  row: { minHeight: 56, borderWidth: 1, borderRadius: radius.md, padding: spacing.sm, gap: spacing.sm,
    flexDirection: 'row', alignItems: 'center' },
  profileHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  portrait: { width: 44, height: 44, borderRadius: radius.round, overflow: 'hidden' },
  grow: { flex: 1, minWidth: 0, gap: 2 },
  name: { fontSize: typography.body, fontWeight: '700' },
  detail: { fontSize: typography.form },
  quote: { fontSize: typography.form, fontStyle: 'italic' },
  skill: { flexDirection: 'row', gap: spacing.sm, alignItems: 'center' },
  track: { flex: 1, height: 8, borderRadius: radius.round, overflow: 'hidden' },
  fill: { height: '100%', borderRadius: radius.round },
  pressed: { opacity: 0.75 },
});
