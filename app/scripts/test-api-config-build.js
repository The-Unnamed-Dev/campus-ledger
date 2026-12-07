// #16：真实 Metro/Babel 链路；三次 CLI 构建复用同一缓存，不使用 --reset-cache。
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const appRoot = path.resolve(__dirname, '..');
const outputDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'campus-ledger-config-'),
);

function build(baseUrl, name, resetLinkUrl, directRegistration, {
  nodeEnv = 'production',
  dev = 'false',
  phoneSms = 'disabled',
  installments = 'disabled',
} = {}) {
  const bundlePath = path.join(outputDir, `${name}.bundle`);
  execFileSync(
    process.execPath,
    [
      require.resolve('@react-native-community/cli/build/bin.js'),
      'bundle',
      '--platform',
      'android',
      '--dev',
      dev,
      '--minify',
      'false',
      '--entry-file',
      'integration/api-config-entry.js',
      '--bundle-output',
      bundlePath,
      '--max-workers',
      '2',
    ],
    {
      cwd: appRoot,
      env: {
        ...process.env,
        API_BASE_URL: baseUrl,
        AUTH_RESET_LINK_URL: resetLinkUrl,
        AUTH_DIRECT_REGISTRATION: directRegistration,
        NODE_ENV: nodeEnv,
        AUTH_PHONE_SMS: phoneSms,
        LEDGER_INSTALLMENTS: installments,
      },
      stdio: 'pipe',
      timeout: 120000,
    },
  );
  const sandbox = { URL };
  sandbox.global = sandbox;
  vm.runInNewContext(fs.readFileSync(bundlePath, 'utf8'), sandbox, {
    timeout: 10000,
  });
  return sandbox.__apiConfigIntegration;
}

try {
  const first = 'https://build-first.example.com';
  const second = 'https://build-second.example.com';
  const firstResult = build(
    first,
    'first',
    'https://first.example.com/reset',
    'enabled',
  );
  assert.equal(firstResult.baseUrl, first);
  assert.equal(firstResult.resetLinkUrl, 'https://first.example.com/reset');
  // 构建期变量确实注入，但生产构建一律不启用免验证码注册。
  assert.equal(firstResult.injectedDirectRegistration, 'enabled');
  assert.equal(firstResult.directRegistration, false);
  assert.equal(firstResult.phoneAuth, false);
  assert.equal(firstResult.ledgerInstallments, false);
  const result = build(
    second,
    'second',
    'https://second.example.com/password/reset',
    'disabled',
    { phoneSms: 'enabled', installments: 'enabled' },
  );
  assert.equal(result.baseUrl, second);
  assert.equal(result.production, true);
  assert.equal(result.phoneAuth, true);
  assert.equal(result.ledgerInstallments, true);
  assert.equal(result.injectedDirectRegistration, 'disabled');
  assert.equal(result.directRegistration, false);
  assert.equal(
    result.resetLinkUrl,
    'https://second.example.com/password/reset',
  );
  // 非生产构建必须让显式开启的开关真正生效，且与同目录的生产 bundle 缓存隔离。
  const development = build(
    second,
    'third',
    'https://second.example.com/password/reset',
    'enabled',
    { nodeEnv: 'development', dev: 'true' },
  );
  assert.equal(development.baseUrl, second);
  assert.equal(development.production, false);
  assert.equal(development.phoneAuth, false);
  assert.equal(development.ledgerInstallments, false);
  assert.equal(development.injectedDirectRegistration, 'enabled');
  assert.equal(development.directRegistration, true);
  console.log(
    'API、重置链接、免验证、短信认证和分期入口连续三次真实 bundle 验证通过（复用 Metro 缓存）',
  );
} finally {
  assert.equal(
    path.dirname(path.resolve(outputDir)),
    path.resolve(os.tmpdir()),
  );
  fs.rmSync(outputDir, { recursive: true, force: true });
}
