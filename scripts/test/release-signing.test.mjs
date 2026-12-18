import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertVersionCodeIncreases,
  buildInfoMarkdown,
  fingerprintsMatch,
  installGuideMarkdown,
  normalizeFingerprint,
  parseVersionMeta,
  validateProductionApiBaseUrl,
  verifyReleaseApk,
} from '../lib/release.mjs';

const version = { versionName: '1.1.2', versionCode: 8 };
const manifest = "package: name='com.campusledger' versionCode='8' versionName='1.1.2' compileSdkVersion='37'";
const arm = "native-code: 'armeabi-v7a' 'arm64-v8a'";

test('正式 APK 读取实际双 ARM 架构，兼容 Windows 换行和乱序', () => {
  assert.deepEqual(verifyReleaseApk(`${manifest}\r\n${arm}\r\n`, version), ['arm64-v8a', 'armeabi-v7a']);
});

test('拒绝混入模拟器、缺少 ARM 架构或无法识别的 APK', () => {
  for (const line of [`${arm} 'x86'`, `${arm} 'x86_64'`, "native-code: 'arm64-v8a'", '']) {
    assert.throws(() => verifyReleaseApk(`${manifest}\n${line}`, version), /ABI/);
  }
});

test('拒绝将旧版本或验收包登记为正式 APK', () => {
  for (const pkg of [manifest.replace('1.1.2', '1.1.1'), manifest.replace("'8'", "'7'"),
    manifest.replace('campusledger', 'campusledger.acceptance')]) {
    assert.throws(() => verifyReleaseApk(`${pkg}\n${arm}`, version), /包名或版本/);
  }
});

test('版本文件：合法内容解析出两个字段', () => {
  const meta = parseVersionMeta('{"versionName":"1.2.3","versionCode":7}');
  assert.deepEqual(meta, { versionName: '1.2.3', versionCode: 7 });
});

test('版本文件：versionName 必须是 X.Y.Z', () => {
  assert.throws(() => parseVersionMeta({ versionName: '1.0', versionCode: 1 }), /X\.Y\.Z/);
  assert.throws(() => parseVersionMeta({ versionName: 'v1.0.0', versionCode: 1 }), /X\.Y\.Z/);
  assert.throws(() => parseVersionMeta({ versionName: '', versionCode: 1 }), /X\.Y\.Z/);
});

test('版本文件：versionCode 必须是正整数', () => {
  assert.throws(() => parseVersionMeta({ versionName: '1.0.0', versionCode: 0 }), /versionCode/);
  assert.throws(() => parseVersionMeta({ versionName: '1.0.0', versionCode: 1.5 }), /versionCode/);
  assert.throws(() => parseVersionMeta({ versionName: '1.0.0', versionCode: '3' }), /versionCode/);
});

test('版本文件：非法 JSON 给出可读错误', () => {
  assert.throws(() => parseVersionMeta('{oops'), /不是合法 JSON/);
  assert.throws(() => parseVersionMeta('null'), /必须是对象/);
});

test('版本递增：首次发布允许 1', () => {
  assert.equal(assertVersionCodeIncreases(1, []), 0);
});

test('版本递增：必须严格大于已发布最高值', () => {
  assert.equal(assertVersionCodeIncreases(3, [1, 2]), 2);
  assert.throws(() => assertVersionCodeIncreases(2, [1, 2]), /必须递增/);
  assert.throws(() => assertVersionCodeIncreases(1, [5]), /必须递增/);
});

test('版本递增：非法待发布值直接拒绝', () => {
  assert.throws(() => assertVersionCodeIncreases(0, []), /非法/);
  assert.throws(() => assertVersionCodeIncreases(Number.NaN, []), /非法/);
});

test('生产地址：公网 HTTPS 通过', () => {
  assert.deepEqual(validateProductionApiBaseUrl('https://124.71.191.34'), []);
  assert.deepEqual(validateProductionApiBaseUrl('https://ledger.example.edu.cn/api'), []);
});

test('生产地址：缺失或非 HTTPS 被拒', () => {
  assert.ok(validateProductionApiBaseUrl('').length > 0);
  assert.ok(validateProductionApiBaseUrl(undefined).length > 0);
  assert.ok(validateProductionApiBaseUrl('http://124.71.191.34').some(item => /HTTPS/.test(item)));
});

test('生产地址：内网与回环被拒', () => {
  for (const url of [
    'https://localhost:8080',
    'https://127.0.0.1',
    'https://10.0.2.2:8080',
    'https://192.168.1.10',
    'https://172.16.0.5',
    'https://172.31.255.1',
    'https://[::1]:443',
    'https://0.0.0.0',
  ]) {
    assert.ok(
      validateProductionApiBaseUrl(url).some(item => /内网|回环/.test(item)),
      `应拒绝：${url}`,
    );
  }
});

test('生产地址：172.32 不属于私网，放行', () => {
  assert.deepEqual(validateProductionApiBaseUrl('https://172.32.0.1'), []);
});

test('生产地址：空白与反斜杠被拒', () => {
  assert.ok(validateProductionApiBaseUrl('https://a.example.com /api').length > 0);
  assert.ok(validateProductionApiBaseUrl('https:\\a.example.com').length > 0);
});

test('指纹比对：忽略大小写与分隔符', () => {
  assert.equal(
    fingerprintsMatch('13:bc:fe:7d', '13BC FE 7D'.replace(/ /g, '')),
    true,
  );
  assert.equal(normalizeFingerprint('ab:cd-ef'), 'ABCDEF');
  assert.equal(fingerprintsMatch('13:BC', '13:BD'), false);
  assert.equal(fingerprintsMatch('', ''), false);
});

test('构建信息包含可追溯要素', () => {
  const text = buildInfoMarkdown({
    versionName: '1.0.0',
    versionCode: 1,
    commit: 'abcdef1234567890',
    branch: 'main',
    builtAt: '2026-11-18 11:00:00',
    builder: 'owner',
    apiBaseUrl: 'https://124.71.191.34',
    apkFile: 'CampusLedger-1.0.0-1.apk',
    abis: ['arm64-v8a', 'armeabi-v7a'],
    apkSha256: 'a'.repeat(64),
    signingSubject: 'CN=Campus Ledger',
    signingSha256: '13:BC:FE:7D',
  });
  for (const expected of [
    '1.0.0', 'versionCode 1', 'abcdef1234567890', '2026-11-18 11:00:00',
    'owner', 'https://124.71.191.34', 'a'.repeat(64), '13:BC:FE:7D', 'arm64-v8a, armeabi-v7a',
  ]) {
    assert.ok(text.includes(expected), `缺少 ${expected}`);
  }
});

test('安装指引写明开发签名包不能覆盖安装', () => {
  const text = installGuideMarkdown({
    versionName: '1.0.0',
    versionCode: 1,
    apiBaseUrl: 'https://124.71.191.34',
    apkFile: 'CampusLedger-1.0.0-1.apk',
  });
  assert.ok(text.includes('adb uninstall com.campusledger'));
  assert.ok(text.includes('adb install -r'));
  assert.ok(text.includes('签名不同'));
});
