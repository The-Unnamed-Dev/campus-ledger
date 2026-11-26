/**
 * 管理端设计令牌。
 *
 * 来源：管理端是 Web 工具，不复用 `app/` 的移动端令牌（ADR-03 §2.1 第 3 条：
 * 两套前端不共享样式令牌）。这里的值只在此处定义一次，组件通过 antd 的
 * ConfigProvider theme token 使用，不在 JSX 里写死色值（admin/AGENTS.md §3）。
 *
 * 取值沿用管理页原有的墨绿主色，保持与被取代的内联页视觉连续。
 */
export const tokens = {
  colorPrimary: '#184f3b',
  colorPrimaryHover: '#1f6a4e',
  colorSuccess: '#3c9f63',
  colorWarning: '#b9840f',
  colorError: '#c0392b',
  colorInfo: '#2f5fc4',
  colorBgLayout: '#f6f8f3',
  colorBorder: '#c8d6ca',
  colorText: '#182923',
  colorTextSecondary: '#485e54',
  borderRadius: 6,
} as const;

/** 页面级的间距与宽度，避免各组件各写一套。 */
export const layout = {
  contentMaxWidth: 1180,
  gutter: 24,
} as const;
