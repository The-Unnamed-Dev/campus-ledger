/**
 * Android debug 构建入口（本地 preflight 与 CI 共用）。
 *
 * 为什么不直接写 `cd app/android && ./gradlew assembleDebug`：
 * - Windows 是 `gradlew.bat`、Linux 是 `./gradlew`，两边写法不同；
 * - 工具链缺失时 Gradle 的报错又长又靠后，定位成本高。
 * 这里先做前置检查并给出「缺什么、要哪个版本」，再执行真实构建。
 *
 * 版本与 app/AGENTS.md、README 的 S2 基线一致：
 * JDK 17 / compileSdk 37 / build-tools 37.0.0 / NDK 27.1.12297006 / CMake 3.22.1。
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ANDROID_DIR = join(ROOT, 'app', 'android');

/**
 * 每个组件给出候选路径，任一存在即视为满足。
 *
 * platform 37 必须写成候选：Android 16 起 API 级别带次版本号，远端仓库只发布
 * `platforms;android-37.0`（安装后目录为 platforms/android-37.0），不存在裸
 * `platforms;android-37`。若写死裸路径，即使工具链完整也会误判为缺失并让 CI 变红。
 * 同时保留裸 android-37，兼容可能预装成旧布局的镜像。
 */
const REQUIRED_COMPONENTS = [
  { name: 'Android SDK Platform 37', candidates: ['platforms/android-37.0', 'platforms/android-37'] },
  { name: 'Build-Tools 37.0.0', candidates: ['build-tools/37.0.0'] },
  // AGP 9.2 的默认 build-tools 是 36.0.0，library 模块（如 react-native-screens）
  // 会用到它。缺了会触发 AGP 在构建中途联网补装，无外网的 CI 就在那里失败，
  // 报错位置跟 Android 配置看不出关系，所以必须前置检查。
  { name: 'Build-Tools 36.0.0（AGP 9.2 默认值）', candidates: ['build-tools/36.0.0'] },
  { name: 'NDK 27.1.12297006', candidates: ['ndk/27.1.12297006'] },
  { name: 'CMake 3.22.1', candidates: ['cmake/3.22.1'] },
];

function fail(lines) {
  console.error(`\nAndroid 构建无法开始：\n${lines.map((line) => `  - ${line}`).join('\n')}\n`);
  process.exit(1);
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    shell: process.platform === 'win32',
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
      if (!component.candidates.some((relative) => existsSync(join(sdk, relative)))) {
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

const problems = checkToolchain();
if (problems.length > 0) {
  fail(problems);
}

const wrapper = join(ANDROID_DIR, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
if (!existsSync(wrapper)) {
  fail([`找不到 Gradle wrapper：${wrapper}`]);
}

const extraArgs = process.argv.slice(2);
const args = ['assembleDebug', '--no-daemon', ...extraArgs];

console.log(`Android debug 构建：${wrapper} ${args.join(' ')}`);
console.log(`SDK=${sdkRoot()}  JAVA_HOME=${process.env['JAVA_HOME']}`);

const result = run(wrapper, args, { cwd: ANDROID_DIR, stdio: 'inherit' });
if (result.error !== undefined) {
  fail([`启动 Gradle 失败：${result.error.message}`]);
}
process.exit(result.status ?? 1);
