// 楼的图鉴：11 种楼 × Lv1～Lv5 的样子与解锁进度（#144）。
// 进度按校园里现有的楼统计：某种楼最高到了几级，就解锁到几级；没解锁的显示剪影。
// 同学图鉴随同学入住（#131/#132）一起做。
import { ComponentRef, RefObject } from 'react';
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';
import { Sheet } from '../components/Sheet';
import { useHomeAppearance } from '../theme/homeAppearance';
import { lightHomeColors } from '../theme/homeColors';
import { colors, radius, spacing, typography } from '../theme/tokens';
import { BUILDING_ART } from './campusArt';
import { FAMILY_ART } from './campusLayout';
import type { Building, Family } from './campus';

export const LEVELS = [1, 2, 3, 4, 5] as const;

/** 每种楼解锁到了几级（0 表示还没有这种楼）。 */
export function unlockedLevels(buildings: Pick<Building, 'family' | 'level'>[]) {
  const top = Object.fromEntries(Object.keys(FAMILY_ART).map(family => [family, 0])) as Record<Family, number>;
  for (const item of buildings) top[item.family] = Math.max(top[item.family], item.level);
  return top;
}

export function CampusAlbum({ visible, buildings, onClose, returnFocus }: {
  visible: boolean;
  buildings: Pick<Building, 'family' | 'level'>[];
  onClose: () => void;
  returnFocus?: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const light = useHomeAppearance().appearance === 'light';
  const top = unlockedLevels(buildings);
  const families = Object.keys(FAMILY_ART) as Family[];
  const total = families.length * LEVELS.length;
  const got = families.reduce((sum, family) => sum + top[family], 0);
  const text = light ? styles.lightText : null, muted = light ? styles.lightMuted : null;
  return (
    <Sheet visible={visible} title="楼的图鉴" onClose={onClose} returnFocus={returnFocus} appearance="homeSettings">
      <Text style={[styles.progress, text]} testID="album-progress">{`已解锁 ${got} / ${total}`}</Text>
      <Text style={[styles.hint, muted]}>按校园里现有的楼统计：某种楼最高到了几级，就解锁到几级。</Text>
      {families.map(family => (
        <View key={family} style={styles.row}>
          <Text style={[styles.family, text]}>{FAMILY_ART[family].name}</Text>
          <View style={styles.cells}>
            {LEVELS.map(level => {
              const open = top[family] >= level;
              const name = FAMILY_ART[family].names[level - 1];
              return (
                <View key={level} style={styles.cell} accessible accessibilityHint={open ? '已解锁' : '合成升到这一级后解锁'}
                  accessibilityLabel={open ? `${FAMILY_ART[family].name} Lv${level}：${name}` : `${FAMILY_ART[family].name} Lv${level}：未解锁`}
                  testID={`album-${family}-${level}-${open ? 'open' : 'locked'}`}>
                  <View style={[styles.thumb, light && styles.lightThumb]}>
                    <Image source={BUILDING_ART[family][level - 1].day} resizeMode="contain" fadeDuration={0} accessibilityIgnoresInvertColors
                      style={[styles.image, !open && (light ? styles.lockedLight : styles.locked)]} />
                  </View>
                  <Text style={[styles.level, muted]} numberOfLines={1}>{open ? name : `Lv${level}`}</Text>
                </View>
              );
            })}
          </View>
        </View>
      ))}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  progress: { color: colors.text, fontSize: typography.body, fontWeight: '700' },
  hint: { color: colors.textSecondary, fontSize: typography.caption, marginTop: 2, marginBottom: spacing.sm },
  row: { marginTop: spacing.sm },
  family: { color: colors.text, fontSize: typography.label, fontWeight: '700', marginBottom: 4 },
  cells: { flexDirection: 'row', gap: 6 },
  cell: { flex: 1, alignItems: 'center' },
  thumb: { width: '100%', aspectRatio: 1, borderRadius: radius.sm, backgroundColor: 'rgba(255,255,255,0.06)', padding: 3 },
  lightThumb: { backgroundColor: lightHomeColors.surfaceMuted },
  image: { width: '100%', height: '100%' },
  // 未解锁：整张图染成一个颜色，只剩剪影
  locked: { tintColor: '#5A6080' },
  lockedLight: { tintColor: '#B9AE97' },
  level: { color: colors.textSecondary, fontSize: 10, marginTop: 2 },
  lightText: { color: lightHomeColors.text },
  lightMuted: { color: lightHomeColors.muted },
});
