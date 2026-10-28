// #16：真实 Metro/Babel 链路；两次 CLI 构建复用同一缓存，不使用 --reset-cache。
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

function build(baseUrl, name) {
  const bundlePath = path.join(outputDir, `${name}.bundle`);
  execFileSync(
    process.execPath,
    [
      require.resolve('@react-native-community/cli/build/bin.js'),
      'bundle',
      '--platform',
      'android',
      '--dev',
      'false',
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
      env: { ...process.env, API_BASE_URL: baseUrl, NODE_ENV: 'production' },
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
  assert.equal(build(first, 'first').baseUrl, first);
  const result = build(second, 'second');
  assert.equal(result.baseUrl, second);
  assert.equal(result.production, true);
  console.log('API 地址连续两次生产 bundle 验证通过（复用 Metro 缓存）');
} finally {
  assert.equal(
    path.dirname(path.resolve(outputDir)),
    path.resolve(os.tmpdir()),
  );
  fs.rmSync(outputDir, { recursive: true, force: true });
}
