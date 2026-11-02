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
const secret = Buffer.from(process.env.SESSION_TEST_KEY ?? '', 'base64url');
if (secret.length !== 32 || typeof process.send !== 'function') throw new Error('会话重启测试配置无效');
delete process.env.SESSION_TEST_KEY;
const config = { mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', secret]]) };
const module = await Test.createTestingModule({ imports: [AppModule] })
  .overrideProvider(AUTH_CONFIG).useValue(config).compile();
const app = module.createNestApplication();
app.useLogger(false); configureApp(app); await app.init();
process.once('message', async (message) => {
  try {
    if (!message || typeof message.token !== 'string') throw new Error('会话重启测试输入无效');
    const token = message.token;
    const auth = () => request(app.getHttpServer()).get('/auth/me').set('Authorization', `Bearer ${token}`);
    const before = (await auth()).status;
    const logout = (await request(app.getHttpServer()).post('/auth/logout').set('Authorization', `Bearer ${token}`)).status;
    const after = (await auth()).status;
    process.send({ before, logout, after });
  } catch {
    process.exitCode = 1;
  } finally {
    await app.close();
    process.disconnect();
  }
});
process.send({ ready: true });