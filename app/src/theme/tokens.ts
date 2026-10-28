// 骨架占位令牌：以下取值仅为搭建视觉结构所用，未与 PRD 定稿对齐；
// 定稿后在原位替换，业务组件不得绕过令牌直接写死色值。
export const colors = {
  background: '#FFFFFF',
  surface: '#F5F6F7',
  text: '#111111',
  textSecondary: '#5F6368',
  primary: '#1A73E8',
  onPrimary: '#FFFFFF',
  border: '#DADCE0',
  success: '#188038',
  warning: '#B26A00',
  danger: '#C5221F',
} as const;

export const typography = {
  title: 22,
  body: 16,
  caption: 13,
} as const;

export const spacing = {
  xs: 4,
  sm: 8,
  md: 16,
  lg: 24,
} as const;

export const radius = {
  sm: 4,
  md: 8,
} as const;
