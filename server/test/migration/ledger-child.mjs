import 'reflect-metadata';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
const { AppModule } = await code('app.module.js'), { configureApp } = await code('bootstrap.js');
const { AUTH_CONFIG } = await code('auth/auth-config.js'), { PrismaService } = await code('prisma/prisma.service.js');
const secret = Buffer.from(process.env.LEDGER_TEST_KEY ?? '', 'base64url');
delete process.env.LEDGER_TEST_KEY;
if (secret.length !== 32 || typeof process.send !== 'function') throw new Error('记账子进程测试配置无效');
const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AUTH_CONFIG)
  .useValue({ mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', secret]]) }).compile();
const app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init();
process.once('message', async (message) => {
  try {
    if (typeof message?.token !== 'string' || !Array.isArray(message.requests)) throw new Error('记账测试消息无效');
    const responses = await Promise.all(message.requests.map(async ({ key, input }) => {
      const response = await request(app.getHttpServer()).post('/ledger/entries').set('Authorization', `Bearer ${message.token}`)
        .set('Idempotency-Key', key).send(input);
      return { status: response.status, body: response.body };
    }));
    const zone = await app.get(PrismaService).$queryRaw`SELECT @@session.time_zone AS zone`;
    process.send({ pid: process.pid, zone: zone[0].zone, responses });
  } catch { process.exitCode = 1; }
  finally { await app.close(); process.disconnect(); }
});
process.send({ ready: true });
