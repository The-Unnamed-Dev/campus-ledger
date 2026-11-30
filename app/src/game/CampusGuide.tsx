import { ComponentRef, RefObject } from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';
import { Button } from '../components/AccountUI';
import { Sheet } from '../components/Sheet';
import { useHomeAppearance } from '../theme/homeAppearance';
import { lightHomeColors } from '../theme/homeColors';
import { colors, typography } from '../theme/tokens';

export function CampusGuide({ title, message, primary, onPrimary, onClose, canSkip, returnFocus }: {
  title: string;
  message: string;
  primary?: string;
  onPrimary?: () => void;
  onClose: () => void;
  canSkip?: boolean;
  returnFocus: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const { appearance } = useHomeAppearance();
  return (
    <Sheet visible title={title} appearance="homeSettings" onClose={onClose} returnFocus={returnFocus}>
      <Text style={[styles.message, appearance === 'light' && styles.lightMessage]}>{message}</Text>
      {primary && onPrimary ? <Button title={primary} colorScheme={appearance} onPress={onPrimary} /> : null}
      {canSkip ? <Button title="跳过引导" colorScheme={appearance} secondary onPress={onClose} /> : null}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  message: { color: colors.text, fontSize: typography.body },
  lightMessage: { color: lightHomeColors.text },
});
