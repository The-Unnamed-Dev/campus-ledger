import { Image, StyleSheet, Text, View } from 'react-native';
import xiaoheReward from '../assets/xiaohe-reward.png';
import { Button } from '../components/AccountUI';
import { Sheet } from '../components/Sheet';
import { useHomeAppearance } from '../theme/homeAppearance';
import { lightHomeColors } from '../theme/homeColors';
import { colors, radius, spacing, typography } from '../theme/tokens';

export function TaskRewardSheet({ points, onClose }: { points: string; onClose: () => void }) {
  const { appearance } = useHomeAppearance();
  const light = appearance === 'light';
  const bubbleColors = light
    ? { backgroundColor: lightHomeColors.sceneBubble, borderColor: lightHomeColors.gold }
    : { backgroundColor: colors.bubble, borderColor: colors.bubbleEdge };
  const textColor = light ? lightHomeColors.text : colors.bubbleInk;

  return (
    <Sheet visible title="积分到账" onClose={onClose} appearance="homeSettings"
      footer={<Button title="知道了" colorScheme={appearance} onPress={onClose} />}>
      <View style={styles.row}>
        <Image source={xiaoheReward} resizeMode="contain" accessibilityIgnoresInvertColors
          accessible={false} importantForAccessibility="no" style={styles.avatar} />
        <View style={[styles.bubble, bubbleColors]}>
          <View style={[styles.tail, bubbleColors]} />
          <Text accessibilityLiveRegion="polite" style={[styles.message, { color: textColor }]}>
            {`任务达成，+${points} 积分！`}
          </Text>
        </View>
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  avatar: { width: 72, height: 72 },
  bubble: {
    flex: 1, paddingHorizontal: spacing.md, paddingVertical: spacing.md,
    borderRadius: radius.lg, borderWidth: 1,
  },
  tail: {
    position: 'absolute', top: '50%', left: -6, marginTop: -5, width: 10, height: 10,
    borderLeftWidth: 1, borderBottomWidth: 1, transform: [{ rotate: '45deg' }],
  },
  message: { fontSize: typography.heading, fontWeight: '700' },
});
