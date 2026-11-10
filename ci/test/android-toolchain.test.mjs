import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, chmodSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const installer = join(root, 'ci/install-android-toolchain.sh');
const lockPath = join(root, 'ci/android-toolchain.lock');
const originalUrl = 'https://services.gradle.org/distributions/gradle-9.4.1-bin.zip';
const payload = 'synthetic Gradle archive';
const sdkPayload = 'synthetic SDK component';
const digest = createHash('sha256').update(payload).digest('hex');
const jdkSha = '8b9b611d917e3dfd8419d3566b5949226f69b052fed7e109c1368add1dfe8711';
const cmdlineSha1 = 'e025545c62a8e64c7559119566a569fb1dec5f60';
const files = [
  'licenses/android-sdk-license',
  'platforms/android-35/android.jar',
  'platforms/android-35/source.properties',
  'platforms/android-37.0/android.jar',
  'platforms/android-37.0/source.properties',
  'build-tools/37.0.0/aapt2',
  'build-tools/37.0.0/source.properties',
  'build-tools/36.0.0/aapt2',
  'build-tools/36.0.0/source.properties',
  'ndk/27.1.12297006/ndk-build',
  'ndk/27.1.12297006/source.properties',
  'cmake/3.22.1/bin/cmake',
  'cmake/3.22.1/source.properties',
  'cmdline-tools/latest/source.properties',
];
const legacyFiles = files.map((path) => path.replace('android-37.0', 'android-37'));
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

function makeJdk(home, version = '17.0.21') {
  executable(join(home, 'bin/java'), `echo 'openjdk version "${version}"' >&2`);
  executable(join(home, 'bin/javac'), 'exit 0');
  executable(join(home, 'bin/jar'), 'exit 0');
  put(join(home, 'release'), `JAVA_VERSION="${version}"\n`);
}

function snapshot(path) {
  if (!existsSync(path)) return '';
  const info = statSync(path);
  if (info.isDirectory()) {
    return readdirSync(path).sort().map((name) => `${name}/${snapshot(join(path, name))}`).join('\n');
  }
  return readFileSync(path).toString('base64');
}

function loggedManager(body) {
  return `printf '%s\\n' "$*" >> "$FIXTURE_MANAGER_CALLS"\n${body}`;
}

function installAll(f) {
  const license = join(f.sdk, 'licenses/android-sdk-license');
  const remaining = files.filter((path) => path !== 'licenses/android-sdk-license');
  return `mkdir -p '${bashPath(join(license, '..'))}'; printf '%s' '${sdkPayload}' > '${bashPath(license)}'
if [[ "$*" == *--install* ]]; then
  ${remaining.map((path) => `mkdir -p '${bashPath(join(f.sdk, path, '..'))}'; printf '%s' '${sdkPayload}' > '${bashPath(join(f.sdk, path))}'`).join('\n  ')}
fi
exit 0`;
}

function fixture(t, { url = originalUrl, checksum = digest, prefix = 'campus ledger tooling-', cold = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const sdk = join(dir, '.android-toolchain/sdk');
  const jdk = join(dir, '.android-toolchain/jdk');
  const external = join(dir, 'external');
  const externalSdk = join(external, 'sdk');
  const externalJdk = join(external, 'jdk');
  const fixtures = join(dir, 'fixtures');
  const fixtureJdkHome = join(fixtures, 'jdk-home');
  const ctManager = join(fixtures, 'sdkmanager');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  mkdirSync(fixtures, { recursive: true });
  if (!cold) makeJdk(jdk);
  makeJdk(externalJdk);
  makeJdk(fixtureJdkHome);
  executable(ctManager, loggedManager(installAll({ sdk })));
  executable(join(bin, 'unzip'), cold ? `
mkdir -p "$FIXTURE_CT_TMP/cmdline-tools/bin"
printf '%s' 'synthetic SDK component' > "$FIXTURE_CT_TMP/cmdline-tools/source.properties"
cp "$FIXTURE_CT_MANAGER" "$FIXTURE_CT_TMP/cmdline-tools/bin/sdkmanager"
chmod +x "$FIXTURE_CT_TMP/cmdline-tools/bin/sdkmanager"` : 'exit 0');
  if (cold) {
    executable(join(bin, 'tar'), `
mkdir -p "$FIXTURE_JDK_TMP/jdk-home"
cp -a "$FIXTURE_JDK_HOME/." "$FIXTURE_JDK_TMP/jdk-home/"
chmod +x "$FIXTURE_JDK_TMP/jdk-home/bin/"*`);
    executable(join(bin, 'sha256sum'), `
file="$1"
case "$file" in
  *jdk.tar.gz) printf '%s  %s\\n' "$FIXTURE_JDK_SHA" "$file" ;;
  *) hash="$(node -e 'const fs=require("fs"),c=require("crypto");process.stdout.write(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))' "$file")"; printf '%s  %s\\n' "$hash" "$file" ;;
esac`);
    executable(join(bin, 'sha1sum'), `printf '%s  %s\\n' "$FIXTURE_CMDLINE_SHA1" "$1"`);
  } else if (process.platform === 'darwin') {
    executable(join(bin, 'sha256sum'), 'exec shasum -a 256 "$@"');
    executable(join(bin, 'sha1sum'), 'exec shasum -a 1 "$@"');
  }
  const lock = join(dir, 'ci/android-toolchain.lock');
  const sdkHash = createHash('sha256').update(sdkPayload).digest('hex');
  put(lock, [
    'CACHE_VERSION=v1',
    `INSTALLER_SHA256=${createHash('sha256').update(readFileSync(installer)).digest('hex')}`,
    'JDK_JAVA_VERSION=17.0.21',
    ...files.map((path) => `hash ${path} ${sdkHash.toUpperCase()}`),
    '',
  ].join('\r\n'));
  const props = join(dir, 'app/android/gradle/wrapper/gradle-wrapper.properties');
  put(props, `distributionUrl=${url.replace(':', '\\:')}\ndistributionSha256Sum=${checksum}\n`);
  const name = new URL(url).pathname.split('/').at(-1);
  const hash = BigInt('0x' + createHash('md5').update(url).digest('hex')).toString(36);
  const cache = join(dir, 'gradle/wrapper/dists', name.slice(0, -4), hash, name);
  const requests = join(dir, 'curl-requests.log');
  const managerCalls = join(dir, 'sdkmanager-calls.log');
  const archive = join(dir, 'archive');
  const jdkArchive = join(fixtures, 'jdk.tar.gz');
  const cmdlineArchive = join(fixtures, 'cmdline-tools.zip');
  put(archive, payload);
  put(jdkArchive, 'synthetic JDK archive');
  put(cmdlineArchive, 'synthetic cmdline-tools archive');
  executable(join(bin, 'curl'), `
printf '%s\\n' "$@" >> "$FIXTURE_REQUESTS"
target=''; last=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '-o' ]; then shift; target="$1"; shift; continue; fi
  last="$1"; shift
done
case "$last" in
  *OpenJDK17U*) cp "$FIXTURE_JDK_ARCHIVE" "$target" ;;
  *commandlinetools*) cp "$FIXTURE_CMDLINE_ARCHIVE" "$target" ;;
  *) cp "$FIXTURE_ARCHIVE" "$target" ;;
esac`);
  const env = { ...process.env, CI_PROJECT_DIR: bashPath(dir), JAVA_HOME: bashPath(jdk),
    ANDROID_HOME: bashPath(sdk), ANDROID_SDK_ROOT: '',
    GRADLE_USER_HOME: bashPath(join(dir, 'gradle')),
    FIXTURE_REQUESTS: bashPath(requests), FIXTURE_ARCHIVE: bashPath(archive),
    FIXTURE_MANAGER_CALLS: bashPath(managerCalls),
    FIXTURE_JDK_ARCHIVE: bashPath(jdkArchive), FIXTURE_CMDLINE_ARCHIVE: bashPath(cmdlineArchive),
    FIXTURE_JDK_HOME: bashPath(fixtureJdkHome), FIXTURE_CT_MANAGER: bashPath(ctManager),
    FIXTURE_JDK_TMP: bashPath(join(dir, '.android-toolchain/jdk.tmp')),
    FIXTURE_CT_TMP: bashPath(join(dir, '.android-toolchain/downloads/ct')),
    FIXTURE_JDK_SHA: jdkSha, FIXTURE_CMDLINE_SHA1: cmdlineSha1,
    // 这些用例验证的是安装流程本身，与宿主磁盘余量无关；空间门槛单独由
    // 「insufficient free space」用例覆盖，其余用例显式关掉以免受运行环境影响。
    ANDROID_MIN_FREE_MB: '0' };
  delete env.GRADLE_DIST_SOURCE;
  const run = (extraEnv = {}) => spawnSync(bash, ['-c', 'export PATH="$1:$PATH"; exec bash "$2"',
    'toolchain-test', bashPath(bin), bashPath(installer)],
    { env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 120000 });
  const complete = (target = sdk, required = files) => {
    for (const path of required) put(join(target, path), sdkPayload);
  };
  const manager = (body, target = sdk) => {
    put(join(target, 'cmdline-tools/latest/source.properties'), sdkPayload);
    executable(join(target, 'cmdline-tools/latest/bin/sdkmanager'), loggedManager(body));
  };
  return { dir, sdk, jdk, external, externalSdk, externalJdk, fixtureJdkHome, fixtures, ctManager,
    bin, props, cache, requests, managerCalls, archive, lock, env, run, complete, manager };
}

function succeeded(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

function sourcedEnv(f) {
  const result = spawnSync(bash, ['-c', '. "$1"; printf "%s\\n%s\\n" "$JAVA_HOME" "$ANDROID_HOME"',
    'env-test', bashPath(join(f.dir, '.android-toolchain-env.sh'))], { env: f.env, encoding: 'utf8' });
  succeeded(result);
  return result.stdout.trim().split(/\r?\n/);
}

const externalEnv = (f) => ({ JAVA_HOME: bashPath(f.externalJdk),
  ANDROID_HOME: bashPath(f.externalSdk), ANDROID_SDK_ROOT: '' });
const noExternalEnv = () => ({ JAVA_HOME: '', ANDROID_HOME: '', ANDROID_SDK_ROOT: '' });

function forbidExternalManager(f) {
  f.manager('echo EXTERNAL_MANAGER_CALLED >> "$FIXTURE_MANAGER_CALLS"\nexit 91', f.externalSdk);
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
  assert.deepEqual(sourcedEnv(f), [f.env.JAVA_HOME, f.env.ANDROID_HOME]);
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
  if [ "$1" = '-o' ]; then shift; target="$1"; shift; continue; fi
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
  ${files.map((path) => `mkdir -p '${bashPath(join(f.sdk, path, '..'))}'`).join('\n  ')}
  echo SYNTHETIC_SDK_INSTALL_FAILED >&2
  exit 42
fi
exit 0`);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = f.run();
    assert.equal(result.status, 42, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /SYNTHETIC_SDK_INSTALL_FAILED/);
    assert.equal(existsSync(join(f.dir, '.android-toolchain-env.sh')), false);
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
  f.manager(installAll(f));
  succeeded(f.run());
  assert.equal(existsSync(join(f.dir, '.android-toolchain-env.sh')), true);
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
  const f = fixture(t);
  const result = f.run({ ANDROID_MIN_FREE_MB: '100000000' });
  assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /可用空间不足/);
  assert.equal(existsSync(f.requests), false);
  assert.equal(existsSync(join(f.dir, '.android-toolchain-env.sh')), false);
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
  assert.match(result.stderr, /No space left on device/);
  assert.match(result.stdout, /空间诊断（失败现场（阶段：SDK 组件/);
  const report = readFileSync(join(f.dir, '.disk-report.txt'), 'utf8');
  assert.match(report, /inode 可用=/);
  assert.match(report, /占用\(MB\)/);
});

test('complete external toolchain is reused without downloads or mutation', (t) => {
  const f = fixture(t); f.complete(f.externalSdk); put(f.cache, payload);
  forbidExternalManager(f);
  const before = snapshot(f.external);
  const result = f.run(externalEnv(f));
  succeeded(result);
  assert.match(result.stdout, /复用外部预装工具链/);
  assert.equal(existsSync(f.requests), false);
  assert.equal(existsSync(f.managerCalls), false);
  assert.equal(snapshot(f.external), before);
  assert.deepEqual(sourcedEnv(f), [bashPath(f.externalJdk), bashPath(f.externalSdk)]);
  assert.equal(existsSync(join(f.sdk, files[1])), false);
});

test('external toolchain with cold Gradle cache only downloads the wrapper archive', (t) => {
  const f = fixture(t); f.complete(f.externalSdk);
  forbidExternalManager(f);
  const result = f.run(externalEnv(f));
  succeeded(result);
  const requested = readFileSync(f.requests, 'utf8');
  assert.match(requested, /gradle-9\.4\.1-bin\.zip/);
  assert.doesNotMatch(requested, /OpenJDK17U|commandlinetools/);
  assert.equal(existsSync(f.managerCalls), false);
  assert.match(result.stdout, /复用外部预装工具链/);
});

test('external toolchain missing Platform 35 falls back to workspace install', (t) => {
  const f = fixture(t);
  f.complete(f.externalSdk, files.filter((path) => !path.includes('android-35')));
  put(f.cache, payload);
  f.manager(installAll(f));
  forbidExternalManager(f);
  const before = snapshot(f.external);
  const result = f.run(externalEnv(f));
  succeeded(result);
  assert.match(result.stdout, /外部预装工具链不可复用/);
  assert.match(result.stdout, /platforms\/android-35\/android\.jar/);
  assert.equal(snapshot(f.external), before);
  assert.match(readFileSync(f.managerCalls, 'utf8'), new RegExp(`--sdk_root=${bashPath(f.sdk).replaceAll('/', '\\/')}`));
  assert.doesNotMatch(readFileSync(f.managerCalls, 'utf8'), /EXTERNAL_MANAGER_CALLED/);
  assert.equal(existsSync(join(f.sdk, 'platforms/android-35/android.jar')), true);
  assert.deepEqual(sourcedEnv(f), [bashPath(f.jdk), bashPath(f.sdk)]);
});

test('external JDK major mismatch falls back to complete workspace install', (t) => {
  const f = fixture(t);
  makeJdk(f.externalJdk, '21.0.1');
  f.complete(f.externalSdk); put(f.cache, payload);
  f.manager(installAll(f));
  forbidExternalManager(f);
  const result = f.run(externalEnv(f));
  succeeded(result);
  assert.match(result.stdout, /JDK 校验未通过/);
  assert.doesNotMatch(readFileSync(f.managerCalls, 'utf8'), /EXTERNAL_MANAGER_CALLED/);
  assert.deepEqual(sourcedEnv(f), [bashPath(f.jdk), bashPath(f.sdk)]);
});

test('legacy Platform 37 layout is accepted from an external toolchain', (t) => {
  const f = fixture(t); f.complete(f.externalSdk, legacyFiles); put(f.cache, payload);
  forbidExternalManager(f);
  const result = f.run(externalEnv(f));
  succeeded(result);
  assert.match(result.stdout, /复用外部预装工具链/);
  assert.equal(existsSync(f.requests), false);
  assert.equal(existsSync(f.managerCalls), false);
  assert.deepEqual(sourcedEnv(f), [bashPath(f.externalJdk), bashPath(f.externalSdk)]);
});

test('validated workspace toolchain cache is reused without external toolchain or downloads', (t) => {
  const f = fixture(t); f.complete(); put(f.cache, payload);
  f.manager('exit 91');
  const result = f.run(noExternalEnv());
  succeeded(result);
  assert.match(result.stdout, /复用工作区工具链缓存/);
  assert.equal(existsSync(f.requests), false);
  assert.equal(existsSync(f.managerCalls), false);
  assert.deepEqual(sourcedEnv(f), [bashPath(f.jdk), bashPath(f.sdk)]);
});

test('incomplete workspace toolchain cache falls back to checked install', (t) => {
  const f = fixture(t);
  f.complete(f.sdk, files.filter((path) => !path.includes('build-tools/36.0.0')));
  put(f.cache, payload);
  f.manager(installAll(f));
  const result = f.run(noExternalEnv());
  succeeded(result);
  assert.match(result.stdout, /工作区工具链缓存不完整/);
  assert.match(result.stdout, /build-tools\/36\.0\.0\/aapt2/);
  assert.equal(existsSync(join(f.sdk, 'build-tools/36.0.0/aapt2')), true);
  assert.equal(existsSync(f.requests), false);
  assert.match(readFileSync(f.managerCalls, 'utf8'), /--install/);
  assert.deepEqual(sourcedEnv(f), [bashPath(f.jdk), bashPath(f.sdk)]);
});

test('non-empty corrupt cached component forces cold reinstall', (t) => {
  const f = fixture(t, { cold: true }); f.complete(); put(f.cache, payload);
  f.manager(installAll(f));
  put(join(f.sdk, 'platforms/android-35/android.jar'), 'corrupt but non-empty');
  const result = f.run(noExternalEnv());
  succeeded(result);
  assert.match(result.stdout, /工作区工具链缓存不完整/);
  assert.match(result.stdout, /组件校验失败：platforms\/android-35\/android\.jar/);
  assert.match(result.stdout, /缓存内容校验失败，清除工作区 SDK/);
  assert.match(readFileSync(f.requests, 'utf8'), /commandlinetools-linux/);
  assert.equal(readFileSync(join(f.sdk, 'platforms/android-35/android.jar'), 'utf8'), sdkPayload);
  assert.deepEqual(sourcedEnv(f), [bashPath(f.jdk), bashPath(f.sdk)]);
});

test('corrupt cmdline-tools metadata is repaired through cold fallback', (t) => {
  const f = fixture(t, { cold: true }); f.complete(); put(f.cache, payload);
  f.manager(installAll(f));
  put(join(f.sdk, 'cmdline-tools/latest/source.properties'), 'corrupt metadata');
  const result = f.run(noExternalEnv());
  succeeded(result);
  assert.match(result.stdout, /工作区工具链缓存不完整/);
  assert.match(result.stdout, /cmdline-tools\/latest\/source\.properties/);
  assert.match(result.stdout, /缓存内容校验失败，清除工作区 SDK/);
  assert.match(readFileSync(f.requests, 'utf8'), /commandlinetools-linux/);
  assert.equal(readFileSync(join(f.sdk, 'cmdline-tools/latest/source.properties'), 'utf8'), sdkPayload);
  assert.deepEqual(sourcedEnv(f), [bashPath(f.jdk), bashPath(f.sdk)]);
});

test('corrupt cache is removed before a non-overwriting sdkmanager can hide it', (t) => {
  const f = fixture(t, { cold: true }); f.complete(); put(f.cache, payload);
  executable(f.ctManager, loggedManager('exit 0'));
  put(join(f.sdk, 'platforms/android-35/android.jar'), 'corrupt but non-empty');
  const result = f.run(noExternalEnv());
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /缓存内容校验失败，清除工作区 SDK/);
  assert.match(result.stderr, /SDK 组件缺失/);
  assert.equal(existsSync(join(f.sdk, 'platforms/android-35/android.jar')), false);
  assert.equal(existsSync(join(f.dir, '.android-toolchain-env.sh')), false);
});

test('true cold install downloads and verifies JDK and command-line tools', (t) => {
  const f = fixture(t, { cold: true }); put(f.cache, payload);
  const result = f.run(noExternalEnv());
  succeeded(result);
  const requested = readFileSync(f.requests, 'utf8');
  assert.match(requested, /OpenJDK17U/);
  assert.match(requested, /commandlinetools-linux/);
  assert.match(readFileSync(f.managerCalls, 'utf8'), /--install/);
  assert.equal(readFileSync(join(f.jdk, 'release'), 'utf8'), 'JAVA_VERSION="17.0.21"\n');
  assert.deepEqual(sourcedEnv(f), [bashPath(f.jdk), bashPath(f.sdk)]);
});

test('invalid JDK checksum stops cold install before env is generated', (t) => {
  const f = fixture(t, { cold: true }); put(f.cache, payload);
  const result = f.run({ ...noExternalEnv(), FIXTURE_JDK_SHA: 'bad' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /JDK 校验值不符/);
  assert.equal(existsSync(join(f.dir, '.android-toolchain-env.sh')), false);
});

test('invalid cmdline-tools checksum stops cold install before SDK installation', (t) => {
  const f = fixture(t, { cold: true }); put(f.cache, payload);
  const result = f.run({ ...noExternalEnv(), FIXTURE_CMDLINE_SHA1: 'bad' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /cmdline-tools 校验值不符/);
  assert.equal(existsSync(f.managerCalls), false);
  assert.equal(existsSync(join(f.dir, '.android-toolchain-env.sh')), false);
});

test('cached JDK with wrong patch version is replaced through cold install', (t) => {
  const f = fixture(t, { cold: true }); f.complete(); put(f.cache, payload);
  makeJdk(f.jdk, '17.0.9');
  f.manager(installAll(f));
  const result = f.run(noExternalEnv());
  succeeded(result);
  assert.match(readFileSync(f.requests, 'utf8'), /OpenJDK17U/);
  assert.equal(readFileSync(join(f.jdk, 'release'), 'utf8'), 'JAVA_VERSION="17.0.21"\n');
  assert.deepEqual(sourcedEnv(f), [bashPath(f.jdk), bashPath(f.sdk)]);
});

test('toolchain lock and cache key bind versioned content', () => {
  const lock = readFileSync(lockPath, 'utf8').replaceAll('\r\n', '\n');
  const installerHash = /^INSTALLER_SHA256=([a-f0-9]{64})$/m.exec(lock)?.[1];
  assert.ok(installerHash);
  assert.equal(createHash('sha256').update(readFileSync(installer)).digest('hex'), installerHash);
  assert.match(lock, /^CACHE_VERSION=v\d+$/m);
  assert.match(lock, /^JDK_JAVA_VERSION=17\.0\.21$/m);
  assert.match(lock, /^hash platforms\/android-35\/android\.jar [a-f0-9]{64}$/m);
  const attrs = readFileSync(join(root, '.gitattributes'), 'utf8');
  assert.match(attrs, /^ci\/android-toolchain\.lock text eol=lf$/m);
  const docker = readFileSync(join(root, 'ci/android-builder.Dockerfile'), 'utf8');
  assert.match(docker, /"platforms;android-35"/);
  assert.match(docker, /COPY ci\/android-toolchain\.lock/);
  const jdkUrl = /JDK_URL='([^']+)'/.exec(readFileSync(installer, 'utf8'))?.[1];
  assert.ok(jdkUrl);
  assert.ok(docker.includes(jdkUrl));
  assert.ok(docker.includes(jdkSha));
  const gradleProps = readFileSync(join(root, 'app/android/gradle.properties'), 'utf8');
  assert.match(gradleProps, /^android\.builder\.sdkDownload=false$/m);
  const ci = readFileSync(join(root, '.gitlab-ci.yml'), 'utf8');
  assert.match(ci, /- ci\/android-toolchain\.lock/);
  assert.match(ci, /prefix: android-toolchain-\$CI_COMMIT_REF_SLUG/);
  assert.match(ci, /- \.android-toolchain\/jdk\//);
  assert.match(ci, /- \.android-toolchain\/sdk\//);
  assert.doesNotMatch(ci, /ANDROID_TOOLCHAIN_CACHE_VERSION/);
  const buildScript = readFileSync(join(root, 'scripts/android-build.mjs'), 'utf8');
  assert.match(buildScript, /Android SDK Platform 35/);
  assert.match(buildScript, /licenses\/android-sdk-license/);
});
