import { MotionPressable } from '../motion/primitives';
import { ComponentProps, PropsWithChildren, ReactNode, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  type StyleProp,
  StyleSheet,
  Text,
  TextInput,
  TextInputProps,
  View,
  type ViewStyle,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import LinearGradient from 'react-native-linear-gradient';
import type { HomeAppearance } from '../theme/homeAppearance';
import { darkHomeColors, lightHomeColors } from '../theme/homeColors';
import { useSettingsAppearance } from '../theme/settingsAppearance';
import { colors, radius, spacing, typography } from '../theme/tokens';

type ButtonTone = 'primary' | 'secondary' | 'danger';
type ButtonPalette = {
  gradient: [string, string];
  border: string;
  text: string;
};

const primaryButtonPalette: ButtonPalette = {
  gradient: [colors.primaryHigh, colors.primary],
  border: colors.primaryLow,
  text: colors.onPrimary,
};
const buttonPalettes: Record<HomeAppearance, Record<ButtonTone, ButtonPalette>> = {
  dark: {
    primary: primaryButtonPalette,
    secondary: {
      gradient: [colors.surfaceHigh, colors.surface],
      border: colors.borderHigh,
      text: colors.text,
    },
    danger: {
      gradient: [colors.danger, colors.dangerFill],
      border: colors.dangerLow,
      text: colors.bubble,
    },
  },
  light: {
    primary: primaryButtonPalette,
    secondary: {
      gradient: [lightHomeColors.surface, lightHomeColors.surfaceMuted],
      border: lightHomeColors.border,
      text: lightHomeColors.text,
    },
    danger: {
      gradient: [lightHomeColors.surface, lightHomeColors.surface],
      border: lightHomeColors.danger,
      text: lightHomeColors.danger,
    },
  },
};
const settingsButtonGradients: Record<HomeAppearance, Partial<Record<ButtonTone, [string, string]>>> = {
  dark: {
    secondary: [darkHomeColors.settingsButton, darkHomeColors.settingsButton],
    danger: [darkHomeColors.dangerSurfaceHigh, colors.dangerLow],
  },
  light: {
    secondary: [lightHomeColors.surface, lightHomeColors.background],
  },
};

export function Page({
  title,
  solid = false,
  topInset = false,
  scrollRef,
  children,
}: PropsWithChildren<{
  title?: string; solid?: boolean; topInset?: boolean; scrollRef?: ComponentProps<typeof ScrollView>['ref'];
}>) {
  const { palette } = useSettingsAppearance();
  const content = (
    <SafeAreaView edges={topInset ? ['top', 'bottom', 'left', 'right'] : ['bottom', 'left', 'right']} style={ui.flex}>
      <KeyboardAvoidingView
        behavior="padding"
        style={ui.flex}
      >
        <ScrollView
          ref={scrollRef}
          contentContainerStyle={ui.page}
          keyboardShouldPersistTaps="handled"
        >
          {title ? (
            <Text accessibilityRole="header" style={[ui.title, { color: palette.text }]}>
              {title}
            </Text>
          ) : null}
          {children}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
  if (solid) return <View style={[ui.flex, { backgroundColor: palette.background }]}>{content}</View>;
  return (
    <LinearGradient colors={[palette.surface, palette.background, palette.backgroundDeep]} style={ui.flex}>
      {content}
    </LinearGradient>
  );
}
export function Panel({
  children,
  paper = false,
  solid = false,
  style,
}: PropsWithChildren<{ paper?: boolean; solid?: boolean; style?: StyleProp<ViewStyle> }>) {
  const { appearance, palette } = useSettingsAppearance();
  const panelStyle = [
    ui.panel,
    appearance && { backgroundColor: palette.surface, borderColor: palette.border, shadowColor: palette.shadow },
    paper && ui.paper,
    style,
  ];

  if (solid) return <View style={panelStyle}>{children}</View>;

  return (
    <LinearGradient
      colors={
        paper
          ? [colors.paper, colors.paper]
          : [palette.surfaceHigh, palette.surface]
      }
      style={panelStyle}
    >
      {children}
    </LinearGradient>
  );
}
export function Button({
  title,
  onPress,
  busy = false,
  disabled = false,
  dimWhenDisabled = true,
  secondary = false,
  danger = false,
  grow = false,
  fillHeight = false,
  compact = false,
  thinShadow = false,
  solid = false,
  colorScheme,
  appearance,
  ref,
}: {
  title: string;
  onPress: () => void;
  busy?: boolean;
  disabled?: boolean;
  dimWhenDisabled?: boolean;
  secondary?: boolean;
  danger?: boolean;
  grow?: boolean;
  fillHeight?: boolean;
  compact?: boolean;
  thinShadow?: boolean;
  solid?: boolean;
  colorScheme?: HomeAppearance;
  appearance?: 'settings';
  ref?: ComponentProps<typeof Pressable>['ref'];
}) {
  const { appearance: inherited, palette: inheritedPalette } = useSettingsAppearance();
  const scheme = colorScheme ?? inherited ?? 'dark';
  const settings = appearance === 'settings';
  const tone = danger ? 'danger' : secondary ? 'secondary' : 'primary';
  const palette = buttonPalettes[scheme][tone];
  const edge = { borderColor: inherited && secondary && !danger ? inheritedPalette.borderHigh : palette.border };
  const shadow = settings && danger ? darkHomeColors.dangerShadow : edge.borderColor;
  const gradient = settings || inherited
    ? settingsButtonGradients[scheme][tone] ?? palette.gradient
    : palette.gradient;
  const faceStyle = [
    ui.button,
    edge,
    fillHeight && ui.buttonFillHeight,
    settings && grow && ui.settingsRowButtonFill,
    compact && ui.compactButton,
    compact && ui.compactButtonRadius,
  ];
  const faceContent = (
    <>
      {busy ? <ActivityIndicator color={palette.text} /> : null}
      <Text style={[ui.buttonText, compact && ui.compactButtonText, fillHeight && ui.centeredButtonText, { color: palette.text }]}>
        {title}
      </Text>
    </>
  );
  return (
    <MotionPressable
      ref={ref}
      onPress={onPress}
      disabled={disabled || busy}
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityHint={busy ? '正在处理，请等待' : undefined}
      accessibilityState={{ disabled: disabled || busy, busy }}
      style={[
        ui.buttonOuter,
        { backgroundColor: shadow, borderBottomColor: shadow },
        (settings || compact || thinShadow) && ui.thinButtonShadow,
        compact && ui.compactButtonRadius,
        grow && ui.grow,
        (busy || (disabled && dimWhenDisabled)) && ui.disabled,
      ]}
    >
      {solid ? (
        <View style={[faceStyle, { backgroundColor: gradient[0] }]}>{faceContent}</View>
      ) : (
        <LinearGradient colors={gradient} style={faceStyle}>{faceContent}</LinearGradient>
      )}
    </MotionPressable>
  );
}
export function Field({
  label,
  error,
  secret = false,
  prefix,
  action,
  hint,
  colorScheme,
  ...props
}: TextInputProps & {
  label: string;
  error?: string;
  secret?: boolean;
  prefix?: string;
  action?: ReactNode;
  hint?: string;
  colorScheme?: HomeAppearance;
}) {
  const [visible, setVisible] = useState(false);
  const { appearance, palette } = useSettingsAppearance();
  const light = (colorScheme ?? appearance) === 'light';
  return (
    <View style={ui.field}>
      <View style={ui.labelRow}>
        <Text style={[ui.label, light && ui.lightLabel]}>{label}</Text>
        {hint ? <Text style={[ui.hint, light && { color: lightHomeColors.muted }]}>{hint}</Text> : null}
      </View>
      <View style={[ui.inputRow, appearance && { backgroundColor: palette.backgroundDeep, borderColor: palette.borderHigh }, light && ui.lightInputRow, !!error && (light ? ui.lightInputError : ui.inputError)]}>
        {prefix ? (
          <View
            style={[ui.prefix, light && { borderRightColor: lightHomeColors.border }]}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
          >
            <Text style={[ui.prefixText, light && ui.lightLabel]}>{prefix}</Text>
          </View>
        ) : null}
        <TextInput
          {...props}
          accessibilityLabel={label}
          accessibilityHint={error}
          placeholderTextColor={light ? lightHomeColors.muted : colors.muted}
          secureTextEntry={secret && !visible}
          autoCapitalize={props.autoCapitalize ?? 'none'}
          autoCorrect={props.autoCorrect ?? false}
          style={[ui.input, light && ui.lightInput]}
        />
        {action}
        {secret ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${visible ? '隐藏' : '显示'}${label}`}
            accessibilityHint={
              visible ? '将密码内容隐藏' : '在屏幕上显示密码内容'
            }
            onPress={() => setVisible(!visible)}
            style={ui.reveal}
          >
            <Text style={[ui.revealText, light && { color: lightHomeColors.gold }]}>{visible ? '隐藏' : '显示'}</Text>
          </Pressable>
        ) : null}
      </View>
      {error ? (
        <Text accessibilityRole="alert" style={[ui.error, light && ui.lightFieldError]}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}
export function FieldAction({
  title,
  accessibilityLabel,
  accessibilityHint,
  onPress,
  busy = false,
  disabled = false,
}: {
  title: string;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  onPress: () => void;
  busy?: boolean;
  disabled?: boolean;
}) {
  const { palette } = useSettingsAppearance();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? title}
      accessibilityHint={accessibilityHint ?? '点击执行此操作'}
      accessibilityState={{ disabled: disabled || busy, busy }}
      onPress={onPress}
      disabled={disabled || busy}
      style={({ pressed }) => [
        ui.fieldAction,
        { borderLeftColor: palette.borderHigh },
        (disabled || busy) && ui.disabled,
        pressed && ui.pressed,
      ]}
    >
      {busy ? (
        <ActivityIndicator size="small" color={palette.text} />
      ) : (
        <Text style={[ui.fieldActionText, { color: palette.primary }]}>{title}</Text>
      )}
    </Pressable>
  );
}

export function Feedback({
  text,
  error = false,
  colorScheme,
}: {
  text?: string;
  error?: boolean;
  colorScheme?: HomeAppearance;
}) {
  const { appearance } = useSettingsAppearance();
  const light = (colorScheme ?? appearance) === 'light';
  return text ? (
    <View style={[ui.feedback, light && ui.lightFeedback]}>
      <Text
        accessibilityRole={error ? 'alert' : 'text'}
        accessibilityLiveRegion="polite"
        style={[
          error ? ui.error : ui.caption,
          light && (error ? ui.lightFeedbackError : ui.lightFeedbackText),
        ]}
      >
        {text}
      </Text>
    </View>
  ) : null;
}
export function Link({
  title,
  onPress,
}: {
  title: string;
  onPress: () => void;
}) {
  const { palette } = useSettingsAppearance();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityHint="打开对应页面"
      onPress={onPress}
      style={ui.linkButton}
    >
      <Text style={[ui.link, { color: palette.primary }]}>{title}</Text>
    </Pressable>
  );
}
export const ui = StyleSheet.create({
  flex: { flex: 1 },
  page: {
    flexGrow: 1,
    padding: spacing.md,
    paddingTop: spacing.lg,
    gap: spacing.md,
    width: '100%',
    maxWidth: 560,
    alignSelf: 'center',
  },
  title: { color: colors.text, fontSize: typography.title, fontWeight: '700' },
  panel: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.lg,
    padding: spacing.md,
    gap: spacing.md,
    borderBottomWidth: 4,
    shadowColor: colors.shadow,
    shadowOpacity: 0.45,
    shadowOffset: { width: 0, height: 4 },
    shadowRadius: 0,
    elevation: 3,
  },
  paper: { backgroundColor: colors.paper },
  grow: { flex: 1 },
  buttonOuter: {
    borderRadius: radius.md,
    borderBottomWidth: 3,
    overflow: 'hidden',
  },
  button: {
    minHeight: 46,
    padding: spacing.sm,
    paddingHorizontal: spacing.md,
    borderWidth: 2,
    borderRadius: radius.md,
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'center',
    alignItems: 'center',
  },
  buttonText: {
    fontSize: typography.form,
    fontWeight: '700',
    flexShrink: 1,
  },
  buttonFillHeight: { flexGrow: 1 },
  centeredButtonText: { textAlign: 'center' },
  lightFeedback: { borderColor: lightHomeColors.goldBorder },
  lightFeedbackError: { color: lightHomeColors.danger },
  lightFeedbackText: { color: lightHomeColors.textSecondary },
  thinButtonShadow: { borderBottomWidth: 2 },
  compactButtonRadius: { borderRadius: radius.sm },
  compactButton: { minHeight: 42, paddingVertical: spacing.xs, paddingHorizontal: spacing.sm, borderWidth: 1.5 },
  compactButtonText: { fontSize: typography.caption },
  settingsRowButtonFill: { flexGrow: 1, minHeight: 43, paddingVertical: spacing.xs },
  pressed: { transform: [{ translateY: 2 }] },
  disabled: { opacity: 0.5 },
  textAction: { minHeight: 36, justifyContent: 'center', paddingHorizontal: spacing.xs },
  textActionLabel: { fontSize: typography.label, fontWeight: '600' },
  field: { gap: spacing.sm },
  labelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  label: { color: colors.textSecondary, fontSize: typography.label },
  lightLabel: { color: lightHomeColors.textSecondary },
  lightInputRow: { backgroundColor: lightHomeColors.surface, borderColor: lightHomeColors.border },
  lightInput: { color: lightHomeColors.text },
  lightInputError: { borderColor: lightHomeColors.danger },
  lightFieldError: { color: lightHomeColors.danger },
  hint: { color: colors.muted, fontSize: typography.caption },
  inputRow: {
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.borderHigh,
    backgroundColor: colors.backgroundDeep,
    flexDirection: 'row',
    alignItems: 'center',
  },
  input: {
    flex: 1,
    minHeight: 46,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    color: colors.text,
    fontSize: typography.body,
  },
  inputError: { borderColor: colors.danger },
  prefix: {
    minHeight: 46,
    paddingHorizontal: spacing.sm,
    justifyContent: 'center',
    borderRightWidth: 1,
    borderRightColor: colors.borderHigh,
  },
  prefixText: { color: colors.textSecondary, fontSize: typography.body },
  fieldAction: {
    minHeight: 44,
    minWidth: 88,
    paddingHorizontal: spacing.sm,
    alignItems: 'center',
    justifyContent: 'center',
    borderLeftWidth: 1,
    borderLeftColor: colors.borderHigh,
  },
  fieldActionText: {
    color: colors.primary,
    fontSize: typography.form,
    fontWeight: '700',
  },
  reveal: {
    minHeight: 48,
    minWidth: 52,
    justifyContent: 'center',
    padding: spacing.sm,
  },
  link: {
    color: colors.primary,
    fontSize: typography.caption,
    textDecorationLine: 'underline',
  },
  revealText: { color: colors.primary, fontSize: typography.caption },
  linkButton: {
    minHeight: 48,
    justifyContent: 'center',
    alignItems: 'center',
    padding: spacing.sm,
  },
  error: { color: colors.danger, fontSize: typography.caption, lineHeight: 22 },
  caption: {
    color: colors.textSecondary,
    fontSize: typography.caption,
    lineHeight: 23,
  },
  feedback: {
    padding: spacing.sm,
    borderLeftWidth: 3,
    borderColor: colors.primary,
  },
  avatar: {
    width: 88,
    height: 88,
    borderRadius: radius.round,
    borderWidth: 3,
    borderColor: colors.primary,
    backgroundColor: colors.surfaceHigh,
  },
  avatarEmpty: { alignItems: 'center', justifyContent: 'center' },
  avatarText: { color: colors.primary, fontSize: 30, fontWeight: '700' },
  heading: {
    color: colors.text,
    fontSize: typography.heading,
    fontWeight: '700',
  },
});
