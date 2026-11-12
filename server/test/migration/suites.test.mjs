import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectSuites } from './suites.mjs';

test('轻量入口只选择基础迁移和外部实例清理', () => {
  assert.deepEqual(selectSuites(['--light']), new Set(['migration', 'lifecycle']));
});

test('定向入口可同时选择业务与生命周期组', () => {
  assert.deepEqual(selectSuites(['--groups', 'budget', 'import', 'lifecycle', 'budget']),
    new Set(['budget', 'import', 'lifecycle']));
});

test('定向入口拒绝空选和未知组，不回退为全量', () => {
  for (const args of [['--groups'], ['--groups', 'budget', 'typo'], ['--light', 'budget']]) {
    assert.throws(() => selectSuites(args), /请选择有效的数据库测试组/);
  }
});
