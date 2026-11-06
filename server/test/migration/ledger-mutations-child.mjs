import 'reflect-metadata';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import request from 'supertest';

// Independent service process for #49 multi-instance checks: its own Nest app, connection pool
// and event loop on the shared database, with the capability gate enabled as after rollout.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const code = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
const { AppModule } = await code('app.module.js'), { configureApp } = await code('bootstrap.js');
const { AUTH_CONFIG } = await code('auth/auth-config.js');
const { LEDGER_CAPABILITY } = await code('ledger/ledger-capability.js');
const secret = Buffer.from(process.env.LEDGER_TEST_KEY ?? '', 'base64url');
delete process.env.LEDGER_TEST_KEY;
if (secret.length !== 32 || typeof process.send !== 'function') throw new Error('记账子进程测试配置无效');
const module = await Test.createTestingModule({ imports: [AppModule] })
  .overrideProvider(AUTH_CONFIG).useValue({ mode: 'disabled', activeKeyId: 'v1', keys: new Map([['v1', secret]]) })
  .overrideProvider(LEDGER_CAPABILITY).useValue({ mutationsEnabled: true }).compile();
const app = module.createNestApplication(); app.useLogger(false); configureApp(app); await app.init();
const server = app.getHttpServer();
// Warm the pool so the coordinated start is not skewed by connection setup.
await request(server).get('/readyz');

let batch;
process.on('message', async (message) => {
  try {
    if (message?.batch) {
      if (typeof message.token !== 'string' || !Array.isArray(message.batch)) throw new Error('记账测试消息无效');
      batch = message; process.send({ armed: true }); return;
    }
    if (!message?.go || !batch) throw new Error('记账测试消息无效');
    const responses = await Promise.all(batch.batch.map(({ method, path, key, version, body }) => {
      if (!['patch', 'delete'].includes(method) || !/^\/ledger\/entries\/[a-f0-9]{32}$/.test(path)) throw new Error('记账测试请求无效');
      let pending = request(server)[method](path).set('Authorization', `Bearer ${batch.token}`).set('Idempotency-Key', key);
      if (version !== undefined) pending = pending.set('X-Ledger-Version', String(version));
      return (body === undefined ? pending : pending.send(body)).then((r) => ({ status: r.status, body: r.body }));
    }));
    process.send({ pid: process.pid, responses });
  } catch { process.exitCode = 1; }
  finally { if (message?.go) { await app.close(); process.disconnect(); } }
});
process.send({ ready: true });
