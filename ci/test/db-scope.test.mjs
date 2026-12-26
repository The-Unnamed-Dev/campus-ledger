import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectMode, serviceImage } from '../db-scope.mjs';

test('PR 仅含文档或前端时不启动 MySQL，共享改动和移出后端的文件仍触发轻量验证', () => {
  const pr = (...paths) => selectMode('pull_request', '', paths);
  assert.equal(pr('docs/图.png', 'server/AGENTS.MD', 'app/a.ts', 'admin/b.ts'), 'skip');
  for (const path of ['server/a.sql', 'ci/script', 'scripts/build', 'deploy/config',
    '.github/workflows/ci.yml', 'package.json', '.nvmrc', 'server/带\n换行的文件']) {
    assert.equal(pr('README.md', 'app/a.ts', path), 'light', path);
  }
});

test('main 仅跳过纯文档，定时全量，手动按输入运行且拒绝未知模式', () => {
  assert.equal(selectMode('push', '', ['docs/a.png', 'app/README.md']), 'skip');
  for (const path of ['admin/x', 'app/x', 'server/x', '.github/workflows/x.yml']) {
    assert.equal(selectMode('push', '', [path]), 'full');
  }
  assert.equal(selectMode('schedule'), 'full');
  for (const mode of ['light', 'full']) assert.equal(selectMode('workflow_dispatch', mode), mode);
  assert.throws(() => selectMode('workflow_dispatch', 'skip'));
  assert.throws(() => selectMode('unknown'));
});

test('MySQL 服务只接受带精确版本和摘要的镜像', () => {
  const image = 'mysql:8.4.11@sha256:' + 'a'.repeat(64);
  assert.equal(serviceImage(image), image);
  for (const invalid of ['mysql:8.4.11', image.slice(0, -1), image.replace('8.4.11', 'latest'),
    image + '\nmode=skip']) {
    assert.throws(() => serviceImage(invalid));
  }
});
