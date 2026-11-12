import { ComponentRef, PropsWithChildren, RefObject, useEffect } from 'react';
import {
  AccessibilityInfo,
  findNodeHandle,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import LinearGradient from 'react-native-linear-gradient';
import { SafeAreaView } from 'react-native-safe-area-context';
import { colors, radius, spacing, typography } from '../theme/tokens';

// 底部弹层：Android 返回键、遮罩关闭、视图模态与关闭后焦点返回。
export function Sheet({
  visible,
  title,
  onClose,
  closable = true,
  returnFocus,
  children,
}: PropsWithChildren<{
  visible: boolean;
  title: string;
  onClose: () => void;
  closable?: boolean;
  returnFocus?: RefObject<ComponentRef<typeof Pressable> | null>;
}>) {
  useEffect(
    () => () => {
      if (returnFocus?.current) {
        const handle = findNodeHandle(returnFocus.current);
        if (handle) {
          AccessibilityInfo.setAccessibilityFocus(handle);
        }
      }
    },
    [returnFocus],
  );

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={closable ? onClose : () => {}}
    >
      <View style={styles.scrim}>
        <Pressable
          style={styles.backdrop}
          accessibilityRole="button"
          accessibilityLabel="关闭弹层" accessibilityHint="关闭当前弹层"
          accessibilityState={{ disabled: !closable }}
          disabled={!closable}
          onPress={closable ? onClose : undefined}
        />
        <LinearGradient
          colors={[colors.surfaceHigh, colors.background]}
          style={styles.sheet}
        >
          <View accessibilityViewIsModal style={styles.content}>
            <View style={styles.grab} />
            <Text accessibilityRole="header" style={styles.title}>
              {title}
            </Text>
            <KeyboardAvoidingView
              behavior={Platform.OS === 'ios' ? 'padding' : undefined}
              style={styles.flex}
            >
              <ScrollView
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={styles.body}
              >
                {children}
              </ScrollView>
            </KeyboardAvoidingView>
            <SafeAreaView edges={['bottom']} />
          </View>
        </LinearGradient>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  scrim: { flex: 1, justifyContent: 'flex-end' },
  backdrop: { flex: 1, backgroundColor: colors.scrim },
  sheet: {
    maxHeight: '90%',
    borderTopLeftRadius: radius.sheet,
    borderTopRightRadius: radius.sheet,
    borderTopWidth: 2,
    borderTopColor: colors.primary,
  },
  content: { maxHeight: '100%' },
  flex: { flexGrow: 0, flexShrink: 1 },
  grab: {
    width: 40,
    height: 4,
    borderRadius: radius.sm,
    backgroundColor: colors.borderHigh,
    alignSelf: 'center',
    marginTop: spacing.sm,
    marginBottom: spacing.md,
  },
  title: {
    color: colors.text,
    fontSize: typography.heading,
    fontWeight: '700',
    paddingHorizontal: spacing.md + spacing.xs,
    marginBottom: spacing.sm,
  },
  body: { paddingHorizontal: spacing.md + spacing.xs, paddingBottom: spacing.md, gap: spacing.md },
});
