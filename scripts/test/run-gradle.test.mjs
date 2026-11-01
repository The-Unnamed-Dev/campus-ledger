import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGradle } from '../run-gradle.mjs';

function fixture(t, suffix) {
  const dir = mkdtempSync(join(tmpdir(), `campus ledger ${suffix} `));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const record = join(dir, 'argv.json');
  const recorder = join(dir, 'record.cjs');
  writeFileSync(recorder, `require('node:fs').writeFileSync(process.env.FIXTURE_RECORD, JSON.stringify(process.argv.slice(2))); process.exit(Number(process.env.FIXTURE_EXIT ?? 0));`);
  const wrapper = join(dir, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
  writeFileSync(wrapper, process.platform === 'win32'
    ? '@echo off\r\n"%FIXTURE_NODE%" "%FIXTURE_RECORDER%" %*\r\nexit /b %errorlevel%\r\n'
    : '#!/usr/bin/env bash\nexec "$FIXTURE_NODE" "$FIXTURE_RECORDER" "$@"\n');
  chmodSync(wrapper, 0o755);
  const env = { ...process.env, FIXTURE_NODE: process.execPath, FIXTURE_RECORDER: recorder, FIXTURE_RECORD: record };
  return { dir, record, wrapper, env };
}

test('Gradle wrapper and argument paths containing spaces are preserved', (t) => {
  const f = fixture(t, 'path');
  const args = ['assembleDebug', 'assembleRelease', '--init-script', join(f.dir, 'init script.gradle')];
  const result = runGradle(f.wrapper, args, { cwd: f.dir, env: f.env });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(f.record, 'utf8')), args);
});

test('Gradle wrapper failure propagates its original exit status', (t) => {
  const f = fixture(t, 'failure');
  const result = runGradle(f.wrapper, ['assembleDebug', 'assembleRelease'], {
    cwd: f.dir, env: { ...f.env, FIXTURE_EXIT: '37' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 37, result.stderr);
});

test('shell metacharacters in wrapper paths and arguments remain literal', (t) => {
  const f = fixture(t, '& (literal) %FIXTURE_VALUE%');
  const sentinel = join(f.dir, 'must-not-exist');
  const args = ['-Pvalue=a&b', '-Ppercent=%FIXTURE_VALUE%', '-Pquote=a"b',
    `x & echo injected > "${sentinel}"`, '-Ptrailing=path with slash\\'];
  const result = runGradle(f.wrapper, args, {
    cwd: f.dir, env: { ...f.env, FIXTURE_VALUE: 'must-not-expand' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.deepEqual(JSON.parse(readFileSync(f.record, 'utf8')), args);
  assert.equal(existsSync(sentinel), false);
});
