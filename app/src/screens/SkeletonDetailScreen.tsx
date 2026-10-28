import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { RouteProp } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { colors, radius, spacing, typography } from '../theme/tokens';
import { RootStackParamList } from '../navigation/RootNavigator';

type DetailNav = NativeStackNavigationProp<RootStackParamList, 'SkeletonDetail'>;
type DetailRoute = RouteProp<RootStackParamList, 'SkeletonDetail'>;

interface Props {
  navigation: DetailNav;
  route: DetailRoute;
}

export function SkeletonDetailScreen({ navigation, route }: Props) {
  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
    >
      <Text style={styles.title}>骨架测试 · 详情</Text>
      <View style={styles.paramBox}>
        <Text style={styles.paramLabel}>收到的测试参数 sampleId：</Text>
        <Text style={styles.paramValue} testID="sample-id-value">
          {route.params.sampleId}
        </Text>
      </View>
      <Pressable
        style={({ pressed }) => [styles.button, pressed && styles.buttonPressed]}
        onPress={() => navigation.goBack()}
        accessibilityRole="button"
        accessibilityLabel="返回骨架测试首页"
        accessibilityHint="返回上一页"
      >
        <Text style={styles.buttonText}>返回首页</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
  content: { padding: spacing.lg, gap: spacing.md },
  title: { color: colors.text, fontSize: typography.title, fontWeight: '600' },
  paramBox: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderRadius: radius.md,
    borderWidth: 1,
    padding: spacing.md,
    gap: spacing.xs,
  },
  paramLabel: { color: colors.textSecondary, fontSize: typography.caption },
  paramValue: { color: colors.text, fontSize: typography.body, fontWeight: '600' },
  button: {
    backgroundColor: colors.primary,
    borderRadius: radius.md,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.lg,
    alignItems: 'center',
  },
  buttonPressed: { opacity: 0.85 },
  buttonText: { color: colors.onPrimary, fontSize: typography.body },
});
