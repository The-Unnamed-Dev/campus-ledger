import { createContext, type PropsWithChildren, useContext } from 'react';
import { type HomeAppearance, useHomeAppearance } from './homeAppearance';
import { darkHomeColors, lightHomeColors } from './homeColors';
import { colors } from './tokens';

const SettingsAppearanceContext = createContext<HomeAppearance | undefined>(undefined);

export function SettingsAppearanceProvider({ children }: PropsWithChildren) {
  const { appearance } = useHomeAppearance();
  return <SettingsAppearanceContext.Provider value={appearance}>{children}</SettingsAppearanceContext.Provider>;
}

const settingsColors = {
  dark: {
    ...colors,
    background: darkHomeColors.settingsBackground,
    backgroundDeep: darkHomeColors.backgroundEnd,
    surface: darkHomeColors.surface,
    surfaceHigh: darkHomeColors.settingsSelected,
    border: darkHomeColors.border,
  },
  light: {
    ...colors,
    background: lightHomeColors.background,
    backgroundDeep: lightHomeColors.backgroundEnd,
    surface: lightHomeColors.surface,
    surfaceHigh: lightHomeColors.surfaceMuted,
    text: lightHomeColors.text,
    textSecondary: lightHomeColors.textSecondary,
    muted: lightHomeColors.muted,
    border: lightHomeColors.border,
    borderHigh: lightHomeColors.goldBorder,
    primary: lightHomeColors.gold,
    primaryHigh: lightHomeColors.goldBorder,
    primaryLow: lightHomeColors.goldFill,
    onPrimary: lightHomeColors.onGold,
    chartGrid: lightHomeColors.border,
    chartAxis: lightHomeColors.muted,
    chartBarMuted: lightHomeColors.goldBorder,
    chartDotEdge: lightHomeColors.surface,
    barTrack: lightHomeColors.progressTrack,
    selectionTint: lightHomeColors.surfaceMuted,
    primaryTint: lightHomeColors.budgetPanel,
    warning: lightHomeColors.gold,
    danger: lightHomeColors.danger,
    dangerText: lightHomeColors.danger,
    success: lightHomeColors.success,
    shadow: lightHomeColors.border,
  },
};

export function useSettingsAppearance() {
  const appearance = useContext(SettingsAppearanceContext);
  return { appearance, palette: appearance ? settingsColors[appearance] : colors };
}

export type SettingsPalette = ReturnType<typeof useSettingsAppearance>['palette'];
