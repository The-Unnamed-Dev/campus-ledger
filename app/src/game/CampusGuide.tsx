import { ComponentRef, RefObject } from 'react';
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';
import xiaohe from '../assets/xiaohe.jpg';
import { Button } from '../components/AccountUI';
import { Sheet } from '../components/Sheet';
import { useHomeAppearance } from '../theme/homeAppearance';
import { darkHomeColors, lightHomeColors } from '../theme/homeColors';
import { colors, radius, spacing, typography } from '../theme/tokens';

export function CampusGuide({ title, message, xiaoheDetail, primary, onPrimary, onClose, canSkip, returnFocus }: {
  title: string;
  message: string;
  xiaoheDetail?: string;
  primary?: string;
  onPrimary?: () => void;
  onClose: () => void;
  canSkip?: boolean;
  returnFocus: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const { appearance } = useHomeAppearance();
  const light = appearance === 'light';
  const palette = light ? lightHomeColors : darkHomeColors;
  return (
    <Sheet visible title={title} appearance="homeSettings" onClose={onClose} returnFocus={returnFocus}
      closeInHeader={!!xiaoheDetail}>
      {xiaoheDetail ? (
        <View style={[styles.note, { backgroundColor: palette.surface, borderColor: palette.border }]}>
          <Image source={xiaohe} style={styles.mascot} accessible={false} accessibilityIgnoresInvertColors />
          <View style={styles.words}>
            <Text style={[styles.message, light && styles.lightMessage]}>{message}</Text>
            <Text style={[styles.detail, light && styles.lightDetail]}>{xiaoheDetail}</Text>
          </View>
        </View>
      ) : <Text style={[styles.message, light && styles.lightMessage]}>{message}</Text>}
      {primary && onPrimary ? <Button title={primary} colorScheme={appearance} compact={!!xiaoheDetail} onPress={onPrimary} /> : null}
      {canSkip ? <Button title="跳过引导" colorScheme={appearance} secondary onPress={onClose} /> : null}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  message: { color: colors.text, fontSize: typography.body },
  lightMessage: { color: lightHomeColors.text },
  note: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm, padding: 12,
    borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md },
  mascot: { width: 44, height: 44, borderRadius: radius.round },
  words: { flex: 1, gap: spacing.xs },
  detail: { fontSize: typography.caption, color: colors.textSecondary },
  lightDetail: { color: lightHomeColors.textSecondary },
});
