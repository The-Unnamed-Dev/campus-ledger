import { ComponentRef, PropsWithChildren, ReactNode, RefObject, useEffect } from 'react';
import {
  AccessibilityInfo,
  findNodeHandle,
  KeyboardAvoidingView,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import LinearGradient from 'react-native-linear-gradient';
import { SafeAreaView } from 'react-native-safe-area-context';
import { colors, font, radius, spacing, typography } from '../theme/tokens';
import { useReminderGate } from '../reminders/presentationGate';

// 底部弹层：Android 返回键、遮罩关闭、视图模态与关闭后焦点返回。
export function Sheet({
  visible,
  title,
  onClose,
  closable = true,
  returnFocus,
  footer,
  blocksReminders = true,
  children,
}: PropsWithChildren<{
  visible: boolean;
  title: string;
  onClose: () => void;
  closable?: boolean;
  returnFocus?: RefObject<ComponentRef<typeof Pressable> | null>;
  footer?: ReactNode;
  blocksReminders?: boolean;
}>) {
  useReminderGate('overlay', blocksReminders && visible);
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
      {/* edge-to-edge 下 adjustResize 不再缩小窗口，Android 也需按键盘高度整体上移弹层 */}
      <KeyboardAvoidingView behavior="padding" style={styles.scrim}>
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
            <ScrollView
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={styles.body}
              style={styles.flex}
            >
              {children}
            </ScrollView>
            {footer ? <View style={styles.footer}>{footer}</View> : null}
            <SafeAreaView edges={['bottom']} />
          </View>
        </LinearGradient>
      </KeyboardAvoidingView>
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
    marginTop: 10,
    marginBottom: 12,
  },
  title: {
    color: colors.text,
    fontSize: typography.heading,
    fontWeight: '700',
    fontFamily: font,
    paddingHorizontal: 18,
    marginBottom: spacing.sm,
  },
  body: { paddingHorizontal: 18, paddingBottom: 24, gap: spacing.md },
  footer: { paddingHorizontal: 18, paddingBottom: spacing.md },
});
