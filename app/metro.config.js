const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');
const fs = require('fs');
const path = require('path');

// 构建期注入：metro 启动时读取 .env（不覆盖已有进程环境变量），
// babel 阶段由 transform-define 把 process.env.API_BASE_URL 固化为字面量。
function loadDotEnv(file) {
  const envPath = path.resolve(__dirname, file);
  if (!fs.existsSync(envPath)) {
    return;
  }
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (match && !(match[1] in process.env)) {
      process.env[match[1]] = match[2];
    }
  }
}

loadDotEnv('.env');

// 新包默认走第三期短信认证，并显示分期入口。验收旧环境时仍可显式关闭。
process.env.AUTH_PHONE_SMS ??= 'enabled';
process.env.LEDGER_INSTALLMENTS ??= 'enabled';

/**
 * Metro configuration
 * https://reactnative.dev/docs/metro
 */
module.exports = mergeConfig(getDefaultConfig(__dirname), {
  // Babel 内联值属于转换输入；跨 CLI 进程复用缓存时也必须区分环境。
  cacheVersion: JSON.stringify({
    apiBaseUrl: process.env.API_BASE_URL ?? null,
    resetLinkUrl: process.env.AUTH_RESET_LINK_URL ?? null,
    directRegistration: process.env.AUTH_DIRECT_REGISTRATION ?? null,
    phoneSms: process.env.AUTH_PHONE_SMS ?? null,
    installments: process.env.LEDGER_INSTALLMENTS ?? null,
    nodeEnv: process.env.NODE_ENV ?? null,
  }),
});
