import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { colors, radius, spacing, typography } from '../theme/tokens';
import { RootStackParamList } from '../navigation/RootNavigator';

type HomeNav = NativeStackNavigationProp<RootStackParamList, 'SkeletonHome'>;

interface Props {
  navigation: HomeNav;
}

export function SkeletonHomeScreen({ navigation }: Props) {
  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
    >
      <Text style={styles.title}>骨架测试 · 首页</Text>
      <Text style={styles.caption}>
        此页面仅用于验证导航骨架的进入、返回与参数传递，不是业务页面。
      </Text>
      <Pressable
        style={({ pressed }) => [styles.button, pressed && styles.buttonPressed]}
        onPress={() => navigation.navigate('SkeletonDetail', { sampleId: 'sample-001' })}
        accessibilityRole="button"
        accessibilityLabel="进入骨架测试详情页"
        accessibilityHint="打开详情页并传入测试参数"
      >
        <Text style={styles.buttonText}>进入详情页</Text>
      </Pressable>
      <View style={styles.tokenNote}>
        <Text style={styles.tokenNoteText}>页面样式全部来自主题令牌（占位值）</Text>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
  content: { padding: spacing.lg, gap: spacing.md },
  title: { color: colors.text, fontSize: typography.title, fontWeight: '600' },
  caption: { color: colors.textSecondary, fontSize: typography.caption, lineHeight: 20 },
  button: {
    backgroundColor: colors.primary,
    borderRadius: radius.md,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.lg,
    alignItems: 'center',
  },
  buttonPressed: { opacity: 0.85 },
  buttonText: { color: colors.onPrimary, fontSize: typography.body },
  tokenNote: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderRadius: radius.sm,
    borderWidth: 1,
    padding: spacing.md,
  },
  tokenNoteText: { color: colors.textSecondary, fontSize: typography.caption },
});
