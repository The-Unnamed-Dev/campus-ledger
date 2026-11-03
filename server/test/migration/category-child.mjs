import 'reflect-metadata';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
const { AppModule } = await code('app.module.js');
const { configureApp } = await code('bootstrap.js');
const { AUTH_CONFIG } = await code('auth/auth-config.js');
const secret = Buffer.from(process.env.CATEGORY_TEST_KEY ?? '', 'base64url');
delete process.env.CATEGORY_TEST_KEY;
if (secret.length !== 32 || typeof process.send !== 'function') throw new Error('分类重启测试配置无效');
const config = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', secret]]) };
const module = await Test.createTestingModule({ imports: [AppModule] })
  .overrideProvider(AUTH_CONFIG).useValue(config).compile();
const app = module.createNestApplication();
app.useLogger(false); configureApp(app); await app.init();
process.once('message', async (message) => {
  try {
    if (!message || typeof message.token !== 'string' || typeof message.key !== 'string' ||
      typeof message.input !== 'object' || message.input === null) throw new Error('分类重启测试输入无效');
    const post = (input) => request(app.getHttpServer()).post('/categories')
      .set('Authorization', `Bearer ${message.token}`).set('Idempotency-Key', message.key).send(input);
    const replay = await post(message.input);
    const conflict = await post({ ...message.input, icon: 'other' });
    process.send({ pid: process.pid,
      replay: { status: replay.status, body: replay.body },
      conflict: { status: conflict.status, body: conflict.body } });
  } catch {
    process.exitCode = 1;
  } finally {
    await app.close(); process.disconnect();
  }
});
process.send({ ready: true });
