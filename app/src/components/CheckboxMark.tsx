import { StyleSheet, Text, View } from 'react-native';
import { useSettingsAppearance } from '../theme/settingsAppearance';

export function CheckboxMark({ checked }: { checked: boolean }) {
  const { appearance, palette } = useSettingsAppearance();
  const dark = appearance === 'dark';
  const borderColor = dark ? palette.borderHigh : palette.border;
  const checkedStyle = {
    borderColor: palette.primary,
    backgroundColor: dark ? palette.primary : palette.primaryLow,
  };

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.box, { borderColor }, checked && checkedStyle]}
    >
      {checked ? <Text style={[styles.mark, { color: palette.onPrimary }]}>✓</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  mark: { fontSize: 16, lineHeight: 20 },
});
