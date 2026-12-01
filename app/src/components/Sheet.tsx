import { ComponentRef, PropsWithChildren, ReactNode, RefObject, useEffect } from 'react';
import {
  AccessibilityInfo,
  type DimensionValue,
  findNodeHandle,
  KeyboardAvoidingView,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import Animated from 'react-native-reanimated';
import { useModalMotion } from '../motion/primitives';
import LinearGradient from 'react-native-linear-gradient';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useHomeAppearance } from '../theme/homeAppearance';
import { darkHomeColors, lightHomeColors } from '../theme/homeColors';
import { useSettingsAppearance } from '../theme/settingsAppearance';
import { colors, font, radius, spacing, typography } from '../theme/tokens';
import { useReminderGate } from '../reminders/presentationGate';

const AnimatedBackdrop = Animated.createAnimatedComponent(Pressable);

// 底部弹层：Android 返回键、遮罩关闭、视图模态与关闭后焦点返回。
export function Sheet({
  visible,
  title,
  onClose,
  closable = true,
  returnFocus,
  contentKey,
  footer,
  height,
  blocksReminders = true,
  appearance,
  children,
}: PropsWithChildren<{
  visible: boolean;
  title: string;
  onClose: () => void;
  closable?: boolean;
  returnFocus?: RefObject<ComponentRef<typeof Pressable> | null>;
  contentKey?: string;
  footer?: ReactNode;
  height?: DimensionValue;
  blocksReminders?: boolean;
  appearance?: 'homeSettings';
}>) {
  const { appearance: homeAppearance } = useHomeAppearance();
  const { appearance: settingsAppearance } = useSettingsAppearance();
  const settings = appearance === 'homeSettings' || settingsAppearance !== undefined;
  const light = settings && (settingsAppearance ?? homeAppearance) === 'light';
  const settingsGradient = light
    ? [lightHomeColors.surface, lightHomeColors.backgroundEnd]
    : [darkHomeColors.settingsBackground, darkHomeColors.settingsBackground];
  const { present, panelStyle, backdropStyle, onShow } = useModalMotion(visible);
  // 退出动画期间弹层仍在屏上，提醒浮层须等它完全移除后再出现。
  useReminderGate('overlay', blocksReminders && present);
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
      visible={present}
      onShow={onShow}
      transparent
      animationType="none"
      statusBarTranslucent
      onRequestClose={closable ? onClose : () => {}}
    >
      {/* edge-to-edge 下 adjustResize 不再缩小窗口，Android 也需按键盘高度整体上移弹层 */}
      <KeyboardAvoidingView behavior="padding" style={styles.scrim} pointerEvents={visible ? 'auto' : 'none'} accessibilityElementsHidden={!visible} importantForAccessibility={visible ? 'auto' : 'no-hide-descendants'}>
        <AnimatedBackdrop
          style={[StyleSheet.absoluteFill, styles.backdrop, backdropStyle]}
          accessibilityRole="button"
          accessibilityLabel="关闭弹层" accessibilityHint="关闭当前弹层"
          accessibilityState={{ disabled: !closable }}
          disabled={!closable}
          onPress={closable ? onClose : undefined}
        />
        <Animated.View style={[styles.sheet, height !== undefined && { height }, light && styles.lightSheet, panelStyle]}>
          <LinearGradient
            colors={settings ? settingsGradient : [colors.surfaceHigh, colors.background]}
            style={StyleSheet.absoluteFill}
            pointerEvents="none"
          />
          <View accessibilityViewIsModal style={[styles.content, height !== undefined && styles.fill]}>
            <View style={[styles.grab, light && styles.lightGrab]} />
            <Text accessibilityRole="header" style={[styles.title, light && styles.lightTitle]}>
              {title}
            </Text>
            <ScrollView
              key={contentKey}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={styles.body}
              style={height === undefined ? styles.flex : styles.fill}
            >
              {children}
            </ScrollView>
            {footer ? <View style={styles.footer}>{footer}</View> : null}
            <SafeAreaView edges={['bottom']} />
          </View>
        </Animated.View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  scrim: { flex: 1, justifyContent: 'flex-end' },
  backdrop: { backgroundColor: colors.scrim },
  sheet: {
    maxHeight: '90%',
    borderTopLeftRadius: radius.sheet,
    borderTopRightRadius: radius.sheet,
    borderWidth: 1.5,
    borderBottomWidth: 0,
    borderColor: colors.primary,
    overflow: 'hidden',
  },
  content: { maxHeight: '100%' },
  fill: { flex: 1 },
  lightSheet: { borderColor: lightHomeColors.goldBorder },
  lightGrab: { backgroundColor: lightHomeColors.border },
  lightTitle: { color: lightHomeColors.text },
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
