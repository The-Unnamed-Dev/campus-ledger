#!/usr/bin/env node
/**
 * Android 正式签名 APK 的发布入口（#88）。
 *
 * 为什么不是「直接跑 gradlew assembleRelease」：
 * 发布物必须能回答四个问题——从哪个提交来、谁在什么时候构建、用的哪把钥匙、
 * 产物有没有被改过。散着做这几步迟早漏一个，所以收成一个脚本，缺任何一项就停。
 *
 * 用法（在仓库根目录）：
 *   npm run release:android
 *   npm run release:android -- --notes docs/releases/1.0.0-notes.md
 *   npm run release:android -- --skip-build --apk <已有APK>   # 只验证与打包交付物
 *
 * 需要的环境变量（口令只在本机终端设置，不要写进仓库或 CI 变量）：
 *   CAMPUS_LEDGER_KEYSTORE            keystore 路径
 *   CAMPUS_LEDGER_KEYSTORE_PASSWORD   keystore 口令
 *   CAMPUS_LEDGER_KEY_ALIAS           别名，默认 campus-ledger
 *   API_BASE_URL                      生产 HTTPS 地址
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertVersionCodeIncreases,
  buildInfoMarkdown,
  fingerprintsMatch,
  installGuideMarkdown,
  parseVersionMeta,
  RELEASE_ABIS,
  validateProductionApiBaseUrl,
  verifyReleaseApk,
} from './lib/release.mjs';
import { runGradle } from './run-gradle.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ANDROID_DIR = join(ROOT, 'app', 'android');
const VERSION_FILE = join(ROOT, 'app', 'version.json');
const SIGNING_META = join(ANDROID_DIR, 'release-signing.json');
const RELEASES_DIR = join(ROOT, 'docs', 'releases');
const RELEASE_INDEX = join(RELEASES_DIR, 'index.json');
const APK_PATH = join(ANDROID_DIR, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');

function fail(lines) {
  console.error(`\n发布中止：\n${lines.map(line => `  - ${line}`).join('\n')}\n`);
  process.exit(1);
}

function arg(name, fallback = undefined) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const next = process.argv[index + 1];
  return next === undefined || next.startsWith('--') ? true : next;
}

function git(args) {
  const result = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  if (result.error || result.status !== 0) return '';
  return (result.stdout ?? '').trim();
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/**
 * 在 ANDROID_HOME 里挑版本号最高的 build-tools，取 apksigner 的 jar。
 * 不直接调 apksigner.bat：Windows 上 bat 会经 cmd 再解析一次参数，
 * 路径含空格或参数带引号时容易报「命令语法不正确」。
 */
function findApksignerJar() {
  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? '';
  if (!sdk) return null;
  const buildTools = join(sdk, 'build-tools');
  if (!existsSync(buildTools)) return null;
  const versions = readdirSync(buildTools)
    .filter(name => /^\d+\.\d+\.\d+$/.test(name))
    .sort((a, b) => Number(b.split('.')[0]) - Number(a.split('.')[0])
      || Number(b.split('.')[1]) - Number(a.split('.')[1])
      || Number(b.split('.')[2]) - Number(a.split('.')[2]));
  for (const version of versions) {
    const jar = join(buildTools, version, 'lib', 'apksigner.jar');
    if (existsSync(jar)) return jar;
  }
  return null;
}

function javaBinary() {
  const home = process.env.JAVA_HOME ?? '';
  if (home) {
    const candidate = join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
    if (existsSync(candidate)) return candidate;
  }
  return 'java';
}

function verifySigning(jar, apk) {
  return spawnSync(javaBinary(), ['-jar', jar, 'verify', '--print-certs', apk], {
    encoding: 'utf8',
  });
}

// ---------------------------------------------------------------- 1. 来源检查
const skipBuild = arg('skip-build', false) === true;
const allowDirty = arg('allow-dirty', false) === true;
// 仅用于在特性分支上演练脚本本身（构建链路、验签、交付物）。正式发布不得使用。
const skipSourceCheck = arg('skip-source-check', false) === true;
const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
const commit = git(['rev-parse', 'HEAD']);
if (!commit) {
  fail(['当前目录不是 git 仓库，无法记录来源提交']);
}
// 发布物只能从 main 构建（docs/发布与环境.md 2.1）。--skip-build 仅用于本地验证脚本。
if (!skipBuild && !skipSourceCheck && branch !== 'main') {
  fail([
    `当前分支是 ${branch}，发布物只能从 main 构建`,
    '切到 main 并确认已包含目标提交后再发布',
  ]);
}
const dirty = git(['status', '--porcelain']);
if (!skipBuild && !skipSourceCheck && dirty !== '' && !allowDirty) {
  fail([
    '工作区有未提交改动，构建产物与提交无法一一对应',
    '先提交或 stash；确认无碍可加 --allow-dirty',
  ]);
}
if (skipSourceCheck) {
  console.warn('警告：已跳过来源检查（非 main 或工作区不干净），产物不得作为正式发布物。');
}

// ---------------------------------------------------------------- 2. 版本检查
let meta;
try {
  meta = parseVersionMeta(readFileSync(VERSION_FILE, 'utf8'));
} catch (error) {
  fail([error.message]);
}
const index = existsSync(RELEASE_INDEX)
  ? JSON.parse(readFileSync(RELEASE_INDEX, 'utf8'))
  : { released: [] };
const releasedCodes = (index.released ?? []).map(item => item.versionCode);
try {
  assertVersionCodeIncreases(meta.versionCode, releasedCodes);
} catch (error) {
  fail([error.message]);
}

// ---------------------------------------------------------------- 3. 签名与地址检查
const keystore = process.env.CAMPUS_LEDGER_KEYSTORE;
const keystorePassword = process.env.CAMPUS_LEDGER_KEYSTORE_PASSWORD;
const apiBaseUrl = (process.env.API_BASE_URL ?? '').trim();
const signingMetaPath = arg('signing-meta') === true || arg('signing-meta') === undefined
  ? SIGNING_META
  : resolve(arg('signing-meta'));
const signingMeta = JSON.parse(readFileSync(signingMetaPath, 'utf8'));

const problems = [];
if (!keystore) problems.push('未设置 CAMPUS_LEDGER_KEYSTORE');
if (!keystorePassword) problems.push('未设置 CAMPUS_LEDGER_KEYSTORE_PASSWORD');
if (keystore && !existsSync(keystore)) problems.push(`keystore 不存在：${keystore}`);
problems.push(...validateProductionApiBaseUrl(apiBaseUrl));
if (problems.length > 0) {
  fail([
    ...problems,
    '口令只在本机终端设置；不要把 keystore 或口令写进仓库、CI 变量或聊天记录',
  ]);
}

// ---------------------------------------------------------------- 4. 构建
let apkPath = APK_PATH;
if (skipBuild) {
  const provided = arg('apk');
  if (typeof provided === 'string') {
    apkPath = resolve(provided);
  }
  if (!existsSync(apkPath)) {
    fail([`跳过了构建，但找不到 APK：${apkPath}`]);
  }
  console.log(`[skip-build] 使用已有产物：${apkPath}`);
} else {
  const apksignerJar = findApksignerJar();
  if (!apksignerJar) {
    fail(['找不到 apksigner.jar，请确认 ANDROID_HOME 指向完整的 Android SDK build-tools']);
  }
  const wrapper = join(ANDROID_DIR, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
  const env = { ...process.env, CAMPUS_LEDGER_PRODUCTION: 'true' };
  console.log('构建正式签名 release APK（Gradle 已开启生产校验）…');
  const startedAt = Date.now();
  const result = runGradle(wrapper, [
    'assembleRelease', '--no-daemon', `-PreactNativeArchitectures=${RELEASE_ABIS.join(',')}`,
  ], {
    cwd: ANDROID_DIR,
    stdio: 'inherit',
    env,
  });
  console.log(`[metric] gradle_build_seconds=${((Date.now() - startedAt) / 1000).toFixed(1)}`);
  if (result.error) fail([`启动 Gradle 失败：${result.error.message}`]);
  if ((result.status ?? 1) !== 0) fail(['Gradle 构建失败，见上方输出']);
}

// ---------------------------------------------------------------- 5. 验签
const apksignerJar = findApksignerJar();
if (!apksignerJar) {
  fail(['找不到 apksigner.jar，无法核对签名']);
}
const verify = verifySigning(apksignerJar, apkPath);
if ((verify.status ?? 1) !== 0) {
  fail([`apksigner verify 失败：${(verify.stderr ?? '').trim() || '签名无效'}`]);
}
const certText = verify.stdout ?? '';
const actualSha256 = /certificate SHA-256 digest:\s*([0-9a-fA-F:]+)/.exec(certText)?.[1];
const actualSubject = /certificate DN:\s*(.+)/.exec(certText)?.[1]?.trim() ?? '';
if (!actualSha256) {
  fail(['无法从 apksigner 输出中读取证书 SHA-256']);
}
if (!fingerprintsMatch(actualSha256, signingMeta.sha256)) {
  fail([
    '产物签名与登记的正式证书不一致，禁止分发',
    `期望：${signingMeta.sha256}`,
    `实际：${actualSha256}`,
    '检查 CAMPUS_LEDGER_KEYSTORE 是否指向正式密钥',
  ]);
}

const aapt = resolve(apksignerJar, '../..', process.platform === 'win32' ? 'aapt.exe' : 'aapt');
const badging = spawnSync(aapt, ['dump', 'badging', apkPath], { encoding: 'utf8' });
if (badging.status !== 0) {
  fail([`aapt 无法读取 APK：${badging.error?.message ?? badging.stderr.trim()}`]);
}
let abis;
try {
  abis = verifyReleaseApk(badging.stdout, meta);
} catch (error) {
  fail([error.message]);
}

// ---------------------------------------------------------------- 6. 交付物
const apkSha256 = sha256(apkPath);
const builtAt = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' });
const builder = process.env.CAMPUS_LEDGER_BUILDER || git(['config', 'user.name']) || 'unknown';
const apkFile = `CampusLedger-${meta.versionName}-${meta.versionCode}.apk`;
const outDir = join(ROOT, 'dist', 'release', `${meta.versionName}-${meta.versionCode}`);
mkdirSync(outDir, { recursive: true });
const outApk = join(outDir, apkFile);
writeFileSync(outApk, readFileSync(apkPath));

const info = {
  versionName: meta.versionName,
  versionCode: meta.versionCode,
  commit,
  branch,
  builtAt,
  builder,
  apiBaseUrl,
  apkFile,
  abis,
  apkSha256,
  signingSubject: actualSubject,
  signingSha256: actualSha256,
};
writeFileSync(join(outDir, 'BUILD-INFO.md'), buildInfoMarkdown(info));
writeFileSync(join(outDir, 'INSTALL.md'), installGuideMarkdown(info));
writeFileSync(join(outDir, 'SHA256SUMS.txt'), `${apkSha256}  ${apkFile}\n`);

// ---------------------------------------------------------------- 7. 发布记录
mkdirSync(RELEASES_DIR, { recursive: true });
const notesFlag = arg('notes');
let notes = '';
if (typeof notesFlag === 'string' && existsSync(notesFlag)) {
  notes = readFileSync(notesFlag, 'utf8').trim();
}
if (!notes) {
  notes = `（未提供更新说明。发布前请在 docs/releases/${meta.versionName}.md 中补充。）`;
}
const recordPath = join(RELEASES_DIR, `${meta.versionName}.md`);
if (arg('no-record', false) !== true) {
  writeFileSync(recordPath, [
    `# ${meta.versionName} (versionCode ${meta.versionCode})`,
    '',
    '## 更新说明',
    '',
    notes,
    '',
    '## 构建信息',
    '',
    `- 来源提交：${commit}（${branch}）`,
    `- 构建时间：${builtAt}`,
    `- 构建人：${builder}`,
    `- API 地址：${apiBaseUrl}`,
    `- 签名主体：${actualSubject}`,
    `- 签名 SHA-256：${actualSha256}`,
    `- APK SHA-256：${apkSha256}`,
    `- APK ABI：${abis.join(', ')}`,
    `- 分发渠道：内测（生产分发由 #91 定稿后执行）`,
    '',
    '安装与升级步骤见交付目录的 INSTALL.md。',
    '',
  ].join('\n'));

  index.released = [
    ...(index.released ?? []),
    {
      versionName: meta.versionName,
      versionCode: meta.versionCode,
      commit,
      builtAt,
      builder,
      abis,
      apkSha256,
      signingSha256: actualSha256,
      apiBaseUrl,
      channel: 'internal',
    },
  ];
  writeFileSync(RELEASE_INDEX, `${JSON.stringify(index, null, 2)}\n`);
}

// ---------------------------------------------------------------- 8. 摘要
console.log('');
console.log('发布件已生成：');
console.log(`  目录    ${outDir}`);
console.log(`  版本    ${meta.versionName} (${meta.versionCode})`);
console.log(`  提交    ${commit}`);
console.log(`  签名    ${actualSubject}`);
console.log(`  指纹    ${actualSha256}`);
console.log(`  APK     ${apkSha256}`);
console.log('');
console.log('下一步：核对 dist 目录内容后提交 docs/releases 与 app/version.json，并把 APK 交给分发负责人。');
console.log('注意：形态与已有开发签名包不同，升级前需先卸载旧包（见 INSTALL.md）。');
