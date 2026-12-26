import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const installer = join(repo, 'ci/install-android-toolchain.sh');
const bash = process.platform === 'win32'
  ? resolve(spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim(), '../../../bin/bash.exe')
  : 'bash';
const bashPath = (path) => path.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, drive) => '/' + drive.toLowerCase());
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const gradleName = 'gradle-9.4.1-bin.zip';
const gradlePayload = 'synthetic wrapper distribution';
const gradleUrl = 'https://services.gradle.org/distributions/' + gradleName;
const sdkPayload = 'synthetic SDK archive';

function put(file, content, executable = false) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (executable) chmodSync(file, 0o755);
}

function ok(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "campus ledger ' tooling-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const archives = join(dir, '.android-toolchain-cache');
  const workspace = join(dir, '.android-toolchain');
  const lock = join(dir, 'ci/android-toolchain.lock');
  const props = join(dir, 'app/android/gradle/wrapper/gradle-wrapper.properties');
  const gradleHome = join(dir, 'gradle');
  const requests = join(dir, 'curl.log');
  const extracted = join(dir, 'unzip.log');
  const executed = join(dir, 'java-executed');
  const envFile = join(dir, '.android-toolchain-env.sh');
  const source = join(dir, 'source');
  const bin = join(dir, 'bin');

  const env = {
    ...process.env,
    GITHUB_WORKSPACE: bashPath(dir),
    JAVA_HOME: '',
    ANDROID_HOME: '',
    ANDROID_SDK_ROOT: '',
    GRADLE_USER_HOME: bashPath(gradleHome),
    GRADLE_DIST_SOURCE: 'https://mirror.example/' + gradleName,
    ANDROID_MIN_FREE_MB: '0',
    FIXTURE_REQUESTS: bashPath(requests),
    FIXTURE_EXTRACTED: bashPath(extracted),
    FIXTURE_EXECUTED: bashPath(executed),
    FIXTURE_SOURCE: bashPath(source),
    FIXTURE_BAD_MIRROR: '0',
    FIXTURE_BAD_SOURCE: '',
  };
  const shell = (command, args = [], override = {}) => spawnSync(
    bash, ['-c', command, 'fixture', ...args],
    { env: { ...env, ...override }, encoding: 'utf8', timeout: 90_000 },
  );
  const run = (override = {}) => shell('export PATH="$1:$PATH"; exec bash "$2"',
    [bashPath(bin), bashPath(installer)], override);

  put(join(source, 'jdk/bin/java'), '#!/usr/bin/env bash\necho invoked > "$FIXTURE_EXECUTED"\nexit 126\n', true);
  ok(shell('tar -czf "$1" -C "$2" jdk', [bashPath(join(source, 'jdk.tar.gz')), bashPath(source)]));
  put(join(source, 'platform-tools.zip'), sdkPayload);
  put(join(source, 'platform-37.zip'), sdkPayload);
  put(join(source, gradleName), gradlePayload);
  put(join(bin, 'curl'), '#!/usr/bin/env bash\n' + String.raw`
set -eu
out=''
while [ "$#" -gt 1 ]; do
  if [ "$1" = -o ]; then out="$2"; shift; fi
  shift
done
echo "$1" >> "$FIXTURE_REQUESTS"
if [ -n "$FIXTURE_BAD_SOURCE" ] && [[ "$1" = "$FIXTURE_BAD_SOURCE"* ]]; then
  printf 'bad source' > "$out"
elif [[ "$FIXTURE_BAD_MIRROR" = '1' && "$1" = https://mirror.example/* ]]; then
  printf 'bad mirror' > "$out"
else
  cp -- "$FIXTURE_SOURCE/$(basename "$1")" "$out"
fi
`, true);
  put(join(bin, 'unzip'), '#!/usr/bin/env bash\n' + String.raw`
set -eu
printf '%s\n' "$2" >> "$FIXTURE_EXTRACTED"
if [[ "$2" = */platform-37.zip ]]; then
  mkdir -p "$4/android-37.0"
  printf 'fixture Android jar' > "$4/android-37.0/android.jar"
else
  mkdir -p "$4/platform-tools"
  printf '#!/usr/bin/env bash\nexit 0\n' > "$4/platform-tools/adb"
  chmod +x "$4/platform-tools/adb"
fi
`, true);

  const archiveLock = [
    'archive jdk - https://example.test/jdk.tar.gz ' + digest(readFileSync(join(source, 'jdk.tar.gz'))),
    'archive sdk/platform-tools platform-tools https://example.test/platform-tools.zip ' + digest(sdkPayload) + ' 37.0.1',
    'archive sdk/platforms/android-37.0 android-37.0 https://example.test/platform-37.zip ' + digest(sdkPayload) + ' 2 37.0 22',
  ].join('\n') + '\n';
  put(lock, archiveLock);
  const writeWrapper = (url, checksum) => put(props, 'distributionUrl=' + url.replace(':', '\\:') + '\ndistributionSha256Sum=' + checksum + '\n');
  writeWrapper(gradleUrl, digest(gradlePayload));
  const md5 = createHash('md5').update(gradleUrl).digest('hex');
  const wrapperZip = join(gradleHome, 'wrapper/dists/gradle-9.4.1-bin', BigInt('0x' + md5).toString(36), gradleName);

  const treeDigest = (path) => {
    const result = shell('set -o pipefail; tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --format=gnu -cf - -C "$1" . | sha256sum', [bashPath(path)]);
    ok(result);
    return result.stdout.split(' ')[0];
  };
  const trustPreinstalled = () => {
    const jdk = join(workspace, 'jdk');
    const sdk = join(workspace, 'sdk');
    put(lock, archiveLock + 'tree jdk ' + treeDigest(jdk) + '\ntree sdk ' + treeDigest(sdk) + '\n');
    return { JAVA_HOME: bashPath(jdk), ANDROID_HOME: bashPath(sdk) };
  };

  return { run, shell, dir, source, archives, workspace, envFile, writeWrapper, putLock: (text) => put(lock, text),
    wrapperZip, requests, extracted, executed, trustPreinstalled };
}

test('cold install verifies the pinned archives and writes paths that can be sourced', (t) => {
  const f = fixture(t);
  ok(f.run());
  assert.match(readFileSync(f.requests, 'utf8'), /https:\/\/example\.test\/jdk\.tar\.gz/);
  assert.equal(readFileSync(f.wrapperZip, 'utf8'), gradlePayload);
  assert.equal(readFileSync(join(f.archives, gradleName), 'utf8'), gradlePayload);
  const metadata = readFileSync(join(f.workspace, 'sdk/platforms/android-37.0/package.xml'), 'utf8');
  assert.match(metadata, /<localPackage path="platforms;android-37\.0">/);
  assert.match(metadata, /<api-level>37\.0<\/api-level>/);
  const env = f.shell('. "$1"; printf "%s\n%s\n" "$JAVA_HOME" "$ANDROID_HOME"', [bashPath(f.envFile)]);
  ok(env);
  assert.deepEqual(env.stdout.trim().split(/\r?\n/), [bashPath(join(f.workspace, 'jdk')), bashPath(join(f.workspace, 'sdk'))]);
});

test('warm archives replace broken executables and missing files without downloading or running them', (t) => {
  const f = fixture(t);
  ok(f.run());
  rmSync(f.requests);
  const java = join(f.workspace, 'jdk/bin/java');
  const adb = join(f.workspace, 'sdk/platform-tools/adb');
  put(java, '#!/usr/bin/env bash\necho poisoned > "$FIXTURE_EXECUTED"\nexit 126\n', true);
  rmSync(adb);
  put(join(f.workspace, 'sdk/platform-tools/package.xml'), '<installed/>');
  rmSync(f.wrapperZip);
  const warm = f.run();
  ok(warm);
  assert.match(warm.stdout, /归档命中：jdk\.tar\.gz/);
  assert.equal(existsSync(f.requests), false);
  assert.equal(existsSync(f.executed), false);
  assert.equal(existsSync(adb), true);
  assert.match(readFileSync(join(f.workspace, 'sdk/platform-tools/package.xml'), 'utf8'), /<localPackage path="platform-tools">/);
  assert.equal(readFileSync(f.wrapperZip, 'utf8'), gradlePayload);
});

test('corrupt cache archive is replaced by a verified download', (t) => {
  const f = fixture(t);
  ok(f.run());
  rmSync(f.requests);
  const archive = join(f.archives, 'platform-tools.zip');
  rmSync(archive);
  put(join(archive, 'unexpected-file'), 'corrupt archive');
  ok(f.run());
  assert.equal(readFileSync(f.requests, 'utf8').trim(), 'https://example.test/platform-tools.zip');
  assert.equal(readFileSync(join(f.archives, 'platform-tools.zip'), 'utf8'), sdkPayload);
});

test('a dead first source falls back to the next one serving the pinned bytes', (t) => {
  const f = fixture(t);
  f.putLock([
    'archive jdk - https://example.test/jdk.tar.gz ' + digest(readFileSync(join(f.source, 'jdk.tar.gz'))),
    'archive sdk/platform-tools platform-tools https://dead.example/platform-tools.zip|https://example.test/platform-tools.zip ' + digest(sdkPayload) + ' 37.0.1',
    'archive sdk/platforms/android-37.0 android-37.0 https://example.test/platform-37.zip ' + digest(sdkPayload) + ' 2 37.0 22',
  ].join('\n') + '\n');
  const result = f.run({ FIXTURE_BAD_SOURCE: 'https://dead.example/' });
  ok(result);
  const urls = readFileSync(f.requests, 'utf8').trim().split(/\r?\n/);
  assert.deepEqual(urls.filter((url) => url.includes('platform-tools')), [
    'https://dead.example/platform-tools.zip',
    'https://example.test/platform-tools.zip',
  ]);
  assert.match(result.stdout, /下载或校验失败：platform-tools\.zip（dead\.example）/);
  assert.equal(readFileSync(join(f.archives, 'platform-tools.zip'), 'utf8'), sdkPayload);
});

test('sources of one archive must serve the same file name', (t) => {
  const f = fixture(t);
  f.putLock([
    'archive jdk - https://example.test/jdk.tar.gz ' + digest(readFileSync(join(f.source, 'jdk.tar.gz'))),
    'archive sdk/platform-tools platform-tools https://example.test/platform-tools.zip|https://other.example/renamed.zip ' + digest(sdkPayload) + ' 37.0.1',
    'archive sdk/platforms/android-37.0 android-37.0 https://example.test/platform-37.zip ' + digest(sdkPayload) + ' 2 37.0 22',
  ].join('\n') + '\n');
  const result = f.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /归档源文件名不一致：sdk\/platform-tools/);
  assert.doesNotMatch(readFileSync(f.requests, 'utf8'), /platform-tools/);
});

test('unverified SDK archive fails before extraction or publishing an environment', (t) => {
  const f = fixture(t);
  put(join(f.source, 'platform-tools.zip'), 'not the locked payload');
  const result = f.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /无法取得匹配 SHA-256 的归档：platform-tools\.zip/);
  assert.equal(existsSync(f.extracted), false);
  assert.equal(existsSync(join(f.archives, 'platform-tools.zip')), false);
  assert.equal(existsSync(f.envFile), false);
});

test('verified external trees need only the Gradle archive and remain unchanged', (t) => {
  const f = fixture(t);
  ok(f.run());
  const external = f.trustPreinstalled();
  rmSync(f.requests);
  rmSync(f.archives, { recursive: true });
  const reuse = f.run(external);
  ok(reuse);
  assert.match(reuse.stdout, /复用外部预装工具链/);
  assert.equal(readFileSync(f.requests, 'utf8').trim(), 'https://mirror.example/' + gradleName);
  assert.equal(existsSync(f.executed), false);
  assert.equal(readFileSync(join(f.archives, gradleName), 'utf8'), gradlePayload);
});

test('external JDK executable with unchanged path is rejected before it can run', (t) => {
  const f = fixture(t);
  ok(f.run());
  const external = f.trustPreinstalled();
  // The externally supplied tree is separate from the writable installation.
  ok(f.shell('mv "$1" "$2"', [external.JAVA_HOME, bashPath(join(f.dir, 'external-jdk'))]));
  external.JAVA_HOME = bashPath(join(f.dir, 'external-jdk'));
  const java = join(f.dir, 'external-jdk/bin/java');
  const altered = '#!/usr/bin/env bash\necho tampered > "$FIXTURE_EXECUTED"\nexit 126\n';
  put(java, altered, true);
  const result = f.run(external);
  ok(result);
  assert.match(result.stdout, /外部预装工具链不可复用/);
  assert.equal(existsSync(f.executed), false);
  assert.equal(readFileSync(java, 'utf8'), altered);
});

test('GitHub Actions tries the wrapper URL first and verifies the fallback archive', (t) => {
  const f = fixture(t);
  ok(f.run({ GITHUB_ACTIONS: 'true', GRADLE_DIST_SOURCE: '', FIXTURE_BAD_SOURCE: gradleUrl }));
  const urls = readFileSync(f.requests, 'utf8').trim().split(/\r?\n/);
  assert.deepEqual(urls.slice(-2), [gradleUrl, 'https://mirrors.cloud.tencent.com/gradle/' + gradleName]);
  assert.equal(readFileSync(f.wrapperZip, 'utf8'), gradlePayload);
});

test('invalid Gradle mirror payload falls back to the pinned wrapper URL', (t) => {
  const f = fixture(t);
  ok(f.run({ FIXTURE_BAD_MIRROR: '1' }));
  const urls = readFileSync(f.requests, 'utf8').trim().split(/\r?\n/);
  assert.deepEqual(urls.slice(-2), ['https://mirror.example/' + gradleName, gradleUrl]);
  assert.equal(readFileSync(f.wrapperZip, 'utf8'), gradlePayload);
});

test('an invalid wrapper URL fails without printing credentials', (t) => {
  const f = fixture(t);
  f.writeWrapper('https://user:secret@example.test/' + gradleName, digest(gradlePayload));
  const result = f.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /distributionUrl 无效/);
  assert.doesNotMatch(result.stdout + result.stderr, /user:secret/);
  assert.doesNotMatch(readFileSync(f.requests, 'utf8'), /user:secret/);
  assert.equal(existsSync(f.envFile), false);
});

test('lack of space fails before downloading or extracting', (t) => {
  const f = fixture(t);
  const result = f.run({ ANDROID_MIN_FREE_MB: '999999999' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /可用空间不足/);
  assert.match(result.stdout, /失败现场/);
  assert.equal(existsSync(f.requests), false);
});

test('a missing wrapper checksum fails before staging a Gradle distribution', (t) => {
  const f = fixture(t);
  f.writeWrapper(gradleUrl, '');
  const result = f.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /distributionSha256Sum/);
  assert.equal(existsSync(f.wrapperZip), false);
  assert.equal(existsSync(f.envFile), false);
});

test('invalid Gradle archive bytes never replace the verified distribution', (t) => {
  const f = fixture(t);
  ok(f.run());
  rmSync(f.requests);
  put(join(f.archives, gradleName), 'corrupt cache');
  put(join(f.source, gradleName), 'corrupt downloads');
  const result = f.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /无法取得匹配 SHA-256 的归档：gradle-9\.4\.1-bin\.zip/);
  assert.equal(readFileSync(f.wrapperZip, 'utf8'), gradlePayload);
  assert.equal(existsSync(join(f.archives, gradleName)), false);
  assert.equal(existsSync(f.envFile), false);
});
