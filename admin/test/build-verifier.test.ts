import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

function verify(index: string) {
  const root = mkdtempSync(join(tmpdir(), 'campus-ledger-admin-build-'));
  try {
    const dist = join(root, 'dist');
    const scripts = join(root, 'scripts');
    mkdirSync(dist);
    mkdirSync(scripts);
    const verifier = join(scripts, 'verify-build.mjs');
    copyFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../scripts/verify-build.mjs'), verifier);
    writeFileSync(join(dist, 'index.html'), index);
    writeFileSync(join(dist, 'entry.js'), 'export {};');
    writeFileSync(join(dist, 'style.css'), 'body {}');
    return execFileSync(process.execPath, [verifier], { encoding: 'utf8', stdio: 'pipe' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

it('接受存在的本地模块入口及其他资源', () => {
  expect(verify('<link href="./style.css"><script type="module" src="./entry.js"></script>'))
    .toContain('构建产物校验通过');
});

it.each([
  '<link href="./style.css">',
  '<script type="module" src="https://example.invalid/entry.js"></script>',
])('拒绝缺少本地模块入口的产物：%s', (index) => {
  expect(() => verify(index)).toThrow('缺少本地 JavaScript 模块入口');
});

it('拒绝入口脚本缺失的产物', () => {
  expect(() => verify('<script type="module" src="./missing.js"></script>'))
    .toThrow('不是 dist/ 内的文件');
});
