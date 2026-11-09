import { isProductionEnv } from '../api/config';

// 只决定注册页是否呈现调试形态；能否跳过验证必须由服务端开关独立判断。
// 显式参数与 api/config.ts 的 resolveApiBaseUrl 一致，便于脱离构建期注入做单元验证。
export function directRegistrationEnabled(
  injected = process.env.AUTH_DIRECT_REGISTRATION,
  production = isProductionEnv(),
): boolean {
  return !production && injected === 'enabled';
}
