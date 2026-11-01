import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const installer = join(root, 'ci/install-android-toolchain.sh');
const originalUrl = 'https://services.gradle.org/distributions/gradle-9.4.1-bin.zip';
const payload = 'synthetic Gradle archive';
const digest = createHash('sha256').update(payload).digest('hex');
const files = ['platforms/android-37.0/android.jar', 'build-tools/37.0.0/aapt2',
  'build-tools/36.0.0/aapt2', 'ndk/27.1.12297006/ndk-build', 'cmake/3.22.1/bin/cmake'];
const bashPath = (path) => path.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
const bash = process.platform === 'win32'
  ? resolve(spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim(), '../../../bin/bash.exe')
  : 'bash';

function put(path, text) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

function executable(path, body) {
  put(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

function fixture(t, { url = originalUrl, checksum = digest, prefix = 'campus ledger tooling-' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const sdk = join(dir, '.android-toolchain/sdk');
  const jdk = join(dir, '.android-toolchain/jdk');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  executable(join(jdk, 'bin/java'), 'echo \'openjdk version "17.0.21"\' >&2');
  executable(join(bin, 'unzip'), 'exit 0');
  // macOS provides shasum rather than GNU sha256sum; production installation
  // remains Linux-only, while these isolated regression tests run on all hosts.
  if (process.platform === 'darwin') {
    executable(join(bin, 'sha256sum'), 'exec shasum -a 256 "$@"');
  }
  const props = join(dir, 'app/android/gradle/wrapper/gradle-wrapper.properties');
  put(props, `distributionUrl=${url.replace(':', '\\:')}\ndistributionSha256Sum=${checksum}\n`);
  const name = new URL(url).pathname.split('/').at(-1);
  const hash = BigInt('0x' + createHash('md5').update(url).digest('hex')).toString(36);
  const cache = join(dir, 'gradle/wrapper/dists', name.slice(0, -4), hash, name);
  const requests = join(dir, 'curl-requests.log');
  const archive = join(dir, 'archive');
  put(archive, payload);
  executable(join(bin, 'curl'), `
printf '%s\\n' "$@" >> "$FIXTURE_REQUESTS"
target=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '-o' ]; then shift; target="$1"; fi
  shift
done
cp "$FIXTURE_ARCHIVE" "$target"`);
  const env = { ...process.env, CI_PROJECT_DIR: bashPath(dir), JAVA_HOME: bashPath(jdk),
    ANDROID_HOME: bashPath(sdk), GRADLE_USER_HOME: bashPath(join(dir, 'gradle')),
    FIXTURE_REQUESTS: bashPath(requests), FIXTURE_ARCHIVE: bashPath(archive),
    // 这些用例验证的是安装流程本身，与宿主磁盘余量无关；空间门槛单独由
    // 「insufficient free space」用例覆盖，其余用例显式关掉以免受运行环境影响。
    ANDROID_MIN_FREE_MB: '0' };
  delete env.GRADLE_DIST_SOURCE;
  const run = (extraEnv = {}) => spawnSync(bash, ['-c', 'export PATH="$1:$PATH"; exec bash "$2"',
    'toolchain-test', bashPath(bin), bashPath(installer)],
    { env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 20000 });
  const complete = () => { for (const path of files) put(join(sdk, path), 'synthetic SDK component'); };
  const manager = (body) => executable(join(sdk, 'cmdline-tools/latest/bin/sdkmanager'), body);
  return { dir, sdk, bin, props, cache, requests, archive, env, run, complete, manager };
}

function succeeded(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

test('valid cached Gradle archive is verified and reused without downloading', (t) => {
  const f = fixture(t); f.complete(); put(f.cache, payload);
  succeeded(f.run());
  assert.equal(readFileSync(f.cache, 'utf8'), payload);
  assert.equal(existsSync(f.requests), false);
});

test('mismatched cached archive fails and is removed before Gradle can execute it', (t) => {
  const f = fixture(t); f.complete(); put(f.cache, 'untrusted replacement');
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Gradle 缓存校验失败/);
  assert.equal(existsSync(f.cache), false);
  assert.equal(existsSync(f.requests), false);
});

test('missing wrapper checksum fails instead of accepting a cached archive', (t) => {
  const f = fixture(t, { checksum: '' }); f.complete(); put(f.cache, payload);
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /distributionSha256Sum/);
  assert.equal(existsSync(f.requests), false);
});

test('invalid distribution URLs fail without echoing credentials or downloading', (t) => {
  for (const url of ['http://example.invalid/gradle-9.4.1-bin.zip', 'https://synthetic:private-value@example.invalid/gradle-9.4.1-bin.zip', 'invalid synthetic-private-value']) {
    const f = fixture(t); f.complete();
    put(f.props, `distributionUrl=${url}\ndistributionSha256Sum=${digest}\n`);
    const result = f.run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Gradle distributionUrl 无效/);
    assert.doesNotMatch(result.stderr, /private-value/);
    assert.equal(existsSync(f.requests), false);
  }
});

test('generated Bash environment preserves spaces and single quotes in toolchain paths', (t) => {
  const f = fixture(t, { prefix: "campus ' tooling-" }); f.complete(); put(f.cache, payload);
  succeeded(f.run());
  const result = spawnSync(bash, ['-c', '. "$1"; printf "%s\\n" "$JAVA_HOME" "$ANDROID_HOME"',
    'env-test', bashPath(join(f.dir, '.android-toolchain/env.sh'))], { env: f.env, encoding: 'utf8' });
  succeeded(result);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [f.env.JAVA_HOME, f.env.ANDROID_HOME]);
});

test('cold cache downloads and verifies the version and digest selected by the wrapper', (t) => {
  const url = 'https://services.gradle.org/distributions/gradle-9.4.2-bin.zip';
  const f = fixture(t, { url }); f.complete();
  succeeded(f.run());
  assert.equal(readFileSync(f.cache, 'utf8'), payload);
  const requested = readFileSync(f.requests, 'utf8');
  assert.match(requested, /gradle-9\.4\.2-bin\.zip/);
  assert.doesNotMatch(requested, /gradle-9\.4\.1-bin\.zip/);
});

test('a failed mirror falls back to the exact wrapper URL', (t) => {
  const f = fixture(t); f.complete();
  executable(join(f.bin, 'curl'), `
printf '%s\\n' "$@" >> "$FIXTURE_REQUESTS"
target=''; last=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '-o' ]; then shift; target="$1"; fi
  last="$1"; shift
done
if [[ "$last" == *mirrors.cloud.tencent.com* ]]; then exit 22; fi
cp "$FIXTURE_ARCHIVE" "$target"`);
  succeeded(f.run());
  assert.ok(readFileSync(f.requests, 'utf8').includes(originalUrl));
});

test('mismatched fresh downloads fail without installing the archive', (t) => {
  const f = fixture(t); f.complete(); put(f.archive, 'wrong download');
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /发行包下载或校验失败/);
  assert.equal(existsSync(f.cache), false);
});

test('SDK install failure propagates even when all component directories remain', (t) => {
  const f = fixture(t); put(f.cache, payload);
  f.manager(`
if [[ "$*" == *--install* ]]; then
  ${files.map(path => `mkdir -p '${bashPath(join(f.sdk, path, '..'))}'`).join('\n  ')}
  echo SYNTHETIC_SDK_INSTALL_FAILED >&2
  exit 42
fi
exit 0`);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = f.run();
    assert.equal(result.status, 42, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /SYNTHETIC_SDK_INSTALL_FAILED/);
    assert.equal(existsSync(join(f.dir, '.android-toolchain/env.sh')), false);
  }
});

test('SDK license failure propagates before installation', (t) => {
  const f = fixture(t); put(f.cache, payload);
  f.manager('if [[ "$*" == *--licenses* ]]; then exit 23; fi\necho INSTALL_SHOULD_NOT_RUN');
  const result = f.run();
  assert.equal(result.status, 23, `${result.stdout}\n${result.stderr}`);
  assert.doesNotMatch(result.stdout, /INSTALL_SHOULD_NOT_RUN/);
});

test('successful SDK install accepts the producer SIGPIPE and checks required files', (t) => {
  const f = fixture(t); put(f.cache, payload);
  f.manager(`
if [[ "$*" == *--install* ]]; then
  ${files.map(path => `mkdir -p '${bashPath(join(f.sdk, path, '..'))}'; printf component > '${bashPath(join(f.sdk, path))}'`).join('\n  ')}
fi
exit 0`);
  succeeded(f.run());
  assert.equal(existsSync(join(f.dir, '.android-toolchain/env.sh')), true);
});

test('SDK installer returning zero with missing components still fails verification', (t) => {
  const f = fixture(t); put(f.cache, payload); f.manager('exit 0');
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /SDK 组件缺失/);
});

test('an input producer failure other than SIGPIPE is not hidden', (t) => {
  const f = fixture(t); put(f.cache, payload); f.manager('exit 0');
  executable(join(f.bin, 'yes'), 'exit 7');
  const result = f.run();
  assert.equal(result.status, 7, `${result.stdout}\n${result.stderr}`);
});

// main 流水线 #143002：app:verify 在装 build-tools 36.0.0 时 ENOSPC，
// 但日志里没有容量数据，无法归因。下面两条把「空间不足要能提前失败」
// 和「真遇到 ENOSPC 时要能定位阶段」固化下来。
test('insufficient free space fails before any download', (t) => {
  // 不预置组件：走真实安装路径，让「安装前」的空间检查生效。
  const f = fixture(t);
  // 阈值调到不可能满足的量，模拟「Runner 磁盘余量不足」。
  const result = f.run({ ANDROID_MIN_FREE_MB: '100000000' });
  assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /可用空间不足/);
  // 关键：没有开始下载，也没有生成半成品工具链。
  assert.equal(existsSync(f.requests), false);
  assert.equal(existsSync(join(f.dir, '.android-toolchain/env.sh')), false);
  // 诊断信息要落到 stdout，并写进 artifact 文件。
  assert.match(result.stdout, /空间诊断/);
  const report = readFileSync(join(f.dir, '.disk-report.txt'), 'utf8');
  assert.match(report, /可用=\d+MB/);
});

test('ENOSPC during SDK install reports the failing stage and free space', (t) => {
  const f = fixture(t); put(f.cache, payload);
  f.manager(`
if [[ "$*" == *--install* ]]; then
  echo 'Failed to download package archive for build-tools/36.0.0: No space left on device' >&2
  exit 1
fi
exit 0`);
  const result = f.run();
  assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  // 原始错误不能丢
  assert.match(result.stderr, /No space left on device/);
  // 现场诊断要指出阶段与各文件系统余量，而不是只留一句 ENOSPC
  assert.match(result.stdout, /空间诊断（失败现场（阶段：SDK 组件/);
  const report = readFileSync(join(f.dir, '.disk-report.txt'), 'utf8');
  assert.match(report, /inode 可用=/);
  assert.match(report, /占用\(MB\)/);
});
