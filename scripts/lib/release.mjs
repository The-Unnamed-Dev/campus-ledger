/**
 * #88 发布相关的纯逻辑：版本文件解析、版本号递增校验、生产 API 地址校验、证书指纹比对。
 *
 * 放在 lib 里而不是塞进发布脚本，是为了让 preflight 的 `scripts/test` 能直接覆盖这些判断。
 * 这些规则任何一条失效都会导致「以为签了正式包，其实发不出去」，所以必须有测试兜住。
 */

export const RELEASE_ABIS = ['arm64-v8a', 'armeabi-v7a'];

/** 从 aapt dump badging 核实实际产物，避免把旧包或模拟器包登记成正式版。 */
export function verifyReleaseApk(badging, meta) {
  const pkg = /^package: (.+)$/m.exec(badging)?.[1] ?? '';
  if (!/(?:^| )name='com\.campusledger'(?: |$)/.test(pkg)
    || /(?:^| )versionCode='(\d+)'/.exec(pkg)?.[1] !== String(meta.versionCode)
    || /(?:^| )versionName='([^']+)'/.exec(pkg)?.[1] !== meta.versionName) {
    throw new Error(`APK 包名或版本与 com.campusledger ${meta.versionName} (${meta.versionCode}) 不符`);
  }
  const nativeCode = /^native-code:\s*(.*)$/m.exec(badging)?.[1] ?? '';
  const abis = Array.from(nativeCode.matchAll(/'([^']+)'/g), match => match[1]).sort();
  if (abis.length !== RELEASE_ABIS.length || !RELEASE_ABIS.every(abi => abis.includes(abi))) {
    throw new Error(`正式 APK 必须仅含 ${RELEASE_ABIS.join(', ')}，实际 ABI：${abis.join(', ') || '未识别'}`);
  }
  return abis;
}

/** 生产环境禁止出现在 API 地址里的内网 / 回环目标。 */
const PRIVATE_HOST_PATTERNS = [
  /^https:\/\/localhost([:/]|$)/i,
  /^https:\/\/127\./,
  /^https:\/\/10\./,
  /^https:\/\/192\.168\./,
  /^https:\/\/172\.(1[6-9]|2\d|3[01])\./,
  /^https:\/\/\[::1\]/,
  /^https:\/\/0\.0\.0\.0/,
];

/**
 * 解析 app/version.json。
 * 只接受 X.Y.Z 形式的 versionName 与 >=1 的整数 versionCode，
 * 与 Gradle 侧校验保持同一口径。
 */
export function parseVersionMeta(raw) {
  let parsed;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`version.json 不是合法 JSON：${error.message}`);
    }
  } else {
    parsed = raw;
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error('version.json 内容必须是对象');
  }
  const versionName = parsed.versionName;
  const versionCode = parsed.versionCode;
  if (typeof versionName !== 'string' || !/^\d+\.\d+\.\d+$/.test(versionName)) {
    throw new Error(`versionName 必须是 X.Y.Z，当前：${String(versionName)}`);
  }
  if (!Number.isInteger(versionCode) || versionCode < 1) {
    throw new Error(`versionCode 必须是 >=1 的整数，当前：${String(versionCode)}`);
  }
  return { versionName, versionCode };
}

/**
 * 新版本号必须严格大于所有已发布版本。
 * 已经发出去的 versionCode 不能再发第二次，否则同一台设备无法判断谁是新版。
 */
export function assertVersionCodeIncreases(nextCode, releasedCodes) {
  if (!Number.isInteger(nextCode) || nextCode < 1) {
    throw new Error(`待发布 versionCode 非法：${String(nextCode)}`);
  }
  const published = (releasedCodes ?? []).filter(code => Number.isInteger(code));
  const highest = published.length === 0 ? 0 : Math.max(...published);
  if (nextCode <= highest) {
    throw new Error(
      `versionCode 必须递增：已发布最高为 ${highest}，待发布为 ${nextCode}`,
    );
  }
  return highest;
}

/**
 * 生产构建的 API 地址校验。返回问题列表，空数组表示通过。
 * 与 build.gradle 的同名检查一一对应，脚本层先拦一次，错误信息更可读。
 */
export function validateProductionApiBaseUrl(url) {
  const problems = [];
  if (typeof url !== 'string' || url.trim() === '') {
    return ['必须设置 API_BASE_URL'];
  }
  const value = url.trim();
  if (!value.toLowerCase().startsWith('https://')) {
    problems.push(`必须是 HTTPS：${value}`);
    return problems;
  }
  if (PRIVATE_HOST_PATTERNS.some(pattern => pattern.test(value))) {
    problems.push(`不能指向内网或回环地址：${value}`);
  }
  const authority = /^https:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.length === 0) {
    problems.push(`缺少主机名：${value}`);
  }
  if (/[\s\\]/.test(value)) {
    problems.push('地址中不能有空白或反斜杠');
  }
  return problems;
}

/** 指纹统一成大写无分隔符，便于跨工具（keytool / apksigner）比对。 */
export function normalizeFingerprint(value) {
  return String(value ?? '')
    .replace(/[^0-9a-fA-F]/g, '')
    .toUpperCase();
}

export function fingerprintsMatch(left, right) {
  const a = normalizeFingerprint(left);
  const b = normalizeFingerprint(right);
  return a.length > 0 && a === b;
}

/**
 * 交付目录里的 BUILD-INFO.md：版本、来源、构建信息、证书与校验值。
 * 规范（docs/发布与环境.md 3.2、6.1）要求这些可追溯，所以随包一起生成。
 */
export function buildInfoMarkdown(info) {
  const lines = [
    `# 构建信息 ${info.versionName} (${info.versionCode})`,
    '',
    '| 项 | 值 |',
    '| --- | --- |',
    `| 版本号 | ${info.versionName} (versionCode ${info.versionCode}) |`,
    `| 来源提交 | ${info.commit}${info.branch ? `（${info.branch}）` : ''} |`,
    `| 构建时间 | ${info.builtAt} |`,
    `| 构建人 | ${info.builder} |`,
    `| API 地址 | ${info.apiBaseUrl} |`,
    `| APK 文件 | ${info.apkFile} |`,
    `| APK ABI | ${info.abis.join(', ')} |`,
    `| APK SHA-256 | ${info.apkSha256} |`,
    `| 签名主体 | ${info.signingSubject} |`,
    `| 签名 SHA-256 | ${info.signingSha256} |`,
    '',
    '## 校验方式',
    '',
    '```bash',
    `sha256sum ${info.apkFile}`,
    `apksigner verify --print-certs ${info.apkFile}`,
    '```',
    '',
    '签名 SHA-256 必须与上表一致；不一致说明用了错误的密钥，禁止分发。',
  ];
  return `${lines.join('\n')}\n`;
}

/** 安装指引：包含「开发签名包不能覆盖」这一条，否则测试同学会卡在安装失败。 */
export function installGuideMarkdown(info) {
  return [
    `# 安装指引 ${info.versionName}`,
    '',
    '## 首次从开发签名包切换',
    '',
    '本包使用正式签名，与之前的开发签名包**签名不同**，系统不允许覆盖安装。',
    '请先卸载旧包再安装，卸载会清除本地登录态（账目在后端，不受影响）：',
    '',
    '```bash',
    'adb uninstall com.campusledger',
    `adb install ${info.apkFile}`,
    '```',
    '',
    '手机上手动安装时，先长按旧图标卸载，再从文件管理器打开新 APK。',
    '',
    '## 后续升级',
    '',
    '同签名的新版本可以直接覆盖安装，数据保留：',
    '',
    '```bash',
    `adb install -r ${info.apkFile}`,
    '```',
    '',
    '## 安装后自检',
    '',
    `1. 登录后确认接口指向 ${info.apiBaseUrl}；`,
    '2. 记一笔账，再从云端读取该记录，确认写入链路正常；',
    '3. 在系统设置里查看应用信息，确认版本号为 ' + `${info.versionName} (${info.versionCode})。`,
    '',
  ].join('\n');
}
