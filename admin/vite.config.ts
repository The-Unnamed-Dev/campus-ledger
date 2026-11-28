import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

/**
 * 管理端构建与测试配置（vite build + vitest）。
 *
 * base 用相对路径：产物要能被反向代理挂在同源下的任意子路径（ADR-03 §2.2），
 * 写死绝对路径会让子路径部署加载不到资源。
 *
 * 产物落在 dist/，由 scripts/verify-build.mjs 校验入口与资源是否齐全。
 */
export default defineConfig({
  base: './',
  plugins: [react()],
  // 本地人工验收：开发服务器把 /auth、/admin、/announcements 代理到本机后端，
  // 使管理端与 API 同源（ADR-03 §2.2）。后端没有 CORS，不代理就登录不了。
  // 目标端口可用 ADMIN_DEV_API 覆盖，默认与本仓库 server 的 PORT 一致。
  server: {
    port: 5173,
    proxy: Object.fromEntries(
      ['/auth', '/admin', '/announcements'].map((path) => [
        path,
        { target: process.env.ADMIN_DEV_API ?? 'http://127.0.0.1:8080', changeOrigin: false },
      ]),
    ),
  },
  build: {
    outDir: 'dist',
    // 产物必须可静态托管；sourcemap 不进产物，避免泄露源码结构。
    sourcemap: false,
    chunkSizeWarningLimit: 1500,
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./vitest.setup.ts'],
    include: ['test/**/*.test.{ts,tsx}'],
    restoreMocks: true,
  },
});
