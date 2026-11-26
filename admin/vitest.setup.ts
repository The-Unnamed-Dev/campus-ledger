import '@testing-library/jest-dom/vitest';

/**
 * jsdom 缺少 matchMedia，antd 的响应式栅格与 Drawer 会直接调用它。
 * 这里补一个最小实现：管理端不使用真实媒体查询断点，只需不抛异常。
 */
if (!window.matchMedia) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}

/**
 * antd 6 的部分组件会调用 ResizeObserver（Table 的滚动测量、Drawer 的尺寸监听）。
 * jsdom 不实现它，缺了会让组件在测试里抛错而不是渲染。
 */
if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  } as unknown as typeof ResizeObserver;
}
