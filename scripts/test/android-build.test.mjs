import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const win = process.platform === 'win32';
const suffix = win ? '.exe' : '';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'campus ledger build-check '));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const sdk = join(root, 'sdk');
  const jdk = join(root, 'jdk');
  const scripts = join(root, 'scripts');
  const build = join(scripts, 'android-build.mjs');
  mkdirSync(scripts);
  for (const script of ['android-build.mjs', 'run-gradle.mjs']) {
    copyFileSync(fileURLToPath(new URL('../' + script, import.meta.url)), join(scripts, script));
  }

  const put = (file, content) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    chmodSync(file, 0o755);
  };
  const wrapper = join(root, 'app/android', win ? 'gradlew.bat' : 'gradlew');
  put(wrapper, win ? '@echo off\r\nexit /b 37\r\n' : '#!/usr/bin/env bash\nexit 37\n');
  put(join(jdk, 'bin', 'java' + suffix), '#!/usr/bin/env bash\necho \'openjdk version "17"\' >&2\n');
  const cmake = join(sdk, 'cmake/3.22.1/bin/cmake' + suffix);
  for (const path of [
    join(sdk, 'platforms/android-35/android.jar'),
    join(sdk, 'platforms/android-37.0/android.jar'),
    join(sdk, 'build-tools/36.0.0/aapt2' + suffix),
    join(sdk, 'build-tools/37.0.0/aapt2' + suffix),
    join(sdk, 'ndk/27.1.12297006', win ? 'ndk-build.cmd' : 'ndk-build'),
    join(sdk, 'licenses/android-sdk-license'),
    cmake,
  ]) put(path, 'installed');
  const run = () => spawnSync(process.execPath, [build], {
    encoding: 'utf8',
    env: { ...process.env, JAVA_HOME: jdk, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: '' },
  });
  return { run, cmake };
}

test('the host SDK file layout reaches the actual Gradle wrapper', (t) => {
  const result = fixture(t).run();
  assert.ifError(result.error);
  assert.equal(result.status, 37, result.stdout + '\n' + result.stderr);
});

test('a missing SDK executable stops the build before calling the wrapper', (t) => {
  const f = fixture(t);
  rmSync(f.cmake);
  const result = f.run();
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /SDK 缺少 CMake 3\.22\.1/);
  assert.doesNotMatch(result.stdout, /gradle_build_seconds/);
});
