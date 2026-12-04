import { colors } from './tokens';

export const darkHomeColors = {
  background: '#353A61',
  backgroundEnd: '#303456',
  surface: '#1D2038',
  border: '#43485F',
  budgetPanel: '#191F4F',
  budgetEdge: colors.borderHigh,
  progressFill: '#7AAFA3',
  // #104：预算条里「计划占用」那一段，暗色下沿用全局警示黄。
  warningFill: '#FFDC7D',
  navInactive: '#9294A3',
  streakFlame: { off: '#ACA8BE', fill: colors.flameFill, edge: colors.flameEdge },
  streakFrame: { edge: '#E279738C', shadow: '#EC635459' },
  settingsBackground: '#353A60',
  settingsButton: '#141C4E',
  settingsSelected: '#222A50',
  dangerSurfaceHigh: '#AC3D35',
  dangerShadow: '#691F1A',
} as const;

export const homeRecordButtonColors = {
  fill: '#52AEB8',
  frame: '#8D6D24',
  edge: '#FFD34D',
} as const;

const cream = '#F8F4E9';

export const lightHomeColors = {
  background: cream,
  backgroundEnd: '#EDE5D2',
  surface: '#FFFDF6',
  surfaceMuted: '#EFEADC',
  text: '#26342D',
  textSecondary: '#45564C',
  muted: '#60685A',
  border: '#CFC1A7',
  gold: '#885611',
  goldBorder: '#AF7F33',
  goldFill: '#F2CF79',
  onGold: '#382A15',
  success: '#236543',
  danger: '#A23641',
  dangerFill: '#BA4E56',
  budgetPanel: '#FAF2DE',
  budgetEdge: '#E0CCA2',
  progressTrack: '#F0EBDF',
  progressFill: homeRecordButtonColors.fill,
  // #104：奶油底上需要更深的琥珀色才能与「已支出」段区分开。
  warningFill: '#C89A3C',
  sceneControl: '#FFFDF6EB',
  sceneBubble: '#FFF8E8EB',
  tabBar: '#F3EDDF',
  streakFlame: { off: '#756F66', fill: colors.flameFill, edge: '#9F440A' },
  streakFrame: { edge: '#B74A487F', shadow: '#CD524840' },
} as const;

export const xiaoheAvatarBorder = {
  light: lightHomeColors.goldBorder,
  dark: colors.bubble,
} as const;
