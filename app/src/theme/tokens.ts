// 来源：Demo v0.3（文档仓库 2913fff）quest.css。界面照搬原型，色值只在此定义。
export const colors = {
  background: '#252452',
  backgroundDeep: '#1C1B42',
  surface: '#2F2D66',
  surfaceHigh: '#383676',
  text: '#F6F4FF',
  textSecondary: '#C6C3EE',
  muted: '#918EC8',
  border: '#4A4892',
  borderHigh: '#5D5BAB',
  primary: '#F5C34E',
  primaryHigh: '#FFDC7D',
  primaryLow: '#B9840F',
  onPrimary: '#2B1F3D',
  paper: '#F4EFE1',
  paperSecondary: '#E8E1CD',
  paperInk: '#2C2A52',
  paperMuted: '#8A8573',
  success: '#6BD48D',
  successFill: '#3FB36B',
  successHigh: '#8FF0AB',
  successEdge: '#3C9F63',
  successTint: 'rgba(107, 212, 141, 0.16)',
  warning: '#FFDC7D',
  danger: '#FF9A92',
  dangerText: '#FF8F86',
  dangerFill: '#DC544C',
  dangerLow: '#9C3029',
  dangerTint: 'rgba(220, 84, 76, 0.2)',
  dangerPanel: 'rgba(220, 84, 76, 0.16)',
  info: '#4B8FF0',
  infoHigh: '#79BBFF',
  infoLow: '#2F5FC4',
  flameFill: '#FF9A3C',
  flameEdge: '#FFCF6B',
  shadow: '#0A0828',
  scrim: 'rgba(8, 7, 25, 0.6)',
  barTrack: '#17163A',
  barEdge: '#12112F',
  tabBar: '#23214F',
  tabBarDeep: '#1A1940',
  bubble: '#FFFFFF',
  bubbleEdge: '#D9D4FF',
  bubbleInk: '#23214A',
  focus: '#FFDC7D',
  transparent: 'transparent',
  // 图表专用：SVG 属性无法走样式表，色值仍集中在此，避免页面内写死。
  chartGrid: 'rgba(255, 255, 255, 0.07)',
  chartAxis: 'rgba(255, 255, 255, 0.4)',
  chartBarMuted: 'rgba(245, 195, 78, 0.42)',
  chartDotEdge: '#2C2A62',
  primaryTint: 'rgba(245, 195, 78, 0.18)',
  selectionTint: 'rgba(245, 195, 78, 0.1)',
} as const;

// 字体回退开关：当前使用 Android 系统字体。以后要恢复 PRD 的 Fredoka，
// 把下面改成 'Fredoka' 即可（字体资源已放在 android/app/src/main/assets/fonts）。
export const font: string | undefined = undefined;

export const typography = {
  title: 24,
  headline: 20,
  heading: 18,
  body: 16,
  form: 15,
  caption: 14,
  label: 12.5,
  small: 12,
  chip: 11.5,
  stat: 26,
  big: 34,
} as const;

export const spacing = {
  xs: 4,
  sm: 8,
  md: 16,
  lg: 24,
  xl: 32,
} as const;

export const radius = {
  sm: 8,
  md: 12,
  lg: 16,
  sheet: 24,
  round: 100,
} as const;
