#!/usr/bin/env node
/**
 * 递增 Android 版本号（#88）。只改 app/version.json，不改 Gradle。
 *
 *   npm run version:bump -- patch   # 1.0.0 → 1.0.1
 *   npm run version:bump -- minor   # 1.0.0 → 1.1.0
 *   npm run version:bump -- major   # 1.0.0 → 2.0.0
 *
 * versionCode 一并 +1：Android 靠它判断新旧，同值或回退会导致无法覆盖升级。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseVersionMeta } from './lib/release.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const FILE = resolve(ROOT, 'app', 'version.json');
const kind = process.argv[2];

if (!['major', 'minor', 'patch'].includes(kind)) {
  console.error('用法：npm run version:bump -- <major|minor|patch>');
  process.exit(1);
}

const raw = JSON.parse(readFileSync(FILE, 'utf8'));
const { versionName, versionCode } = parseVersionMeta(raw);
const [major, minor, patch] = versionName.split('.').map(Number);

const nextName = kind === 'major'
  ? `${major + 1}.0.0`
  : kind === 'minor'
    ? `${major}.${minor + 1}.0`
    : `${major}.${minor}.${patch + 1}`;

raw.versionName = nextName;
raw.versionCode = versionCode + 1;
writeFileSync(FILE, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');

console.log(`版本已更新：${versionName} (${versionCode}) → ${nextName} (${versionCode + 1})`);
console.log('下一步：npm run release:android（在 main 分支、工作区干净时执行）');
