import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bounded, databaseUrl, sanitize, command, migrate, safeDiagnostic } from '../../scripts/db/command.mjs';

test('SQL 数据错误只保留安全诊断，不转发参数、SQL 或错误正文', () => {
  const result = safeDiagnostic("Error: P3018\nMigration name: 003_private\nDatabase error code: 1062\nDuplicate entry 'SYNTHETIC_PRIVATE_NAME_419582'\nINSERT secret", 'deploy', ['003_private']);
  for (const value of ['SYNTHETIC_PRIVATE_NAME_419582', 'INSERT', 'Duplicate entry']) assert.ok(!result.includes(value));
  for (const value of ['P3018', '1062', '003_private', 'deploy']) assert.ok(result.includes(value));
  assert.ok(!safeDiagnostic('arbitrary private SQL text', 'diff').includes('private SQL'));
});

test('非法、空、零、负数、无限超时全部拒绝', () => {
  for (const value of ['', '0', '-1', 'Infinity', 'NaN', '1.5', '300001']) assert.throws(() => bounded(value, 60000));
  assert.equal(bounded(undefined, 60000), 60000);
  assert.equal(bounded('100', 60000), 100);
});
test('非法 URL 与占位符不回显秘密', () => {
  for (const url of ['', 'mysql://name:secret@host/', 'postgres://name:secret@host/db', 'mysql://<user>:<password>@host/db']) {
    assert.throws(() => databaseUrl(url), (error) => !error.message.includes('secret'));
  }
});
test('URL、编码账号密码、错误链均脱敏', () => {
  const url = 'mysql://probeuser:se%40cr%27et@localhost/temp';
  const text = `outer ${url} inner se@cr'et se%40cr%27et probeuser`;
  const safe = sanitize(text, [url, 'probeuser', 'se%40cr%27et']);
  for (const secret of [url, 'probeuser', "se@cr'et", 'se%40cr%27et']) assert.ok(!safe.includes(secret));
});
test('真实子进程非零退出不会被包装成成功', async () => {
  const result = await command(process.execPath, ['-e', 'process.exit(17)']);
  assert.equal(result.code, 17);
});
test('真实挂起子进程有界结束', async () => {
  const before = Date.now();
  const result = await command(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { timeout: 150 });
  assert.equal(result.code, 124);
  assert.ok(result.timedOut);
  assert.ok(Date.now() - before < 6000);
});
test('输出超过安全长度时不截断泄露凭据片段', async () => {
  const result = await command(process.execPath, ['-e', "process.stdout.write('x'.repeat(65530)+'long-secret-suffix')"], { secrets: ['long-secret-suffix'] });
  assert.equal(result.code, 0);
  assert.ok(result.output.includes('安全长度'));
  assert.ok(!result.output.includes('suffix'));
});
test('锁连接中断的取消信号会中止挂起子进程', async () => {
  const controller = new AbortController();
  const pending = command(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { signal: controller.signal });
  setTimeout(() => controller.abort(), 100);
  assert.equal((await pending).code, 125);
});
test('test/prod 禁止 dev，缺失环境和影子库复用被拒绝', async () => {
  const env = { NODE_ENV: 'test', DATABASE_URL: 'mysql://user:pw@host/db' };
  for (const NODE_ENV of ['test', 'production', '']) await assert.rejects(migrate({ root: '.', mode: 'dev', env: { ...env, NODE_ENV } }));
  await assert.rejects(migrate({ root: '.', env: { ...env, SHADOW_DATABASE_URL: env.DATABASE_URL } }));
});
