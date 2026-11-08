// 来源：Demo v0.1（文档仓库 9521df7），quest.css。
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
  paperInk: '#2C2A52',
  success: '#6BD48D',
  warning: '#FFDC7D',
  danger: '#FF9A92',
  dangerFill: '#DC544C',
  shadow: '#0A0828',
  transparent: 'transparent',
} as const;

export const typography = {
  title: 24,
  heading: 18,
  body: 16,
  caption: 14,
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
  round: 100,
} as const;
