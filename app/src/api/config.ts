// API 地址由构建配置注入：Metro 启动时读取 .env，Babel 构建期内联 process.env.API_BASE_URL。
// 缺省值仅服务骨架开发阶段：Android 模拟器通过 10.0.2.2 访问宿主机。
export const DEFAULT_API_BASE_URL = 'http://10.0.2.2:8080';

// 注入值在打包时已固化为字符串字面量；测试可传参覆盖。
export function getInjectedBaseUrl(): string | undefined {
  return process.env.API_BASE_URL;
}

export function isProductionEnv(): boolean {
  return process.env.NODE_ENV === 'production';
}

export function resolveApiBaseUrl(url?: string, production = isProductionEnv()): string {
  const raw = url ?? DEFAULT_API_BASE_URL;
  if (!/^https?:\/\//i.test(raw)) {
    throw new Error(`API_BASE_URL 非法，必须以 http(s):// 开头：${raw}`);
  }
  if (production && raw.toLowerCase().startsWith('http://')) {
    throw new Error('生产环境禁止明文 HTTP 的 API 地址');
  }
  return raw.replace(/\/+$/, '');
}

export const API_BASE_URL = resolveApiBaseUrl(getInjectedBaseUrl());
