/**
 * Android 构建入口（本地 preflight 与 CI 共用）。
 *
 * 同时构建 debug 与 release：
 * React Native 把 debug 变体列为 debuggable，默认跳过 JS bundle 任务，
 * 产出的 APK 不含 assets/index.android.bundle，运行时仍然依赖 Metro。
 * #17 要求 debug 构建检查及不依赖 Metro 的产物，所以保留 assembleDebug，
 * 再构建 release（使用 debug keystore 签名），检查 release APK 的 bundle。
 *
 * 为什么不直接写 `cd app/android && ./gradlew assembleRelease`：
 * - Windows 是 `gradlew.bat`、Linux 是 `./gradlew`，两边写法不同；
 * - 工具链缺失时 Gradle 的报错又长又靠后，定位成本高。
 * 这里先做前置检查并给出「缺什么、要哪个版本」，再执行真实构建。
 *
 * 版本与 app/AGENTS.md、README 的 S2 基线一致：
 * JDK 17 / compileSdk 37 / Platform 35 / build-tools 37.0.0 与 36.0.0 /
 * NDK 27.1.12297006 / CMake 3.22.1。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGradle } from './run-gradle.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ANDROID_DIR = join(ROOT, 'app', 'android');

const VARIANT = 'release';
const APK_PATH = join(ANDROID_DIR, 'app', 'build', 'outputs', 'apk', VARIANT, `app-${VARIANT}.apk`);
/** release 且 hermesEnabled 时的 bundle 条目名，必须出现在 APK 的 assets 里。 */
const BUNDLE_ENTRY = 'assets/index.android.bundle';

/**
 * 每个组件给出候选路径，任一存在即视为满足。
 *
 * platform 37 必须写成候选：Android 16 起 API 级别带次版本号，远端仓库只发布
 * `platforms;android-37.0`（安装后目录为 platforms/android-37.0），不存在裸
 * `platforms;android-37`。若写死裸路径，即使工具链完整也会误判为缺失并让 CI 变红。
 * 同时保留裸 android-37，兼容可能预装成旧布局的镜像。
 */
const executableSuffix = process.platform === 'win32' ? '.exe' : '';
const ndkBuild = process.platform === 'win32' ? 'ndk-build.cmd' : 'ndk-build';
const REQUIRED_COMPONENTS = [
  { name: 'Android SDK Platform 37', candidates: ['platforms/android-37.0/android.jar', 'platforms/android-37/android.jar'] },
  // 依赖模块按 API 35 编译；缺失时 AGP 会试图在构建中联网补装。
  { name: 'Android SDK Platform 35', candidates: ['platforms/android-35/android.jar'] },
  { name: 'Build-Tools 37.0.0', candidates: [`build-tools/37.0.0/aapt2${executableSuffix}`] },
  // AGP 9.2 的默认 build-tools 是 36.0.0，library 模块（如 react-native-screens）
  // 会用到它。缺了会触发 AGP 在构建中途联网补装，无外网的 CI 就在那里失败，
  // 报错位置跟 Android 配置看不出关系，所以必须前置检查。
  { name: 'Build-Tools 36.0.0（AGP 9.2 默认值）', candidates: [`build-tools/36.0.0/aapt2${executableSuffix}`] },
  { name: 'NDK 27.1.12297006', candidates: [`ndk/27.1.12297006/${ndkBuild}`] },
  { name: 'CMake 3.22.1', candidates: [`cmake/3.22.1/bin/cmake${executableSuffix}`] },
  { name: '已接受的 Android SDK 许可', candidates: ['licenses/android-sdk-license'] },
];

function fail(lines) {
  console.error(`\nAndroid 构建无法开始：\n${lines.map((line) => `  - ${line}`).join('\n')}\n`);
  process.exit(1);
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    shell: false,
    ...options,
  });
}

/** 取 ANDROID_HOME / ANDROID_SDK_ROOT，二者取其一（Android 工具链两个名字都在用）。 */
function sdkRoot() {
  return process.env['ANDROID_HOME'] ?? process.env['ANDROID_SDK_ROOT'] ?? '';
}

function checkToolchain() {
  const problems = [];

  if (!existsSync(ANDROID_DIR)) {
    problems.push(`找不到 ${ANDROID_DIR}，app/android 未提交或路径不对`);
    return problems;
  }

  const sdk = sdkRoot();
  if (sdk === '') {
    problems.push('ANDROID_HOME 与 ANDROID_SDK_ROOT 都未设置，无法定位 Android SDK');
  } else {
    for (const component of REQUIRED_COMPONENTS) {
      if (!component.candidates.some((relative) => {
        const info = statSync(join(sdk, relative), { throwIfNoEntry: false });
        return info?.isFile() && info.size > 0;
      })) {
        problems.push(`SDK 缺少 ${component.name}（期望路径：${component.candidates.join(' 或 ')}）`);
      }
    }
  }

  const javaHome = process.env['JAVA_HOME'] ?? '';
  if (javaHome === '') {
    problems.push('JAVA_HOME 未设置，构建需要 Temurin JDK 17');
  } else {
    const java = join(javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
    if (!existsSync(java)) {
      problems.push(`JAVA_HOME 指向的目录里没有 java 可执行文件：${java}`);
    } else {
      const version = run(java, ['-version'], { shell: false });
      const text = `${version.stdout ?? ''}${version.stderr ?? ''}`;
      const major = /version "(\d+)/.exec(text)?.[1];
      if (major !== '17') {
        // 只告警不失败：本机可能装了更高版本 JDK，CI 镜像则固定 17
        console.warn(`警告：检测到 JDK ${major ?? '未知'}，S2 基线为 JDK 17`);
      }
    }
  }

  return problems;
}

/** 用 JDK 自带的 jar 读取 APK 条目列表，确认 JS bundle 真的被打进产物。 */
function assertBundlePacked(javaHome) {
  if (!existsSync(APK_PATH)) {
    fail([`构建结束但没有找到产物：${APK_PATH}`, '检查是否改过变体名或输出目录']);
  }
  const jar = join(javaHome, 'bin', process.platform === 'win32' ? 'jar.exe' : 'jar');
  if (!existsSync(jar)) {
    fail([`找不到 ${jar}，无法读取 APK 内容以确认是否自带 JS bundle`]);
  }
  const listing = run(jar, ['tf', APK_PATH], { shell: false, timeout: 180000 });
  if (listing.error !== undefined || listing.status !== 0) {
    fail([`读取 APK 失败（jar tf 退出码 ${listing.status ?? '未知'}）`, '无法确认产物是否自带 JS bundle']);
  }
  if (!listing.stdout.split(/\r?\n/).includes(BUNDLE_ENTRY)) {
    fail([
      `产物 ${APK_PATH} 内没有 ${BUNDLE_ENTRY}`,
      '说明该变体跳过了 JS bundle 任务，产物仍依赖 Metro，不满足 #17 的验收项',
    ]);
  }
  console.log(`产物包含 ${BUNDLE_ENTRY}`);
}

const problems = checkToolchain();
if (problems.length > 0) {
  fail(problems);
}

// 磁盘诊断：main 流水线 #143002 的失败是 ENOSPC，但当时日志里没有容量数据。
// 构建阶段再缺空间时，至少要能从日志读出「开始构建时还剩多少」。
// 阈值分两档：低于 2GB 直接失败（这个量级不可能完成构建），低于 6GB 只告警。
const BUILD_MIN_FREE_MB = 2048;
const BUILD_WARN_FREE_MB = 6144;

function diskSnapshot(label) {
  const gradleHome = process.env['GRADLE_USER_HOME'] ?? join(ROOT, '.gradle-home');
  const seen = new Set();
  for (const target of [ROOT, join(ROOT, '.android-toolchain'), gradleHome, join(ANDROID_DIR, 'app', 'build')]) {
    if (target === undefined || seen.has(target) || !existsSync(target)) continue;
    seen.add(target);
    const df = spawnSync('df', ['-Pk', target], { encoding: 'utf8' });
    const line = (df.stdout ?? '').split('\n')[1];
    const columns = line === undefined ? [] : line.trim().split(/\s+/);
    const avail = columns.length >= 4 ? Math.floor(Number(columns[3]) / 1024) : Number.NaN;
    console.log(`[disk] ${label} ${target} 可用=${Number.isNaN(avail) ? '未知' : `${avail}MB`}`);
  }
}

diskSnapshot('构建前');

const freeMb = () => {
  const df = spawnSync('df', ['-Pk', ROOT], { encoding: 'utf8' });
  const columns = (df.stdout ?? '').split('\n')[1]?.trim().split(/\s+/) ?? [];
  return columns.length >= 4 ? Math.floor(Number(columns[3]) / 1024) : Number.NaN;
};

const free = freeMb();
if (!Number.isNaN(free) && free < BUILD_MIN_FREE_MB) {
  fail([
    `可用空间不足：${ROOT} 只剩 ${free}MB，低于构建下限 ${BUILD_MIN_FREE_MB}MB`,
    '完整构建（debug + release）实测峰值约 11.4GB，其中构建阶段约需 7GB',
    '请清理该文件系统，或把 job 定向到容量足够的 Runner',
  ]);
}
if (!Number.isNaN(free) && free < BUILD_WARN_FREE_MB) {
  console.warn(`警告：可用空间 ${free}MB 低于建议值 ${BUILD_WARN_FREE_MB}MB，构建可能在链接/打包阶段失败`);
}

const wrapper = join(ANDROID_DIR, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
if (!existsSync(wrapper)) {
  fail([`找不到 Gradle wrapper：${wrapper}`]);
}

const extraArgs = process.argv.slice(2);
const args = ['assembleDebug', 'assembleRelease', '--no-daemon', ...extraArgs];

console.log(`Android debug + release 构建：${wrapper} ${args.join(' ')}`);
console.log(`SDK=${sdkRoot()}  JAVA_HOME=${process.env['JAVA_HOME']}`);

const buildStartedAt = Date.now();
const result = runGradle(wrapper, args, { cwd: ANDROID_DIR, stdio: 'inherit' });
console.log(`[metric] gradle_build_seconds=${((Date.now() - buildStartedAt) / 1000).toFixed(1)}`);
if (result.error !== undefined) {
  fail([`启动 Gradle 失败：${result.error.message}`]);
}
if ((result.status ?? 1) !== 0) {
  // 构建失败时不检查产物：Gradle 的报错已经说明了原因。
  diskSnapshot('构建失败');
  process.exit(result.status ?? 1);
}

diskSnapshot('构建完成');
assertBundlePacked(process.env['JAVA_HOME']);
